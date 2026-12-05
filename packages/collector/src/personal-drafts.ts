import * as core from '@superwiki/core';
import type { Draft, Preview, Project, Submission, TreeEdit } from '@superwiki/core';
import { active, ledgerPath, readLedger } from './personal-catalog.js';
import { refreshGroup, selectGroup, withLedger } from './personal-store.js';
import type { Group } from './personal-types.js';
import { redact } from './privacy.js';

function paths(p: Project, g: Group) {
  return g.conflict
    ? [core.conflictPath(p.memberLogin!, g.id)]
    : g.changes.map((c) => core.personalPage(p.memberLogin!, c.name));
}
function describe(p: Project, g: Group): Draft {
  const dispute = g.conflict;
  const body = dispute
    ? [
        '# ' + dispute.question,
        ...dispute.observations,
        '## 待决定的方案',
        ...dispute.options,
        '## 双方依据',
        ...dispute.sources,
      ].join('\n\n')
    : g.selected
      ? (g.changes[0].after ?? '')
      : g.changes
          .map((c, i) => '## ' + paths(p, g)[i] + '\n\n' + c.reason + '\n\n' + (c.after ?? '已撤回'))
          .join('\n\n');
  return {
    id: g.id,
    file: g.selected?.file ?? g.id,
    body,
    title: g.title,
    memberEdit: g.memberEdit,
    readOnly: !g.selected,
  };
}
async function view(p: Project, g: Group): Promise<Preview> {
  const d = describe(p, g),
    changed = paths(p, g);
  const changes = g.changes.map((c, i) => ({
    path: changed[i],
    before: c.before,
    localBefore: c.localBefore,
    after: c.after,
    reason: c.reason,
  }));
  return {
    ...d,
    projectDir: p.projectDir,
    repo: p.repo,
    changes,
    base: g.base,
    hash: core.experienceDigest([p.repo, p.memberLogin, g.id, changes, g.conflict]),
    pr: {
      title: g.title.slice(0, 230),
      path: changed.join('\n'),
      login: p.memberLogin!,
      body: g.reason + '\n\n' + changed.map((f) => '• ' + f).join('\n'),
    },
  };
}
export async function listDrafts(dir: string): Promise<Draft[]> {
  const p = await core.binding(dir);
  if (!p.memberLogin) return core.listDrafts(dir);
  const l = await readLedger(await ledgerPath(p)),
    groups = Object.values(l.groups);
  const owned = new Set([
    ...Object.keys(l.projections ?? {}),
    ...groups.flatMap((g) => (g.selected ? [g.selected.file] : [])),
  ]);
  const list = (await core.listDrafts(dir)).filter((d) => !owned.has(d.file));
  for (const g of groups.filter(active)) list.push(describe(p, g));
  return list.sort((a, b) => a.title.localeCompare(b.title));
}
export async function readDraft(dir: string, file: string) {
  const p = await core.binding(dir),
    g = selectGroup(await readLedger(await ledgerPath(p)), file, p.projectDir);
  if (!g) return core.readDraft(dir, file);
  const draft = describe(p, g);
  if (g.selected) {
    const body = await core.maybeRead(g.selected.file);
    if (body) draft.body = body.toString('utf8');
  }
  return draft;
}
export async function saveDraft(dir: string, file: string, body: string, previous?: string) {
  const p = await core.binding(dir),
    g = selectGroup(await readLedger(await ledgerPath(p)), file, p.projectDir);
  if (!g) return core.saveDraft(dir, file, body, previous);
  return withLedger(p, async (l) => {
    const item = selectGroup(l, file, p.projectDir);
    if (!item?.selected || !active(item) || item.intent) throw Error('此变更组当前只支持差异预览。');
    const current = (await core.maybeRead(item.selected.file))?.toString('utf8');
    if (current !== body && current !== previous) throw Error('草稿已被修改，请重新载入并保留你的编辑。');
    await core.atomicWrite(item.selected.file, body);
    return { ...describe(p, item), body };
  });
}
async function selection(dir: string, file: string, remember: boolean) {
  const p = await core.binding(dir);
  if (!selectGroup(await readLedger(await ledgerPath(p)), file, p.projectDir))
    return remember ? core.previewForPublish(dir, file) : core.preview(dir, file);
  await core.sync(dir);
  return withLedger(p, async (l, path) => {
    const g = selectGroup(l, file, p.projectDir);
    if (!g) throw Error('变更已重新分组，请刷新待分享列表。');
    const next = await refreshGroup(p, l, path, g);
    const result = await view(p, next);
    if (remember) {
      next.previewHash = result.hash;
      await core.writeJson(path, l);
    }
    return result;
  });
}
export const preview = (dir: string, file: string) => selection(dir, file, false);
export const previewForPublish = (dir: string, file: string) => selection(dir, file, true);
export async function publish(
  input: Preview | string,
  file?: string,
  progress?: (message: string) => void,
): Promise<Submission> {
  const expected = typeof input === 'string' ? undefined : input,
    dir = typeof input === 'string' ? input : input.projectDir,
    selected = expected?.file ?? file;
  if (!selected) return core.publish(input, file, progress);
  const p = await core.binding(dir);
  if (!selectGroup(await readLedger(await ledgerPath(p)), selected, p.projectDir))
    return core.publish(input, file, progress);
  const synced = await core.sync(dir);
  if (synced.stale) throw Error('分享需要读取 Wiki 最新版本，请恢复连接并重试。');
  return withLedger(p, async (l, path) => {
    const found = selectGroup(l, selected, p.projectDir);
    if (!found) throw Error('变更已重新分组，请重新预览。');
    if (found.published) {
      await core.writeJson(
        await core.local(p, 'state', 'submissions', 'inbox.' + p.memberLogin + '.' + found.id + '.json'),
        found.published,
      );
      return found.published;
    }
    const snapshot = await core.snapshotState(p);
    if (!snapshot || snapshot.stale) throw Error('需要最新的团队快照。');
    const mirror = await core.mirror(p);
    if (found.intent && found.intent.base !== snapshot.commit) {
      const branch = 'submissions/' + p.memberLogin + '/' + found.id + '-' + found.intent.tree.slice(0, 12);
      const remote = await core.git(mirror, ['ls-remote', '--refs', 'origin', 'refs/heads/' + branch]);
      const previous = JSON.parse(
        await core.github(p.repo, [
          'pr',
          'list',
          '--head',
          branch,
          '--state',
          'all',
          '--json',
          'headRefName,isCrossRepository',
        ]),
      );
      if (
        !remote &&
        !previous.some(
          (pr: { headRefName: string; isCrossRepository: boolean }) =>
            pr.headRefName === branch && !pr.isCrossRepository,
        )
      ) {
        delete found.intent;
        await core.writeJson(path, l);
      }
    }
    const g = await refreshGroup(p, l, path, found),
      v = await view(p, g);
    if ((expected?.hash ?? g.previewHash) !== v.hash || (expected && expected.repo !== p.repo))
      throw Error('经验或变更组已变化，请重新预览并确认。');
    const login = (await core.currentLogin()).toLowerCase();
    if (login !== p.memberLogin || v.pr?.login !== login) throw Error('当前 GitHub 账号与成员经验不匹配。');
    if (redact(v.body) !== v.body) throw Error('待分享经验包含敏感内容。');
    if (!g.intent) {
      for (const change of g.changes) {
        const archive = await core.local(p, 'cache', snapshot.commit, core.personalPage(login, change.name));
        if (((await core.maybeRead(archive))?.toString('utf8') ?? null) !== change.before)
          throw Error('成员原文在复核时已变化，请重新预览。');
      }
      const edits: TreeEdit[] = g.conflict
        ? [
            {
              path: core.conflictPath(login, g.id),
              body: JSON.stringify(g.conflict, null, 2) + '\n',
              mode: '100644',
            },
          ]
        : g.changes.map((c) =>
            c.after === null
              ? { path: core.personalPage(login, c.name), remove: true }
              : { path: core.personalPage(login, c.name), mode: '100644', body: c.after },
          );
      const tree = await core.writeGitTree(mirror, snapshot.commit, edits);
      g.intent = { base: snapshot.commit, tree, hash: v.hash };
      await core.writeJson(path, l);
    }
    progress?.('正在提交经确认的变更组');
    const intent = g.intent;
    if (intent.hash !== v.hash) throw Error('中断投稿与当前差异不一致。');
    const pr = await core.publishWikiRevision(
      mirror,
      { repo: p.repo, id: g.id, base: intent.base, tree: intent.tree },
      { title: v.pr.title, target: p.repo, description: v.pr.body, login, submission: true },
    );
    const result = {
      repo: p.repo,
      id: g.id,
      number: Number(pr.url.split('/').at(-1)),
      url: pr.url,
      branch: pr.branch,
      hash: v.hash,
      title: v.title,
    };
    g.published = result;
    await core.writeJson(path, l);
    await core.writeJson(
      await core.local(p, 'state', 'submissions', 'inbox.' + login + '.' + g.id + '.json'),
      result,
    );
    return result;
  });
}
