import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git, conflictPath } from '../../packages/core/dist/index.js';
import { reconcileConflicts } from '../../packages/curator/dist/experience-conflicts.js';
import { installGh } from './fixtures/install-gh.mjs';

test('裁决 PR 在授权人回复前保留草稿；暂缓、追问、第三种方案及重启均沿用同一 PR', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'curator-personal-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'source'),
    bin = path.join(root, 'bin'),
    bare = path.join(root, 'remote.git'),
    store = path.join(root, 'hosting.json');
  await Promise.all([mkdir(dir), mkdir(bin)]);
  await installGh(bin, new URL('./fixtures/conflicts-gh.mjs', import.meta.url));
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  process.env.GH_STATE = store;
  process.env.GH_BARE = bare;
  const state = async () => JSON.parse(await readFile(store, 'utf8')),
    write = (v) => writeFile(store, JSON.stringify(v));
  await write({ comments: [] });
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['init', '-q', '--bare', '-b', 'main', bare]);
  const id = 'pc-' + 'a'.repeat(24),
    target = 'wiki/members/anna/inbox/catalog.md',
    record = conflictPath('anna', id);
  for (const [file, body] of [
    ['wiki/index.md', '# Wiki'],
    [target, '# Catalogue\nObserved A and B.'],
    [
      record,
      JSON.stringify({
        id,
        login: 'anna',
        scope: 'team',
        question: 'Which default?',
        observations: ['A observed', 'B observed'],
        options: ['A', 'B'],
        sources: ['Recorded A', 'Recorded B'],
        targets: [target],
      }),
    ],
  ]) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), body);
  }
  await git(dir, ['add', '.']);
  await git(dir, ['-c', 'user.name=member', '-c', 'user.email=member@example.com', 'commit', '-qm', 'seed']);
  const head = await git(dir, ['rev-parse', 'HEAD']);
  await git(dir, ['push', bare, 'main']);
  const meta = { default_branch: 'main', clone_url: bare },
    calls = [];
  async function decide(ctx) {
    const last = ctx.humanOpinions.at(-1)?.text;
    calls.push(last);
    assert.ok(ctx.teamWiki.pages[target]);
    const status =
      last === 'wait'
        ? 'defer'
        : last === 'possibly A'
          ? 'clarify'
          : last === 'choose C'
            ? 'resolved'
            : 'ask';
    return {
      status,
      investigation:
        status === 'resolved'
          ? 'Policy C was selected. Both observations remain valid.'
          : 'Both observations remain valid.',
      question: status === 'clarify' ? 'Confirm the intended default.' : 'Which default?',
      edits:
        status === 'resolved'
          ? [
              {
                path: target,
                body: ctx.targets[target] + '\nPolicy C was selected. Neither A nor B is a new verification.',
              },
            ]
          : [],
    };
  }
  const run = async () => (await reconcileConflicts('example/wiki', dir, head, meta, decide))[0];
  async function reply(login, body) {
    const v = await state();
    v.comments.push({
      id: v.comments.length + 1,
      user: { login },
      body,
      updated_at: new Date().toISOString(),
    });
    await write(v);
  }
  const initial = await run();
  assert.equal(initial.status, 'ask');
  assert.equal((await state()).pr.isDraft, true);
  await reply('unprivileged', 'choose C');
  assert.equal((await run()).status, 'ask');
  assert.equal(calls.length, 1);
  await reply('maintainer', 'wait');
  assert.equal((await run()).status, 'defer');
  await run();
  assert.equal(calls.length, 2);
  await reply('maintainer', 'possibly A');
  assert.equal((await run()).status, 'clarify');
  const comments = (await state()).comments.length;
  await run();
  assert.equal((await state()).comments.length, comments);
  await reply('maintainer', 'choose C');
  const final = await run();
  assert.equal(final.status, 'resolved');
  assert.equal(final.url, initial.url);
  const pr = (await state()).pr;
  assert.equal(pr.isDraft, false);
  assert.equal(await git(dir, ['--git-dir', bare, 'rev-parse', 'main']), head);
  const revised = await git(dir, ['--git-dir', bare, 'show', pr.headRefName + ':' + target]);
  assert.match(revised, /Observed A and B/);
  assert.match(revised, /Policy C/);
  assert.match(revised, /#issuecomment-/);
  const decision = await git(dir, [
    '--git-dir',
    bare,
    'show',
    pr.headRefName + ':curator/decisions/anna/' + id + '.md',
  ]);
  assert.match(decision, /## 裁决与验证范围\n\nPolicy C was selected\. Both observations remain valid\./);
  await run();
  assert.equal(calls.length, 4);
});
