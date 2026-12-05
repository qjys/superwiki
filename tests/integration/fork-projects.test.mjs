import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectRecentSessions, collectSession } from '../../packages/collector/dist/index.js';
import {
  CodeRepositories,
  experienceRemotes,
  gitRemoteId,
  repositoryDirectories,
} from '../../packages/core/dist/index.js';
import { rememberProjectLocation } from '../../packages/core/dist/project-locations.js';
import { dream } from '../../packages/curator/dist/dreaming.js';
import { installGh } from './fixtures/install-gh.mjs';
import { collectorService, jsonl, message } from './fixtures/collector-service.mjs';

const exec = promisify(execFile);
const git = async (dir, ...args) =>
  (
    await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', ...args], {
      cwd: dir,
    })
  ).stdout.trim();
const rootRepo = { id: 100, full_name: 'Team/Main' };
const renamed = { id: 201, full_name: 'Dev/Renamed' };
const downstream = { id: 301, full_name: 'Product/Edition' };
const intermediate = { id: 302, full_name: 'Test/Intermediate' };
const leaf = { id: 303, full_name: 'Other/Leaf' };
const sha = 'a'.repeat(40);
async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'superwiki-fork-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await installGh(bin, new URL('./fixtures/fork-github.mjs', import.meta.url));
  const state = { login: 'anna', offline: false, repositories: {} };
  for (const [repo, parent] of [
    [rootRepo, null],
    [renamed, rootRepo],
    [downstream, rootRepo],
    [intermediate, downstream],
    [leaf, intermediate],
  ])
    state.repositories[repo.full_name.toLowerCase()] = {
      ...repo,
      fork: !!parent,
      parent,
      source: parent && rootRepo,
    };
  const model = await collectorService(t);
  const vars = {
    ...model.env,
    PATH: bin + path.delimiter + process.env.PATH,
    FORK_GITHUB_STATE: path.join(root, 'github.json'),
    SUPERWIKI_PROJECTS_HOME: path.join(root, 'registry'),
    SUPERWIKI_CODEX_TRACE_HOME: path.join(root, 'codex'),
  };
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const save = () => writeFile(vars.FORK_GITHUB_STATE, JSON.stringify(state));
  await save();
  return { root, model, state, save };
}
async function checkout(root, name, source, member, wiki = 'team/wiki') {
  const dir = path.join(root, name);
  await git(root, 'init', '-q', dir);
  await git(dir, 'remote', 'add', 'origin', 'git@github.com:' + source + '.git');
  if (member) {
    await mkdir(path.join(dir, '.superwiki'));
    await writeFile(
      path.join(dir, '.superwiki/config.json'),
      JSON.stringify({ formatVersion: 1, repo: wiki, memberLogin: member }),
    );
    await rememberProjectLocation(dir);
  }
  return dir;
}
async function session(dir, cwd, name, source) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name + '.jsonl');
  await writeFile(
    file,
    jsonl([
      {
        type: 'session_meta',
        payload: { id: name, cwd, git: { repository_url: 'https://github.com/' + source, commit_hash: sha } },
      },
      message('user', '请核对项目交付结果。'),
    ]),
  );
  return file;
}

