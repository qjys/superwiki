import * as core from '@superwiki/core';
import * as workers from '@superwiki/curator';
import { defineCommand, type Context } from './command.js';

async function repo({ project, values }: Context) {
  return values.repo || (await core.binding(project)).repo;
}
function formatCurator(result: workers.CuratorStatus | { repo: string; requested: string }) {
  if ('requested' in result)
    return `已请求本机 Curator ${result.requested === 'stop' ? '停止' : result.requested === 'dreaming' ? '整理 Wiki' : '补扫'} · ${result.repo}`;
  return [
    `Curator · ${result.repo ?? ''}`,
    result.running ? `运行中 · PID ${result.pid}` : '本轮已结束或进程未启动',
    result.dreaming?.summary,
    result.lastError,
    result.logFile,
  ]
    .filter(Boolean)
    .join('\n');
}
export const curatorCommands = [
  defineCommand({
    name: 'curator conflicts',
    flags: ['repo'],
    description: '调查已归档的个人经验争议，按授权人的回复更新裁决 PR',
    run: async (ctx) => ({ conflicts: await workers.reviewExperienceConflicts(await repo(ctx)) }),
    format: (r) => r.conflicts.map((c) => c.status + '  ' + c.url).join('\n') || '没有已分享的争议。',
  }),
  defineCommand({
    name: 'curator dream',
    flags: ['repo'],
    description: '运行一次 Dreaming，整理默认分支的知识库并查看运行结果',
    async run(ctx) {
      const repository = await repo(ctx);
      const status = await workers.runCurator(repository, { once: true, kind: 'dreaming' });
      if (status.running) return { repo: repository, requested: 'dreaming' };
      if (status.lastError) throw Error(status.lastError);
      return status;
    },
    format: formatCurator,
  }),
  defineCommand({
    name: 'curator run',
    flags: ['repo', 'once'],
    description: '启动团队助手，或单次处理',
    async run(ctx) {
      const repository = await repo(ctx);
      if (!ctx.values.once) return workers.startCurator(repository);
      const status = await workers.runCurator(repository, { once: true });
      if (status.lastError) throw Error(status.lastError);
      return status;
    },
    format: formatCurator,
  }),
  defineCommand({
    name: 'curator status',
    flags: ['repo'],
    description: '查看团队助手运行状态',
    run: async (ctx) => workers.curatorStatus(await repo(ctx)),
    format: formatCurator,
  }),
  ...(['scan', 'stop'] as const).map((action) =>
    defineCommand({
      name: 'curator ' + action,
      flags: ['repo'],
      format: formatCurator,
      description: action === 'scan' ? '请求常驻进程补扫' : '请求常驻进程停止',
      async run(ctx: Context) {
        const repository = await repo(ctx);
        await workers.controlCurator(repository, action);
        return { repo: repository, requested: action };
      },
    }),
  ),
];
