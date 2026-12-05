import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { findBinding, syncCodexMemory, locked, writeJson } from '@superwiki/core';
import { acquire, type WorkerLease } from './worker-process.js';
import { digest } from './runtime-files.js';
import { webhook } from './webhook.js';
import { collectRecentSessions } from '@superwiki/collector';
import { sharePending, scanBounties } from './member-tasks.js';
import { dailySlot } from './config.js';
import { launchMemberWorker } from './member-process.js';
import {
  memberPaths,
  configAt,
  scheduledSlot,
  scheduleFor,
  active,
  exists,
  workerPaths,
  taskProgress,
  tasks,
  type MemberTask as Task,
  type MemberPaths,
  type MemberConfig,
} from './member-state.js';

export async function runMember(project: string, task: Task, once = false) {
  const p = await memberPaths(project);
  const config = await configAt(p);
  if (!tasks.includes(task) || (!once && !active(config, task))) return;
  const lease = await acquire(workerPaths(p, task).lock, once ? 'once' : 'resident');
  if (!lease) return;
  try {
    await runOwnedMember(p, task, config, lease, once);
  } finally {
    await lease.release();
  }
  if (once)
    await locked(join(p.root, 'settings.lock'), async () => {
      if (active(await configAt(p), task)) await launchMemberWorker(p, task);
    });
}

async function runOwnedMember(
  p: MemberPaths,
  task: Task,
  config: MemberConfig,
  lease: WorkerLease,
  once: boolean,
) {
  const worker = workerPaths(p, task);
  async function verifyBinding() {
    const bound = await findBinding(p.project.projectDir);
    if (bound?.repo !== p.project.repo || bound.memberLogin !== config.login)
      throw Error('项目绑定已变化，请重新开启助手。');
  }
  const progress = await taskProgress(p, task);
  const controller = new AbortController();
  const stopWorker = () => controller.abort();
  const monitor = setInterval(() => {
    void exists(worker.stop)
      .then((found) => {
        if (found) stopWorker();
      })
      .catch(stopWorker);
  }, 250);
  process.once('SIGTERM', stopWorker);
  process.once('SIGINT', stopWorker);
  let bountyLease: WorkerLease | undefined;
  let server: ReturnType<typeof webhook> | undefined;
  const persist = () => writeJson(worker.progress, progress);
  let saved = '';
  let fullScan = config.bountyMode === 'poll' || config.bountyMode === 'webhook';
  let retryAt = 0;
  const pending = new Set<number>();
  try {
    if (!once && task === 'scan') {
      bountyLease = await acquire(p.bountyLock);
      if (!bountyLease)
        throw Error('本机已有另一个检出在自动跟进分派给你的团队提问。请先关闭另一检出的「自动跟进提问」。');
    }
    if (!once && task === 'scan' && config.bountyMode === 'webhook') {
      server = webhook(
        p.project.repo,
        config.secret!,
        (kind, number) => {
          if (kind === 'bounty') pending.add(number);
        },
        async (delivery) => {
          progress.lastDelivery = delivery.at;
        },
      );
      await new Promise<void>((ok, fail) => {
        server!.once('error', fail);
        server!.listen(config.port, '127.0.0.1', ok);
      });
    }
    await writeJson(worker.ready, lease.token);
    while (!controller.signal.aborted) {
      const now = new Date();
      const requestFile = worker.request;
      const manual = once || (await exists(requestFile));
      try {
        if (task !== 'scan') {
          const slot = scheduledSlot(config, task, now);
          progress.nextRun = once ? undefined : scheduledSlot(config, task, now, true);
          const since = scheduleFor(config, task).since;
          const due = slot && since && slot > (progress.lastRun ?? '') && slot >= since;
          if (manual || (due && now.getTime() >= retryAt)) {
            progress.activity = task === 'sync' ? '正在同步个人记忆' : '正在整理项目经验';
            await persist();
            await rm(requestFile, { force: true });
            await verifyBinding();
            if (task === 'sync') {
              progress.result = await syncCodexMemory(p.project.projectDir, controller.signal);
            } else {
              const since = progress.lastRun ?? new Date(now.getTime() - 7 * 86400_000).toISOString();
              const sessions = await collectRecentSessions(p.project.projectDir, since, controller.signal);
              const count = sessions.filter((s) => s.status === 'created' || s.status === 'updated').length;
              progress.result = count
                ? '已准备 ' + count + ' 份经验草稿'
                : sessions.some((s) => s.status === 'empty')
                  ? '没有新的可分享经验'
                  : '会话资料无变化，已跳过整理';
              const sharing = await sharePending(p, controller.signal);
              if (sharing) progress.result += ' · ' + sharing;
            }
            progress.lastRun = now.toISOString();
            progress.error = undefined;
          }
        } else {
          const polling =
            config.bountyMode === 'poll' &&
            now.getTime() - Date.parse(progress.lastScan ?? '1970-01-01') >= config.pollMinutes * 60000;
          const slot = config.bountyMode === 'daily' && dailySlot(config.bountyTime, now);
          const dailyDue =
            slot && slot >= (config.bountyEnabledAt ?? config.enabledAt) && slot > (progress.lastScan ?? '');
          if (manual || ((fullScan || dailyDue || polling || pending.size) && now.getTime() >= retryAt)) {
            const numbers = manual || fullScan || dailyDue || polling ? undefined : [...pending];
            pending.clear();
            progress.activity = '正在检查分派给我的团队提问';
            await persist();
            await rm(requestFile, { force: true });
            await verifyBinding();
            await scanBounties(p, numbers, controller.signal);
            progress.lastScan = now.toISOString();
            progress.error = undefined;
            fullScan = false;
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          progress.error = String(e);
          retryAt = Date.now() + (task === 'review' ? 5 : 1) * 60_000;
          if (task === 'scan' && config.bountyMode !== 'daily') fullScan = true;
        }
      }
      progress.activity = undefined;
      const data = digest(progress);
      if (data !== saved) {
        await persist();
        saved = data;
      }
      if (once) break;
      await wait(1000);
    }
  } catch (e) {
    progress.error = String(e);
    throw e;
  } finally {
    clearInterval(monitor);
    process.off('SIGTERM', stopWorker);
    process.off('SIGINT', stopWorker);
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    progress.activity = undefined;
    try {
      await persist();
    } finally {
      await bountyLease?.release();
    }
  }
}
