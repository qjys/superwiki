import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { draftPath } from './drafts.js';
import { snapshotState } from './knowledge.js';
import { atomicWrite, local, locked, maybeRead, readJson, writeNewFile, type Project } from './local.js';
import { submissionStateFile, type Submission } from './submission-state.js';
import { memberInbox } from './wiki-format.js';
import { repositoryFileUrl } from './wiki-links.js';

export interface CollectedDraft {
  id: string;
  hash: string;
  reference?: string;
}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export async function saveCollectedDraft(
  project: Project,
  id: string,
  markdown: string,
  version: string,
  previous: CollectedDraft | undefined,
  journal: { target?: CollectedDraft; prepare(target: CollectedDraft): Promise<void> },
) {
  const login = project.memberLogin;
  if (!login) throw Error('只读接入不能保存成员经验。');
  const inbox = await local(project, 'members', login, 'inbox');
  const snapshot = await snapshotState(project);
  // Choose and install under the same lock used by draft editing and publication.
  async function install(
    targetId: string,
    reference?: string,
  ): Promise<{ draft: CollectedDraft } | { supplement: string }> {
    const target = await draftPath(project, join(inbox, targetId + '.md'));
    const body = reference ? markdown.trimEnd() + '\n\n补充材料来源：' + reference + '\n' : markdown;
    const draft = { id: targetId, hash: digest(body), reference };
    return locked(await submissionStateFile(project, target, 'lock'), async () => {
      const original = await maybeRead(target.entry);
      const receipt = await readJson<Submission>(await submissionStateFile(project, target, 'receipt'));
      const publishing = await maybeRead(await submissionStateFile(project, target, 'intent'));
      const path = memberInbox(login!) + '/' + targetId + '.md';
      const archived = snapshot && (await maybeRead(await local(project, 'cache', snapshot.commit, path)));
      const edited =
        original &&
        !original.equals(Buffer.from(body)) &&
        (previous?.id !== targetId || digest(original) !== previous.hash);
      if (receipt || publishing || archived || edited) {
        // If the process stopped after installation, an intervening edit or publication
        // belongs to the member. Complete this same target without copying or overwriting it.
        if (journal.target?.id === targetId) return { draft };
        if (targetId !== id) throw Error('补充草稿已被编辑，保留原文件：' + target.entry);
        const url =
          archived && snapshot ? repositoryFileUrl(project.repo, snapshot.commit, path) : receipt?.url;
        return { supplement: url ? '[原投稿](' + url + ')' : (previous?.reference ?? targetId + '.md') };
      }
      if (!journal.target) await journal.prepare(draft);
      if (!original) {
        if (!(await writeNewFile(target.entry, body))) throw Error('草稿正在由其他程序编辑，请重试。');
      } else if (!original.equals(Buffer.from(body))) await atomicWrite(target.entry, body);
      return { draft };
    });
  }
  const first = await install(journal.target?.id ?? id, journal.target?.reference ?? previous?.reference);
  if ('draft' in first) return first.draft;
  const supplement = await install(id.slice(0, 95) + '-' + version.slice(0, 16), first.supplement);
  if ('draft' in supplement) return supplement.draft;
  throw Error('补充草稿无法写入。');
}
