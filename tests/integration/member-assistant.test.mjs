import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { appendFile, mkdtemp, mkdir, readFile, writeFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  collectorService,
  rollout,
  exampleExperience,
  jsonl,
  output,
} from './fixtures/collector-service.mjs';
import { installGh } from './fixtures/install-gh.mjs';
import {
  configAt,
  memberDefaults,
  optionsFor,
  scheduledSlot,
} from '../../packages/curator/dist/member-state.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../apps/cli/dist/cli.js', import.meta.url));
test('整理时间使用本地日历，周末也按每天指定时间触发', () => {
  const now = new Date(2026, 10, 28, 12);
  const previous = new Date(scheduledSlot(memberDefaults, 'review', now));
  const next = new Date(scheduledSlot(memberDefaults, 'review', now, true));
  assert.equal(previous.getDate(), 27);
  assert.equal(previous.getHours(), 18);
  assert.equal(next.getDate(), 28);
  assert.equal(scheduledSlot({ ...memberDefaults, reviewEnabled: false }, 'review', now), undefined);
  assert.throws(() => optionsFor(memberDefaults, { time: '24:10' }));
  assert.throws(() => optionsFor(memberDefaults, { bountyMode: 'webhook', secret: '' }));
});

test('个人助手读取旧版频率并保留关闭的任务', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'superwiki-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'config.json');
  const old = {
    enabled: false,
    reviewEnabled: true,
    bountyEnabled: true,
    frequency: 'weekdays',
    time: '17:45',
    bountyMode: 'poll',
    pollMinutes: 15,
    port: 8788,
  };
  await writeFile(config, JSON.stringify(old));
  assert.deepEqual(await configAt({ config }), {
    ...memberDefaults,
    ...old,
    autoShare: false,
    sensitiveCheck: true,
    frequency: 'daily',
    reviewMinutes: 30,
    bountyTime: '18:00',
  });
  const beforeSwitches = { ...old };
  delete beforeSwitches.reviewEnabled;
  delete beforeSwitches.bountyEnabled;
  await writeFile(config, JSON.stringify(beforeSwitches));
  const defaults = await configAt({ config });
  assert.equal(defaults.reviewEnabled, true);
  assert.equal(defaults.bountyEnabled, true);
  assert.equal(defaults.enabled, false);
  await writeFile(config, JSON.stringify({ ...beforeSwitches, frequency: 'manual', bountyMode: 'off' }));
  const migrated = await configAt({ config });
  assert.equal(migrated.reviewEnabled, false);
  assert.equal(migrated.bountyEnabled, false);
});

test('分钟间隔从开启时间起算，跳过休眠期间错过的重复触发', () => {
  const now = new Date(2026, 10, 28, 12, 13, 42);
  const interval = {
    ...memberDefaults,
    frequency: 'interval',
    enabledAt: now.toISOString(),
    reviewMinutes: 7,
  };
  const first = new Date(now.getTime() + 7 * 60_000);
  assert.equal(scheduledSlot(interval, 'review', now), undefined);
  assert.equal(scheduledSlot(interval, 'review', now, true), first.toISOString());
  assert.equal(scheduledSlot(interval, 'review', first), first.toISOString());
  assert.equal(
    scheduledSlot(interval, 'review', first, true),
    new Date(first.getTime() + 7 * 60_000).toISOString(),
  );
  assert.throws(() => optionsFor(memberDefaults, { reviewMinutes: 0 }));
  const afterSleep = new Date(now.getTime() + 30 * 60_000);
  assert.equal(
    scheduledSlot(interval, 'review', afterSleep),
    new Date(now.getTime() + 28 * 60_000).toISOString(),
  );
  const both = {
    ...interval,
    syncEnabled: true,
    syncFrequency: 'interval',
    syncMinutes: 3,
    syncEnabledAt: first.toISOString(),
  };
  assert.equal(scheduledSlot(both, 'sync', first), undefined);
  assert.equal(
    scheduledSlot(both, 'sync', first, true),
    new Date(first.getTime() + 3 * 60_000).toISOString(),
  );
  assert.equal(scheduledSlot(both, 'review', first), first.toISOString());
});

