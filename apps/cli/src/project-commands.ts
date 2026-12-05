import * as personal from '@superwiki/collector';
import { readFile } from 'node:fs/promises';
import * as core from '@superwiki/core';
import { defineCommand } from './command.js';

export const projectCommands = [
  defineCommand({
    name: 'project join',
    argument: '<owner/repo>',
    flags: ['read-only'],
    description: '接入团队 Wiki，安装 Skill 并同步',
    run: ({ project, argument, values }) => core.join(project, argument, values['read-only']),
    format(result) {
      const { snapshot } = result;
      return `已加入 ${result.repo}\n项目  ${result.projectDir}${result.memberDir ? '\n个人目录  ' + result.memberDir : ''}\nSkill  ${result.skillPath}\n知识版本  ${snapshot.commit}\n索引  ${snapshot.root}/index.md`;
    },
  }),
  defineCommand({
    name: 'project status',
    description: '查看当前检出、成员和知识快照',
    run: ({ project }) => core.getProject(project),
    format(result) {
      const { snapshot } = result;
      return [
        `团队仓库  ${result.repo}`,
        `项目  ${result.projectDir}`,
        `成员  ${result.memberLogin || '只读接入'}`,
        `知识版本  ${snapshot?.commit ?? '尚未同步'}`,
        snapshot?.stale && '上次同步使用了离线缓存',
      ]
        .filter(Boolean)
        .join('\n');
    },
  }),
  defineCommand({
    name: 'wiki init',
    argument: '<owner/repo>',
    flags: ['update-cli'],
    description: '初始化团队仓库或迁移旧版接入说明',
    run: ({ argument, values }) => core.init(argument, values['update-cli']),
    format(result) {
      return `团队知识库已初始化 · ${result.repo}\n\n安装桌面客户端并接入\n${result.desktopPrompt}\n\n仅使用 CLI 接入\n${result.prompt}`;
    },
  }),
  defineCommand({
    name: 'wiki sync',
    description: '同步正式知识快照',
    run: ({ project }) => core.sync(project),
    format(result) {
      return `${result.stale ? '使用上次成功同步的知识快照' : '知识已同步'} · ${result.repo}\n版本  ${result.commit}\n目录  ${result.root}\n同步时间  ${result.syncedAt}`;
    },
  }),
  defineCommand({
    name: 'wiki search',
    argument: '<关键词>',
    description: '搜索正式知识并返回固定版本链接',
    async run({ project, argument }) {
      const { snapshot, entries } = await core.listKnowledge(project, argument.trim());
      return {
        snapshot,
        entries: entries.map((entry) => core.knowledgeSource(snapshot, entry)),
      };
    },
    format(result) {
      const { snapshot, entries } = result;
      return [
        `知识快照 · ${snapshot.repo} @ ${snapshot.commit}`,
        snapshot.stale && '上次同步使用了离线缓存',
        ...entries.map((entry) => entry.title + '\n  ' + entry.url),
        !entries.length && '没有匹配的正式知识条目',
      ]
        .filter(Boolean)
        .join('\n');
    },
  }),
  defineCommand({
    name: 'draft list',
    description: '列出待分享的 Markdown 和 Skill',
    async run({ project }) {
      return {
        drafts: (await personal.listDrafts(project)).map(({ id, title, file }) => ({ id, title, file })),
      };
    },
    format(result) {
      const { drafts } = result;
      return drafts.length
        ? drafts.map((draft) => draft.title + '\n  ' + draft.file).join('\n')
        : '没有待分享的草稿';
    },
  }),
  defineCommand({
    name: 'draft preview',
    argument: '<文件、目录或变更组 ID>',
    description: '预览目标仓库和分享内容',
    run: ({ project, argument }) => personal.previewForPublish(project, argument),
    format(result) {
      const { pr } = result;
      const details = pr ? '\nPR 标题  ' + pr.title + '\nPR 说明  ' + pr.body + '\n投稿路径  ' + pr.path : '';
      return `目标仓库  ${result.repo}${details}\n草稿  ${result.id}\nSHA-256  ${result.hash}\n\n${result.changes?.length ? result.changes.map((c) => c.path + '\n' + c.reason + '\n修改前\n' + (c.before ?? '（尚未归档）') + (c.localBefore ? '\n本地原稿\n' + c.localBefore : '') + '\n修改后\n' + (c.after ?? '（撤回）')).join('\n\n') : result.files ? JSON.stringify(result.files, null, 2) : result.body}`;
    },
  }),
  defineCommand({
    name: 'draft publish',
    argument: '<文件、目录或变更组 ID>',
    description: '将已确认的预览版本提交为 PR',
    run: ({ project, argument }) => personal.publish(project, argument),
    format(result) {
      return `分享 PR #${result.number} · ${result.repo}\n${result.url}`;
    },
  }),
  defineCommand({
    name: 'member activity',
    description: '查看个人分享和团队问题动态',
    run: ({ project }) => core.listActivity(project),
    format(result) {
      const { items } = result;
      const lines = items.map(
        (i) => `· ${i.title}  [${i.state}]\n  ${i.next}\n  ${i.entryUrl ?? i.url ?? ''}`,
      );
      return [
        result.stale ? '活动暂未刷新' : '项目活动',
        result.error,
        ...lines,
        items.length ? '' : '尚无活动记录',
      ]
        .filter(Boolean)
        .join('\n');
    },
  }),
  defineCommand({
    name: 'member share-profile',
    description: '创建分享个人首页的 PR',
    run: ({ project }) => core.shareProfile(project),
    format(result) {
      return '个人首页 PR · ' + result.url;
    },
  }),
  defineCommand({
    name: 'question list',
    description: '查看团队问题',
    run: ({ project }) => core.listBounties(project),
    format(result) {
      return (
        [
          ...result.items.map((i) => `#${i.number}  ${i.title}  [${i.state}]`),
          result.limited && '仅显示最近 100 条问题',
        ]
          .filter(Boolean)
          .join('\n') || '暂无团队问题'
      );
    },
  }),
  defineCommand({
    name: 'question show',
    argument: '<编号>',
    description: '查看问题正文、最近回复和处理状态',
    run: ({ project, argument }) => core.getBounty(project, Number(argument)),
    format(result) {
      return [
        `#${result.number}  ${result.title}  [${result.state}]`,
        result.body,
        result.recentReply,
        result.next,
        result.url,
      ]
        .filter(Boolean)
        .join('\n');
    },
  }),
  defineCommand({
    name: 'question create',
    argument: '<JSON 文件>',
    description: '确认将文件中的 title 和自由格式的 body 发布为团队 Issue',
    async run({ project, argument }) {
      const draft = JSON.parse(await readFile(argument, 'utf8'));
      return { url: await core.createBounty(project, draft) };
    },
    format(result) {
      return '团队问题已创建 · ' + result.url;
    },
  }),
];
