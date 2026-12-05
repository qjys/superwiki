import { assistantCommands } from './assistant-commands.js';
import { collectSession } from '@superwiki/collector';
import { defineCommand } from './command.js';
import { curatorCommands } from './curator-commands.js';
import { projectCommands } from './project-commands.js';
import { reviewSkillCommands } from './review-skill-commands.js';

export const commands = [
  defineCommand({
    name: 'collect',
    argument: '<Codex会话文件>',
    description: '从一条 Codex 会话提取个人经验到本地成员 Inbox',
    run: ({ values, argument }) => collectSession(values.project, argument),
    format: (result) =>
      [
        '会话 ' + result.threadId + ' · ' + result.status,
        result.reason,
        result.draftPath,
        ...result.changeSets.map((s) => s.id + '  ' + s.files.join('、')),
        ...result.conflicts.map((c) => c.id + '  ' + c.question),
      ]
        .filter(Boolean)
        .join('\n'),
  }),
  ...reviewSkillCommands,
  ...projectCommands,
  ...assistantCommands,
  ...curatorCommands,
];
