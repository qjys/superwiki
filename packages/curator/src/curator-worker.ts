import { join } from 'node:path';
import { reviewExperienceConflicts } from './experience-conflicts.js';
import { listenForCommands } from './curator-mailbox.js';
import { repoSlug } from '@superwiki/core';
import { dailySlot, kinds, taskSelection, readConfig, scheduleFor, validateWebhook } from './config.js';
import { controlCurator } from './curator-control.js';
import { curatorStatus, pollInterval, scheduleStatus } from './curator-status.js';
import { acquire } from './worker-process.js';
import { ensureState, readJson, storeJson, type Options, type Status, type Task } from './state.js';
import { makeHost } from './github.js';
import { generateReviewSkill, knownReviewTarget, reviewSkillStatus } from './review-skill.js';
import { dream } from './dreaming.js';
import { webhook } from './webhook.js';
import { createItemQueue } from './item-queue.js';

export async function runCurator(repoInput: string, opts: Options = {}): Promise<Status> {
  const repo = repoSlug(repoInput);
  const dir = await ensureState(repo, opts);
  const lease = await acquire(dir.lock, opts.once ? 'once' : 'resident');
  if (!lease) {
    if (opts.once) await controlCurator(repo, 'scan', opts);
    return curatorStatus(repo, opts);
  }
  const host = makeHost(repo);
  let wake: (() => void) | undefined,
    stopped = false,
    scanRequested = true;
  const items = createItemQueue(repo, dir, opts, host, () => wake?.());
  function stop() {
    stopped = true;
    wake?.();
  }
  const stopSignals = ['SIGTERM', 'SIGINT'] as const;
  for (const signal of stopSignals) process.on(signal, stop);
  let closeMailbox: (() => Promise<void>) | undefined;
  let mailboxError: Error | undefined;
  let server: ReturnType<typeof webhook> | undefined;
  try {
    const config = await readConfig(dir.config);
    const intervalFor = (kind: Task) => pollInterval(opts, scheduleFor(config, kind));
    const nextAt = (kind: Task) => {
      const schedule = scheduleFor(config, kind);
      if (schedule.mode === 'daily') return Date.parse(dailySlot(schedule.time, new Date(), true));
      if (schedule.mode === 'webhook') return Infinity;
      const interval = intervalFor(kind);
      if (!interval) throw Error('轮询间隔至少为 100 毫秒');
      return Date.now() + interval;
    };
    const next = {
      submission: nextAt('submission'),
      bounty: nextAt('bounty'),
      dreaming: nextAt('dreaming'),
      reviewSkill: nextAt('reviewSkill'),
    };
    const manual = new Set<Task>();
    let reviewEvent = false;
    const status = await curatorStatus(repo, opts);
    let previous = { submission: false, bounty: false, reviewSkill: false, dreaming: false };
    const history = (status.history ??= {});
    if (opts.once) {
      status.lastManualAt = new Date().toISOString();
      for (const kind of kinds) if (opts.kind ? opts.kind === kind : status.tasks[kind]) manual.add(kind);
    }
    if (!opts.once) {
      if (!Object.values(status.tasks).some(Boolean)) throw Error('请先选择至少一项团队任务');
      status.lastEnabledAt = lease.startedAt;
      closeMailbox = await listenForCommands(
        dir.root,
        lease.token,
        (command) => {
          if (command === 'stop') return stop();
          if (command === 'refresh') scanRequested = true;
          else {
            status.lastManualAt = new Date().toISOString();
            if (command === 'scan') {
              for (const kind of kinds) if (status.tasks[kind]) manual.add(kind);
            } else manual.add(command);
          }
          wake?.();
        },
        (error) => {
          mailboxError = error;
          stop();
        },
      );
      if (kinds.some((kind) => scheduleFor(config, kind).mode === 'webhook')) {
        validateWebhook(config);
        let pending = Promise.resolve();
        server = webhook(
          repo,
          config.secret,
          (kind, n) => {
            if (scheduleFor(config, kind).mode === 'webhook') items.enqueue(kind, n);
          },
          (delivery) => {
            const saved = pending.then(() =>
              storeJson(dir.delivery, { startedAt: lease.startedAt, delivery }),
            );
            pending = saved.catch(() => {});
            return saved;
          },
          scheduleFor(config, 'reviewSkill').mode === 'webhook'
            ? {
                target: () => knownReviewTarget(repo),
                trigger: () => {
                  reviewEvent = true;
                  wake?.();
                },
              }
            : undefined,
        );
        await new Promise<void>((ok, fail) => {
          server!.once('error', fail);
          server!.listen(config.port, '127.0.0.1', ok);
        });
        status.listenPort = config.port;
      }
      Object.assign(status, scheduleStatus(status.tasks, config, status.intervals, true));
      delete status.lastError;
      await storeJson(dir.status, status);
    }
    do {
      const errors: string[] = [];
      scanRequested = false;
      const enabled = await taskSelection(dir.root);
      status.tasks = enabled;
      if (!opts.once) Object.assign(status, scheduleStatus(enabled, config, status.intervals, true));
      const requested = new Set(manual);
      manual.clear();
      const now = Date.now();
      const starting = (kind: Task) => enabled[kind] && !previous[kind];
      for (const kind of kinds) if (starting(kind)) next[kind] = nextAt(kind);
      const tasks = kinds.filter(
        (kind) =>
          requested.has(kind) ||
          (enabled[kind] &&
            !opts.once &&
            ((kind === 'reviewSkill' && reviewEvent) ||
              (starting(kind) &&
                (scheduleFor(config, kind).mode === 'poll' ||
                  (kind !== 'reviewSkill' && scheduleFor(config, kind).mode === 'webhook'))) ||
              now >= next[kind])),
      );
      reviewEvent = false;
      if (!Object.values(enabled).some(Boolean) && !requested.size) break;
      for (const kind of tasks) {
        const row = (history[kind] ??= {});
        row.lastRun = new Date().toISOString();
        if (requested.has(kind)) row.lastManual = status.lastManualAt;
        try {
          if (kind === 'dreaming') {
            status.dreaming = await dream(repo, dir.root, host, requested.has(kind));
          } else if (kind === 'reviewSkill') {
            const review = await reviewSkillStatus({ repo });
            if (review.job?.phase === 'running' || review.job?.phase === 'publishing') {
              if (scheduleFor(config, kind).mode === 'webhook') {
                next[kind] = Date.now() + 60000;
                continue;
              }
            } else {
              await generateReviewSkill({ repo }, opts.stateDir);
            }
          } else {
            await items.scan(kind, requested.has(kind), starting(kind));
          }
          row.lastScan = status.lastPollAt = new Date().toISOString();
        } catch (error) {
          errors.push((error as Error).message);
        }
        if (!requested.has(kind) || next[kind] <= now) next[kind] = nextAt(kind);
      }
      for (const kind of kinds) {
        const row = (history[kind] ??= {});
        row.nextScan =
          enabled[kind] && Number.isFinite(next[kind]) && !opts.once
            ? new Date(next[kind]).toISOString()
            : undefined;
      }
      previous = enabled;
      const hadItems = items.pending;
      errors.push(...(await items.drain(status, () => stopped)));
      if (
        (tasks.includes('submission') || hadItems) &&
        (await readJson<{ open?: boolean }>(join(dir.root, 'experience-conflicts.json')))?.open
      ) {
        try {
          await reviewExperienceConflicts(repo, opts);
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
      if (errors.length) {
        status.lastError = [...new Set(errors)].join('\n').slice(0, 4000);
        if (!opts.once) console.error(new Date().toISOString(), status.lastError);
      } else delete status.lastError;
      await storeJson(dir.status, status);
      if (opts.once || stopped) break;
      // A webhook can arrive during the status write or while this process is idle.
      if (!items.pending && !manual.size && !reviewEvent && !scanRequested && !stopped)
        await new Promise<void>((resolve) => {
          const deadline = Math.min(...kinds.filter((kind) => enabled[kind]).map((kind) => next[kind]));
          const timer = Number.isFinite(deadline)
            ? setTimeout(resolve, Math.max(5, deadline - Date.now()))
            : undefined;
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      wake = undefined;
    } while (!stopped);
    if (mailboxError) throw mailboxError;
  } catch (error) {
    const status = await curatorStatus(repo, opts);
    status.lastError = (error as Error).message;
    await storeJson(dir.status, status);
    throw error;
  } finally {
    for (const signal of stopSignals) process.off(signal, stop);
    try {
      try {
        await closeMailbox?.();
      } finally {
        if (server?.listening) await new Promise<void>((done) => server!.close(() => done()));
      }
    } finally {
      await lease.release();
    }
  }
  return curatorStatus(repo, opts);
}
