import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkBountyDecision, discussion } from './bounty.js';
import { readMemory } from './memory.js';
import {
  git,
  repositoryFileUrl,
  hasLabel,
  submissionBranch,
  repoSlug,
  parseCuratorReceipt,
  withCuratorReceipt,
  type CuratorReceipt,
} from '@superwiki/core';
import { codexAgent, validateBounty, type Agent, type BountyDecision } from './agent.js';
import {
  isBounty,
  isSubmission,
  makeHost,
  type Host,
  type Comment,
  type Issue,
  type Pull,
  type Meta,
} from './github.js';
import { checkout, checkSha, fetchSubmission, archivePath, wikiAt } from './repository.js';
import { ensureState, readJson, storeJson, digest, type Kind, type Options, type Result } from './state.js';

export interface ProcessOptions extends Options {
  host?: Host;
  agent?: Agent;
}
interface Journal {
  prepared?: { source: string; path: string; curated: string }; // Legacy curated PR.
  autoReview?: boolean;
  archive?: { head: string; path: string; source: string };
  bounty?: { input: string; decision: BountyDecision };
  result?: Result;
  receiptIds?: number[];
}
function stamp(
  kind: Kind,
  number: number,
  status: string,
  summary: string,
  url: string,
  entryUrl?: string,
): Result {
  return {
    kind,
    number,
    status,
    summary,
    url,
    ...(entryUrl ? { entryUrl } : {}),
    at: new Date().toISOString(),
  };
}
function entryLink(repo: string, sha: string, path: string) {
  return repositoryFileUrl(repo, checkSha(sha), path);
}
const queues = new Map<string, Promise<unknown>>();
// Poll, Webhook and public programmatic calls share one serialized repository checkout.
export function processItem(
  repoInput: string,
  kind: Kind,
  number: number,
  options: ProcessOptions = {},
): Promise<Result> {
  const repo = repoSlug(repoInput);
  if (!Number.isSafeInteger(number) || number < 1 || !['submission', 'bounty'].includes(kind))
    throw new Error('Curator 对象类型或编号无效');
  const key = (options.stateDir ?? process.env.SUPERWIKI_CURATOR_HOME ?? '') + '/' + repo.toLowerCase();
  const task = (queues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => perform(repo, kind, number, options));
  queues.set(key, task);
  void task
    .finally(() => {
      if (queues.get(key) === task) queues.delete(key);
    })
    .catch(() => {});
  return task;
}
async function perform(repo: string, kind: Kind, number: number, options: ProcessOptions) {
  const host = options.host ?? makeHost(repo),
    agent = options.agent ?? codexAgent;
  const dirs = await ensureState(repo, options);
  const file = join(dirs.items, kind + '-' + number + '.json');
  const journal = (await readJson<Journal>(file)) ?? {};
  const save = () => storeJson(file, journal);
  const [actor, meta, comments] = await Promise.all([host.login(), host.meta(), host.comments(number)]);
  const receipt = (c: Comment) =>
    c.user.login.toLowerCase() === actor.toLowerCase() ? parseCuratorReceipt(c.body)?.receipt : undefined;
  async function report(
    status: string,
    summary: string,
    url: string,
    input: string,
    entryPath?: string,
    entryUrl?: string,
  ) {
    const existing = comments.find((c) => {
      const r = receipt(c);
      return r?.kind === kind && (kind === 'bounty' || r.status === status) && r.input === input;
    });
    const marker: CuratorReceipt = {
      v: 1,
      kind,
      status,
      input,
      ...(entryPath ? { entryPath } : {}),
      ...(entryUrl ? { entryUrl } : {}),
    };
    const item = existing ?? (await host.comment(number, withCuratorReceipt(summary, marker)));
    // Manual assignments can change even when the same Curator reply is still current.
    const assignments = kind === 'bounty' ? await host.assignmentEvents(number) : undefined;
    if (
      existing &&
      journal.receiptIds?.includes(item.id) &&
      journal.result?.status === status &&
      journal.result.at === item.updated_at &&
      isDeepStrictEqual(journal.result.assignments, assignments)
    )
      return journal.result;
    journal.receiptIds = [...new Set([...(journal.receiptIds ?? []), item.id])];
    const actualSummary = parseCuratorReceipt(item.body)?.summary ?? item.body.trim();
    journal.result = {
      ...stamp(kind, number, status, actualSummary, url, entryUrl),
      at: item.updated_at,
      assignments,
    };
    await save();
    return journal.result;
  }
  if (kind === 'bounty') {
    return bounty(await host.issue(number));
  }
  return submission(await host.pull(number));

  async function bounty(issue: Issue) {
    if (!isBounty(issue)) return stamp(kind, number, 'skipped', '当前 Issue 不是团队提问', issue.html_url);
    async function closed(closedIssue: Issue) {
      if (journal.result?.status === 'closed') return journal.result;
      const result = stamp(kind, number, 'closed', '团队问题已关闭。', issue.html_url);
      result.at = closedIssue.updated_at ?? result.at;
      result.assignments = await host.assignmentEvents(number);
      journal.result = result;
      await save();
      return result;
    }
    if (issue.state === 'closed') return closed(issue);
    const members = comments.filter(
      (c) => !journal.receiptIds?.includes(c.id) && receipt(c)?.kind !== 'bounty',
    );
    const input = digest([
      issue.title,
      issue.body,
      members.map((c) => [c.id, c.body, c.user.login, c.updated_at]),
    ]);
    const existing = comments.find((c) => {
      const r = receipt(c);
      return r?.kind === 'bounty' && r.input === input;
    });
    if (existing)
      return report(issue.assignees.length ? 'assigned' : 'unassigned', existing.body, issue.html_url, input);
    let decision = journal.bounty?.input === input ? journal.bounty.decision : undefined;
    const allowed = await host.assignable();
    if (!decision) {
      const base = await checkout(dirs.checkout, meta),
        wiki = await wikiAt(dirs.checkout, base, issue.title + ' ' + issue.body);
      const related = (await host.otherBounties(issue.title))
        .filter((i) => i.number !== number)
        .map((i) => ({ number: i.number, title: i.title, url: i.html_url, state: i.state }));
      decision = validateBounty(
        await agent.bounty({
          repo,
          issue: { title: issue.title, body: issue.body, url: issue.html_url, assignees: issue.assignees },
          ...discussion(comments, (c) => receipt(c)?.kind === 'bounty'),
          related,
          wikiCommit: base,
          wikiURL: repositoryFileUrl(repo, base, ''),
          wiki: wiki.pages,
          curatorMemory: (await readMemory(dirs.checkout, base)).body,
          omittedWikiPages: wiki.omitted,
          assignable: allowed,
        }),
      );
      decision = checkBountyDecision(
        decision,
        allowed,
        wiki.pages,
        repositoryFileUrl(repo, base, ''),
        related,
      );
      journal.bounty = { input, decision };
      await save();
    }
    const [latest, newComments] = await Promise.all([host.issue(number), host.comments(number)]);
    const version = digest([
      latest.title,
      latest.body,
      newComments
        .filter((c) => !journal.receiptIds?.includes(c.id) && receipt(c)?.kind !== 'bounty')
        .map((c) => [c.id, c.body, c.user.login, c.updated_at]),
    ]);
    if (!isBounty(latest) || latest.state !== 'open' || input !== version)
      return stamp(kind, number, 'changed', '团队提问已更新，等待下一轮', issue.html_url);
    const owners = latest.assignees.map((person) => person.login);
    if (!owners.length && decision.action === 'assigned') {
      const match = allowed.find((login) => login.toLowerCase() === decision.assignee.toLowerCase());
      if (match) {
        await host.assign(number, match);
        owners.push(match);
      }
    }
    const summary = owners.length ? '负责人：' + owners.map((login) => '@' + login).join('、') : '未分派。';
    return report(
      owners.length ? 'assigned' : 'unassigned',
      decision.reply + '\n\n' + summary,
      issue.html_url,
      input,
    );
  }
  async function submission(pr: Pull) {
    if (!isSubmission(pr, repo) || pr.base.ref !== meta.default_branch)
      return stamp(kind, number, 'skipped', '此 PR 不属于当前默认分支的同仓分享', pr.html_url);
    const existing = journal.prepared;
    const archive = journal.archive;
    async function recordTerminal(status: 'merged' | 'closed', summary: string) {
      if (journal.result?.status === status) return journal.result;
      journal.result = stamp(kind, number, status, summary, pr.html_url);
      await save();
      return journal.result;
    }
    if (pr.merged) {
      if (archive && archive.head === pr.head.sha && pr.merge_commit_sha) {
        const sha = checkSha(pr.merge_commit_sha);
        const url = entryLink(repo, sha, archive.path);
        return report('merged', '材料已归档。' + url, pr.html_url, archive.source, archive.path, url);
      }
      if (!existing || !pr.merge_commit_sha) return recordTerminal('merged', '分享已合并');
      const base = await checkout(dirs.checkout, meta);
      const sha = checkSha(pr.merge_commit_sha);
      let url: string | undefined;
      try {
        await git(dirs.checkout, ['merge-base', '--is-ancestor', sha, base]);
        await git(dirs.checkout, ['merge-base', '--is-ancestor', existing.curated, checkSha(pr.head.sha)]);
        await git(dirs.checkout, ['cat-file', '-e', sha + ':' + existing.path]);
        url = entryLink(repo, sha, existing.path);
      } catch {
        /* A maintainer can change the reviewed entry path before merging. */
      }
      return report(
        'merged',
        url ? '已合并。正式条目：' + url : '分享已合并，请从该提交核对最终收录的条目。',
        pr.html_url,
        existing.source,
        url ? existing.path : undefined,
        url,
      );
    }
    if (pr.state !== 'open') return recordTerminal('closed', '分享已关闭');
    const source = digest([repo.toLowerCase(), number, pr.head.sha]);
    const manual = async (reason: string) => {
      if (!hasLabel(pr, 'superwiki-review')) {
        await host.label(number, 'superwiki-review');
        journal.autoReview = true;
        await save();
      }
      return report('review', '等待审阅。' + reason, pr.html_url, digest([source, reason]));
    };
    if (
      pr.user?.login?.toLowerCase() !== submissionBranch(pr.head.ref)?.login.toLowerCase() ||
      !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(pr.author_association)
    ) {
      return manual('分享分支与作者身份或仓库成员资格无法对应，请核对分享来源。');
    }
    if (pr.draft) return stamp(kind, number, 'draft', '等待作者完成草稿 PR', pr.html_url);
    if (existing) return manual('旧版已在这个 PR 整理过正文，请维护者核对最终差异后合并。');
    const base = await checkout(dirs.checkout, meta);
    await fetchSubmission(dirs.checkout, meta, pr);
    const path = await archivePath(dirs.checkout, pr, base);
    if (!path) return manual('请核对本人 inbox 的分享路径、文件类型和变更范围。');
    const latest = await host.pull(number);
    if (
      latest.head.sha !== pr.head.sha ||
      latest.state !== 'open' ||
      latest.draft ||
      latest.base.ref !== meta.default_branch ||
      !isSubmission(latest, repo)
    )
      return stamp(kind, number, 'changed', '投稿已更新，等待重新检查。', pr.html_url);
    if (['dirty', 'blocked', 'unstable', 'behind'].includes(latest.mergeable_state ?? ''))
      return manual('GitHub 合并状态为 ' + latest.mergeable_state + '，请检查冲突、审批和分支保护。');
    if (hasLabel(latest, 'superwiki-review') && !journal.autoReview)
      return manual('此投稿已被标记为人工审阅，请维护者确认。');
    if (path.startsWith('curator/conflicts/'))
      await storeJson(join(dirs.root, 'experience-conflicts.json'), { repo, open: true });
    journal.archive = { head: pr.head.sha, path, source };
    await save();
    let merged;
    try {
      merged = await host.merge(number, pr.head.sha, mergeMethod(meta));
    } catch (error) {
      if (
        /rate limit|abuse detection/i.test(String(error)) ||
        !/(?:HTTP (?:405|409|422)|branch protect|required review|required status|not mergeable)/i.test(
          String(error),
        )
      )
        throw error;
      return manual('GitHub 要求人工处理：' + (error as Error).message);
    }
    if (!merged.merged) return manual(merged.message);
    const url = entryLink(repo, merged.sha, path);
    return report('merged', '材料已归档。' + url, pr.html_url, source, path, url);
  }
}
function mergeMethod(meta: Meta) {
  if (meta.allow_merge_commit) return 'merge';
  if (meta.allow_squash_merge) return 'squash';
  if (meta.allow_rebase_merge) return 'rebase';
  throw new Error('该仓库没有已启用的合并方式');
}
