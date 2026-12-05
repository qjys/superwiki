import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assetsRoot,
  CodeRepositories,
  repositoryFileUrl,
  commitGitTree,
  git,
  locked,
  readWikiTree,
  writeGitTree,
} from '@superwiki/core';
import { runCodex } from './agent.js';
import { reviewExperienceConflicts } from './experience-conflicts.js';
import { checkout } from './repository.js';
import { discussion } from './bounty.js';
import type { Host } from './github.js';
import { digest, readJson, storeJson } from './state.js';
import { snapshot, inlinePages, type BlobEntry } from './dream-snapshot.js';
import { dreamEdits, type Decision, type Outcome, type Reads } from './dream-edits.js';
import { dreamRepositories, bindDreamDirectories, dreamRepositoryIndex } from './dream-repositories.js';

export interface DreamReport {
  commit: string;
  remaining?: string[];
  discussionVersion: string;
  summary: string;
}
interface Checkpoint extends DreamReport {
  sources: Record<string, { version: string; outcome: Outcome; issues?: number[] }>;
  issueVersions: Record<number, string>;
  issueListing: string;
  formatVersion: string;
  repositoryPolicy?: string;
}
interface Publication {
  base: string;
  commit: string;
  questions: Decision['questions'];
  checkpoint: Checkpoint;
  resolved: number[];
}
type DreamHost = Pick<Host, 'meta' | 'login' | 'otherBounties' | 'comments' | 'createQuestion' | 'comment'>;
export async function readDreamReport(root: string) {
  const saved = await readJson<DreamReport & { handoff?: string }>(join(root, 'dreaming.json'));
  if (!saved || saved.handoff) return;
  const { commit, remaining, discussionVersion, summary } = saved;
  return { commit, remaining, discussionVersion, summary };
}
const string = { type: 'string' };
const strings = { type: 'array', items: string };
const policyVersion = (directories: Map<number, string>) =>
  digest([...directories].sort(([a], [b]) => a - b));
