import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

test('ESLint 在实际工作区配置中执行包依赖和 Electron 进程边界检查', async () => {
  const eslint = new ESLint();
  const core = 'packages/core/src/index.ts';
  const curator = 'packages/curator/src/index.ts';
  const renderer = 'apps/desktop/src/renderer/main.tsx';
  const cases = [
    [curator, "export * from '@superwiki/collector'", []],
    ['packages/collector/src/index.ts', "export * from '@superwiki/core'", []],
    ['packages/collector/src/index.ts', "export * from '@superwiki/curator'", ['direction']],
    [core, "export * from '@superwiki/collector'", ['direction']],
    [curator, "export * from '@superwiki/core'", []],
    [renderer, "export * from '@superwiki/core/onboarding'", []],
    [renderer, "export * from '@superwiki/core/wiki-links'", []],
    ['packages/core/src/wiki-links.ts', "export * from './local.js'", ['browser']],
    [renderer, "export type { Project } from '@superwiki/core'", []],
    [core, "export type { Status } from '@superwiki/curator'", ['direction']],
    [curator, "export * from '../../../apps/cli/src/main.js'", ['relative']],
    [curator, "export * from '@superwiki/core/src/local.js'", ['private']],
    [core, "export { app } from 'electron'", ['electron']],
    [renderer, "export const load = () => import('node:fs/promises')", ['browser']],
    [renderer, "export * from 'fs/promises'", ['browser']],
    [renderer, "export * from '@superwiki/core'", ['browser']],
    [renderer, "export * from '../main/ipc.js'", ['process']],
  ];
  for (const [filePath, code, expected] of cases) {
    const [result] = await eslint.lintText(code, { filePath });
    assert.deepEqual(
      result.messages.map((message) => message.messageId ?? message.message),
      expected,
      filePath + ' — ' + code,
    );
  }
});
