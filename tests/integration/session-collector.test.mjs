import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { zstdCompressSync } from 'node:zlib';
import { readSessionEvidence } from '../../packages/collector/dist/render.js';
import { readSessionFile } from '../../packages/collector/dist/sessions.js';
import { installGh } from './fixtures/install-gh.mjs';
import {
  collectorService,
  command,
  exampleExperience,
  jsonl,
  message,
  output,
  rollout,
} from './fixtures/collector-service.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../apps/cli/dist/cli.js', import.meta.url));
test('指定会话只发一次筛选后的请求，并按有效输入版本安全保存草稿', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'superwiki-collector-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(root, 'project'),
    elsewhere = path.join(root, 'other');
  for (const cwd of [project, elsewhere]) {
    await mkdir(cwd);
    await exec('git', ['init', '-q'], { cwd });
  }
  const state = path.join(project, '.superwiki');
  await exec('git', ['remote', 'add', 'origin', 'git@github.com:example/source-code.git'], { cwd: project });
  await mkdir(state);
  await writeFile(
    path.join(state, 'config.json'),
    JSON.stringify({ formatVersion: 1, repo: 'example/test-wiki', memberLogin: 'member' }),
  );
  await mkdir(path.join(elsewhere, '.superwiki'));
  await writeFile(
    path.join(elsewhere, '.superwiki', 'config.json'),
    JSON.stringify({ formatVersion: 1, repo: 'example/other-wiki', memberLogin: 'other' }),
  );
  const model = await collectorService(t),
    env = {
      ...process.env,
      ...model.env,
      CODEX_HOME: path.join(root, 'codex-home'),
      SUPERWIKI_PROJECTS_HOME: path.join(root, 'locations'),
    };
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await installGh(bin, new URL('./fixtures/fork-github.mjs', import.meta.url));
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = bin + path.delimiter + process.env.PATH;
  env.FORK_GITHUB_STATE = path.join(root, 'github.json');
  await writeFile(
    env.FORK_GITHUB_STATE,
    JSON.stringify({
      login: 'member',
      repositories: { 'example/source-code': { id: 1, full_name: 'example/source-code', fork: false } },
    }),
  );
  const run = async (...args) =>
    JSON.parse((await exec(process.execPath, [cli, 'collect', ...args], { env, cwd: elsewhere })).stdout);
  const file = await rollout(path.join(root, 'test.jsonl'), project, 'real-thread', [
    message('user', '<environment_context>discard-environment</environment_context>'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'unique-correction' } },
    message('user', 'unique-correction'),
    message('assistant', '长输出'.repeat(2200)),
    command('private', 'cat .env'),
    output('private', 'unlabelled-fixture-secret'),
    command('safe', 'verify-checkpoint'),
    output('safe', 'checkpoint passed; token=fixture-sensitive-content'),
  ]);
  const runs = await Promise.all([run(path.relative(elsewhere, file)), run(file)]);
  const result = runs.find((r) => r.status === 'created');
  assert.equal(runs.filter((r) => r.status === 'unchanged').length, 1);
  assert.equal(result.sessionId, 'real-thread');
  assert.equal(model.requests.length, 1);
  const [{ method, path: route, body }] = model.requests;
  assert.equal(method, 'POST');
  assert.equal(route, '/v1/responses');
  assert.equal(
    createHash('sha256').update(body.instructions).digest('hex'),
    '25fd27496fb7f92d41ebc4c2be6291e54d19d9ce153019a888d95788021c5cc5',
  );
  assert.deepEqual(body.text.format.schema.required, ['rollout_summary', 'rollout_slug']);
  assert.equal(body.store, false);
  assert.deepEqual(body.tools, []);
  assert.ok(body.input.length > 1);
  const text = body.input.map((m) => m.content[0].text).join('');
  assert.equal(text.split('unique-correction').length, 2);
  assert.equal(
    text.match(/discard-environment|fixture-sensitive-content|unlabelled-fixture-secret|�/)?.[0],
    undefined,
  );
  assert.match(text, /checkpoint passed/);
  assert.equal(path.dirname(result.draftPath), path.join(state, 'members/member/inbox'));
  assert.match(await readFile(result.draftPath, 'utf8'), /real-thread/);
  assert.match(await readFile(result.draftPath, 'utf8'), /https:\/\/github\.com\/example\/source-code/);
  await appendFile(file, jsonl([{ type: 'event_msg', payload: { type: 'token_count' } }]));
  assert.equal((await run(file)).status, 'unchanged');
  assert.equal(model.requests.length, 1);
  assert.deepEqual(await readdir(path.join(elsewhere, '.superwiki')), ['config.json']);
  await assert.rejects(run(file, '--project', elsewhere), (err) => {
    assert.equal(err.stdout, '');
    assert.equal(JSON.parse(err.stderr).code, 'INVALID_ARGUMENT');
    return true;
  });
  const foreign = path.join(root, 'foreign.jsonl');
  await writeFile(
    foreign,
    jsonl([
      {
        type: 'session_meta',
        payload: {
          id: 'mismatch',
          cwd: project,
          git: { repository_url: 'https://github.com/example/foreign' },
        },
      },
    ]),
  );
  await assert.rejects(run(foreign), (err) => {
    assert.equal(err.stdout, '');
    assert.match(JSON.parse(err.stderr).error, /不匹配/);
    return true;
  });
  assert.equal(model.requests.length, 1);

  await appendFile(file, jsonl([output('retest', 'new evidence 2')]));
  model.responses.push(
    503,
    { rollout_summary: 'truncated' },
    { ...exampleExperience, rollout_summary: '# 复测\n\n第二次验证通过。' },
  );
  await assert.rejects(run(file), /503/);
  await assert.rejects(run(file), /格式/);
  assert.match(await readFile(result.draftPath, 'utf8'), /临时项目回放/);
  const update = await run(file);
  assert.equal(update.changeSets[0].files[0], path.basename(result.draftPath));
  assert.match(await readFile(update.draftPath, 'utf8'), /临时项目回放[\s\S]+第二次验证/);
  assert.ok(
    model.requests
      .at(-1)
      .body.input.map((x) => x.content[0].text)
      .join('')
      .includes('new evidence 2'),
  );
  await writeFile(update.draftPath, '# 成员手动编辑\n');
  await appendFile(file, jsonl([output('retest', 'new evidence 3')]));
  model.responses.push({ ...exampleExperience, rollout_summary: '# 第三次复测\n\n增补结论。' });
  const supplement = await run(file);
  assert.equal(supplement.changeSets.length, 1);
  assert.notEqual(supplement.draftPath, update.draftPath);
  assert.equal(await readFile(update.draftPath, 'utf8'), '# 成员手动编辑\n');
  assert.match(await readFile(supplement.draftPath, 'utf8'), /成员手动编辑/);

  const second = await rollout(path.join(root, 'empty.jsonl'), project, 'empty', []);
  const callsBeforeEmpty = model.requests.length;
  model.responses.push({ rollout_slug: '', rollout_summary: '' });
  assert.deepEqual(await run(second), {
    changeSets: [],
    conflicts: [],
    sessionId: 'empty',
    threadId: 'empty',
    status: 'empty',
    draftPath: null,
  });
  const before = model.requests.length;
  assert.equal(before, callsBeforeEmpty + 1);
  assert.equal((await run(second)).status, 'unchanged');
  assert.equal(model.requests.length, before);
  assert.ok(
    (await readdir(path.dirname(supplement.draftPath))).includes(path.basename(supplement.draftPath)),
  );

  const collectorDir = path.join(state, 'state', 'collector');
  const progressKey = createHash('sha256')
    .update(JSON.stringify(['example/test-wiki', 'member', 'real-thread']))
    .digest('hex');
  const progressPath = path.join(collectorDir, progressKey + '.json');
  const progress = JSON.parse(await readFile(progressPath, 'utf8'));
  const version = Object.keys(progress.completed).at(-1);
  const generated = await readFile(supplement.draftPath, 'utf8');
  // Stop after installing the supplement and before committing the progress record.
  progress.pending = {
    version,
    slug: exampleExperience.rollout_slug,
    target: progress.draft,
    markdown: generated.split('\n\n补充材料来源：')[0] + '\n',
  };
  delete progress.completed[version];
  delete progress.summaryHash;
  await writeFile(progressPath, JSON.stringify(progress));
  await writeFile(supplement.draftPath, '# 成员随后编辑了补充稿\n');
  assert.equal((await run(file)).draftPath, supplement.draftPath);
  assert.equal(model.requests.length, before);
  assert.equal(await readFile(supplement.draftPath, 'utf8'), '# 成员随后编辑了补充稿\n');
  assert.ok(
    (await readdir(path.dirname(supplement.draftPath))).includes(path.basename(supplement.draftPath)),
  );

  // After sharing, a new draft points to the archived file at a fixed revision.
  const commit = 'a'.repeat(40),
    archived = 'wiki/members/member/inbox/' + path.basename(supplement.draftPath);
  const archive = path.join(state, 'cache', commit, archived);
  await mkdir(path.dirname(archive), { recursive: true });
  await writeFile(archive, generated);
  await writeFile(
    path.join(state, 'state', 'current.json'),
    JSON.stringify({ repo: 'example/test-wiki', commit }),
  );
  await appendFile(file, jsonl([output('fourth', 'more evidence')]));
  model.responses.push({ ...exampleExperience, rollout_summary: '# 第四次复测\n\n已归档的结论得到补充。' });
  const next = await run(file);
  assert.equal(next.changeSets[0].files[0], path.basename(supplement.draftPath));
  await appendFile(file, jsonl([output('fifth', 'final evidence')]));
  model.responses.push({ ...exampleExperience, rollout_summary: '# 第五次复测\n\n补充最后一轮证据。' });
  const finalUpdate = await run(file);
  assert.equal(finalUpdate.changeSets[0].files[0], next.changeSets[0].files[0]);
  assert.match(await readFile(finalUpdate.draftPath, 'utf8'), /第四次复测[\s\S]+第五次复测/);
  assert.equal(next.changeSets[0].files[0], path.basename(supplement.draftPath));

  const header = {
    type: 'session_meta',
    payload: { id: 'continued', session_id: 'actual-session-id', cwd: project },
  };
  const earlier = [header, message('user', 'older proof'), message('assistant', '归档答复')].map(
    (row, ordinal) => ({ ...row, ordinal }),
  );
  const prefix = jsonl(earlier);
  await writeFile(
    path.join(root, 'archive.jsonl.zst'),
    zstdCompressSync(
      Buffer.from(prefix + jsonl([{ ...message('user', 'discarded after boundary'), ordinal: 3 }])),
    ),
  );
  const continuation = path.join(root, 'continuation.jsonl');
  await writeFile(
    continuation,
    jsonl([
      {
        ...header,
        ordinal: 3,
        payload: {
          ...header.payload,
          history_base: {
            thread_id: 'continued',
            end_ordinal_exclusive: 3,
            end_byte_offset: Buffer.byteLength(prefix),
          },
        },
      },
      { ...output('latest', 'new part'), ordinal: 4 },
    ]),
  );
  const continued = await run(continuation);
  assert.equal(continued.sessionId, 'actual-session-id');
  const bounded = model.requests
    .at(-1)
    .body.input.map((x) => x.content[0].text)
    .join('');
  assert.match(bounded, /older proof[\s\S]*new part/);
  assert.doesNotMatch(bounded, /discarded after boundary/);

  const fork = 'fork-thread';
  const segment = (ordinal, reference, prefixBytes, label) =>
    jsonl([
      {
        type: 'session_meta',
        ordinal,
        payload: {
          id: fork,
          session_id: fork,
          cwd: project,
          forked_from_id: 'other-thread',
          forked_from_ordinal_exclusive: 10,
          history_base: {
            thread_id: reference,
            end_ordinal_exclusive: ordinal,
            end_byte_offset: prefixBytes,
          },
        },
      },
      { ...message('user', label), ordinal: ordinal + 1 },
    ]);
  const forkPrefix = segment(10, 'other-thread', 4000, 'first own event'),
    resumedPrefix = segment(12, fork, Buffer.byteLength(forkPrefix), 'second own event'),
    thirdPath = path.join(root, 'third-segment.jsonl');
  await writeFile(path.join(root, 'rollout-test-' + fork + '.jsonl'), forkPrefix);
  await writeFile(
    path.join(root, 'rollout-test-' + fork + '_storage-two.jsonl.zst'),
    zstdCompressSync(Buffer.from(resumedPrefix)),
  );
  await writeFile(
    thirdPath,
    segment(14, 'storage-two', Buffer.byteLength(resumedPrefix), 'latest own event'),
  );
  await run(thirdPath);
  const forkInput = model.requests
    .at(-1)
    .body.input.map((x) => x.content[0].text)
    .join('');
  assert.match(forkInput, /first own event[\s\S]+second own event[\s\S]+latest own event/);
  const count = model.requests.length;
  await writeFile(thirdPath, segment(14, 'unknown-segment', Buffer.byteLength(resumedPrefix), 'unrelated'));
  await assert.rejects(run(thirdPath), /缺少 Codex 续写引用的历史分段/);
  assert.equal(model.requests.length, count);
});

test('会话查询返回的偏移能逐字回读同一页并继续分页', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'collector-evidence-offset-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pathOnDisk = await rollout(path.join(root, 'offset.jsonl'), root, 'offset-test', [
    message('user', 'previous '.repeat(100)),
    output('probe', 'marker near start ' + 'evidence '.repeat(1700)),
  ]);
  const file = await readSessionFile(pathOnDisk);
  const hit = await readSessionEvidence(file, 0, 'marker near start');
  assert.ok(hit.offset > 0 && hit.next > hit.offset);
  const page = await readSessionEvidence(file, hit.offset, '');
  assert.equal(hit.text, page.text);
  assert.equal(hit.next, page.next);
  assert.ok((await readSessionEvidence(file, hit.next, '')).text.includes('evidence'));
});