function rows(properties: Record<string, unknown>) {
  return {
    type: 'array',
    items: { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) },
  };
}
export async function askDreaming(
  context: unknown,
  reader?: { dir: string; blobs: BlobEntry[]; reads: Reads },
) {
  return runCodex<Decision>(
    await readFile(join(assetsRoot(), 'curator/superwiki-dreaming/SKILL.md'), 'utf8'),
    {
      summary: string,
      questions: rows({ title: string, body: string, sources: strings }),
      edits: rows({ path: string, body: string }),
      moves: rows({ from: string, to: string }),
      bundles: rows({ source: string, target: string }),
      outcomes: rows({
        source: string,
        status: { enum: ['stored', 'covered', 'skipped', 'waiting'], type: 'string' },
        pages: strings,
        reason: string,
      }),
    },
    context,
    reader,
  );
}
export function dream(
  repo: string,
  root: string,
  host: DreamHost,
  _manual: boolean,
  decide = askDreaming,
): Promise<DreamReport> {
  return locked(join(root, 'dreaming.lock'), () => run(repo, root, host, decide));
}
async function run(repo: string, root: string, host: DreamHost, decide: typeof askDreaming) {
  const dir = join(root, 'dreaming-git'),
    file = join(root, 'dreaming.json'),
    journal = join(root, 'dreaming-publication.json');
  const meta = await host.meta(),
    ref = 'refs/heads/' + meta.default_branch;
  const head = await checkout(dir, meta);
  if (await git(dir, ['ls-tree', head, '--', 'curator/conflicts']))
    await reviewExperienceConflicts(repo, { stateDir: join(root, '..', '..') });
  // The durable intent precedes both remote writes. A lost success response is reconciled by commit and marker.
  async function finish(job: Publication, remote: string) {
    if (remote === job.base && job.commit !== remote) {
      await git(dir, [
        'push',
        '--force-with-lease=' + ref + ':' + job.base,
        '--',
        meta.clone_url,
        job.commit + ':' + ref,
      ]);
    } else if (remote !== job.commit) {
      if (job.base === job.commit) return false;
      try {
        await git(dir, ['merge-base', '--is-ancestor', job.commit, remote]);
      } catch (error) {
        if ((error as Error & { cause?: { code?: number } }).cause?.code === 1) return false;
        throw error;
      }
    }
    for (const q of job.questions) {
      const marker = '<!-- superwiki:dream-question ' + digest(q.title.trim()) + ' -->';
      const existing = await host.otherBounties(q.title);
      const issue =
        existing.find((i) => i.body?.includes(marker)) ??
        (await host.createQuestion(q.title, q.body + '\n\n' + marker));
      for (const path of q.sources) {
        const record = job.checkpoint.sources[path];
        if (record) record.issues = [...new Set([...(record.issues ?? []), issue.number])];
      }
    }
    for (const id of job.resolved) {
      const marker = '<!-- superwiki:dream-resolved ' + job.commit + ' -->';
      if (!(await host.comments(id)).some((c) => c.body.includes(marker))) {
        await host.comment(
          id,
          '已根据回复复核 Wiki。' + 'https://github.com/' + repo + '/commit/' + job.commit + '\n\n' + marker,
        );
      }
    }
    await storeJson(file, job.checkpoint);
    return true;
  }
  const interrupted = await readJson<Publication>(journal);
  let base = head;
  if (interrupted) {
    const done = await finish(interrupted, head);
    if (done && head === interrupted.base) base = interrupted.commit;
    await rm(journal);
  }
  const prev = await readJson<Checkpoint & { handoff?: string }>(file);
  const saved = prev?.sources && !prev.handoff ? prev : undefined;
  const records = { ...saved?.sources };
  const issues = (await host.otherBounties('')).filter((i) =>
    i.body?.includes('<!-- superwiki:dream-question '),
  );
  const issueListing = digest(issues.map((i) => [i.number, i.updated_at, i.comments, i.state, i.body]));
  if (saved?.commit === base && saved.issueListing === issueListing && !saved.remaining?.length) {
    const { commit, remaining, discussionVersion, summary } = saved;
    return { commit, remaining, discussionVersion, summary };
  }
  const input = await snapshot(dir, base);
  const formatVersion = input.files.get('wiki/project/format.md')!.oid;
  const formatChanged = Boolean(saved && saved.formatVersion !== formatVersion);
  const policy = await dreamRepositoryIndex(dir, input.files);
  const repositoryPolicy = policyVersion(policy.directories);
  const policyChanged = !!saved && (saved.repositoryPolicy ?? policyVersion(new Map())) !== repositoryPolicy;
  const issueVersions: Record<number, string> = { ...saved?.issueVersions };
  const changedIssues = new Set<number>();
  const discussions: {
    number: number;
    title: string;
    body: string | null;
    url: string;
    state: string;
    replies: ReturnType<typeof discussion>['comments'];
  }[] = [];
  for (const issue of issues) {
    const replies = issue.comments
      ? (await host.comments(issue.number)).filter((c) => !c.body.includes('<!-- superwiki:dream-resolved '))
      : [];
    if (replies.length) {
      const version = digest([issue.body, replies]);
      if (version !== issueVersions[issue.number]) changedIssues.add(issue.number);
      issueVersions[issue.number] = version;
    }
    discussions.push({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      url: issue.html_url,
      state: issue.state,
      replies: discussion(replies, () => false).comments,
    });
  }
  const discussionVersion = digest(issueVersions);
  const pending = [...new Set([...input.sources.keys(), ...Object.keys(records)])].filter(
    (p) =>
      input.sources.get(p)?.version !== records[p]?.version ||
      (policyChanged && records[p]?.outcome.status === 'waiting') ||
      records[p]?.issues?.some((n) => changedIssues.has(n)) ||
      saved?.remaining?.includes(p),
  );
  if (!pending.length && !changedIssues.size && !formatChanged) {
    const result = {
      commit: base,
      remaining: [],
      discussionVersion,
      summary: saved?.summary ?? '没有待整理的投稿。',
    };
    if (
      !saved ||
      saved.commit !== base ||
      saved.discussionVersion !== discussionVersion ||
      saved.issueListing !== issueListing
    )
      await storeJson(file, {
        ...result,
        sources: records,
        issueVersions,
        issueListing,
        formatVersion,
        repositoryPolicy,
      });
    return result;
  }
  const queue = [...pending];
  const repositories = new CodeRepositories();
  const summaries: string[] = [];
  do {
    const current = base === head && !summaries.length ? input : await snapshot(dir, base);
    const batch: string[] = [];
    let size = 0;
    while (queue.length && batch.length < 24) {
      const path = queue[0]!;
      const cost = current.sources.get(path)?.files.reduce((s, f) => s + f.size, 0) ?? 0;
      if (batch.length && size + cost > 120000) break;
      batch.push(queue.shift()!);
      size += cost;
    }
    const affectedPages = batch.flatMap((p) => records[p]?.outcome.pages ?? []);
    const pages = await inlinePages(dir, current.files, batch, affectedPages);
    const currentPolicy = current === input ? policy : await dreamRepositoryIndex(dir, current.files);
    const code = await dreamRepositories(dir, current.files, batch, pages, repositories, currentPolicy);
    const sourceURL = repositoryFileUrl(repo, base, '');
    const reads: Reads = new Map();
    const decision = await decide(
      {
        repo,
        sourceURL,
        files: [...current.files.keys()],
        pages,
        pending: batch,
        codeRepositories: code.origins,
        removed: batch.filter((p) => !current.sources.has(p)),
        formatChanged,
        affectedPages,
        discussions,
      },
      { dir, blobs: [...current.files.values()], reads },
    );
    const edits = await dreamEdits(decision, {
      dir,
      ...current,
      formatChanged,
      pending: batch,
      pages,
      reads,
      sourceURL,
      discussions,
    });
    const adoptedDirectories = bindDreamDirectories(code, decision, edits);
    for (const q of decision.questions)
      if (
        !q.title?.trim() ||
        q.title.length > 256 ||
        /[\r\n]/.test(q.title) ||
        !q.body?.trim() ||
        q.body.length > 60000
      )
        throw Error('无效的 Dreaming 求证问题。');
    const tree = await writeGitTree(dir, base, edits);
    await readWikiTree(dir, tree);
    const commit =
      tree === (await git(dir, ['rev-parse', base + '^{tree}']))
        ? base
        : await commitGitTree(dir, {
            tree,
            parent: base,
            title: 'Dreaming：整理团队 Wiki',
            login: await host.login(),
          });
    for (const move of decision.moves ?? [])
      for (const record of Object.values(records)) {
        record.outcome.pages = record.outcome.pages.map((p) => (p === move.from ? move.to : p));
      }
    const confirmedIssues = new Set<number>();
    const stillWaiting = new Set<number>();
    for (const result of decision.outcomes) {
      const destination =
        result.status === 'stored' || result.status === 'covered' ? confirmedIssues : stillWaiting;
      for (const id of records[result.source]?.issues ?? []) destination.add(id);
    }
    for (const outcome of decision.outcomes) {
      const source = current.sources.get(outcome.source);
      if (source)
        records[outcome.source] = {
          version: source.version,
          outcome,
          issues:
            outcome.status === 'waiting'
              ? discussions.filter((d) => outcome.reason.includes(d.url)).map((d) => d.number)
              : [],
        };
      else delete records[outcome.source];
    }
    summaries.push(decision.summary);
    const checkpoint = {
      commit,
      summary: summaries.join('\n'),
      discussionVersion,
      remaining: [...queue],
      sources: records,
      issueVersions,
      issueListing,
      formatVersion,
      repositoryPolicy: policyVersion(adoptedDirectories),
    };
    const resolved = [...confirmedIssues].filter(
      (n) =>
        discussions.some((d) => d.number === n && d.replies.length > 0) &&
        !stillWaiting.has(n) &&
        !Object.values(records).some((r) => r.issues?.includes(n)),
    );
    const job = { base, commit, checkpoint, questions: decision.questions, resolved };
    await storeJson(journal, job);
    // Also verify the head for no-edit decisions and Issue-only runs.
    const latest = await checkout(dir, meta);
    if (!(await finish(job, latest))) {
      await rm(journal);
      throw Error('git: 默认分支已变化，下轮将从新提交重新整理。');
    }
    await rm(journal);
    base = commit;
  } while (queue.length);
  return { commit: base, remaining: [], discussionVersion, summary: summaries.join('\n') };
}
