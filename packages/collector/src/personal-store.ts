import { basename, resolve } from 'node:path';
import {
  binding,
  checkConflict,
  experienceDigest,
  local,
  locked,
  maybeRead,
  personalPage,
  repositoryFileUrl,
  experienceOrigins,
  writeJson,
  writeNewFile,
  type Project,
} from '@superwiki/core';
import { active, catalog, ledgerPath, overlay, readLedger, stageFile } from './personal-catalog.js';
import { decide } from './personal-manager.js';
import type { Candidate, Change, Decision, Group, Ledger, Page, View, Evidence } from './personal-types.js';

const id = (prefix: string, value: unknown) => prefix + experienceDigest(value).slice(0, 24);
export async function withLedger<T>(p: Project, fn: (ledger: Ledger, path: string) => Promise<T>) {
  const path = await ledgerPath(p);
  return locked(path + '.lock', async () => fn(await readLedger(path), path));
}
async function install(g: Group) {
  if (g.selected && active(g) && g.changes[0]?.after) await writeNewFile(g.selected.file, g.changes[0].after);
}
function citation(c: Candidate, ref: string, docs: Page[], p: Project, base: string | null) {
  if (ref === 'candidate' || ref.startsWith('session:'))
    return 'Codex 会话 \x60' + (ref === 'candidate' ? c.session : ref.slice(8).split('@')[0]) + '\x60';
  const [doc, revision] = ref.split('@'),
    d = docs.find((item) => item.id === doc);
  if (!d) throw Error('未知经验引用。');
  const commit = revision && /^[a-f0-9]{40}$/.test(revision) ? revision : base;
  return commit &&
    ((revision && /^[a-f0-9]{40}$/.test(revision)) || (d.remote !== null && d.body === d.remote))
    ? '[' + d.name + '](' + repositoryFileUrl(p.repo, commit, personalPage(p.memberLogin!, d.name)) + ')'
    : d.name + '（本地版本 ' + experienceDigest(d.body).slice(0, 12) + '）';
}
function withSources(body: string, old: string, sources: string[], candidate: Candidate) {
  const session = candidate.session;
  const origins = [...experienceOrigins(old), ...experienceOrigins(candidate.markdown)].map(
    (item) => item.line,
  );
  for (const origin of new Set(origins)) if (!body.includes(origin)) body = body.trimEnd() + '\n\n' + origin;
  const refs = new Set(old.match(/https:\/\/[^\s)>\]]+|Codex 会话 \x60[a-z\d_-]+\x60/gi) ?? []);
  const missing = [...refs].filter((s) => !body.includes(s));
  for (const line of old.split('\n'))
    if (line.includes(' — ') && line.length < 4000 && !body.includes(line)) missing.push(line);
  if (!body.includes(session)) missing.push('来源：Codex 会话 \x60' + session + '\x60。');
  if (missing.length) body = body.trimEnd() + '\n\n' + missing.join('\n\n');
  for (const source of sources) if (!body.includes(source)) body = body.trimEnd() + '\n\n' + source;
  return body.trimEnd() + '\n';
}
async function plan(
  p: Project,
  c: Candidate,
  ledger: Ledger,
  view: View,
  pages: Map<string, Page>,
  decision: Decision,
) {
  const docs = [...pages.values()],
    names = new Map(docs.map((d) => [d.id, d.name])),
    used = new Set(docs.map((d) => d.name.toLowerCase()));
  for (const e of decision.edits.filter((e) => e.action === 'create')) {
    let n = 0,
      name = '';
    do {
      name =
        'experience-' +
        experienceDigest([c.key, e.target, n++]).slice(0, 16) +
        '-' +
        c.slug.slice(0, 50) +
        '.md';
    } while (used.has(name.toLowerCase()));
    used.add(name.toLowerCase());
    names.set(e.target, name);
  }
  const login = p.memberLogin!,
    changes = new Map<string, Change>(),
    related = new Set<Group>();
  const cite = (e: Evidence) => citation(c, e.ref, docs, p, view.base) + ' — ' + e.quote;
  const sole = decision.edits.length === 1 ? decision.edits[0] : undefined;
  const intact =
    sole?.action === 'create' &&
    !decision.conflicts.length &&
    sole.evidence.every((item) => item.ref === 'candidate');
  for (const e of decision.edits) {
    const name = names.get(e.target)!,
      d = pages.get(name),
      prior = d?.group && ledger.groups[d.group];
    if (prior && active(prior)) related.add(prior);
    const content = e.markdown.replace(/\]\(experience:([^)]+)\)/g, (_match, target: string) => {
      const path = names.get(target);
      if (!path) throw Error('经验中有未分配的链接。');
      return '](' + encodeURIComponent(path) + ')';
    });
    // Keep former inbound links and make retractions explicit to readers of old bookmarks.
    const forward =
      e.action === 'retract'
        ? decision.edits
            .filter((other) => other.action !== 'retract')
            .map((other) => '[' + other.title + '](' + encodeURIComponent(names.get(other.target)!) + ')')
            .join(' · ')
        : '';
    // The extractor has already scoped a self-contained experience. A filing decision
    // backed only by that same candidate cannot introduce new instructions or findings.
    const body = intact
      ? c.markdown
      : e.action === 'retract'
        ? '# ' + e.title + '\n\n已撤回。' + e.reason + (forward ? '\n\n相关经验：' + forward : '')
        : content;
    const after = intact
      ? c.markdown.trimEnd() + '\n'
      : withSources(body, d?.body ?? '', e.evidence.map(cite), c);
    if (after !== d?.body)
      changes.set(name, {
        name,
        before: d?.remote ?? null,
        localBefore: d && d.body !== d.remote ? d.body : undefined,
        after,
        reason: e.reason,
        evidence: e.evidence,
      });
  }
  const groups: Group[] = [];
  if (changes.size) {
    const keys = [...new Set([...related].flatMap((g) => g.keys).concat(c.key))].sort();
    const group: Group = {
      id: id('pe-', keys),
      keys,
      title: intact ? (c.markdown.match(/^#\s+(.+)$/m)?.[1] ?? c.slug) : decision.edits[0].title,
      reason: decision.reason,
      changes: [],
      base: view.base,
      basis: view.fingerprint,
    };
    for (const g of related)
      for (const old of g.changes) if (!changes.has(old.name)) changes.set(old.name, old);
    group.changes = [...changes.values()];
    if (group.changes.length === 1) {
      const change = group.changes[0],
        inbox = await local(p, 'members', login, 'inbox', change.name);
      const existing = await maybeRead(inbox);
      const file =
        (existing === null && change.before === null) || existing?.toString('utf8') === change.after
          ? inbox
          : await stageFile(p, group.id + '-' + experienceDigest(change.after).slice(0, 12), change.name);
      group.selected = { file };
    }
    groups.push(group);
  }
  for (const dispute of decision.conflicts) {
    const conflictId = id('pc-', [
      c.key,
      dispute.scope,
      [...dispute.targets].sort(),
      decision.conflicts.indexOf(dispute),
    ]);
    if (ledger.groups[conflictId]?.published) continue;
    const conflict = checkConflict(
      {
        id: conflictId,
        login,
        scope: dispute.scope,
        question: dispute.question,
        observations: dispute.observations,
        options: dispute.options,
        sources: dispute.evidence.map(cite),
        targets: dispute.targets.map((ref) => personalPage(login, names.get(ref)!)),
      },
      login,
      conflictId,
    );
    groups.push({
      id: conflictId,
      keys: [c.key],
      title: conflict.question,
      reason: decision.reason,
      changes: [],
      base: view.base,
      basis: view.fingerprint,
      conflict,
    });
  }
  return { groups, related };
}
export async function adjudicate(
  p: Project,
  c: Candidate,
  ledger: Ledger,
  path: string,
  signal?: AbortSignal,
  force = false,
) {
  if (!force && ledger.runs[c.key]) {
    for (const id of ledger.runs[c.key].groups) {
      const g = ledger.groups[id];
      if (g) await install(g);
    }
    return ledger.runs[c.key];
  }
  const view = await catalog(p, ledger),
    pages = overlay(view, Object.values(ledger.groups));
  const { decision, queries, sources } = await decide(p, c, pages, view.base, ledger, signal);
  const { groups, related } = await plan(p, c, ledger, view, pages, decision);
  const bindingNow = await binding(p.projectDir);
  if (bindingNow.repo !== p.repo || bindingNow.memberLogin !== p.memberLogin)
    throw Error('成员或 Wiki 绑定已更改。');
  if ((await catalog(p, ledger)).fingerprint !== view.fingerprint)
    throw Error('调查期间个人经验发生了变化，请重试；候选已保存。');
  const run = { candidate: c, groups: groups.map((g) => g.id), reason: decision.reason, queries, sources };
  for (const old of related) {
    old.obsolete = true;
    for (const key of old.keys) {
      const r = ledger.runs[key];
      if (r) r.groups = [...new Set(r.groups.flatMap((i) => (i === old.id ? [groups[0].id] : [i])))];
    }
  }
  for (const g of groups) {
    ledger.groups[g.id] = g;
    if (g.selected)
      (ledger.projections ??= {})[g.selected.file] = {
        name: g.changes[0].name,
        hash: experienceDigest(g.changes[0].after),
        group: g.id,
      };
    for (const change of g.changes) {
      const original = pages.get(change.name);
      if (original?.localFile)
        (ledger.projections ??= {})[original.localFile] = {
          name: change.name,
          hash: experienceDigest(original.body),
          source: true,
          group: g.id,
        };
    }
  }
  const former = ledger.runs[c.key];
  if (former)
    for (const groupId of former.groups) {
      const g = ledger.groups[groupId];
      if (!g || run.groups.includes(groupId)) continue;
      if (g.published) run.groups.push(groupId);
      else if (force && g.keys.every((key) => key === c.key)) g.obsolete = true;
    }
  ledger.runs[c.key] = run;
  if (!force) {
    await writeJson(path, ledger);
    for (const g of groups) await install(g);
  }
  return run;
}
export async function manageCandidate(p: Project, c: Candidate, signal?: AbortSignal) {
  return withLedger(p, async (l, path) => {
    const r = await adjudicate(p, c, l, path, signal);
    return outcome(l, r);
  });
}
export function outcome(l: Ledger, r: Ledger['runs'][string]) {
  const groups = r.groups.map((id) => l.groups[id]).filter((g) => g && !g.obsolete);
  const normal = groups.filter((g) => !g.conflict),
    draftPath = normal.length === 1 ? (normal[0].selected?.file ?? null) : null;
  return {
    status: (!groups.length
      ? 'skipped'
      : normal.some((g) => g.changes.some((change) => change.before !== null))
        ? 'updated'
        : 'created') as 'skipped' | 'updated' | 'created',
    draftPath,
    changeSets: normal.map((g) => ({ id: g.id, files: g.changes.map((c) => c.name), reason: g.reason })),
    conflicts: groups.flatMap((g) => (g.conflict ? [{ id: g.id, question: g.conflict.question }] : [])),
    reason: r.reason,
  };
}
export async function refreshGroup(p: Project, l: Ledger, path: string, g: Group) {
  if (!active(g) || g.intent) return g;
  const current = await catalog(p, l);
  if (current.fingerprint === g.basis) return g;
  // Re-evaluate original candidates in order, ignoring proposals invalidated by this snapshot.
  const keys = g.keys.slice().sort((a, b) => Object.keys(l.runs).indexOf(a) - Object.keys(l.runs).indexOf(b));
  // Work on a copy. A transient model failure leaves the last complete proposal and all candidates intact.
  const next: Ledger = structuredClone(l);
  next.groups[g.id].obsolete = true;

  let last: string[] = [];
  for (const key of keys) {
    const run = await adjudicate(p, next.runs[key].candidate, next, path, undefined, true);
    last = run.groups;
  }
  Object.assign(l, next);
  let replacement = last.map((id) => l.groups[id]).find((x) => !!x.conflict === !!g.conflict);
  if (!replacement && g.selected) {
    const edited = (await maybeRead(g.selected.file))?.toString('utf8'),
      previous = g.changes[0];
    if (
      edited &&
      edited !== previous.after &&
      ![...current.pages.values()].some((p) => p.remote?.trim() === edited.trim())
    ) {
      // A candidate may be redundant even when a member's independent edits still need a decision.
      const retained: Group = {
        ...g,
        obsolete: false,
        memberEdit: true,
        previewHash: undefined,
        reason: 'Manager 已跳过候选。请核对成员另外编辑的正文及远端版本，再决定是否分享。',
        base: current.base,
        basis: current.fingerprint,
        changes: [
          {
            ...previous,
            before: current.pages.get(previous.name)?.remote ?? null,
            after: edited,
            reason: '保留成员编辑的原文。',
          },
        ],
      };
      l.groups[g.id] = retained;
      for (const key of g.keys) {
        if (!l.runs[key].groups.includes(g.id)) l.runs[key].groups.push(g.id);
      }
      retained.basis = (await catalog(p, l)).fingerprint;
      replacement = retained;
    }
  }
  await writeJson(path, l);
  for (const nextGroup of Object.values(l.groups).filter(active)) await install(nextGroup);
  if (!replacement) throw Error('复核最新个人经验后，此项已跳过或重新分组。请查看待分享列表。');
  return replacement;
}
export function selectGroup(l: Ledger, input: string, projectDir: string) {
  const live = Object.values(l.groups).filter((g) => !g.obsolete);
  if (l.groups[input]) {
    if (l.groups[input].obsolete) throw Error('此项已被后续改稿取代，请刷新待分享列表。');
    return l.groups[input];
  }
  const canonical = (s: string) => {
    const path = resolve(projectDir, s);
    return process.platform === 'win32' ? path.toLowerCase() : path;
  };
  const qualified = /[\\\\/]/.test(input);
  const projection = qualified
    ? Object.entries(l.projections ?? {}).find(([file]) => canonical(file) === canonical(input))?.[1]
    : undefined;
  const match =
    live.find((g) => g.id === projection?.group) ||
    live.findLast(
      (g) =>
        g.selected &&
        (qualified
          ? canonical(g.selected.file) === canonical(input)
          : [input, input + '.md'].includes(basename(g.selected.file))),
    );
  if (!match && projection) throw Error('此项已经跳过或被后续改稿取代，请刷新待分享列表。');
  return match;
}
