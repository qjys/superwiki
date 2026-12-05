import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  binding,
  findBinding,
  git,
  local,
  locked,
  readJson,
  saveCollectedDraft,
  writeJson,
  type CollectedDraft,
  type Project,
} from '@superwiki/core';
import { extract } from './model.js';
import { renderSession } from './render.js';
import { codexFiles, localDirectory, projectMatcher, readSessionFile, type SessionFile } from './sessions.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
interface Progress {
  completed: Record<string, string | null>;
  draft?: CollectedDraft;
  summaryHash?: string;
  pending?: { version: string; markdown: string; slug: string; target?: CollectedDraft };
}
export interface Collection {
  sessionId: string;
  threadId: string;
  status: 'created' | 'updated' | 'empty' | 'unchanged';
  draftPath: string | null;
}
async function collectBound(
  project: Project,
  file: SessionFile,
  remote: string | null,
  signal?: AbortSignal,
): Promise<Collection> {
  const login = project.memberLogin;
  if (!login) throw Error('当前项目为只读接入，请以成员身份加入团队 Wiki。');
  const { threadId, sessionId } = file.meta;
  // The checked-out project supplies the canonical slug after its identity has been matched to the session.
  const codeRepo = /^github\.com\/([a-z\d-]+\/[a-z\d._-]+)$/i.exec(remote ?? '')?.[1];
  const key = hash(JSON.stringify([project.repo.toLowerCase(), login.toLowerCase(), threadId]));
  const state = await local(project, 'state', 'collector', key + '.json');
  const inbox = await local(project, 'members', login, 'inbox');
  const result = (status: Collection['status'], id: string | null): Collection => ({
    sessionId,
    threadId,
    status,
    draftPath: id ? join(inbox, id + '.md') : null,
  });
  return locked(state + '.lock', async () => {
    signal?.throwIfAborted();
    const progress: Progress = (await readJson<Progress>(state)) ?? { completed: {} };
    async function finish(): Promise<Collection> {
      const pending = progress.pending!;
      const { version, markdown, slug } = pending;
      signal?.throwIfAborted();
      const now = await binding(project.projectDir);
      if (now.repo !== project.repo || now.memberLogin !== login)
        throw Error('采集期间项目绑定已改变，请重新执行。');
      let status: Collection['status'] = 'empty',
        dest: string | null = null;
      if (markdown) {
        const old = progress.draft,
          summaryHash = hash(markdown);
        if (summaryHash === progress.summaryHash && old) {
          status = 'unchanged';
          dest = old.id;
        } else {
          const id = old?.id ?? 'experience-' + hash(threadId).slice(0, 16) + '-' + slug.slice(0, 60);
          progress.draft = await saveCollectedDraft(project, id, markdown, version, old, {
            target: pending.target,
            prepare: async (target) => {
              pending.target = target;
              await writeJson(state, progress);
            },
          });
          progress.summaryHash = summaryHash;
          dest = progress.draft.id;
          status = old?.id === dest ? 'updated' : 'created';
        }
      }
      progress.completed[version] = dest;
      delete progress.pending;
      await writeJson(state, progress);
      return result(status, dest);
    }
    const resumed = progress.pending?.version;
    const recovered = progress.pending ? await finish() : undefined;
    const rendered = await renderSession(file, signal);
    const version = hash(
      JSON.stringify([
        threadId,
        sessionId,
        codeRepo,
        basename(file.meta.cwd.replaceAll('\\', '/')),
        file.meta.branch,
        rendered,
      ]),
    );
    if (resumed === version && recovered) return recovered;
    if (Object.hasOwn(progress.completed, version)) return result('unchanged', progress.completed[version]);
    const experience = await extract(file, rendered, signal);
    const source =
      '来源：Codex 会话 `' +
      sessionId +
      '`' +
      (threadId === sessionId ? '' : '，线程 `' + threadId + '`') +
      '。';
    const repository = codeRepo
      ? '\n\n代码仓库：[' + codeRepo + '](https://github.com/' + codeRepo + ')。'
      : '';
    const markdown = experience.summary
      ? experience.summary.trimEnd() + '\n\n' + source + repository + '\n'
      : '';
    progress.pending = { version, markdown, slug: experience.slug };
    await writeJson(state, progress);
    return finish();
  });
}

export async function collectSession(projectDir: string | undefined, path: string, signal?: AbortSignal) {
  const file = await readSessionFile(path, signal);
  const cwd = process.cwd();
  const boundHere =
    !projectDir && (await git(cwd, ['rev-parse', '--is-inside-work-tree']).catch(() => null))
      ? await findBinding(cwd)
      : null;
  const directory = projectDir ?? localDirectory(file.meta.cwd);
  if (!boundHere && !directory) throw Error('无法从会话定位本地代码项目，请使用 --project 指定检出。');
  const project = boundHere ?? (await binding(directory!));
  const identity = await projectMatcher(project.projectDir);
  if (!(await identity.matches(file.meta))) throw Error('Codex 会话与绑定的代码项目不匹配。');
  return collectBound(project, file, identity.remote, signal);
}

export async function collectRecentSessions(projectDir: string, since: string, signal?: AbortSignal) {
  const project = await binding(projectDir),
    identity = await projectMatcher(project.projectDir);
  const threshold = Date.parse(since);
  if (!Number.isFinite(threshold)) throw Error('会话发现起点不是有效时间。');
  const latest = new Map<string, SessionFile>();
  for await (const path of codexFiles(signal)) {
    const info = await stat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (!info || info.mtimeMs < threshold) continue;
    const file = await readSessionFile(path, signal).catch((error: Error) => {
      signal?.throwIfAborted();
      if (error.message.includes('session_meta')) return null;
      throw error;
    });
    if (!file || !(await identity.matches(file.meta))) continue;
    const old = latest.get(file.meta.threadId);
    if (
      !old ||
      file.meta.ordinal > old.meta.ordinal ||
      (file.meta.ordinal === old.meta.ordinal && file.mtime > old.mtime)
    )
      latest.set(file.meta.threadId, file);
  }
  const results: Collection[] = [],
    failures: string[] = [];
  for (const file of latest.values()) {
    try {
      results.push(await collectBound(project, file, identity.remote, signal));
    } catch (error) {
      signal?.throwIfAborted();
      failures.push(file.meta.threadId + '：' + (error as Error).message);
    }
  }
  if (failures.length) throw Error(failures.join('\n'));
  return results;
}
