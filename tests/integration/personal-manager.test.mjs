import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  collectSession,
  listDrafts,
  readDraft,
  previewForPublish,
  publish,
} from '../../packages/collector/dist/index.js';
import { sync, git } from '../../packages/core/dist/index.js';
import { collectorService, rollout, message } from './fixtures/collector-service.mjs';

const exec = promisify(execFile);
const finish = (edits = [], conflicts = [], reason = '核对材料后给出具体改动') => ({
  phase: 'finish',
  reason,
  queries: [],
  edits,
  conflicts,
});
const proof = (ref, quote) => ({ ref, quote });
const op = (action, target, title, markdown, evidence) => ({
  action,
  target,
  title,
  markdown,
  evidence,
  reason: '依据材料在相应的使用条件下修改',
});
test('Manager 在本人目录内调查、合并和拆分，多文改动与待决问题可独立分享', async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), 'personal-manager-'));
  t.after(() => rm(project, { recursive: true, force: true, maxRetries: 5 }));
  await exec('git', ['init', '-q'], { cwd: project });
  const state = path.join(project, '.superwiki'),
    inbox = path.join(state, 'members', 'anna', 'inbox'),
    other = path.join(state, 'members', 'bob', 'inbox');
  await mkdir(inbox, { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(
    path.join(state, 'config.json'),
    JSON.stringify({ formatVersion: 1, repo: 'example/wiki', memberLogin: 'anna' }),
  );
  await writeFile(path.join(other, 'private.md'), 'other-member-private');
  const setup = '# 安装前检查\n环境 A 的 UID 实测为 1001。';
  const diagnose = '# 权限排障\n首次报错 Permission denied。';
  await writeFile(path.join(inbox, 'setup.md'), setup);
  await writeFile(path.join(inbox, 'diagnose.md'), diagnose);
  const model = await collectorService(t);
  Object.assign(process.env, model.env);
  const summary =
    '# 挂载配置\n环境 B 的 UID 为 2002。只读挂载与调整文件属主都是有效的备选。此次临时要求打印调试信息。';
  model.responses.push({ rollout_summary: summary, rollout_slug: 'mount-check' });
  const file = await rollout(path.join(project, 'one.jsonl'), project, 'mount-one', [
    message('user', '本次输出调试信息'),
    message('assistant', '环境 B 的 UID 为 2002。'),
  ]);
  model.managerResponses.push(503);
  await assert.rejects(collectSession(project, file), /503/);
  const seen = model.requests.length;
  model.managerResponses.push(
    () => ({
      phase: 'inspect',
      reason: '',
      queries: [{ kind: 'session', ref: 'mount-one', query: '2002', offset: 0 }],
      edits: [],
      conflicts: [],
    }),
    (i) => {
      assert.ok(i.investigation[0].result.text.includes('2002'));
      return finish([], [], '');
    },
    (i) => {
      assert.match(i.correction, /合入或跳过的理由/);
      return finish([op('create', 'new-1', '核实 UID', summary, [proof('candidate', '原文里没有这个引文')])]);
    },
    (i) => {
      assert.match(i.correction, /candidate.*原文里没有这个引文/);
      assert.ok(i.remainingRequests < 10);
      assert.ok(!JSON.stringify(i).includes('other-member-private'));
      const docs = i.documents,
        old = docs.find((d) => d.text === setup),
        problem = docs.find((d) => d.text === diagnose),
        source = i.investigation[0].result;
      assert.match(source.text, /2002/);
      const evidence = [proof(source.ref, '2002'), proof('candidate', '环境 B 的 UID 为 2002。')];
      return finish(
        [
          op('update', old.ref, '挂载前检查', setup + '\n环境 B 的 UID 为 2002。', evidence),
          op(
            'update',
            problem.ref,
            '诊断步骤',
            diagnose + '\n检查宿主机文件属主，再核对容器 UID。',
            evidence,
          ),
        ],
        [
          {
            scope: 'team',
            question: '项目使用只读挂载还是调整属主？',
            observations: ['只读挂载', '调整文件属主'],
            options: ['只读挂载', '更改属主'],
            targets: [old.ref],
            evidence: [proof('candidate', '只读挂载'), proof('candidate', '调整文件属主')],
          },
        ],
      );
    },
  );
  const result = await collectSession(project, file);
  assert.equal(model.requests.length, seen);
  assert.equal(result.draftPath, null);
  assert.equal(result.conflicts.length, 1);
  const [group] = result.changeSets;
  assert.deepEqual(group.files.sort(), ['diagnose.md', 'setup.md']);
  const local = await readDraft(project, group.id);
  assert.match(local.body, /1001/);
  assert.match(local.body, /2002/);
  assert.match(local.body, /Permission denied/);
  assert.doesNotMatch(local.body, /长期|始终打印/);
  assert.equal((await listDrafts(project)).length, 2);
  assert.equal(await readFile(path.join(inbox, 'setup.md'), 'utf8'), setup);
  assert.equal((await collectSession(project, file)).status, 'unchanged');
  const second = await rollout(path.join(project, 'two.jsonl'), project, 'mount-two');
  model.responses.push({ rollout_summary: summary, rollout_slug: 'mount-check' });
  model.managerResponses.push((i) => finish([], [], '同一次测试的转述，已保留在 ' + i.documents[0].ref));
  const duplicate = await collectSession(project, second);
  assert.equal(duplicate.status, 'skipped');
  assert.match(duplicate.reason, /doc-/);
  assert.equal((await listDrafts(project)).length, 2);
  const third = await rollout(path.join(project, 'three.jsonl'), project, 'mount-three');
  model.responses.push({
    rollout_summary: '# 复查\n旧命令仅适用于版本 A，版本 B 的步骤可独立复用。',
    rollout_slug: 'mount-check',
  });
  model.managerResponses.push((i) => {
    const old = i.documents.find((d) => d.text.includes('1001')),
      bad = i.documents.find((d) => d.text.includes('Permission denied'));
    const e = [
      proof('candidate', '版本 B 的步骤可独立复用。'),
      proof(old.ref, '1001'),
      proof(bad.ref, 'Permission denied'),
    ];
    return finish([
      op('update', old.ref, '版本 A', old.text + '\n适用版本 A；版本 B 见 [新版](experience:new-1)。', e),
      op(
        'create',
        'new-1',
        '版本 B',
        '# 版本 B\n新步骤。原有排障曾出现 Permission denied，环境 A 曾观察到 UID 1001。',
        e,
      ),
      op('retract', bad.ref, '旧命令已撤回', '', e),
    ]);
  });
  const revised = await collectSession(project, third);
  assert.equal(revised.changeSets[0].files.length, 3);
  const combined = await readDraft(project, revised.changeSets[0].id);
  assert.match(combined.body, /已撤回/);
  assert.match(combined.body, /Permission denied/);
  assert.match(combined.body, /1001/);
  assert.doesNotMatch(combined.body, /\(experience:/);
  assert.equal((await readdir(other)).length, 1);
});

test('另一设备新增不同文件名的同义经验后，旧预览不能投稿；本地手改进入重新调查', async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'personal-race-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 6 }));
  const project = path.join(tmp, 'client'),
    remote = path.join(tmp, 'remote'),
    login = 'anna',
    repo = 'example/personal-wiki';
  const cmd = (cwd, ...args) => exec('git', args, { cwd });
  await mkdir(project);
  await mkdir(remote);
  await cmd(project, 'init', '-q');
  await cmd(remote, 'init', '-q', '-b', 'main');
  await cmd(remote, 'config', 'user.name', 'Member');
  await cmd(remote, 'config', 'user.email', 'member@example.com');
  await mkdir(path.join(remote, 'wiki', 'members', login, 'inbox'), { recursive: true });
  await writeFile(path.join(remote, 'superwiki.json'), '{"formatVersion":1}');
  await writeFile(path.join(remote, 'wiki/index.md'), '# Wiki\n');
  await cmd(remote, 'add', '.');
  await cmd(remote, 'commit', '-qm', 'init');
  const envfile = path.join(tmp, 'gitconfig');
  await cmd(
    project,
    'config',
    '--file',
    envfile,
    'url.' + remote + '.insteadOf',
    'https://github.com/' + repo + '.git',
  );
  const original = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = envfile;
  t.after(() => {
    if (original === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = original;
  });
  await mkdir(path.join(project, '.superwiki'));
  await writeFile(
    path.join(project, '.superwiki/config.json'),
    JSON.stringify({ formatVersion: 1, repo, memberLogin: login }),
  );
  await sync(project);
  const m = await collectorService(t);
  Object.assign(process.env, m.env);
  const f = await rollout(path.join(tmp, 'actual.jsonl'), project, 'cross-device');
  const r = await collectSession(project, f),
    v = await previewForPublish(project, r.draftPath);
  const baseline = await readFile(r.draftPath, 'utf8');
  await writeFile(r.draftPath, baseline + '\n成员附注：此处只在环境 A 实测。\n');
  const archived = 'same-method-under-another-name.md';
  await writeFile(
    path.join(remote, 'wiki/members', login, 'inbox', archived),
    '# 另一台设备的记录\n恢复前核对产物版本。\n',
  );
  await cmd(remote, 'add', '.');
  await cmd(remote, 'commit', '-qm', 'member on second device');
  m.managerResponses.push((i) => {
    assert.ok(i.documents.some((d) => d.text.includes('成员附注')));
    assert.ok(i.directory.some((d) => d.name === archived));
    return finish([], [], '同一次回放已收录在 ' + archived + '；没有第二次独立验证。');
  });
  await assert.rejects(publish(v), /跳过|变更/);
  assert.equal(m.requests.length, 1);
  assert.equal(m.managerRequests.length, 2);
  assert.match(await readFile(r.draftPath, 'utf8'), /成员附注/);
  const remaining = await listDrafts(project);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].memberEdit, true);
  assert.equal(await git(remote, ['branch', '--list', 'submissions/*']), '');
});
test('Curator 只归档分享者本人已核对的 Markdown 变更组，远端出现不同文件名也阻止旧版本自动归档', async (t) => {
  const { archivePath } = await import('../../packages/curator/dist/repository.js');
  const { commitGitTree, writeGitTree, conflictPath } = await import('../../packages/core/dist/index.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'personal-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6 }));
  await git(dir, ['init', '-q', '-b', 'main']);
  await mkdir(path.join(dir, 'wiki'), { recursive: true });
  await writeFile(path.join(dir, 'wiki/index.md'), '# Wiki');
  await git(dir, ['add', '.']);
  await git(dir, [
    '-c',
    'user.name=owner',
    '-c',
    'user.email=owner@example.com',
    'commit',
    '-qm',
    'template',
  ]);
  const base = await git(dir, ['rev-parse', 'HEAD']);
  const edit = (path, body) => ({ path, body, mode: '100644' }),
    own = 'wiki/members/anna/inbox/',
    id = 'pe-' + '1'.repeat(24);
  async function submission(changes, group = id) {
    const tree = await writeGitTree(dir, base, changes);
    const sha = await commitGitTree(dir, { tree, parent: base, title: 'submit', login: 'anna' });
    return { head: { sha, ref: 'submissions/anna/' + group + '-' + tree.slice(0, 12) } };
  }
  const normal = await submission([edit(own + 'first.md', '# First'), edit(own + 'second.md', '# Second')]);
  assert.equal(await archivePath(dir, normal, base), own + 'first.md');
  const intruder = await submission([
    edit(own + 'first.md', '# First'),
    edit('wiki/members/bob/inbox/note.md', '# Other'),
  ]);
  assert.equal(await archivePath(dir, intruder, base), undefined);
  const other = (await submission([edit(own + 'elsewhere.md', '# First')])).head.sha;
  assert.equal(await archivePath(dir, normal, other), undefined);
  const caseId = 'pc-' + '2'.repeat(24),
    route = conflictPath('anna', caseId);
  const body = JSON.stringify({
    id: caseId,
    login: 'anna',
    scope: 'team',
    question: '选哪个方案？',
    observations: ['A 实测', 'B 实测'],
    sources: ['原文 A', '原文 B'],
    options: ['A', 'B'],
    targets: [own + 'first.md'],
  });
  assert.equal(await archivePath(dir, await submission([edit(route, body)], caseId), base), route);
  assert.equal(
    await archivePath(
      dir,
      await submission([edit(route, body), edit(own + 'first.md', '# Mixed')], caseId),
      base,
    ),
    undefined,
  );
});