test('后台助手整理、分享预览、轮询和签名事件、版本检查及确认回复', { timeout: 100_000 }, async (t) => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'superwiki-assistant-')));
  const project = path.join(temp, 'project');
  const bin = path.join(temp, 'bin');
  const repo = 'example/team-wiki';
  const bare = path.join(temp, 'remote.git');
  const model = await collectorService(t);
  const env = {
    ...process.env,
    ...model.env,
    PATH: bin + path.delimiter + process.env.PATH,
    GH_STATE: path.join(temp, 'gh.json'),
    SUPERWIKI_MEMBER_HOME: path.join(temp, 'assistants'),
    CODEX_HOME: path.join(temp, 'codex-home'),
    SUPERWIKI_TEST_REPO: repo,
    GH_BARE: bare,
    GIT_CONFIG_GLOBAL: path.join(temp, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    CALLS: path.join(temp, 'calls'),
    SUPERWIKI_MEMBER_WEBHOOK_SECRET: 'local-test-secret',
  };
  const run = (cmd, args) => exec(cmd, args, { env, cwd: project });
  const call = async (...args) => JSON.parse((await run(process.execPath, [cli, ...args, '--json'])).stdout);
  const store = async () => JSON.parse(await readFile(env.GH_STATE, 'utf8'));
  const save = (data) => writeFile(env.GH_STATE, JSON.stringify(data));
  const status = () => call('assistant', 'status');
  const until = async (condition) => {
    const end = Date.now() + 12_000;
    let state;
    do {
      state = await status();
      if (condition(state)) return state;
      await wait(150);
    } while (Date.now() < end);
    assert.fail('助手状态 ' + JSON.stringify(state));
  };
  await Promise.all([mkdir(project), mkdir(bin)]);
  t.after(async () => {
    await call('assistant', 'disable').catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });
  await installGh(bin, new URL('./fixtures/member-gh.mjs', import.meta.url));
  const fake = `
    import { writeFileSync, readFileSync, appendFileSync } from 'node:fs';
    const args=process.argv.slice(2);
    if(args.includes('mcp')) { console.log('[{"name":"remote","enabled":true}]'); process.exit(0); }
    if(!args.includes('mcp_servers.remote.enabled=false') || args.includes('--ignore-user-config') ||
      args[args.indexOf('--sandbox')+1]!=='read-only' || args[args.indexOf('-C')+1]!==process.cwd()) process.exit(3);
    const prompt=readFileSync(0,'utf8');
    if(prompt.startsWith('审查以下')) {
      appendFileSync(process.env.CALLS,'check\\n');
      writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({safe:!prompt.includes('模拟敏感内容')}));
      process.exit(0);
    }
    if(!prompt.includes('原生记忆')) process.exit(4);
    const bounty=prompt.includes('根据以下团队提问');
    appendFileSync(process.env.CALLS,(bounty?'bounty':'review')+'\\n');
    writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({items:[
      {key:'checkpoint', body:bounty?'回放检查通过，请核对版本。':'# 恢复检查点\\n临时项目回放检查通过。'}
    ]}));`;
  if (process.platform === 'win32') {
    const dir = path.join(bin, 'node_modules/@openai/codex/bin');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(bin, 'codex.cmd'), '');
    await writeFile(path.join(dir, 'codex.js'), fake);
  } else await writeFile(path.join(bin, 'codex'), '#!/usr/bin/env node\n' + fake, { mode: 0o755 });
  await run('git', ['init', '-q', '-b', 'main']);
  await run('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  await run('git', [
    'config',
    '--file',
    env.GIT_CONFIG_GLOBAL,
    'url.' + bare + '.insteadOf',
    'https://github.com/' + repo + '.git',
  ]);
  const issue = {
    number: 7,
    url: 'https://github.com/' + repo + '/issues/7',
    title: '如何恢复？',
    body: '请验证重放。',
    updatedAt: new Date().toISOString(),
    labels: [{ name: 'bounty' }],
    assignees: [{ login: 'demo' }],
    comments: [],
    author: { login: 'alice' },
    state: 'OPEN',
  };
  await save({ issues: [issue], pulls: {}, labels: [] });
  await call('wiki', 'init', repo);
  await call('project', 'join', repo);
  assert.equal((await status()).config.enabled, false);
  await assert.rejects(
    call('assistant', 'configure', '--bounty-mode', 'daily', '--bounty-time', '24:10'),
    /HH:MM/,
  );
  const target = new Date(Date.now() + 3600_000);
  const clock = [target.getHours(), target.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  const daily = await call(
    'assistant',
    'enable',
    '--review-enabled',
    'off',
    '--bounty-mode',
    'daily',
    '--bounty-time',
    clock,
  );
  assert.equal(daily.config.bountyTime, clock);
  assert.ok(Date.parse(daily.progress.nextScan) > Date.now());
  await wait(1100);
  assert.equal((await status()).progress.lastScan, undefined);
  await call('assistant', 'disable');
  // Resume as if the machine was off during yesterday's scheduled check.
  const [assistantDir] = (await readdir(env.SUPERWIKI_MEMBER_HOME, { withFileTypes: true })).filter((entry) =>
    entry.isDirectory(),
  );
  const dailyFile = path.join(env.SUPERWIKI_MEMBER_HOME, assistantDir.name, 'config.json');
  const dailyConfig = JSON.parse(await readFile(dailyFile, 'utf8'));
  await writeFile(
    dailyFile,
    JSON.stringify({
      ...dailyConfig,
      enabled: true,
      bountyEnabledAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
    }),
  );
  await call('assistant', 'enable');
  const caughtUp = await until((s) => s.progress.lastScan && s.replies.length === 1);
  await wait(1100);
  assert.equal((await status()).progress.lastScan, caughtUp.progress.lastScan);
  await call('assistant', 'configure', '--bounty-mode', 'poll', '--poll-minutes', '60');
  const polled = await until((s) => s.replies.length === 1);
  assert.deepEqual(polled.workers, { review: false, sync: false, scan: true });
  const first = polled.replies[0];
  assert.equal(polled.progress.scanManualAt, undefined);
  assert.equal((await store()).issues[0].comments.length, 0);
  const memory = path.join(env.CODEX_HOME, 'memories_v2');
  const rollouts = path.join(memory, 'rollout_summaries');
  await mkdir(rollouts, { recursive: true });
  const overview = '# 全局记忆\n包含其他项目的个人偏好\n';
  await writeFile(path.join(memory, 'memory_summary.md'), overview);
  const summary = (cwd, body) =>
    'thread_id: example-thread\nupdated_at: 2026-12-01T00:00:00Z\nrollout_path: /private/session.jsonl\ncwd: ' +
    cwd +
    '\n\n' +
    body;
  await writeFile(path.join(rollouts, 'task.md'), summary(project, '# 恢复检查点'));
  await writeFile(path.join(rollouts, 'other.md'), summary(temp, '# 其他项目'));
  await call('assistant', 'sync-memory');
  await until((s) => s.progress.lastSync && !s.taskBusy.sync);
  const [memoryPR] = Object.values((await store()).pulls);
  const remoteFile = async (name) =>
    (
      await run('git', [
        '--git-dir',
        bare,
        'show',
        memoryPR.headRefName + ':wiki/members/demo/inbox/memory/' + name,
      ])
    ).stdout;
  assert.equal(await remoteFile('memory_summary.md'), overview);
  assert.match(await remoteFile('rollout_summaries/task.md'), /恢复检查点/);
  assert.doesNotMatch(await remoteFile('rollout_summaries/task.md'), /rollout_path:|cwd:/);
  await assert.rejects(remoteFile('rollout_summaries/other.md'));
  await writeFile(
    path.join(rollouts, 'renamed.md'),
    summary(project, '# 更新后的摘要').replace('12-01', '12-02'),
  );
  await rm(path.join(rollouts, 'task.md'));
  const stateDir = path.join(
    env.SUPERWIKI_MEMBER_HOME,
    (await readdir(env.SUPERWIKI_MEMBER_HOME, { withFileTypes: true })).find((entry) => entry.isDirectory())
      .name,
  );
  const workerToken = async (task) =>
    JSON.parse(await readFile(path.join(stateDir, 'worker-' + task, 'process.lock'), 'utf8')).token;
  await until((s) => !s.taskBusy.sync);
  await call('assistant', 'configure', '--sync-enabled', 'on', '--sync-frequency', 'daily');
  const originalSync = await workerToken('sync');
  await call('assistant', 'configure', '--bounty-enabled', 'off');
  assert.equal(await workerToken('sync'), originalSync);
  const lastSyncManual = (await status()).progress.syncManualAt;
  assert.ok(Date.parse(lastSyncManual));
  await call('assistant', 'scan');
  const scanned = await until((s) => s.progress.scanManualAt && !s.taskBusy.scan);
  assert.equal(scanned.progress.syncManualAt, lastSyncManual);
  assert.deepEqual(scanned.workers, { review: false, sync: true, scan: false });
  const listener = createServer();
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = listener.address().port;
  await assert.rejects(
    call(
      'assistant',
      'configure',
      '--bounty-enabled',
      'on',
      '--bounty-mode',
      'webhook',
      '--port',
      String(port),
    ),
    /EADDRINUSE/,
  );
  assert.equal(await workerToken('sync'), originalSync);
  assert.equal((await status()).config.bountyEnabled, false);
  await new Promise((ok) => listener.close(ok));
  await call(
    'assistant',
    'configure',
    '--bounty-enabled',
    'on',
    '--bounty-mode',
    'webhook',
    '--port',
    String(port),
  );
  assert.equal(await workerToken('sync'), originalSync);
  const webhookToken = await workerToken('scan');
  await call('assistant', 'configure', '--sync-enabled', 'off');
  assert.equal(await workerToken('scan'), webhookToken);
  assert.deepEqual((await status()).workers, { review: false, sync: false, scan: true });
  await call('assistant', 'sync-memory');
  await until((s) => s.progress.syncManualAt > lastSyncManual && !s.taskBusy.sync);
  assert.equal((await status()).config.syncEnabled, false);
  assert.match(await remoteFile('rollout_summaries/task.md'), /更新后的摘要/);
  assert.equal(Object.keys((await store()).pulls).length, 1);
  await rm(path.join(rollouts, 'renamed.md'));
  await run('git', ['--git-dir', bare, 'update-ref', 'refs/heads/main', memoryPR.headRefName]);
  const archived = await store();
  archived.pulls[memoryPR.headRefName].state = 'MERGED';
  await save(archived);
  const url = 'http://127.0.0.1:' + port + '/github';
  const delivery = (secret, name = repo) => {
    const body = JSON.stringify({ repository: { full_name: name }, issue: { number: 7 } });
    return fetch(url, {
      method: 'POST',
      body,
      headers: {
        'x-github-event': 'issue_comment',
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
      },
    });
  };
  assert.equal((await delivery('wrong')).status, 401);
  assert.equal((await delivery(env.SUPERWIKI_MEMBER_WEBHOOK_SECRET, 'other/wiki')).status, 404);
  const state = await store();
  state.issues[0].comments.push({ author: { login: 'alice' }, body: '补充：请验证当前版本' });
  await save(state);
  const bodyFile = path.join(temp, 'reply.md');
  await writeFile(bodyFile, '成员核实后编辑的回复。');
  const reply = (version) =>
    call('assistant', 'reply', '--issue', '7', '--revision', version, '--body-file', bodyFile);
  await assert.rejects(reply(first.version), /讨论已变化|重新预览/);
  assert.equal((await delivery(env.SUPERWIKI_MEMBER_WEBHOOK_SECRET)).status, 202);
  const second = (await until((s) => s.replies[0]?.version !== first.version && s.replies.length)).replies[0];
  assert.equal((await delivery(env.SUPERWIKI_MEMBER_WEBHOOK_SECRET)).status, 202);
  const beforeReply = await store();
  await save({ ...beforeReply, login: 'another-account' });
  await assert.rejects(reply(second.version), /账号/);
  assert.deepEqual((await store()).issues[0].comments, beforeReply.issues[0].comments);
  await save(beforeReply);
  await reply(second.version);
  assert.match((await store()).issues[0].comments.at(-1).body, /成员核实后编辑的回复/);
  assert.equal((await status()).replies.length, 0);
  await assert.rejects(reply(second.version), /重新预览/);
  await call('assistant', 'configure', '--sync-enabled', 'off', '--bounty-enabled', 'off');
  assert.equal((await status()).config.enabled, false);
  assert.deepEqual((await status()).workers, { review: false, sync: false, scan: false });
  await assert.rejects(call('assistant', 'enable'), /至少一项任务/);
  await assert.rejects(delivery(env.SUPERWIKI_MEMBER_WEBHOOK_SECRET));
  await call('assistant', 'disable');
  assert.equal((await status()).running, false);
  assert.equal((await store()).issues[0].comments.length, 2);
  assert.deepEqual((await readFile(env.CALLS, 'utf8')).trim().split(/\s+/).sort(), ['bounty', 'bounty']);
  const beforeOnce = await status();
  await call('assistant', 'sync-memory');
  const afterOnce = await until(
    (s) => !s.taskBusy.sync && s.progress.lastSync > beforeOnce.progress.lastSync,
  );
  assert.equal(afterOnce.config.enabled, false);
  assert.equal(afterOnce.running, false);
  assert.equal(afterOnce.progress.scanManualAt, beforeOnce.progress.scanManualAt);
  assert.equal(afterOnce.config.lastEnabledAt, beforeOnce.config.lastEnabledAt);
  assert.ok(afterOnce.progress.syncManualAt > beforeOnce.progress.syncManualAt);
  const stored = await store();
  await save({ ...stored, login: 'other-account' });
  await call('assistant', 'scan');
  const failedScan = await until((s) => !s.taskBusy.scan && /账号/.test(s.progress.errors.scan));
  assert.ok(failedScan.progress.scanManualAt > beforeOnce.progress.scanManualAt);
  assert.equal(failedScan.progress.lastScan, beforeOnce.progress.lastScan);
  assert.equal(failedScan.progress.syncManualAt, afterOnce.progress.syncManualAt);
  assert.equal(failedScan.config.enabled, false);
  await save(stored);
  assert.equal((await status()).progress.lastReview, undefined);
  const session = await rollout(path.join(env.CODEX_HOME, 'sessions', 'session.jsonl'), project);
  await call('assistant', 'review');
  const dreamed = await until((s) => !s.taskBusy.review && s.progress.lastReview);
  assert.equal(dreamed.progress.lastSync, afterOnce.progress.lastSync);
  assert.match(dreamed.progress.result, /1 份经验草稿/);
  assert.equal(Object.keys((await store()).pulls).length, 1);
  // Restore a previously enabled daily schedule after a simulated offline period.
  const configFile = path.join(stateDir, 'config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  await writeFile(
    configFile,
    JSON.stringify({
      ...config,
      enabled: true,
      reviewEnabled: true,
      bountyEnabled: false,
      frequency: 'daily',
      time: '00:00',
      enabledAt: '2025-01-01T00:00:00Z',
    }),
  );
  const workerProgress = path.join(stateDir, 'worker-review', 'progress.json');
  const progress = JSON.parse(await readFile(workerProgress, 'utf8'));
  // Only the session changes between the manual file command and the scheduled run.
  assert.equal((await call('collect', session)).status, 'unchanged');
  await appendFile(session, jsonl([output('late-test', '补测检查点成功')]));
  model.responses.push({ ...exampleExperience, rollout_summary: '# 恢复前先核对检查点\n\n补测检查点成功。' });
  await writeFile(workerProgress, JSON.stringify({ ...progress, lastRun: '2025-01-02T00:00:00Z' }));
  await call('assistant', 'enable');
  await until((s) => s.progress.lastReview > '2025-01-03');
  assert.match((await status()).progress.result, /1 份经验草稿/);
  assert.equal(model.requests.length, 2);
  const collected = await call('collect', session);
  assert.equal(collected.status, 'unchanged');
  assert.equal(model.requests.length, 2);
  assert.match(await readFile(collected.draftPath, 'utf8'), /补测检查点成功/);
  assert.equal(collected.changeSets[0].files[0], path.basename(collected.draftPath));
  assert.equal((await readdir(path.dirname(collected.draftPath))).filter((f) => f.endsWith('.md')).length, 1);
  await call('assistant', 'disable');

  const draftDir = path.join(project, '.superwiki/drafts');
  await mkdir(draftDir, { recursive: true });
  await writeFile(path.join(draftDir, 'allowed.md'), '# 经验证的流程');
  await writeFile(path.join(draftDir, 'held.md'), '# 模拟敏感内容');
  await call('assistant', 'configure', '--auto-share', 'on');
  const beforeSync = await status();
  await call('assistant', 'sync-memory');
  await until((s) => !s.taskBusy.sync && s.progress.lastSync > beforeSync.progress.lastSync);
  assert.equal(Object.keys((await store()).pulls).length, 1);
  assert.equal((await call('draft', 'list')).drafts.length, 3);
  await call('assistant', 'review');
  await until((s) => !s.taskBusy.review && s.progress.result.includes('held 未通过'));
  assert.equal(Object.keys((await store()).pulls).length, 3, (await status()).progress.result);
  assert.equal((await call('draft', 'list')).drafts.length, 1);
  await call('assistant', 'configure', '--sensitive-check', 'off');
  await call('assistant', 'review');
  await until((s) => !s.taskBusy.review && s.progress.result.endsWith('已自动分享 1 份'));
  assert.equal(Object.keys((await store()).pulls).length, 4);
  assert.equal(
    (await readFile(env.CALLS, 'utf8'))
      .trim()
      .split(/\s+/)
      .filter((x) => x === 'check').length,
    3,
  );
});