test('成员 fork 无需 upstream；按同一项目匹配，保留来源，隔离成员、Wiki 和独立下游', async (t) => {
  const { root, state, save, model } = await setup(t);
  const main = await checkout(root, 'main', rootRepo.full_name, 'anna');
  const dev = await checkout(root, 'dev', renamed.full_name);
  const folder = path.join(process.env.SUPERWIKI_CODEX_TRACE_HOME, 'sessions');
  const first = await session(folder, dev, 'first', renamed.full_name);
  const result = await collectSession(first);
  const body = await readFile(result.draftPath, 'utf8');
  assert.equal(path.dirname(result.draftPath), path.join(main, '.superwiki/members/anna/inbox'));
  assert.match(body, /Dev\/Renamed|dev\/renamed/);
  assert.ok(body.includes('https://github.com/dev/renamed/commit/' + sha));
  assert.ok(body.includes('[Team/Main](https://github.com/Team/Main)（`github.com:100`）'));
  assert.equal(await git(dev, 'remote'), 'origin');
  state.offline = true;
  await save();
  assert.equal((await collectSession(first)).status, 'unchanged');
  assert.equal(model.requests.length, 1);
  state.offline = false;
  state.login = 'bob';
  await save();
  await assert.rejects(collectSession(first), /无法确认当前成员/);
  assert.deepEqual(await collectRecentSessions(main, '1970-01-01'), []);
  state.login = 'anna';
  await save();
  const bob = await checkout(root, 'bob', leaf.full_name, 'bob', 'other/wiki');
  const own = await session(folder, bob, 'bob-only', leaf.full_name);
  const bobResult = await collectSession(own);
  assert.equal(path.dirname(bobResult.draftPath), path.join(bob, '.superwiki/members/bob/inbox'));
  await assert.rejects(collectSession(first), /多个已接入/);
  assert.deepEqual(await collectRecentSessions(main, '1970-01-01'), []);
  const unrelated = 'different-project.md';
  await writeFile(
    path.join(path.dirname(result.draftPath), unrelated),
    '# 另一项目\n\n代码仓库：[other](https://github.com/Other/Unrelated)。\n',
  );
  const direct = await session(folder, main, 'anna-only', rootRepo.full_name);
  const scanned = await collectRecentSessions(main, '1970-01-01');
  assert.deepEqual(
    scanned.map((r) => r.threadId),
    ['anna-only'],
  );
  assert.equal((await collectSession(direct)).status, 'unchanged');
  const compared = JSON.parse(
    model.managerRequests
      .at(-1)
      .body.input.map((m) => m.content[0].text)
      .join(''),
  );
  assert.ok(compared.directory.some((row) => row.name === path.basename(result.draftPath)));
  assert.ok(!compared.directory.some((row) => row.name === unrelated));
  const mirror = path.join(bob, '.superwiki/wiki-git');
  await git(bob, 'init', '-q', mirror);
  await mkdir(path.join(mirror, 'wiki/repos'), { recursive: true });
  await writeFile(
    path.join(mirror, 'wiki/repos/index.md'),
    '<!-- superwiki-project: github.com:301 product-edition -->\n',
  );
  await git(mirror, 'add', '.');
  await git(mirror, 'commit', '-qm', 'Register independent project');
  await writeFile(
    path.join(bob, '.superwiki/state/current.json'),
    JSON.stringify({ repo: 'other/wiki', commit: await git(mirror, 'rev-parse', 'HEAD') }),
  );
  const separate = await session(folder, bob, 'edition', leaf.full_name);
  const edition = await collectSession(separate);
  assert.ok(
    (await readFile(edition.draftPath, 'utf8')).includes(
      '[Product/Edition](https://github.com/Product/Edition)（`github.com:301`）',
    ),
  );
  const managerInput = JSON.parse(
    model.managerRequests
      .at(-1)
      .body.input.map((m) => m.content[0].text)
      .join(''),
  );
  assert.equal(managerInput.candidate.codeProject.id, 301);
  // A session from the root cannot be attached to this checkout after the explicit split.
  await assert.rejects(
    collectSession(await session(folder, bob, 'wrong-downstream', rootRepo.full_name)),
    /不匹配/,
  );
  state.offline = true;
  await save();
  const cold = await checkout(root, 'unverified', 'New/Unrelated', 'anna');
  const unknown = await collectSession(await session(folder, cold, 'offline', 'New/Unrelated'));
  assert.match(await readFile(unknown.draftPath, 'utf8'), /所属代码项目待核实/);
  await assert.rejects(
    collectSession(await session(folder, path.join(root, 'gone'), 'unknown', 'Another/Main')),
    /未找到/,
  );
  assert.equal(gitRemoteId('ssh://git@ssh.github.com:443/Dev/Renamed.git'), 'github.com/dev/renamed');
  assert.deepEqual(
    experienceRemotes(
      [
        '~~~md',
        '代码仓库：[example](https://github.com/a/example)。',
        '~~~',
        '代码仓库：[real](https://github.com/Dev/Renamed)。',
      ].join('\n'),
    ),
    ['github.com/dev/renamed'],
  );
});

