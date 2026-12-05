import { parseArgs } from 'node:util';
import { SuperWikiError } from '@superwiki/core';

export const options = {
  help: { type: 'boolean', hint: '显示帮助', short: 'h' },
  version: { type: 'boolean', hint: '显示版本', short: 'v' },
  project: { type: 'string', hint: '<目录>  选择本地代码检出' },
  json: { type: 'boolean', hint: '输出 JSON，错误写入 stderr' },
  issue: { type: 'string', hint: '<编号>' },
  revision: { type: 'string', hint: '<讨论版本>' },
  'body-file': { type: 'string', hint: '<回复正文文件>' },
  'read-only': { type: 'boolean', hint: '仅安装 Skill 并同步知识' },
  'update-cli': { type: 'boolean', hint: '将旧版接入说明迁移到正式发行版并移除团队安装包' },
  'auto-share': { type: 'string', hint: 'on|off' },
  'sensitive-check': { type: 'string', hint: 'on|off' },
  'review-enabled': { type: 'string', hint: 'on|off' },
  frequency: { type: 'string', hint: 'daily|interval' },
  time: { type: 'string', hint: 'HH:MM' },
  'review-minutes': { type: 'string', hint: '<分钟>' },
  'sync-enabled': { type: 'string', hint: 'on|off' },
  'sync-frequency': { type: 'string', hint: 'daily|interval' },
  'sync-time': { type: 'string', hint: 'HH:MM' },
  'sync-minutes': { type: 'string', hint: '<分钟>' },
  'bounty-enabled': { type: 'string', hint: 'on|off' },
  'bounty-mode': {
    type: 'string',
    hint: 'daily|poll|webhook（Webhook 密钥从 SUPERWIKI_MEMBER_WEBHOOK_SECRET 读取）',
  },
  'bounty-time': { type: 'string', hint: '<本机时间 HH:MM>' },
  'poll-minutes': { type: 'string', hint: '<分钟>' },
  port: { type: 'string', hint: '<监听端口>' },
  repo: { type: 'string', hint: '<owner/repo>  默认使用项目绑定' },
  once: { type: 'boolean', hint: '仅执行一轮' },
} as const;

export function parse(args: string[]) {
  try {
    return parseArgs({ args, options, allowPositionals: true });
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw new SuperWikiError('INVALID_ARGUMENT', cause.message, { cause });
  }
}
export function usesJsonOutput(args: string[]) {
  // Identify the command even when strict parsing will report an argument error.
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: false });
  return values.json === true || positionals[0] === 'collect';
}
type Values = ReturnType<typeof parse>['values'];
type Flag = keyof Values;
export type Context = { project: string; values: Values; argument: string };
interface CommandHelp {
  name: string;
  description: string;
  argument?: string;
  flags?: readonly Flag[];
  globalFlags?: readonly Flag[];
}

export interface Command extends CommandHelp {
  execute(context: Context): Promise<string>;
}

export function defineCommand<Result>({
  run,
  format,
  ...help
}: CommandHelp & {
  run(context: Context): Promise<Result>;
  format?(result: NoInfer<Result>): string;
}): Command {
  return {
    ...help,
    async execute(context) {
      const result = await run(context);
      if (context.values.json) return JSON.stringify(result);
      if (format) return format(result);
      return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    },
  };
}
