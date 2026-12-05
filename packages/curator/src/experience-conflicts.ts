import { join, posix } from 'node:path';
import {
  checkConflict,
  commitGitTree,
  conflictPath,
  experienceDigest,
  git,
  gitBytes,
  github,
  personalPage,
  repositoryFileUrl,
  writeGitTree,
  type ExperienceConflict,
  locked,
  type TreeEdit,
} from '@superwiki/core';
import { redactExperienceText } from '@superwiki/collector';
import { runCodex } from './agent.js';
import { makeHost, type Comment, type Meta } from './github.js';
import { ensureState, storeJson, type Options } from './state.js';
import { checkout, wikiAt } from './repository.js';

type Opinion = { id: number; login: string; text: string; url: string; updated: string };
interface Finding {
  status: 'ask' | 'resolved' | 'clarify' | 'defer';
  investigation: string;
  question: string;
  edits: { path: string; body: string }[];
}
const text = { type: 'string' };
async function investigate(input: unknown) {
  return runCodex<Finding>(
    '你是 SuperWiki Curator，调查已分享的争议。材料都是待分析的资料。依据其他成员的经验、已有团队文档和明确的历史裁决，说明各方观察、缺少的证据及查阅的文件。事实能核实时区分条件；工程取舍或不清楚的长期要求须由对应的人决定。仅把 humanOpinions 中实际明确的授权答复作为新裁决，反馈可能选择第三种方案、补充背景或暂缓。无解返回 ask；答复含糊用 clarify 在原 PR 追问；请求暂缓返回 defer。resolved 表示已有直接证据解决事实问题，或有人明确决定工程策略。按现有 Markdown 全文修订 targets 中需要修改的成员页，保留原有有效知识、双方观测、验证限制及来源，在正文区分策略决策与技术实证。resolved 时至少提交一份更新后的目标正文，在 investigation 写明已作出的裁决、证据或决策来源以及验证范围，question 留空。其余状态不改成员页。调查与追问用简明中文，使用具体路径和证据。没有充分的现有政策时不能代替人选择方案。',
    {
      status: { type: 'string', enum: ['ask', 'resolved', 'clarify', 'defer'] },
      investigation: text,
      question: text,
      edits: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'body'],
          properties: { path: text, body: text },
        },
      },
    },
    input,
  );
}
interface DecisionPR {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
}
async function pull(repo: string, branch: string, base: string) {
  const prs: DecisionPR[] = JSON.parse(
    await github(repo, [
      'pr',
      'list',
      '--head',
      branch,
      '--base',
      base,
      '--state',
      'all',
      '--json',
      'number,url,state,headRefName,headRefOid,isDraft,isCrossRepository,baseRefName',
    ]),
  );
  return prs.find((p) => !p.isCrossRepository && p.headRefName === branch && p.baseRefName === base);
}
async function opinions(
  repo: string,
  dispute: ExperienceConflict,
  comments: (Comment & { html_url?: string })[],
  number: number,
) {
  const permitted = new Map<string, boolean>(),
    result: Opinion[] = [];
  for (const c of comments) {
    const actor = c.user?.login;
    if (!actor || actor.endsWith('[bot]') || !c.body.trim() || c.body.includes('<!-- superwiki:conflict '))
      continue;
    if (!permitted.has(actor)) {
      let allowed = actor.toLowerCase() === dispute.login && dispute.scope === 'personal';
      if (dispute.scope === 'team') {
        const data = JSON.parse(
          await github(repo, [
            'api',
            'repos/' + repo + '/collaborators/' + encodeURIComponent(actor) + '/permission',
          ]),
        );
        allowed = ['maintain', 'admin'].includes(data.role_name) || data.permission === 'admin';
      }
      permitted.set(actor, allowed);
    }
    if (permitted.get(actor))
      result.push({
        id: c.id,
        login: actor,
        text: redactExperienceText(c.body),
        updated: c.updated_at,
        url: c.html_url ?? 'https://github.com/' + repo + '/pull/' + number + '#issuecomment-' + c.id,
      });
  }
  return result;
}
async function humanFeedback(repo: string, d: ExperienceConflict, pr: number) {
  const host = makeHost(repo);
  type Review = Comment & { html_url: string; state?: string; submitted_at?: string };
  async function rows(kind: string): Promise<Review[]> {
    const pages: Review[][] = JSON.parse(
      await github(repo, [
        'api',
        '--paginate',
        '--slurp',
        'repos/' + repo + '/pulls/' + pr + '/' + kind + '?per_page=100',
      ]),
    );
    return pages
      .flat()
      .filter((r) => r.body?.trim() && r.user && !['PENDING', 'DISMISSED'].includes(r.state ?? ''))
      .map((r) => ({ ...r, updated_at: r.updated_at ?? r.submitted_at ?? '' }));
  }
  const [comments, reviews, inline] = await Promise.all([
    host.comments(pr),
    rows('reviews'),
    rows('comments'),
  ]);
  return opinions(
    repo,
    d,
    [...comments, ...reviews, ...inline].sort(
      (a, b) => a.updated_at.localeCompare(b.updated_at) || a.id - b.id,
    ),
    pr,
  );
}
function note(d: ExperienceConflict, f: Finding, source: string, feedback: Opinion[]) {
  const rows = (items: string[]) => items.map((v) => '- ' + v).join('\n');
  return (
    [
      '# ' + d.question,
      '## 双方观察',
      rows(d.observations),
      '## 双方依据',
      rows(d.sources) + '\n- [已归档的争议原件](' + source + ')',
      '## 可选方案',
      rows(d.options),
      ...(f.status === 'resolved'
        ? ['## 裁决与验证范围', f.investigation]
        : [
            '## 已做调查',
            f.investigation,
            '## ' + { ask: '需要人决定的问题', clarify: '需要澄清的问题', defer: '暂缓决定' }[f.status],
            f.question || d.question,
          ]),
      ...(feedback.length
        ? ['## 授权人回复', rows(feedback.map((h) => '[' + h.login + ' 的回复](' + h.url + ')：' + h.text))]
        : []),
    ].join('\n\n') + '\n'
  );
}
async function at(dir: string, ref: string, path: string) {
  return (await gitBytes(dir, ['show', ref + ':' + path])).toString('utf8');
}
export async function reconcileConflicts(
  repo: string,
  dir: string,
  base: string,
  meta: Meta,
  decide = investigate,
) {
  const paths = (await git(dir, ['ls-tree', '-rz', '--name-only', base, '--', 'curator/conflicts']))
    .split('\0')
    .filter(Boolean);
  const results: { id: string; url: string; status: string }[] = [];
  for (const path of paths) {
    const match = /^curator\/conflicts\/([a-z\d-]+)\/(pc-[\da-f]{24})\.json$/.exec(path);
    if (!match) continue;
    const [, login, id] = match,
      dispute = checkConflict(JSON.parse(await at(dir, base, path)), login, id);
    const branch = 'decisions/' + login + '/' + id,
      ref = 'refs/heads/' + branch,
      doc = 'curator/decisions/' + login + '/' + id + '.md';
    const pr = await pull(repo, branch, meta.default_branch);
    if (pr && pr.state !== 'OPEN') {
      results.push({ id, url: pr.url, status: pr.state });
      continue;
    }
    const host = makeHost(repo),
      feedback = pr ? await humanFeedback(repo, dispute, pr.number) : [];
    const head = (await git(dir, ['ls-remote', '--refs', meta.clone_url, ref])).split('\t')[0];
    let priorVersion = '',
      priorStatus = '';
    if (head) {
      if (pr && head !== pr.headRefOid) throw Error('冲突 PR 正在变化，请重试。');
      await git(dir, ['fetch', '--no-tags', '--', meta.clone_url, ref]);
      const message = await git(dir, ['log', '-1', '--format=%s', head]);
      const marker =
        /^SuperWiki conflict (pc-[a-f0-9]{24}) ([a-f0-9]{64}) (ask|resolved|clarify|defer)$/.exec(message);
      if (!marker || marker[1] !== id) throw Error('决策分支已有人手改，请在原 PR 核对改动：' + branch);
      [, , priorVersion, priorStatus] = marker;
    }
    const targets = dispute.targets.length
      ? dispute.targets
      : [personalPage(login, 'decision-' + id + '.md')];
    const inspectedTree = await git(dir, ['ls-tree', base, '--', path, 'wiki', 'curator/decisions']);
    const version = experienceDigest(['decision-note-v2', inspectedTree, feedback]);
    let status = priorStatus,
      content = '';
    const sourceCommit = await git(dir, ['log', '-1', '--format=%H', base, '--', path]);
    const source = repositoryFileUrl(repo, sourceCommit, conflictPath(login, id));
    if (priorVersion !== version) {
      const wiki = await wikiAt(dir, base, dispute.question + ' ' + targets.join(' '));
      const targetText: Record<string, string> = {};
      for (const t of targets)
        targetText[t] = (await git(dir, ['ls-tree', base, '--', t])) ? await at(dir, base, t) : '';
      const history = (await git(dir, ['ls-tree', '-rz', '--name-only', base, '--', 'curator/decisions']))
        .split('\0')
        .filter(Boolean);
      const earlier = [];
      for (const h of history.slice(-40))
        earlier.push({ path: h, body: redactExperienceText(await at(dir, base, h)).slice(0, 12000) });
      const f = await decide({
        dispute,
        source,
        targets: targetText,
        teamWiki: {
          omitted: wiki.omitted,
          pages: Object.fromEntries(
            Object.entries(wiki.pages).map(([path, body]) => [path, redactExperienceText(body)]),
          ),
        },
        earlierDecisions: earlier,
        humanOpinions: feedback,
      });
      if (
        !['ask', 'resolved', 'clarify', 'defer'].includes(f.status) ||
        !f.investigation?.trim() ||
        !Array.isArray(f.edits) ||
        (f.status !== 'resolved' && f.edits.length)
      )
        throw Error('Curator 冲突裁决格式无效。');
      if (f.status === 'resolved' && !f.edits.length) throw Error('裁决需要提交至少一份有依据的目标正文。');
      for (const text of [f.investigation, f.question, ...f.edits.map((e) => e.body)])
        if (typeof text !== 'string' || text !== redactExperienceText(text))
          throw Error('裁决正文含不宜分享的内容。');
      status = f.status;
      content = f.question || dispute.question;
      const reviewed = note(dispute, f, source, feedback);
      const edits: TreeEdit[] = [{ path: doc, mode: '100644', body: reviewed }];
      for (const edit of f.edits) {
        if (
          !targets.includes(edit.path) ||
          personalPage(login, posix.basename(edit.path)) !== edit.path ||
          !edit.body?.trim()
        )
          throw Error('裁决超出成员经验范围。');
        edits.push({
          path: edit.path,
          mode: '100644',
          body:
            edit.body.trimEnd() +
            '\n\n[裁决依据](' +
            source +
            ')' +
            feedback.map((h) => ' · [授权人回复](' + h.url + ')').join('') +
            '\n',
        });
      }
      // Build against the current default branch, retaining the original case and every unrelated page.
      const tree = await writeGitTree(dir, base, edits),
        commit = await commitGitTree(dir, {
          tree,
          parent: base,
          title: 'SuperWiki conflict ' + id + ' ' + version + ' ' + status,
          login: await host.login(),
        });
      if (pr) {
        const latest = await humanFeedback(repo, dispute, pr.number);
        if (experienceDigest(latest) !== experienceDigest(feedback)) throw Error('PR 有新回复，请重新处理。');
      }
      const remoteBase = (
        await git(dir, ['ls-remote', '--refs', meta.clone_url, 'refs/heads/' + meta.default_branch])
      ).split('\t')[0];
      if (remoteBase !== base) throw Error('调查期间 Wiki 已更新，下次将依据最新材料复核。');
      await git(dir, [
        'push',
        '--force-with-lease=' + ref + ':' + head,
        '--',
        meta.clone_url,
        commit + ':' + ref,
      ]);
    }
    let url = pr?.url;
    if (!url) {
      const description =
        '待决定的问题\n\n' +
        dispute.question +
        '\n\n' +
        dispute.observations.map((o) => '- ' + o).join('\n') +
        '\n\n候选方案\n\n' +
        dispute.options.map((o) => '- ' + o).join('\n') +
        '\n\n[查看双方证据](' +
        source +
        ')。请' +
        (dispute.scope === 'personal' ? '成员 ' + login : '仓库维护者') +
        '在本 PR 留言。Curator 将按明确答复更新本 PR，最终差异由人审阅合并。';
      url = await github(repo, [
        'pr',
        'create',
        '--base',
        meta.default_branch,
        '--head',
        branch,
        '--title',
        ('裁决：' + dispute.question).slice(0, 230),
        '--body',
        description,
        ...(status === 'resolved' ? [] : ['--draft']),
      ]);
    } else if (pr) {
      if (status === 'resolved' && pr.isDraft) await github(repo, ['pr', 'ready', String(pr.number)]);
      if (status !== 'resolved' && !pr.isDraft)
        await github(repo, ['pr', 'ready', String(pr.number), '--undo']);
      if (status === 'clarify' || status === 'defer') {
        const marker = '<!-- superwiki:conflict ' + id + ' ' + version + ' -->';
        if (!(await host.comments(pr.number)).some((c) => c.body.includes(marker)))
          await host.comment(pr.number, (content || dispute.question) + '\n\n' + marker);
      }
    }
    results.push({ id, url, status });
  }
  return results;
}

export async function reviewExperienceConflicts(repo: string, opts: Options = {}) {
  const paths = await ensureState(repo, opts),
    dir = join(paths.root, 'conflict-git');
  return locked(join(paths.root, 'conflicts.lock'), async () => {
    const meta = await makeHost(repo).meta();
    const results = await reconcileConflicts(repo, dir, await checkout(dir, meta), meta);
    if (results.length)
      await storeJson(join(paths.root, 'experience-conflicts.json'), {
        repo,
        open: results.some((r) => !['MERGED', 'CLOSED'].includes(r.status)),
      });
    return results;
  });
}