test('完整的新候选沿用 Extractor 原文，Manager 不能用同一次观察增加长期要求', async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), 'personal-scope-'));
  t.after(() => rm(project, { recursive: true, force: true, maxRetries: 5 }));
  await exec('git', ['init', '-q'], { cwd: project });
  await mkdir(path.join(project, '.superwiki'));
  await writeFile(
    path.join(project, '.superwiki/config.json'),
    JSON.stringify({ formatVersion: 1, repo: 'example/wiki', memberLogin: 'anna' }),
  );
  const m = await collectorService(t);
  Object.assign(process.env, m.env);
  const original = '# 用缺省输入核验默认行为\n\n本次补救时，主 Agent 和子 Agent 分别实测成功。';
  m.responses.push({ rollout_summary: original, rollout_slug: 'verify-default' });
  m.managerResponses.push(() =>
    finish([
      op('create', 'new-1', '验收默认行为', original + '\n以后每次必须分别测试主 Agent 和子 Agent。', [
        proof('candidate', '分别实测成功'),
      ]),
    ]),
  );
  const file = await rollout(path.join(project, 'scope.jsonl'), project, 'actual-scope'),
    result = await collectSession(project, file);
  const text = await readFile(result.draftPath, 'utf8');
  assert.match(text, /本次补救/);
  assert.doesNotMatch(text, /以后每次/);
  assert.equal(text, original + '\n\n来源：Codex 会话 `actual-scope`。\n');
});
