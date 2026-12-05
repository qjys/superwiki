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
    description: '按 Codex 会话所属项目采集个人经验，以 JSON 返回结果',
    globalFlags: ['help', 'version'],
    run: ({ argument }) => collectSession(argument),
  }),
  ...reviewSkillCommands,
  ...projectCommands,
  ...assistantCommands,
  ...curatorCommands,
];
