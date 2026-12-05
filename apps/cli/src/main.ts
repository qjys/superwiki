import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SuperWikiError } from '@superwiki/core';
import { options, parse, type Command } from './command.js';
import { commands } from './commands.js';

const globals = ['project', 'json', 'help', 'version'] as const;
function usage(list: Command[], json: boolean | undefined, detail?: Command) {
  const globalFlags = detail?.globalFlags ?? globals;
  if (json)
    return JSON.stringify({
      commands: list.map(({ name, description, argument, flags, globalFlags }) => ({
        name,
        description,
        argument,
        flags: flags ?? [],
        ...(globalFlags && { globalFlags }),
      })),
      globalFlags,
    });
  const lines = list.map(
    (c) => `  superwiki ${c.name}${c.argument ? ' ' + c.argument : ''}    ${c.description}`,
  );
  const flags = detail?.flags ?? [];
  return [
    'SuperWiki · 项目团队知识库',
    '',
    ...lines,
    '',
    ...[...flags, ...globalFlags].map((flag) => '  --' + flag + '  ' + options[flag].hint),
    detail ? '' : '\n使用 superwiki <命令组> <动作> --help 查看参数。',
  ]
    .join('\n')
    .trimEnd();
}

export async function main(args: string[], jsonOutput: boolean) {
  const { values, positionals } = parse(args);
  if (values.version) {
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(values.json ? JSON.stringify({ version }) : version);
    return;
  }
  const words = [...positionals];
  const help = values.help || words[0] === 'help';
  if (words[0] === 'help') words.shift();
  const first = words.shift();
  if (!first) {
    console.log(usage(commands, values.json));
    return;
  }

  let command = commands.find((c) => c.name === first);
  if (!command) {
    const group = commands.filter((c) => c.name.startsWith(first + ' '));
    if (!group.length)
      throw new SuperWikiError('INVALID_ARGUMENT', `未知命令 ${first}。使用 superwiki --help 查看用法。`);
    const action = words.shift();
    if (!action) {
      console.log(usage(group, values.json));
      return;
    }
    command = group.find((c) => c.name === first + ' ' + action);
    if (!command)
      throw new SuperWikiError(
        'INVALID_ARGUMENT',
        `未知命令 ${first} ${action}。使用 superwiki ${first} --help 查看用法。`,
      );
  }
  if (help) {
    console.log(usage([command], values.json, command));
    return;
  }
  const allowed = new Set<string>(['json', ...(command.globalFlags ?? globals), ...(command.flags ?? [])]);
  for (const key of Object.keys(values)) {
    if (!allowed.has(key))
      throw new SuperWikiError('INVALID_ARGUMENT', `--${key} 不适用于 ${command.name}。`);
  }
  if (words.length !== (command.argument ? 1 : 0) || (command.argument && !words[0]?.trim())) {
    throw new SuperWikiError(
      'INVALID_ARGUMENT',
      `用法：superwiki ${command.name}${command.argument ? ' ' + command.argument : ''}`,
    );
  }
  const output = await command.execute({
    project: path.resolve(values.project ?? '.'),
    values: { ...values, json: jsonOutput },
    argument: words[0] ?? '',
  });
  console.log(output);
}
