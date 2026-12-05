import { isBuiltin } from 'node:module';
import path from 'node:path';
import core from '../packages/core/package.json' with { type: 'json' };
import collector from '../packages/collector/package.json' with { type: 'json' };
import curator from '../packages/curator/package.json' with { type: 'json' };

const root = path.resolve(import.meta.dirname, '..');
const publicPackages = [core, collector, curator];
const workspace = (file) => /^(?:apps|packages)\/[^/]+(?=\/|$)/.exec(file)?.[0];
const desktopProcess = (file) => /^apps\/desktop\/src\/(main|renderer|preload)\//.exec(file)?.[1];
const electron = (name) => /^(electron|electron-updater)(\/|$)/.test(name);
const modulePath = (file) => file.replace(/\.[cm]?[jt]sx?$/, '');

const browserExports = new Map(
  Object.entries(core.exports)
    .filter(([, entry]) => entry.browser)
    .map(([subpath, entry]) => [
      core.name + subpath.slice(1),
      modulePath(path.posix.join('packages/core', entry['superwiki-source'])),
    ]),
);
const browserModules = new Set(browserExports.values());

export const workspaceImports = {
  meta: {
    schema: [],
    messages: {
      relative: '跨工作区引用请使用共享包的公开导出入口。',
      direction: '共享包保持独立，应用入口不能被其他工作区导入，core 不能依赖 curator。',
      private: '该入口未列在共享包的 package.json exports 中。',
      browser: '此模块不能在渲染进程运行。请使用 window.superwiki 或浏览器可用的独立入口。',
      process: '主进程、preload 和渲染进程请通过桌面 API 通信，通用契约放在 shared.ts。',
      electron: '共享包不能依赖 Electron；桌面系统集成由 apps/desktop 负责。',
    },
  },
  create(context) {
    const file = path.relative(root, context.filename).split(path.sep).join('/');
    const owner = workspace(file);
    const browser =
      file.startsWith('apps/desktop/src/renderer/') ||
      file === 'apps/desktop/src/shared.ts' ||
      browserModules.has(modulePath(file));

    function check(node, source, typeOnly = false) {
      const name = source?.value;
      if (typeof name !== 'string') return;
      const report = (messageId) => context.report({ node, messageId });
      if (name.startsWith('.')) {
        const target = path.posix.join(path.posix.dirname(file), name);
        if (workspace(target) && workspace(target) !== owner) return report('relative');
        if (!typeOnly && desktopProcess(target) && desktopProcess(target) !== desktopProcess(file))
          return report('process');
        if (!typeOnly && browserModules.has(modulePath(file)) && !browserModules.has(modulePath(target)))
          return report('browser');
        return;
      }
      const pkg = publicPackages.find((p) => name === p.name || name.startsWith(p.name + '/'));
      if (
        (owner === 'packages/core' && (pkg === curator || pkg === collector)) ||
        (owner === 'packages/collector' && pkg === curator) ||
        /^(?:superwiki|@superwiki\/desktop)(?:\/|$)/.test(name)
      )
        return report('direction');
      if (pkg && !Object.hasOwn(pkg.exports, '.' + name.slice(pkg.name.length))) return report('private');
      if (owner.startsWith('packages/') && electron(name)) return report('electron');
      if (browser && !typeOnly && (isBuiltin(name) || electron(name) || (pkg && !browserExports.has(name))))
        report('browser');
    }

    return {
      'ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration'(node) {
        const typeOnly =
          node.importKind === 'type' ||
          node.exportKind === 'type' ||
          (node.specifiers?.length > 0 &&
            node.specifiers.every((s) => s.importKind === 'type' || s.exportKind === 'type'));
        check(node, node.source, typeOnly);
      },
      ImportExpression: (node) => check(node, node.source),
      TSImportType: (node) => check(node, node.source, true),
      TSExternalModuleReference: (node) => check(node, node.expression),
      "CallExpression[callee.name='require']": (node) => check(node, node.arguments[0]),
    };
  },
};
