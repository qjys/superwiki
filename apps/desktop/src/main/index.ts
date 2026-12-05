import { app, clipboard, dialog, Menu, shell } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as personal from '@superwiki/collector';
import * as core from '@superwiki/core';
import { askKnowledge, memberStatus, resumeMember } from '@superwiki/curator';
import { activityRefreshMs } from '../shared.js';
import { createActivityFeed } from './activity-feed.js';
import { appIcon } from './app-icon.js';
import { assistantRequests } from './assistant-requests.js';
import { assistantTray } from './assistant-tray.js';
import { DraftShares } from './draft-shares.js';
import { environmentDiagnostics, ensureToolPath } from './environment.js';
import { githubUrl } from './github-url.js';
import { registerDesktopRequests } from './ipc.js';
import { projectRequests, verifySelection } from './project-requests.js';
import { pageUrl } from './runtime.js';
import { desktopUpdates } from './updates.js';
import { createWorkbenchWindow } from './workbench-window.js';
import { createWorkspaceSession } from './workspace-session.js';

const storeFile = path.join(app.getPath('userData'), 'workspaces.json');
const session = createWorkspaceSession(storeFile, () => {
  feed.reset();
  shares.invalidatePreview();
});
const { current, checkSession, withSettings } = session;
const workbench = createWorkbenchWindow();
const tray = assistantTray(() => session.settings, workbench.open);
const refreshTray = () => tray.refresh().catch((error) => console.warn('菜单栏状态未更新', String(error)));
async function persist(next: typeof session.settings) {
  await session.persist(next);
  await refreshTray();
}
const feed = createActivityFeed(path.dirname(storeFile), session, (activity) => {
  const window = workbench.current();
  if (window && !window.webContents.isDestroyed())
    window.webContents.send('superwiki:personal-activity', session.id, activity);
});
const shares = new DraftShares(
  () => session.settings.active,
  () => {
    const window = workbench.current();
    if (window && !window.webContents.isDestroyed())
      window.webContents.send('superwiki:shares', session.id, shares.list());
  },
);

function register() {
  registerDesktopRequests(
    {
      window: workbench.current,
      pageUrl,
      session: () => session.id,
      checkSession,
      withSettings,
    },
    {
      ...workbench.requests,
      ...projectRequests(session, persist),
      ...assistantRequests(session, refreshTray),
      desktopUpdate: desktopUpdates.status,
      checkDesktopUpdate: desktopUpdates.check,
      downloadDesktopUpdate: desktopUpdates.download,
      revealDesktopUpdate: desktopUpdates.reveal,
      installDesktopUpdate: desktopUpdates.install,
      diagnostics: environmentDiagnostics,
      drafts: () => personal.listDrafts(current()),
      createExampleDraft: async () => {
        const draft = await personal.saveDraft(
          current(),
          'experience-' + randomUUID(),
          [
            '# 如何在［具体场景］下［达成目标］',
            '',
            '## 适用场景',
            '当［任务或环境］出现［可识别的现象］时，可以用这个方法。使用前先确认［必要条件］。',
            '',
            '## 关键步骤',
            '1. 检查［日志、配置或文件］。看到［判断依据］后，再继续。',
            '2. ［写下实际操作，保留复现所需的命令、路径或参数。］',
            '',
            '## 验证结果',
            '我用［测试命令或检查方法］验证，观察到［实际输出、指标变化或可见行为］。',
            '',
          ].join('\n'),
        );
        return draft.file;
      },
      draft: (file) => personal.readDraft(current(), file),
      save: async (file, body, previous) => {
        if (typeof previous !== 'string') throw Error('缺少草稿的原始版本，请重新载入草稿。');
        await personal.saveDraft(current(), file, body, previous);
      },
      preview: async (file) => {
        const started = session.id;
        const result = await personal.preview(current(), file);
        checkSession(started);
        return shares.remember(result);
      },
      startShare: (token) => shares.start(token),
      shares: () => shares.list(),
      dismissShare: (token) => shares.dismiss(token),
      openKnowledgeFolder: async () => {
        const { snapshot } = await core.getProject(current());
        if (!snapshot) throw Error('请先同步知识库。');
        const error = await shell.openPath(snapshot.root);
        if (error) throw Error('无法打开知识库目录：' + error);
      },
      sync: () => core.sync(current()),
      askKnowledge: (question, context) => askKnowledge(current(), question, context),
      knowledge: (query) => core.listKnowledge(current(), query),
      wikiEditor: () => core.wikiEditor(current()),
      wikiFile: (revision, path) => core.wikiFile(current(), revision, path),
      changeWikiFile: (revision, change) => core.changeWikiFile(current(), revision, change),
      wikiDiff: (revision) => core.wikiDiff(current(), revision),
      publishWikiEdit: (revision, title, target) => core.publishWikiEdit(current(), revision, title, target),
      activityCache: feed.readCache,
      refreshActivity: feed.refresh,
      getBounty: (number) => core.getBounty(current(), number),
      createBounty: (draft) => core.createBounty(current(), draft),
      copyDraftText: (body: string) => clipboard.writeText(body),
      open: (url) => shell.openExternal(githubUrl(url)),
    },
  );
}
if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
  process.once('SIGTERM', () => app.quit());
  if (process.platform === 'win32' && process.send) {
    process.on('message', (message) => {
      if (message === 'superwiki:restart') app.quit();
    });
    process.once('disconnect', () => app.quit());
  }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    void workbench.open();
  });
  app
    .whenReady()
    .then(async () => {
      if (process.platform === 'win32') Menu.setApplicationMenu(null);
      app.dock?.setBadge('');
      if (!app.isPackaged) app.dock?.setIcon(appIcon);
      try {
        await session.load();
        if (session.settings.active) {
          try {
            await verifySelection(session.settings.active);
          } catch {
            // A checkout can be moved or rebound while the app is closed. Keep its
            // entry available in the picker for retry or removal.
            await persist({ ...session.settings, active: null });
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          dialog.showErrorBox('无法读取工作台配置', storeFile + '\n' + String(err));
          app.quit();
          return;
        }
      }
      for (const team of session.settings.teams)
        for (const dir of team.dirs)
          void verifySelection({ repo: team.repo, dir })
            .then(async () => {
              if ((await core.findBinding(dir))?.memberLogin && (await memberStatus(dir)).config.enabled) {
                await ensureToolPath();
                await resumeMember(dir);
                await refreshTray();
              }
            })
            .catch((error) => console.warn('助手未恢复', String(error)));
      await refreshTray();
      setInterval(refreshTray, 15000).unref();
      register();
      desktopUpdates.start((update) => {
        const window = workbench.current();
        if (window && !window.isDestroyed()) window.webContents.send('superwiki:desktop-update', update);
      });
      await workbench.create();
      setInterval(() => {
        const dir = session.settings.active?.dir;
        const started = session.id;
        if (dir)
          void core
            .findBinding(dir)
            .then((p) => {
              if (p?.memberLogin && started === session.id) return feed.refresh('personal');
            })
            .catch(() => {});
      }, activityRefreshMs).unref();
      app.on('activate', () => void workbench.open());
    })
    .catch((error) => {
      dialog.showErrorBox('SuperWiki 启动失败', String(error));
      app.quit();
    });
  app.on('window-all-closed', () => {
    if (workbench.quitting || !tray.active()) app.quit();
  });
}
