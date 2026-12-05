import { createHash } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join as pathJoin, resolve } from 'node:path';
import {
  assetsRoot,
  command,
  commitIdentity,
  currentLogin,
  defaultHead,
  git,
  gitBytes,
  github,
  memberPrompt,
  repoSlug,
  repoURL,
} from './adapters.js';
import { cached, syncBound } from './knowledge.js';
import { readSnapshotTree } from './wiki-tree.js';
import {
  atomicWrite,
  binding,
  checked,
  local,
  locked,
  maybeRead,
  projectRoot,
  readJson,
  scratch,
  skillRelative,
  writeJson,
  type Project,
} from './local.js';

import { desktopPrompt, onboardingOptions } from './onboarding.js';
import { prepareMember } from './member-profile.js';
import { rememberProjectLocation } from './project-locations.js';

const labels = [
  ['bounty', '007F85', '团队知识缺口和证据征集'],
  ['superwiki-submission', '4168AF', '成员确认分享的知识内容'],
  ['superwiki-review', 'C07923', '需要审阅的知识变更'],
];

function onboardingBlock(readme: string) {
  const heading = /^## 开始使用[ \t]*\r?$/m.exec(readme);
  if (!heading) return null;
  const start = heading.index + heading[0].length;
  const section = readme.slice(start).split(/^## /m, 1)[0]!;
  const fence = /^`{3}text\r?\n([\s\S]*?)\r?\n`{3}(?=\r?$)/gm;
  const first = fence.exec(section);
  if (!first) return null;
  const desktopHeading = '### 安装桌面客户端并接入';
  const before = section.slice(0, first.index).trimEnd();
  if (!before.endsWith(desktopHeading))
    return { prompt: first[1]!, start: start + first.index, length: first[0].length };
  const second = fence.exec(section);
  if (!second || section.slice(first.index + first[0].length, second.index).trim() !== '### 仅使用 CLI 接入')
    return null;
  const from = before.length - desktopHeading.length;
  return { prompt: second[1]!, start: start + from, length: fence.lastIndex - from };
}

export function memberPromptFromCache(repo: string, block = '') {
  const target =
    /^superwiki project join (\S+) --json\r?$/m.exec(block)?.[1] ??
    /^团队知识库：[ \t]*(\S+)\s*$/m.exec(block)?.[1];
  if (target?.toLowerCase() === repoURL(repo).toLowerCase()) {
    const guide =
      /^(?:若本机缺少支持 project join 的 CLI，请先按此指南安装：|官方安装说明：[ \t]*)(https:\/\/\S+)\s*$/m.exec(
        block,
      )?.[1];
    return memberPrompt(repo, guide);
  }
  return memberPrompt(repo);
}

async function promptAtCommit(repo: string, checkout: string, commit: string): Promise<string> {
  const readme = await git(checkout, ['show', commit + ':README.md']).catch(() => '');
  return memberPromptFromCache(repo, onboardingBlock(readme)?.prompt);
}

export async function projectPrompt(projectDir: string): Promise<string> {
  const p = await binding(projectDir);
  const snapshot = await cached(p);
  return snapshot
    ? promptAtCommit(p.repo, await local(p, 'wiki-git'), snapshot.commit)
    : memberPrompt(p.repo);
}

export async function publishedPrompt(repo: string): Promise<string> {
  return scratch(async (dir) => {
    await git(dir, [
      'clone',
      '--bare',
      '--depth=1',
      '--filter=blob:none',
      '--no-tags',
      repoURL(repo) + '.git',
      '.',
    ]);
    return promptAtCommit(repo, dir, 'HEAD');
  });
}

export async function init(input: string, updateCli = false) {
  const repo = repoSlug(input);
  const url = repoURL(repo);
  const details = JSON.parse(
    await github(repo, ['repo', 'view', repo, '--json', 'isEmpty,hasIssuesEnabled,defaultBranchRef']),
  );
  if (!details.hasIssuesEnabled) throw new Error('请为团队 Wiki 仓库启用 GitHub Issues。');
  const { branch, prompt } = await scratch(async (dir) => {
    await git(dir, ['init', '--quiet']);
    await git(dir, ['remote', 'add', 'origin', url + '.git']);
    const refs = await git(dir, ['ls-remote', '--refs', 'origin']);
    if (refs) {
      const name = await defaultHead(dir);
      await git(dir, ['fetch', '--depth=1', 'origin', 'refs/heads/' + name]);
      await readSnapshotTree(dir, 'FETCH_HEAD');
      if (!updateCli) return { branch: name, prompt: await promptAtCommit(repo, dir, 'FETCH_HEAD') };
      const readme = (
        await gitBytes(dir, ['show', 'FETCH_HEAD:README.md']).catch(() => Buffer.alloc(0))
      ).toString();
      const block = onboardingBlock(readme);
      const prompt = memberPrompt(repo);
      if (block?.prompt.replaceAll('\r\n', '\n') === prompt) return { branch: name, prompt };
      const pinned = /^安装包 Git blob：([a-f0-9]{40,64})\r?$/m.exec(block?.prompt ?? '')?.[1];
      const target = /^团队知识库：[ \t]*(\S+)\s*$/m.exec(block?.prompt ?? '')?.[1];
      if (!block || !pinned || target?.toLowerCase() !== url.toLowerCase())
        throw new Error('首页使用自定义安装说明，请维护者核对后更新。');
      const installerFile = 'superwiki-cli.tgz';
      const previous = await git(dir, ['ls-tree', 'FETCH_HEAD', '--', installerFile]);
      if (previous !== '100644 blob ' + pinned + '\t' + installerFile)
        throw new Error('现有安装包与首页记录不一致，请维护者核对 ' + installerFile);
      const release = await github('FangchengDou/superwiki', ['release', 'view', '--json', 'assets']);
      const assets: { name: string; state: string }[] = JSON.parse(release).assets;
      if (
        !assets.some(
          (asset) => /^superwiki-\d+\.\d+\.\d+\.tgz$/.test(asset.name) && asset.state === 'uploaded',
        )
      )
        throw new Error('最新正式版尚无 CLI 安装包，已保留团队安装包和首页。');
      const eol = readme.includes('\r\n') ? '\r\n' : '\n';
      const updated =
        readme.slice(0, block.start) +
        onboardingOptions(prompt).replaceAll('\n', eol) +
        readme.slice(block.start + block.length);
      await git(dir, ['read-tree', 'FETCH_HEAD']);
      await git(dir, ['update-ref', 'HEAD', 'FETCH_HEAD']);
      await atomicWrite(pathJoin(dir, 'README.md'), updated);
      await git(dir, ['update-index', '--force-remove', '--', installerFile]);
      await git(dir, ['add', '--force', '--', 'README.md']);
      await commitIdentity(dir, await currentLogin());
      await git(dir, ['commit', '-m', '迁移成员接入说明至官方发行版']);
      await git(dir, ['push', 'origin', 'HEAD:refs/heads/' + name]);
      return { branch: name, prompt };
    }
    const prompt = memberPrompt(repo, process.env.SUPERWIKI_INSTALL_URL || undefined);
    const name: string = details.defaultBranchRef?.name || 'main';
    await git(dir, ['check-ref-format', 'refs/heads/' + name]);
    await git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/' + name]);
    await cp(pathJoin(assetsRoot(), 'wiki-template'), dir, { recursive: true });
    await atomicWrite(
      pathJoin(dir, 'README.md'),
      '# 团队知识库\n\n[阅读正式知识](wiki/index.md)\n\n## 开始使用\n\n选择一种接入方式，将对应提示词粘贴到本地代码项目的 Agent 会话。\n\n' +
        onboardingOptions(prompt) +
        '\n',
    );
    await commitIdentity(dir, await currentLogin());
    await git(dir, ['add', '--', '.github', 'wiki', 'curator', 'templates', 'superwiki.json', 'README.md']);
    await git(dir, ['commit', '-m', '初始化团队 Wiki']);
    await git(dir, ['push', 'origin', 'HEAD:refs/heads/' + name]);
    return { branch: name, prompt };
  });
  for (const [name, color, description] of labels) {
    await github(repo, [
      'label',
      'create',
      name!,
      '--color',
      color!,
      '--description',
      description!,
      '--force',
    ]);
  }
  return { repo, url, branch, prompt, desktopPrompt: desktopPrompt(prompt) };
}

export async function createWiki(name: string, visibility: 'private' | 'public' = 'private') {
  if (!['private', 'public'].includes(visibility)) throw new Error('请选择 private 或 public。');
  const repo = repoSlug(name.includes('/') ? name : (await currentLogin()) + '/' + name);
  await command('gh', ['repo', 'create', repo, '--' + visibility]);
  try {
    return await init(repo);
  } catch (err) {
    throw new Error(
      `已创建 ${repo}。初始化未完成，可用 superwiki wiki init ${repo} 继续。\n${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

async function excludeLocal(projectDir: string) {
  if (await git(projectDir, ['ls-files', '--', '.superwiki']))
    throw new Error('代码仓库已经跟踪 .superwiki 文件，请先处理这些文件。');
  const file = resolve(projectDir, await git(projectDir, ['rev-parse', '--git-path', 'info/exclude']));
  const hasRule = /^\/\.superwiki\/\r?$/m;
  const readExclude = async () => (await maybeRead(file))?.toString() ?? '';
  if (hasRule.test(await readExclude())) return;
  // Linked worktrees share info/exclude, but each has its own project-level join lock.
  await locked(pathJoin(dirname(file), 'superwiki-exclude.lock'), async () => {
    const body = await readExclude();
    if (hasRule.test(body)) return;
    await appendFile(file, (body && !body.endsWith('\n') ? '\n' : '') + '/.superwiki/\n');
  });
}

function contentHash(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

async function installSkill(project: Project) {
  const source = pathJoin(assetsRoot(), 'skills/superwiki');
  const file = await local(project, 'state/skill-files.json');
  const previous = (await readJson<Record<string, string>>(file)) || {};
  const installed: Record<string, string> = {};
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (!item.isFile()) continue;
    const target = await checked(project.projectDir, '.agents/skills/superwiki', item.name);
    const origin = await readFile(pathJoin(source, item.name));
    const existing = await maybeRead(target);
    if (existing && !existing.equals(origin) && contentHash(existing) !== previous[item.name])
      throw new Error('本地成员 Skill 有独立修改：' + target);
    if (!existing?.equals(origin)) await atomicWrite(target, origin);
    installed[item.name] = contentHash(origin);
  }
  await writeJson(file, installed);
}

export async function join(projectDir: string, input: string, readOnly = false) {
  const root = await projectRoot(projectDir);
  const candidate = repoSlug(input);
  const state = await checked(root, '.superwiki/state/join.lock');
  await excludeLocal(root);
  const result = await locked(state, async () => {
    const config = await checked(root, '.superwiki/config.json');
    const prior = await readJson<{ formatVersion?: number; repo?: string; memberLogin?: string }>(config);
    if (prior && (prior.formatVersion !== 1 || prior.repo?.toLowerCase() !== candidate.toLowerCase())) {
      throw new Error('本项目已绑定其他知识库或配置版本不兼容。请检查 ' + config);
    }
    const repo = prior?.repo ?? candidate;
    const project: Project = {
      projectDir: root,
      repo,
      formatVersion: 1,
      skillPath: pathJoin(root, skillRelative),
    };
    await mkdir(await local(project, 'drafts'), { recursive: true });
    const snapshot = await syncBound(project);
    if (readOnly) {
      await installSkill(project);
      if (!prior) await writeJson(config, { repo, formatVersion: 1 });
      return { ...project, memberLogin: prior?.memberLogin, memberDir: undefined, snapshot };
    }
    const memberLogin = await currentLogin()
      .then((login) => login.toLowerCase())
      .catch((err) => {
        if (snapshot.stale && prior?.memberLogin && /^[a-z\d][a-z\d-]*$/.test(prior.memberLogin))
          return prior.memberLogin;
        throw err;
      });
    // Bind the repository before materializing member files so a partial join
    // cannot seed a later join to a different team with this team's profile.
    if (!prior) await writeJson(config, { repo, formatVersion: 1 });
    const memberDir = await prepareMember(project, memberLogin, snapshot.commit);
    await installSkill(project);
    await writeJson(config, { repo, formatVersion: 1, memberLogin });
    return { ...project, memberLogin, memberDir, snapshot };
  });
  await rememberProjectLocation(root);
  return result;
}
