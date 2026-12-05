import { installGh } from './fixtures/install-gh.mjs';
import { collectorService, jsonl, message } from './fixtures/collector-service.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'apps/cli/dist/cli.js');
test('CLI 与 core 在独立检出中完成入库、离线读取、确认版本检查和重复发布', async (t) => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'superwiki-member-test-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const bare = path.join(work, 'wiki.git');
  const bin = path.join(work, 'bin');
  await mkdir(bin);
  await installGh(bin, new URL('./fixtures/member-gh.mjs', import.meta.url));
  const a = path.join(work, 'A'),
    b = path.join(work, 'B');
  const repo = 'example/team-wiki';
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    GIT_CONFIG_GLOBAL: path.join(work, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GH_STATE: path.join(work, 'host.json'),
    GH_BARE: bare,
    SUPERWIKI_TEST_REPO: repo,
    SUPERWIKI_PROJECTS_HOME: path.join(work, 'joined-projects'),
    SUPERWIKI_INSTALL_URL: 'https://github.com/' + repo + '/blob/main/INSTALL.md',
  };
  const cmd = async (cwd, file, args) => (await run(file, args, { cwd, env })).stdout.trim();
  const git = (cwd, ...args) => cmd(cwd, 'git', args);
  const call = async (cwd, ...args) => JSON.parse(await cmd(cwd, process.execPath, [cli, ...args, '--json']));
  await git(work, 'init', '--quiet', '--bare', '-b', 'main', bare);
  await git(
    work,
    'config',
    '--file',
    env.GIT_CONFIG_GLOBAL,
    'url.' + bare + '.insteadOf',
    'https://github.com/' + repo + '.git',
  );
  await writeFile(env.GH_STATE, JSON.stringify({ pulls: {}, labels: [] }));
  for (const cwd of [a, b]) {
    await mkdir(cwd);
    await git(cwd, 'init', '-q', '-b', 'main');
  }
  await assert.rejects(call(a, 'project', 'status'), (err) => {
    assert.equal(err.code, 1);
    assert.equal(JSON.parse(err.stderr).code, 'PROJECT_NOT_JOINED');
    return true;
  });
  const initialized = await call(a, 'wiki', 'init', repo);
  assert.match(initialized.prompt, /example\/team-wiki/);
  assert.equal(initialized.repo, repo);
  await t.test('采集按会话找到已接入的检出，区分工作树、同源多份绑定与过期位置', async (t) => {
    const model = await collectorService(t);
    const remote = 'https://github.com/example/collector-source.git';
    const checkout = path.join(work, 'source'),
      copy = path.join(work, 'source-copy');
    const worktree = path.join(work, 'linked'),
      moved = path.join(work, 'no-longer-here');
    for (const dir of [checkout, copy]) {
      await git(work, 'init', '-q', dir);
      await git(dir, 'remote', 'add', 'origin', 'git@github.com:example/collector-source.git');
    }
    await call(checkout, 'project', 'join', repo);
    const session = path.join(work, 'routing.jsonl');
    async function collect(cwd, id) {
      await writeFile(
        session,
        jsonl([
          { type: 'session_meta', payload: { id, cwd, git: { repository_url: remote } } },
          message('user', '核对一次项目归属'),
        ]),
      );
      const result = await run(process.execPath, [cli, 'collect', session], {
        cwd: copy,
        env: { ...env, ...model.env },
      });
      assert.equal(result.stderr, '');
      return JSON.parse(result.stdout);
    }
    const inbox = path.join(checkout, '.superwiki', 'members', 'demo', 'inbox');
    assert.equal(path.dirname((await collect(moved, 'moved')).draftPath), inbox);
    await call(copy, 'project', 'join', repo);
    await git(
      checkout,
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture',
    );
    await git(checkout, 'worktree', 'add', '-q', '--detach', worktree);
    for (const [cwd, id] of [
      [worktree, 'linked'],
      [checkout, 'exact'],
    ]) {
      const { draftPath } = await collect(cwd, id);
      assert.equal(path.relative(checkout, draftPath).split(path.sep)[0], '.superwiki');
    }
    const calls = model.requests.length;
    await assert.rejects(collect(moved, 'moved'), (err) => {
      assert.match(JSON.parse(err.stderr).error, /多个已接入的检出/);
      return true;
    });
    await git(copy, 'remote', 'set-url', 'origin', 'https://github.com/example/different');
    assert.equal((await collect(moved, 'moved')).status, 'unchanged');
    await git(checkout, 'remote', 'remove', 'origin');
    await assert.rejects(collect(moved, 'moved'), (err) => {
      assert.equal(JSON.parse(err.stderr).code, 'PROJECT_NOT_JOINED');
      return true;
    });
    assert.equal(model.requests.length, calls);
  });
  const first = await git(bare, 'rev-parse', 'main');
  assert.deepEqual((await git(bare, 'ls-tree', '-r', '--name-only', first, '--', 'wiki')).split('\n'), [
    'wiki/index.md',
    'wiki/members/index.md',
    'wiki/project/format.md',
    'wiki/project/index.md',
    'wiki/repos/index.md',
  ]);
  assert.deepEqual((await git(bare, 'ls-tree', '-r', '--name-only', first, '--', 'templates')).split('\n'), [
    'templates/member/inbox/.gitkeep',
    'templates/member/index.md',
  ]);
  assert.match(await git(bare, 'show', first + ':curator/memory.md'), /Curator 整理记忆/);
  assert.equal(await git(bare, 'ls-tree', first, '--', 'wiki/members/demo'), '');
  await t.test('只读 join 在账号查询不可用时仍安装 Skill 并同步，可随后接入个人目录', async () => {
    const reader = path.join(work, 'reader');
    await git(work, 'init', '-q', reader);
    const host = await readFile(env.GH_STATE, 'utf8');
    await writeFile(env.GH_STATE, JSON.stringify({ ...JSON.parse(host), offline: true }));
    try {
      const joined = await call(reader, 'project', 'join', repo, '--read-only');
      assert.equal(joined.memberLogin, undefined);
      assert.equal(joined.snapshot.commit, first);
      await access(joined.skillPath);
      await access(path.join(joined.snapshot.root, 'index.md'));
      await assert.rejects(access(path.join(reader, '.superwiki/members')), { code: 'ENOENT' });
      assert.equal((await call(reader, 'wiki', 'sync')).commit, first);
      const draft = path.join(reader, '.superwiki/drafts/reader-note.md');
      await writeFile(draft, '# 只读接入时的本地笔记');
      const hits = await call(a, 'wiki', 'search', 'APPROVED PROJECT RULES', '--project', reader);
      assert.equal(hits.snapshot.commit, first);
      assert.deepEqual(hits.entries, [
        {
          path: 'project/index.md',
          title: 'Project',
          url: 'https://github.com/' + repo + '/blob/' + first + '/wiki/project/index.md',
        },
      ]);
      const text = await cmd(reader, process.execPath, [cli, 'wiki', 'search', 'APPROVED PROJECT RULES']);
      assert.equal(text, `知识快照 · ${repo} @ ${first}\nProject\n  ${hits.entries[0].url}`);
      assert.deepEqual((await call(reader, 'wiki', 'search', 'missing-fixture-term')).entries, []);
      assert.deepEqual((await call(reader, 'draft', 'list')).drafts, [
        { id: 'reader-note', title: '只读接入时的本地笔记', file: draft },
      ]);
      assert.equal((await call(reader, 'draft', 'preview', draft)).pr, undefined);
    } finally {
      await writeFile(env.GH_STATE, host);
    }
    await assert.rejects(
      call(reader, 'draft', 'publish', path.join(reader, '.superwiki/drafts/reader-note.md')),
      /重新预览/,
    );
    assert.equal(await git(bare, 'branch', '--list', 'submissions/*'), '');
    assert.equal((await call(reader, 'project', 'join', repo)).memberLogin, 'demo');
    await call(reader, 'project', 'join', repo, '--read-only');
    assert.equal(
      JSON.parse(await readFile(path.join(reader, '.superwiki/config.json'), 'utf8')).memberLogin,
      'demo',
    );
  });
  await t.test('多个 linked worktree 并发接入时保留已有规则，只追加一次忽略规则', async () => {
    const main = path.join(work, 'main-checkout');
    await git(work, 'init', '-q', main);
    await git(
      main,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@localhost',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture',
    );
    const addresses = [
      repo,
      'https://github.com:443/' + repo + '.git',
      'ssh://git@github.com:22/' + repo,
      'ssh://git@ssh.github.com:443/' + repo,
      'git@github.com:' + repo + '.git',
      'ssh://git@github.com/' + repo + '.git',
    ];
    const projects = [main];
    for (let i = 1; i < addresses.length; i++) {
      const checkout = path.join(work, 'linked-' + i);
      await git(main, 'worktree', 'add', '--quiet', '--detach', checkout, 'HEAD');
      projects.push(checkout);
    }
    const exclude = path.join(main, '.git', 'info', 'exclude');
    await writeFile(exclude, '# previously configured');
    const joins = await Promise.all(
      projects.map((project, i) => call(project, 'project', 'join', addresses[i])),
    );
    for (const [i, joined] of joins.entries()) {
      assert.equal(joined.repo, repo);
      assert.equal(joined.projectDir, projects[i]);
      assert.equal(joined.snapshot.commit, first);
      assert.equal(await git(projects[i], 'status', '--porcelain'), '?? .agents/');
    }
    assert.equal(await readFile(exclude, 'utf8'), '# previously configured\n/.superwiki/\n');
  });
  await t.test('重复初始化沿用 Wiki 首页已发布的安装指南', async () => {
    delete env.SUPERWIKI_INSTALL_URL;
    assert.equal((await call(a, 'wiki', 'init', repo)).prompt, initialized.prompt);
  });
  await t.test('默认首页复用 CLI，旧 Wiki 显式迁移后移除匹配的安装包', async () => {
    const slug = 'example/installer';
    const remote = path.join(work, 'installer.git');
    await git(work, 'init', '-q', '--bare', '-b', 'main', remote);
    await git(
      work,
      'config',
      '--file',
      env.GIT_CONFIG_GLOBAL,
      'url.' + remote + '.insteadOf',
      'https://github.com/' + slug + '.git',
    );
    const created = await call(a, 'wiki', 'init', slug);
    const head = await git(remote, 'rev-parse', 'main');
    assert.equal(await git(remote, 'ls-tree', 'main', '--', 'superwiki-cli.tgz'), '');
    assert.doesNotMatch(created.prompt, /CLI 版本|Git blob|wiki sync/);
    assert.match(created.prompt, /FangchengDou\/superwiki#安装/);
    assert.match(created.prompt, /^superwiki project join /m);
    assert.equal((await call(a, 'wiki', 'init', slug, '--update-cli')).prompt, created.prompt);
    assert.equal(await git(remote, 'rev-parse', 'main'), head);
    const readme = await git(remote, 'show', 'main:README.md');
    assert.ok(readme.includes(created.desktopPrompt));
    assert.doesNotMatch(created.prompt, /桌面客户端/);
    const old = path.join(work, 'old-wiki');
    await git(work, 'clone', '-q', remote, old);
    await writeFile(path.join(old, 'superwiki-cli.tgz'), 'previous installer');
    await git(old, 'add', '-f', '--', 'superwiki-cli.tgz');
    const blob = await git(old, 'hash-object', 'superwiki-cli.tgz');
    const oldBlock = [
      '请将当前代码项目接入团队 Wiki。',
      '团队知识库：https://github.com/' + slug,
      'CLI 版本：0.2.1',
      '安装包 Git blob：' + blob,
    ].join('\n');
    await writeFile(
      path.join(old, 'README.md'),
      ['## 开始使用', '', '```text', oldBlock, '```', '', '## 团队备注', '保留此段'].join('\n'),
    );
    await git(
      old,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@localhost',
      'commit',
      '-qam',
      '旧版接入入口',
    );
    await git(old, 'push', '-q', 'origin', 'HEAD');
    const legacy = await call(a, 'wiki', 'init', slug);
    assert.equal(legacy.prompt, created.prompt);
    assert.equal(await git(remote, 'rev-parse', 'main:superwiki-cli.tgz'), blob);
    await assert.rejects(call(a, 'wiki', 'init', slug, '--update-cli'), /尚无 CLI 安装包/);
    assert.ok((await git(remote, 'show', 'main:README.md')).includes(blob));
    await writeFile(
      env.GH_STATE,
      JSON.stringify({
        ...JSON.parse(await readFile(env.GH_STATE, 'utf8')),
        releaseAssets: [{ name: 'superwiki-0.3.0.tgz', state: 'uploaded' }],
      }),
    );
    await call(a, 'wiki', 'init', slug, '--update-cli');
    const migratedHead = await git(remote, 'rev-parse', 'main');
    assert.equal(await git(remote, 'ls-tree', 'main', '--', 'superwiki-cli.tgz'), '');
    await call(a, 'wiki', 'init', slug, '--update-cli');
    assert.equal(await git(remote, 'rev-parse', 'main'), migratedHead);
    const migrated = await git(remote, 'show', 'main:README.md');
    assert.ok(migrated.includes(created.desktopPrompt));
    assert.ok(migrated.endsWith('## 团队备注\n保留此段'));
    assert.equal(migrated.match(/### 仅使用 CLI 接入/g)?.length, 1);
    await assert.rejects(call(a, 'wiki', 'init', repo, '--update-cli'), /自定义安装说明/);
  });
  assert.equal(await git(bare, 'rev-parse', 'main'), first);
  await t.test('首次接入拼错仓库后可直接用正确地址重试', async () => {
    const client = path.join(work, 'retry-join');
    await git(work, 'init', '-q', client);
    const wrongUrl = 'https://github.com/example/mistyped.git';
    await git(
      work,
      'config',
      '--file',
      env.GIT_CONFIG_GLOBAL,
      'url.' + path.join(work, 'missing.git') + '.insteadOf',
      wrongUrl,
    );
    await assert.rejects(call(client, 'project', 'join', 'example/mistyped'));
    assert.equal((await call(client, 'project', 'join', repo)).snapshot.commit, first);
    const mirror = path.join(client, '.superwiki/wiki-git');
    await git(mirror, 'remote', 'set-url', 'origin', wrongUrl);
    await assert.rejects(call(client, 'wiki', 'sync'), /绑定不符/);
    assert.equal(await git(mirror, 'config', '--get', 'remote.origin.url'), wrongUrl);
  });
  const [aJoin, bJoin] = await Promise.all([
    call(a, 'project', 'join', repo),
    call(b, 'project', 'join', repo),
  ]);
  assert.equal(aJoin.snapshot.commit, first);
  assert.equal(bJoin.snapshot.commit, first);
  assert.equal(aJoin.memberDir, path.join(a, '.superwiki/members/demo'));
  await t.test('团队提问可从创建跟踪到详情', async () => {
    const saved = await readFile(env.GH_STATE, 'utf8');
    try {
      assert.equal((await call(a, 'project', 'status')).repo, repo);
      const file = path.join(work, 'question.json');
      await writeFile(
        file,
        JSON.stringify({
          title: '如何恢复？',
          question: '需要恢复采样',
          checked: '项目索引',
          evidence: '断点示例',
        }),
      );
      const { url } = await call(a, 'question', 'create', file);
      const { items } = await call(a, 'question', 'list');
      assert.equal(items.length, 1);
      assert.equal(items[0].url, url);
      const remote = JSON.parse(await readFile(env.GH_STATE, 'utf8'));
      remote.issues[0].labels = [{ name: 'Bounty' }];
      await writeFile(env.GH_STATE, JSON.stringify(remote));
      const item = await call(a, 'question', 'show', String(items[0].number));
      assert.match(item.body, /断点示例/);
    } finally {
      await writeFile(env.GH_STATE, saved);
    }
  });
  const homepage = path.join(aJoin.memberDir, 'index.md');
  const initialPage = await readFile(homepage, 'utf8');
  assert.match(initialPage, /^# @demo$/m);
  for (const heading of ['Responsibilities', 'Environment', 'Experience'])
    assert.ok(initialPage.includes('## ' + heading));
  assert.doesNotMatch(initialPage, /inbox/);
  await access(path.join(aJoin.memberDir, 'inbox'));
  assert.deepEqual(JSON.parse(await readFile(env.GH_STATE, 'utf8')).pulls, {});
  await writeFile(homepage, '# Demo\n\n负责界面和交互。\n');
  await call(a, 'project', 'join', repo);
  assert.match(await readFile(homepage, 'utf8'), /负责界面和交互/);
  await assert.rejects(access(path.join(aJoin.snapshot.root, 'members/demo/index.md')), { code: 'ENOENT' });
  const { publish, projectPrompt } = await import('../../packages/core/dist/index.js');
  await t.test('编辑草稿可以分步重组，发布前校验与同步相同的 Wiki 修订', async () => {
    const { wikiEditor, wikiFile, changeWikiFile, publishWikiEdit } =
      await import('../../packages/core/dist/index.js');
    const original = await wikiEditor(a);
    for (const change of [
      { kind: 'save', path: 'wiki/CON.md', text: 'reserved' },
      { kind: 'move', path: 'wiki/index.md', destination: 'wiki/aux.md' },
      { kind: 'save', path: 'wiki/REPOS/guide.md', text: 'collision' },
    ]) {
      await assert.rejects(changeWikiFile(a, original.revision, change), /无效路径|规范化冲突/);
    }
    assert.equal((await wikiEditor(a)).revision, original.revision);
    const home = await wikiFile(a, original.revision, 'wiki/index.md');
    let state = await changeWikiFile(a, original.revision, { kind: 'remove', path: 'wiki/index.md' });
    await assert.rejects(publishWikiEdit(a, state.revision, '调整索引', repo), /缺少 wiki\/index.md/);
    assert.equal((await wikiEditor(a)).revision, state.revision);
    state = await changeWikiFile(a, state.revision, { kind: 'save', path: 'wiki/index.md', text: home.text });
    assert.equal(state.revision, original.revision);
    const manifest = await wikiFile(a, state.revision, 'superwiki.json');
    state = await changeWikiFile(a, state.revision, {
      kind: 'save',
      path: 'superwiki.json',
      text: '{"formatVersion":999}',
    });
    await assert.rejects(publishWikiEdit(a, state.revision, '调整版本', repo), /仅支持版本 1/);
    state = await changeWikiFile(a, state.revision, {
      kind: 'save',
      path: 'superwiki.json',
      text: manifest.text,
    });
    assert.equal(state.changes, 0);
    assert.equal(await git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/wiki-edit'), '');
  });
  await t.test('生成 Git 树时拒绝隐式移除未指定的子文件', async () => {
    const { writeGitTree } = await import('../../packages/core/dist/index.js');
    await assert.rejects(
      writeGitTree(bare, 'main', [{ path: 'wiki', mode: '100644', body: '覆盖目录' }]),
      /覆盖其他文件/,
    );
  });
  await t.test('同时保存同一版草稿时保留先写入的编辑，同内容重试可成功', async () => {
    const { saveDraft } = await import('../../packages/core/dist/index.js');
    const draft = await saveDraft(a, 'concurrent-save', '原版');
    const changes = ['第一份编辑', '第二份编辑'];
    const results = await Promise.allSettled(
      changes.map((body) => saveDraft(a, draft.file, body, draft.body)),
    );
    const saved = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(saved.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /其他位置更改/);
    const body = saved[0].value.body;
    assert.equal(await readFile(draft.file, 'utf8'), body);
    assert.equal((await saveDraft(a, draft.file, body, draft.body)).body, body);
    await rm(draft.file);
  });
  assert.equal(await projectPrompt(b), initialized.prompt);
  assert.match(await readFile(aJoin.skillPath, 'utf8'), /superwiki wiki sync/);
  assert.equal(await git(a, 'check-ignore', '.superwiki/drafts/private.md'), '.superwiki/drafts/private.md');
  assert.equal(await git(a, 'ls-files', '--', '.gitignore'), '');
  assert.equal((await call(a, 'project', 'join', repo)).snapshot.commit, first);
  await assert.rejects(call(a, 'project', 'join', 'other/wiki'), /绑定/);
  await rename(bare, bare + '.offline');
  const stale = await call(b, 'wiki', 'sync');
  assert.equal(stale.stale, true);
  assert.equal(stale.commit, first);
  assert.ok(await readFile(path.join(stale.root, 'index.md'), 'utf8'));
  // Offline recovery must reconstruct the entire pinned tree from local Git objects.
  await rm(path.join(stale.root, 'repos/index.md'));
  await writeFile(path.join(stale.root, 'index.md'), '# damaged\n');
  // A directory junction exercises link handling on Windows without elevated file-symlink privileges.
  const extraLink = path.join(stale.root, 'untracked-link');
  if (process.platform === 'win32') await symlink(bin, extraLink, 'junction');
  else await symlink(path.join(work, 'host.json'), extraLink);
  const repaired = await call(b, 'wiki', 'sync');
  assert.equal(repaired.stale, true);
  assert.equal(repaired.commit, first);
  for (const name of ['index.md', 'repos/index.md']) {
    assert.equal(
      (await readFile(path.join(repaired.root, name), 'utf8')).trim(),
      await git(bare + '.offline', 'show', first + ':wiki/' + name),
    );
  }
  await assert.rejects(access(extraLink), { code: 'ENOENT' });
  await rename(bare + '.offline', bare);
  const body =
    '\uFEFF# 重启 {owner}/{repo} 成员任务\n\n## 适用条件\n标准测试目录。\n\n## 验证依据\n检查点连续。\n';
  const draft = path.join(a, '.superwiki/drafts/test-draft.md');
  await writeFile(draft, body);
  await assert.rejects(call(a, 'draft', 'publish', draft), /先运行 superwiki draft preview/);
  const preview = await call(a, 'draft', 'preview', draft);
  const duplicate = path.join(aJoin.memberDir, 'inbox/test-draft.md');
  await writeFile(duplicate, '# 同名草稿');
  await assert.rejects(call(a, 'draft', 'preview', duplicate), /同一投稿标识/);
  await assert.rejects(call(a, 'draft', 'publish', draft), /同一投稿标识/);
  assert.equal(await git(bare, 'branch', '--list', 'submissions/*'), '');
  await rm(duplicate);
  assert.equal(preview.body, body);
  assert.equal(preview.title, '重启 {owner}/{repo} 成员任务');
  const beforePublish = await readFile(env.GH_STATE, 'utf8');
  await writeFile(env.GH_STATE, JSON.stringify({ ...JSON.parse(beforePublish), login: 'another-account' }));
  await assert.rejects(call(a, 'draft', 'publish', draft), /账号与预览目录不符/);
  assert.equal(await git(bare, 'branch', '--list', 'submissions/*'), '');
  await writeFile(env.GH_STATE, beforePublish);
  await writeFile(draft, body + '修改后\n');
  await assert.rejects(publish(preview), /预览|变更|变化|修改/);
  await assert.rejects(call(a, 'draft', 'publish', draft), /重新预览/);
  assert.equal(await git(bare, 'branch', '--list', 'submissions/*'), '');
  await writeFile(draft, body);
  const [published, retry] = await Promise.all([
    call(a, 'draft', 'publish', draft),
    call(a, 'draft', 'publish', draft),
  ]);
  assert.equal(published.number, retry.number);
  const submitted = await git(bare, 'rev-parse', published.branch);
  assert.equal(
    await git(bare, 'diff', '--name-only', first, submitted),
    'wiki/members/demo/inbox/test-draft.md',
  );
  assert.equal(
    (await run('git', ['show', submitted + ':wiki/members/demo/inbox/test-draft.md'], { cwd: bare, env }))
      .stdout,
    body,
  );
  assert.equal((await call(b, 'wiki', 'sync')).commit, first);
  await writeFile(draft, body + '再次修改\n');
  await t.test('修改已分享草稿的错误流是一个可解析的 JSON 对象', async () => {
    await assert.rejects(call(a, 'draft', 'publish', draft), (e) => {
      assert.equal(e.stdout, '');
      assert.match(JSON.parse(e.stderr).error, /已分享/);
      return true;
    });
  });
  await assert.rejects(call(a, 'draft', 'preview', '../outside.md'));
  const maint = path.join(work, 'maintainer');
  await git(work, 'clone', '-q', bare, maint);
  await writeFile(path.join(maint, 'wiki/repos/checkpoint.md'), '# 检查点\n');
  const pending = path.join(maint, 'wiki/members/demo/inbox');
  await mkdir(path.join(pending, 'pending-skill'), { recursive: true });
  await writeFile(path.join(pending, 'draft.md'), '# Pending evidence');
  await writeFile(path.join(pending, 'pending-skill/SKILL.md'), '# Pending skill');
  await git(maint, 'add', 'wiki');
  await git(
    maint,
    '-c',
    'user.name=Editor',
    '-c',
    'user.email=editor@example.invalid',
    'commit',
    '-qm',
    '收录已审核知识',
  );
  await git(maint, 'push', '-q', 'origin', 'main');
  const second = await call(b, 'wiki', 'sync');
  assert.notEqual(second.commit, first);
  await access(path.join(second.root, 'members/demo/inbox/draft.md'));
  const { listKnowledge } = await import('../../packages/core/dist/index.js');
  assert.equal((await listKnowledge(b, 'Pending evidence')).entries.length, 1);
  assert.equal(await readFile(path.join(second.root, 'repos/checkpoint.md'), 'utf8'), '# 检查点\n');
  assert.ok(await readFile(path.join(stale.root, 'index.md'), 'utf8'));
  const host = JSON.parse(await readFile(env.GH_STATE, 'utf8'));
  await t.test('分享保留作者标题中的 GitHub API 占位符', () => {
    assert.equal(host.pulls[published.branch].title, preview.title);
  });
  host.pulls[published.branch].state = 'CLOSED';
  await writeFile(env.GH_STATE, JSON.stringify(host));
  const closed = await call(a, 'member', 'activity');
  assert.equal(closed.items[0].state, 'closed');
  assert.equal(closed.items[0].entryUrl, undefined);
  host.offline = true;
  await writeFile(env.GH_STATE, JSON.stringify(host));
  const offlineActivity = await call(a, 'member', 'activity');
  assert.equal(offlineActivity.stale, true);
  assert.equal(offlineActivity.refreshedAt, closed.refreshedAt);
  assert.equal(offlineActivity.items[0].state, 'closed');
  host.offline = false;
  await writeFile(env.GH_STATE, JSON.stringify(host));
  await t.test('Skill 目录整包预览、附件变更检测及同一分享续办', async (skillTest) => {
    const skill = path.join(aJoin.memberDir, 'inbox/resume-run');
    const entry = '---\nname: resume-run\ndescription: Resume from a checkpoint.\n---\n# Resume a run\n';
    const attachment = Buffer.from([0, 255, 19]);
    await mkdir(path.join(skill, 'assets'), { recursive: true });
    await writeFile(path.join(skill, 'SKILL.md'), entry);
    await writeFile(path.join(skill, 'assets/sample.bin'), attachment);
    await writeFile(path.join(skill, '.gitattributes'), 'run.sh superwiki-executable\n');
    for (const name of ['run.sh', 'tracked.sh']) await writeFile(path.join(skill, name), '#!/bin/sh\n');
    await git(skill, 'add', '--force', 'tracked.sh');
    skillTest.after(() => git(skill, 'rm', '--cached', '--force', 'tracked.sh'));
    await git(skill, 'update-index', '--chmod=+x', 'tracked.sh');
    const preview = await call(a, 'draft', 'preview', skill);
    assert.deepEqual(
      preview.files.map((f) => f.path),
      ['.gitattributes', 'SKILL.md', 'assets/sample.bin', 'run.sh', 'tracked.sh'],
    );
    assert.equal(preview.files.find((f) => f.path === 'SKILL.md').text, entry);
    assert.equal(preview.files.find((f) => f.path === 'assets/sample.bin').text, undefined);
    const { listDrafts, saveDraft } = await import('../../packages/core/dist/index.js');
    assert.ok((await listDrafts(a)).some((d) => d.file === skill));
    await saveDraft(a, skill, entry);
    await writeFile(path.join(skill, 'assets/sample.bin'), Buffer.from([1]));
    await assert.rejects(publish(preview), /重新预览/);
    await assert.rejects(call(a, 'draft', 'publish', skill), /重新预览/);
    await writeFile(path.join(skill, 'assets/sample.bin'), attachment);
    const record = await call(a, 'draft', 'publish', skill);
    const committed = 'wiki/members/demo/inbox/resume-run';
    const tree = await git(bare, 'ls-tree', '-r', record.branch + ':' + committed);
    assert.match(tree, /^100755 blob .*\trun\.sh$/m);
    assert.match(tree, /^100755 blob .*\ttracked\.sh$/m);
    assert.match(tree, /^100644 blob .*\tassets\/sample\.bin$/m);
    assert.equal(await git(bare, 'show', record.branch + ':' + committed + '/SKILL.md'), entry.trim());
    assert.equal(
      await git(bare, 'rev-parse', record.branch + ':' + committed + '/assets/sample.bin'),
      await git(work, 'hash-object', path.join(skill, 'assets/sample.bin')),
    );
    await rm(path.join(a, '.superwiki/state/submissions/inbox.demo.resume-run.json'));
    assert.equal((await call(a, 'draft', 'publish', skill)).number, record.number);
  });
  await t.test('切换账号后在线和离线的个人活动均只显示该成员的分享', async () => {
    const state = JSON.parse(await readFile(env.GH_STATE, 'utf8'));
    await writeFile(env.GH_STATE, JSON.stringify({ ...state, login: 'Alice' }));
    try {
      await call(a, 'project', 'join', repo);
      await writeFile(env.GH_STATE, JSON.stringify({ ...state, login: 'Alice', offline: true }));
      const offline = await call(a, 'member', 'activity');
      assert.equal(offline.stale, true);
      assert.deepEqual(offline.items, []);
      await writeFile(env.GH_STATE, JSON.stringify({ ...state, login: 'Alice' }));
      const online = await call(a, 'member', 'activity');
      assert.equal(online.stale, false);
      assert.deepEqual(online.items, []);
    } finally {
      await writeFile(env.GH_STATE, JSON.stringify(state));
      await call(a, 'project', 'join', repo);
    }
  });
  await t.test('Markdown 分享在推送后中断时可续建同一个 PR', async () => {
    const id = 'markdown-retry';
    const branch = 'submissions/demo/' + id;
    const draft = path.join(a, '.superwiki/drafts', id + '.md');
    await writeFile(draft, body);
    await git(maint, 'switch', '-c', branch);
    await mkdir(path.join(maint, 'wiki/members/demo/inbox'), { recursive: true });
    await writeFile(path.join(maint, 'wiki/members/demo/inbox', id + '.md'), body);
    await git(maint, 'add', 'wiki/members/demo/inbox');
    await git(
      maint,
      '-c',
      'user.name=Demo',
      '-c',
      'user.email=demo@example.invalid',
      'commit',
      '-qm',
      'Submit member note',
    );
    await git(maint, 'push', '-q', 'origin', branch);
    const originalHead = await git(maint, 'rev-parse', 'HEAD');
    await git(maint, 'switch', 'main');
    await call(a, 'draft', 'preview', draft);
    const recovered = await call(a, 'draft', 'publish', draft);
    assert.equal(recovered.branch, branch);
    assert.equal(await git(bare, 'rev-parse', branch), originalHead);
  });
  await t.test('个人首页确认发布后单独进入 PR；新检出沿用正式资料且不复制分享', async () => {
    await writeFile(path.join(aJoin.memberDir, 'inbox', 'private-note.md'), '等待确认的经验');
    const pr = await call(a, 'member', 'share-profile');
    const expected = [
      'wiki/members/demo/inbox/.gitkeep',
      'wiki/members/demo/index.md',
      'wiki/members/index.md',
    ];
    assert.deepEqual((await git(bare, 'diff', '--name-only', pr.base, pr.branch)).split('\n'), expected);
    assert.equal(
      await git(bare, 'show', pr.branch + ':wiki/members/demo/index.md'),
      '# Demo\n\n负责界面和交互。',
    );
    assert.match(await git(bare, 'show', pr.branch + ':wiki/members/index.md'), /demo\/index.md/);
    assert.equal(await git(bare, 'rev-parse', 'main'), second.commit);
    assert.equal((await call(a, 'member', 'share-profile')).url, pr.url);
    await git(maint, 'fetch', 'origin', pr.branch);
    await git(
      maint,
      '-c',
      'user.name=Editor',
      '-c',
      'user.email=editor@example.invalid',
      'merge',
      '--no-edit',
      'FETCH_HEAD',
    );
    await writeFile(path.join(maint, 'wiki/members/demo/environment.md'), '中文环境说明');
    await writeFile(
      path.join(maint, 'templates/member/index.md'),
      '# {{login}}\n\n## Team-specific template\n',
    );
    await git(maint, 'add', 'wiki/members/demo/environment.md', 'templates/member/index.md');
    await git(
      maint,
      '-c',
      'user.name=Editor',
      '-c',
      'user.email=editor@example.invalid',
      'commit',
      '-qm',
      'Local test of member profiles',
    );
    await git(maint, 'push', '-q', 'origin', 'main');
    const fresh = path.join(work, 'member-fresh');
    await git(work, 'init', '-q', fresh);
    const joined = await call(fresh, 'project', 'join', repo);
    assert.equal(
      await readFile(path.join(joined.memberDir, 'index.md'), 'utf8'),
      await readFile(homepage, 'utf8'),
    );
    assert.equal(await readFile(path.join(joined.memberDir, 'environment.md'), 'utf8'), '中文环境说明');
    await assert.rejects(access(path.join(joined.memberDir, 'inbox/draft.md')), { code: 'ENOENT' });
    await writeFile(homepage, '# Demo\n\n已更新分工。\n');
    const nextProfile = await call(a, 'member', 'share-profile');
    assert.equal(nextProfile.base, joined.snapshot.commit);
    assert.equal(
      await git(bare, 'diff', '--name-only', nextProfile.base, nextProfile.branch),
      'wiki/members/demo/index.md',
    );
    await writeFile(homepage, '# Demo\n\n负责界面和交互。\n');
    const account = JSON.parse(await readFile(env.GH_STATE, 'utf8'));
    account.login = 'Alice';
    await writeFile(env.GH_STATE, JSON.stringify(account));
    await assert.rejects(call(a, 'member', 'share-profile'), /账号/);
    const alice = await call(fresh, 'project', 'join', repo);
    assert.equal(alice.memberDir, path.join(fresh, '.superwiki/members/alice'));
    assert.match(
      await readFile(path.join(alice.memberDir, 'index.md'), 'utf8'),
      /^# alice\n\n## Team-specific template/,
    );
    await access(path.join(joined.memberDir, 'environment.md'));
    delete account.login;
    await writeFile(env.GH_STATE, JSON.stringify(account));
  });
  await t.test('缺少成员模板时提示维护者修复 Wiki', async () => {
    await git(maint, 'rm', '-rq', 'templates');
    await git(
      maint,
      '-c',
      'user.name=Editor',
      '-c',
      'user.email=editor@example.invalid',
      'commit',
      '-qm',
      'Remove member template',
    );
    await git(maint, 'push', '-q', 'origin', 'main');
    const account = JSON.parse(await readFile(env.GH_STATE, 'utf8'));
    await writeFile(env.GH_STATE, JSON.stringify({ ...account, login: 'new-member' }));
    try {
      await assert.rejects(call(a, 'project', 'join', repo), /templates\/member\/index\.md/);
      assert.match(await readFile(homepage, 'utf8'), /负责界面和交互/);
    } finally {
      await writeFile(env.GH_STATE, JSON.stringify(account));
    }
  });
  await t.test('Skill 推送后建 PR 失败，重试能区分当前分享和默认分支已删除的同名旧稿', async () => {
    const dir = 'wiki/members/demo/inbox/reused';
    await mkdir(path.join(maint, dir), { recursive: true });
    await writeFile(path.join(maint, dir, 'SKILL.md'), '# Old skill');
    const commit = (title) =>
      git(maint, '-c', 'user.name=Editor', '-c', 'user.email=editor@example.invalid', 'commit', '-qm', title);
    await git(maint, 'add', dir);
    await commit('Earlier inbox entry');
    await git(maint, 'rm', '-rq', dir);
    await commit('Retire earlier entry');
    await git(maint, 'push', '-q', 'origin', 'main');
    const skill = path.join(bJoin.memberDir, 'inbox/reused');
    await mkdir(skill);
    await writeFile(path.join(skill, 'SKILL.md'), '# Revised skill');
    const state = JSON.parse(await readFile(env.GH_STATE, 'utf8'));
    await writeFile(env.GH_STATE, JSON.stringify({ ...state, failNextCreate: true }));
    await call(b, 'draft', 'preview', skill);
    await assert.rejects(call(b, 'draft', 'publish', skill), /PR 暂时无法创建/);
    const branch = 'submissions/demo/reused';
    const head = await git(bare, 'rev-parse', branch);
    const recovered = await call(b, 'draft', 'publish', skill);
    assert.equal(recovered.branch, branch);
    assert.equal(await git(bare, 'rev-parse', branch), head);
    await git(maint, 'fetch', 'origin', branch);
    await git(maint, 'switch', '--detach', 'FETCH_HEAD');
    await git(maint, 'rm', '-rq', dir);
    await commit('Curate the entry');
    await git(maint, 'push', '-q', 'origin', 'HEAD:refs/pull/' + recovered.number + '/head');
    await git(maint, 'push', '-q', 'origin', '--delete', branch);
    await git(maint, 'switch', 'main');
    await rm(path.join(b, '.superwiki/state/submissions/inbox.demo.reused.json'));
    assert.equal((await call(b, 'draft', 'publish', skill)).number, recovered.number);
  });
  await writeFile(path.join(maint, 'superwiki.json'), JSON.stringify({ formatVersion: 2 }));
  await git(
    maint,
    '-c',
    'user.name=Editor',
    '-c',
    'user.email=editor@example.invalid',
    'commit',
    '-qam',
    '测试不兼容版本',
  );
  await git(maint, 'push', '-q', 'origin', 'main');
  await assert.rejects(call(b, 'wiki', 'sync'), /formatVersion/);
  assert.equal(
    JSON.parse(await readFile(path.join(b, '.superwiki/state/current.json'), 'utf8')).commit,
    second.commit,
  );
  await rename(bare, bare + '.offline');
  const fresh = path.join(work, 'new-member');
  await git(work, 'init', '--quiet', fresh);
  await assert.rejects(call(fresh, 'project', 'join', repo));
  await assert.rejects(readFile(path.join(fresh, '.superwiki/config.json')), { code: 'ENOENT' });
});