test('Curator 将不同成员和旧格式原件归入一个实际目录，拒绝另开同源目录', async (t) => {
  const { root } = await setup(t);
  const work = path.join(root, 'wiki'),
    bare = path.join(root, 'wiki.git'),
    run = path.join(root, 'curator');
  await git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  await git(root, 'init', '-q', '-b', 'main', work);
  const write = async (rel, text) => {
    const p = path.join(work, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, text);
  };
  await write('superwiki.json', '{"formatVersion":1}');
  await write('wiki/index.md', '# Wiki');
  await write('wiki/project/format.md', '# 本库格式');
  const page = 'wiki/repos/old-name/memory/check.md';
  const oldIndex =
    '# 已有目录\n\n| 仓库 | 知识入口 |\n| --- | --- |\n| [主仓](https://github.com/Team/Main) | [项目](old-name/memory/check.md) |\n';
  await write('wiki/repos/index.md', oldIndex);
  await write(page, '# 已观察的现象');
  const source = (author) => 'wiki/members/' + author + '/inbox/test.md';
  const original = (repo) => '# 项目经验\n\n代码仓库：[' + repo + '](https://github.com/' + repo + ')。\n';
  await write(source('anna'), original(renamed.full_name));
  await git(work, 'add', '.');
  await git(work, 'commit', '-qm', 'First member');
  await git(work, 'push', bare, 'main');
  const host = {
    meta: async () => ({ default_branch: 'main', clone_url: bare }),
    login: async () => 'anna',
    otherBounties: async () => [],
    createQuestion: async () => ({ number: 1 }),
  };
  const decide = (target, registered) => (ctx) => {
    const s = ctx.pending[0],
      ref = ctx.codeRepositories[s][0].project;
    assert.equal(ref.id, 100);
    assert.equal(ref.directory, registered);
    const body = (ctx.pages[target] ?? '# 已观察的现象') + '\n\n[原件](' + ctx.sourceURL + s + '#L1)';
    return {
      summary: '收录同一项目的观察',
      questions: [],
      bundles: [],
      outcomes: [{ source: s, status: 'stored', pages: [target], reason: '来源一致' }],
      edits: [{ path: target, body }],
    };
  };
  await assert.rejects(
    dream('team/wiki', run, host, true, decide('wiki/repos/renamed/memory/check.md', 'old-name')),
    /与来源的代码项目不符/,
  );
  // Even before assigning a numeric ID, two legacy entries for the same root
  // must be resolved in the Wiki instead of choosing one by filename.
  await write(
    'wiki/repos/index.md',
    oldIndex + '| [成员仓](https://github.com/Dev/Renamed) | [旧入口](second/memory/check.md) |\n',
  );
  await write('wiki/repos/second/memory/check.md', '# 另一个历史入口');
  await git(work, 'add', '.');
  await git(work, 'commit', '-qm', 'Document competing legacy entries');
  await git(work, 'push', bare, 'main');
  await assert.rejects(
    dream('team/wiki', run, host, true, (ctx) => {
      assert.deepEqual(ctx.codeRepositories[ctx.pending[0]][0].directoryChoices, ['old-name', 'second']);
      return decide(page, undefined)(ctx);
    }),
    /已有多个目录/,
  );
  await write('wiki/repos/index.md', oldIndex);
  await git(work, 'add', '.');
  await git(work, 'commit', '-qm', 'Clarify historical entry');
  await git(work, 'push', bare, 'main');
  const first = await dream('team/wiki', run, host, true, decide(page, 'old-name'));
  assert.match(await git(bare, 'show', first.commit + ':wiki/repos/index.md'), /github\.com:100 old-name/);
  await git(work, 'pull', '--ff-only', bare, 'main');
  await write(source('bob'), original(leaf.full_name));
  await git(work, 'add', '.');
  await git(work, 'commit', '-qm', 'Second member');
  await git(work, 'push', bare, 'main');
  const before = await git(bare, 'rev-parse', 'main');
  await assert.rejects(
    dream('team/wiki', run, host, true, decide('wiki/repos/leaf/memory/check.md', 'old-name')),
    /与来源的代码项目不符/,
  );
  assert.equal(await git(bare, 'rev-parse', 'main'), before);
  const done = await dream('team/wiki', run, host, true, decide(page, 'old-name'));
  const final = await git(bare, 'show', done.commit + ':' + page);
  assert.ok(final.includes(source('anna')) && final.includes(source('bob')));
  assert.equal(
    await git(bare, 'rev-parse', first.commit + ':' + source('anna')),
    await git(bare, 'rev-parse', done.commit + ':' + source('anna')),
  );
  assert.equal((await new CodeRepositories().lookup('github.com/other/leaf')).source.id, 100);
  // A maintainer's downstream registration reopens waiting evidence without
  // reclassifying either already accepted source or rewriting its old citations.
  await git(work, 'pull', '--ff-only', bare, 'main');
  await write(source('carol'), original(leaf.full_name));
  await git(work, 'add', '.');
  await git(work, 'commit', '-qm', 'New observation awaiting project scope');
  await git(work, 'push', bare, 'main');
  await dream('team/wiki', run, host, true, (ctx) => ({
    summary: '待确认项目范围',
    questions: [{ title: '下游是否独立维护', body: '请确认此观察的维护范围。', sources: ctx.pending }],
    bundles: [],
    edits: [],
    outcomes: [{ source: source('carol'), status: 'waiting', pages: [], reason: '待确认维护范围' }],
  }));
  await write(
    'wiki/repos/index.md',
    (await readFile(path.join(work, 'wiki/repos/index.md'), 'utf8')) +
      '\n<!-- superwiki-project: github.com:301 edition -->\n',
  );
  await git(work, 'add', '.');
  await git(work, 'commit', '-qm', 'Register independent downstream');
  await git(work, 'push', bare, 'main');
  let revisited = false;
  await dream('team/wiki', run, host, true, (ctx) => {
    assert.deepEqual(ctx.pending, [source('carol')]);
    assert.equal(ctx.codeRepositories[source('carol')][0].project.id, 301);
    revisited = true;
    return {
      summary: '经确认限于下游',
      questions: [],
      bundles: [],
      edits: [],
      outcomes: [{ source: source('carol'), status: 'skipped', pages: [], reason: '没有可收录的新信息' }],
    };
  });
  assert.equal(revisited, true);
  assert.throws(
    () =>
      repositoryDirectories(
        '<!-- superwiki-project: github.com:100 dir -->\n<!-- superwiki-project: github.com:101 Dir -->',
      ),
    /重复/,
  );
});
