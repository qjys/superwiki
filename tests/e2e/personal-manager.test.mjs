import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { desktopFixture, prepareWorkspace } from './desktop-fixture.mjs';
import { collectorService, rollout } from '../integration/fixtures/collector-service.mjs';

test('待分享展示一次调查所得的两份改稿，并允许在确认前返回', async (t) => {
  const f = await desktopFixture(t);
  await prepareWorkspace(f);
  const model = await collectorService(t);
  Object.assign(f.env, model.env);
  const cli = fileURLToPath(new URL('../../apps/cli/dist/cli.js', import.meta.url));
  const call = async (...args) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [cli, ...args, '--json'], { cwd: f.project, env: f.env }))
        .stdout,
    );
  await writeFile(
    join(f.project, '.superwiki/members/demo/inbox', 'install.md'),
    '# 安装说明\n首次安装前检查目录。',
  );
  await writeFile(
    join(f.project, '.superwiki/members/demo/inbox', 'recovery.md'),
    '# 恢复说明\n中断时核对版本。',
  );
  model.managerResponses.push((input) => ({
    phase: 'finish',
    reason: '分别补充安装与恢复时机',
    queries: [],
    conflicts: [],
    edits: input.documents.map((d) => ({
      target: d.ref,
      action: 'update',
      title: '核对检查点',
      markdown: d.text + '\n新验证：记录产物版本。',
      reason: '补上已验证的步骤',
      evidence: [{ ref: 'candidate', quote: '临时项目回放检查通过。' }],
    })),
  }));
  const file = await rollout(join(f.temp, 'desktop.jsonl'), f.project);
  const group = await call('collect', file);
  assert.equal(group.changeSets[0].files.length, 2);
  const { page } = await f.openProfile(f.data);
  await page.getByRole('button', { name: '待分享', exact: true }).click();
  await page.getByRole('button', { name: '预览分享', exact: true }).click();
  const text = await page.getByTestId('preview-body').innerText();
  for (const source of [
    'install.md',
    'recovery.md',
    '首次安装前检查目录',
    '中断时核对版本',
    '新验证：记录产物版本',
    '修改前',
    '修改后',
  ])
    assert.ok(text.includes(source), source);
  await page.getByRole('button', { name: '继续编辑' }).click();
  assert.equal((await call('draft', 'list')).drafts.length, 1);
  const id = group.changeSets[0].id;
  await call('draft', 'preview', id);
  const state = JSON.parse(await readFile(f.env.GH_STATE, 'utf8'));
  await writeFile(f.env.GH_STATE, JSON.stringify({ ...state, failNextCreate: true }));
  await assert.rejects(call('draft', 'publish', id), /PR 暂时无法创建/);
  const result = await call('draft', 'publish', id),
    again = await call('draft', 'publish', id);
  assert.deepEqual(again, result);
  assert.equal(Object.keys(JSON.parse(await readFile(f.env.GH_STATE, 'utf8')).pulls).length, 1);
  const paths = (
    await f.git('--git-dir', f.gitdir, 'diff-tree', '--no-commit-id', '--name-only', '-r', result.branch)
  ).stdout
    .trim()
    .split(/\r?\n/);
  assert.deepEqual(paths.sort(), [
    'wiki/members/demo/inbox/install.md',
    'wiki/members/demo/inbox/recovery.md',
  ]);
});
