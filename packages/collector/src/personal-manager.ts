import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assetsRoot,
  CodeRepositories,
  boundRepositoryDirectories,
  experienceRemotes,
  experienceDigest,
  git,
  gitBytes,
  mirror,
  personalPage,
  type Project,
} from '@superwiki/core';
import { chunks, requestStructured } from './model.js';
import { redact } from './privacy.js';
import { readSessionEvidence } from './render.js';
import { codexFiles, readSessionFile, type SessionFile } from './sessions.js';
import { SessionProjects } from './session-project.js';
import type { Candidate, Decision, Evidence, Ledger, Page, Query } from './personal-types.js';

const str = { type: 'string' };
const list = (items: object) => ({ type: 'array', items });
const obj = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const choice = (...values: string[]) => ({ type: 'string', enum: values });
const evidence = list(obj({ ref: str, quote: str }));
const schema = obj({
  phase: choice('inspect', 'finish'),
  reason: str,
  queries: list(
    obj({
      kind: choice('search', 'document', 'history', 'session'),
      ref: str,
      query: str,
      offset: { type: 'integer' },
    }),
  ),
  edits: list(
    obj({
      target: str,
      action: choice('create', 'update', 'retract'),
      title: str,
      markdown: str,
      reason: str,
      evidence,
    }),
  ),
  conflicts: list(
    obj({
      scope: choice('personal', 'team'),
      question: str,
      observations: list(str),
      options: list(str),
      targets: list(str),
      evidence,
    }),
  ),
});
function tokens(text: string) {
  const t = text.toLowerCase();
  return new Set([
    ...(t.match(/[a-z0-9][a-z0-9_.-]{2,}/g) ?? []),
    ...Array.from(t.matchAll(/(?=(\p{Script=Han}{2}))/gu), (m) => m[1]),
  ]);
}
function rank(query: string, pages: Page[]) {
  const q = tokens(query);
  return pages
    .map((page) => {
      const terms = tokens(page.name + ' ' + page.body);
      let score = 0;
      for (const t of q) if (terms.has(t)) score += 1 / Math.sqrt(q.size * terms.size);
      return { page, score };
    })
    .sort((a, b) => b.score - a.score || a.page.name.localeCompare(b.page.name))
    .map((v) => v.page);
}
export async function decide(
  p: Project,
  c: Candidate,
  pages: Map<string, Page>,
  base: string | null,
  ledger: Ledger,
  signal?: AbortSignal,
) {
  const prompt = await readFile(join(assetsRoot(), 'collector', 'personal-experience-manager.md'), 'utf8');
  const projects = new SessionProjects(signal, p);
  const repos = new CodeRepositories(signal);
  const rules = await boundRepositoryDirectories(p);
  const origin = c.repo && 'github.com/' + c.repo.toLowerCase();
  const canonical = origin && (await repos.project(await repos.lookup(origin), rules));
  const documents: Page[] = [];
  for (const page of pages.values()) {
    const origins = experienceRemotes(page.body);
    if (origin && origins.length) {
      const related = await Promise.all(
        origins.map(
          async (remote) =>
            remote === origin ||
            (canonical && (await repos.project(await repos.lookup(remote), rules))?.id === canonical.id),
        ),
      );
      if (!related.some(Boolean)) continue;
    }
    documents.push(page);
  }
  const ids = new Map(documents.map((d) => [d.id, d]));
  const materials = new Map<string, string>([['candidate', c.markdown]]),
    read = new Set<string>();
  const directory = (query: string, offset: number) =>
    rank(query, documents)
      .slice(offset, offset + 24)
      .map((d) => ({
        id: d.id,
        name: d.name,
        preview: redact(d.body).slice(0, 360),
        characters: redact(d.body).length,
      }));
  const initial = directory(c.markdown, 0);
  const full = initial.slice(0, 6).flatMap((item) => {
    const d = ids.get(item.id)!,
      text = redact(d.body);
    if (text.length > 4500) return [];
    materials.set(d.id, text);
    read.add(d.id);
    return [{ ref: d.id, text }];
  });
  const transcript: { query: Query; result: unknown }[] = [];
  const receipts = new Map<string, [number, number][]>(),
    sessions = new Map<string, SessionFile>();
  async function investigate(q: Query) {
    if (
      !Number.isSafeInteger(q.offset) ||
      q.offset < 0 ||
      typeof q.ref !== 'string' ||
      typeof q.query !== 'string'
    )
      throw Error('Manager 查询参数无效。');
    if (q.kind === 'search') return { total: documents.length, items: directory(q.query, q.offset) };
    const d = ids.get(q.ref);
    let ref = q.ref,
      source = '';
    if (q.kind === 'document' && d) source = redact(d.body);
    else if (q.kind === 'history' && d && base) {
      const dir = await mirror(p),
        path = personalPage(p.memberLogin!, d.name);
      if (!q.query)
        return {
          versions: (await git(dir, ['log', '--format=%H', '--max-count=24', base, '--', path]))
            .split('\n')
            .filter(Boolean),
        };
      if (!/^[0-9a-f]{40}$/.test(q.query)) return { error: '指定可达的完整提交版本' };
      await git(dir, ['merge-base', '--is-ancestor', q.query, base]);
      ref = d.id + '@' + q.query;
      source = redact((await gitBytes(dir, ['show', q.query + ':' + path])).toString('utf8'));
    } else if (q.kind === 'session') {
      const previous = Object.values(ledger.runs).find((r) => r.candidate.session === q.ref)?.candidate;
      const linked = documents.some((d) => d.body.includes('Codex 会话 \x60' + q.ref + '\x60'));
      if (q.ref !== c.session && !previous && !linked) return { error: '无本人经验引用的会话' };
      if (!sessions.has(q.ref)) {
        let path = q.ref === c.session ? c.file : previous?.file;
        if (!path)
          for await (const name of codexFiles(signal)) {
            if (name.includes(q.ref)) {
              path = name;
              break;
            }
          }
        if (!path) return { error: '本机缺少该会话' };
        const file = await readSessionFile(path, signal);
        if (file.meta.sessionId !== q.ref || !(await projects.forProject(file.meta)))
          return { error: '会话与项目不符' };
        sessions.set(q.ref, file);
      }
      const result = await readSessionEvidence(sessions.get(q.ref)!, q.offset, q.query, signal);
      if (result.text === undefined) return result;
      const label = 'session:' + q.ref + '@' + result.offset;
      materials.set(label, result.text);
      return { ...result, ref: label };
    } else return { error: '未知引用，或版本不可用' };
    const start = q.offset;
    const end = Math.min(source.length, start + 12000),
      text = source.slice(start, end),
      label = ref + '@' + start;
    materials.set(label, text);
    if (q.kind === 'document' && d) {
      const spans = receipts.get(d.id) ?? [];
      spans.push([start, end]);
      receipts.set(d.id, spans);
      let covered = 0;
      for (const [a, b] of spans.sort((x, y) => x[0] - y[0]))
        if (a <= covered) covered = Math.max(b, covered);
      if (covered >= source.length) {
        read.add(d.id);
        materials.set(d.id, source);
      }
    }
    return { ref: label, text, offset: start, next: end < source.length ? end : null };
  }
  function verify(items: Evidence[]) {
    if (!Array.isArray(items) || !items.length) throw Error('每项决定都需要已读取材料的原文短引。');
    for (const [index, e] of items.entries()) {
      if (typeof e?.ref !== 'string' || !materials.has(e.ref))
        throw Error('第 ' + (index + 1) + ' 条证据使用了未知引用，请从查询结果复制 ref。');
      if (typeof e.quote !== 'string' || !e.quote.trim() || !materials.get(e.ref)!.includes(e.quote)) {
        const quote = typeof e.quote === 'string' ? redact(e.quote).slice(0, 160) : '';
        const matches =
          typeof e.quote === 'string' && e.quote.trim()
            ? [...materials]
                .filter(([, body]) => body.includes(e.quote))
                .slice(0, 3)
                .map(([ref]) => ref)
            : [];
        throw Error(
          '第 ' +
            (index + 1) +
            ' 条证据在 ' +
            redact(e.ref).slice(0, 150) +
            ' 中找不到逐字引文 ' +
            JSON.stringify(quote) +
            '。请从该引用的原文复制连续短句，或改用支持该结论的其他已读材料。' +
            (matches.length ? '该引文可以在以下已读引用中找到：' + matches.join('、') : ''),
        );
      }
    }
  }
  let correction = '';
  const maxRequests = 12;
  for (let round = 0; round < maxRequests; round++) {
    const input = {
      candidate: {
        ref: 'candidate',
        session: c.session,
        repo: c.repo,
        codeProject: canonical || null,
        sessionStartCommit: c.commit,
        markdown: c.markdown,
      },
      wikiVersion: base,
      total: documents.length,
      directory: initial,
      documents: full,
      investigation: transcript,
      remainingRequests: maxRequests - round - 1,
      correction,
    };
    const value = (await requestStructured(
      prompt,
      chunks(JSON.stringify(input)),
      'personal_experience_decision',
      schema,
      signal,
    )) as unknown as Decision;
    try {
      if (
        typeof value.reason !== 'string' ||
        !Array.isArray(value.edits) ||
        !Array.isArray(value.queries) ||
        !Array.isArray(value.conflicts) ||
        Object.values(value).some((v) => typeof v === 'string' && redact(v) !== v)
      )
        throw Error('Manager 决定包含无效或敏感字段。');
      if (
        value.phase === 'inspect' &&
        value.queries.length &&
        value.queries.length <= 16 &&
        !value.edits.length &&
        !value.conflicts.length
      ) {
        for (const query of value.queries) transcript.push({ query, result: await investigate(query) });
        correction = '';
        continue;
      }
      if (value.phase !== 'finish' || value.queries.length) throw Error('Manager 需要明确结束调查。');
      if (!value.reason.trim()) throw Error('Manager 完成时需要说明合入或跳过的理由。');
      const seen = new Set<string>();
      for (const e of value.edits) {
        verify(e.evidence);
        if (
          [e.markdown, e.reason, e.title, ...e.evidence.map((v) => v.quote)].some(
            (s) => typeof s !== 'string' || redact(s) !== s,
          ) ||
          !e.reason?.trim() ||
          !e.title?.trim() ||
          /[\r\n]/.test(e.title) ||
          seen.has(e.target) ||
          !['create', 'update', 'retract'].includes(e.action) ||
          (e.action === 'create' ? !/^new-[1-9]\d*$/.test(e.target) : !read.has(e.target)) ||
          (e.action === 'retract' ? !!e.markdown : !e.markdown?.trim())
        )
          throw Error('改稿目标无效或尚未读完全文，请通过 document 读全文再修改。');
        seen.add(e.target);
      }
      for (const d of value.conflicts) {
        verify(d.evidence);
        if (new Set(d.evidence.map((e) => e.ref + '\\n' + e.quote)).size < 2)
          throw Error('请分别提供双方观察的原文短引。');
        if (
          [...d.options, ...d.observations, d.question, ...d.evidence.map((v) => v.quote)].some(
            (t) => typeof t !== 'string' || redact(t) !== t,
          ) ||
          !['personal', 'team'].includes(d.scope) ||
          !d.question?.trim() ||
          !Array.isArray(d.targets) ||
          d.targets.some((t) => !read.has(t)) ||
          !Array.isArray(d.observations) ||
          d.observations.length < 2 ||
          !Array.isArray(d.options) ||
          !d.options.length
        )
          throw Error('需要列出可核对的争议、已读目标和备选方案。');
      }
      const sources = [...ids.values()]
        .filter((d) => read.has(d.id) || initial.some((row) => row.id === d.id))
        .map((d) => ({
          id: d.id,
          name: d.name,
          hash: experienceDigest(d.body),
          version: d.body === d.remote ? base : null,
          read: read.has(d.id) ? 'full' : 'excerpt',
        }));
      const queries = transcript.map(({ query, result }) => {
        const r = result as {
          ref?: string;
          error?: string;
          found?: boolean;
          text?: string;
          next?: number;
          items?: { id: string }[];
          versions?: string[];
        };
        return {
          ...query,
          receipt: {
            ref: r.ref,
            error: r.error,
            found: r.found,
            characters: r.text?.length,
            next: r.next,
            matches: r.items?.map((i) => i.id),
            versions: r.versions,
          },
        };
      });
      return { decision: value, queries, sources };
    } catch (e) {
      correction = (e as Error).message;
      if (round === maxRequests - 1) throw e;
    }
  }
  throw Error('Manager 尚未完成调查。候选已保存，可以重试。');
}
