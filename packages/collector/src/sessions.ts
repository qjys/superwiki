import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZstdDecompress } from 'node:zlib';
import { createHash, type Hash } from 'node:crypto';
import {
  findBinding,
  git,
  gitRemoteId,
  knownProjectLocations,
  projectRemote,
  SuperWikiError,
  type Project,
} from '@superwiki/core';

export type RecordValue = Record<string, unknown>;
export function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
}

const maxLine = 1024 * 1024;
async function* lines(path: string, signal?: AbortSignal, limit?: number, prefix?: Hash) {
  const size = (await stat(path)).size;
  if (!size) return;
  const raw = createReadStream(path, { end: size - 1, signal });
  const source = path.endsWith('.zst') ? raw.pipe(createZstdDecompress()) : raw;
  raw.on('error', (error) => source.destroy(error));
  let chunks: Buffer[] = [],
    length = 0,
    end = 0;
  try {
    for await (const buf of source as AsyncIterable<Buffer>) {
      let start = 0;
      while (start < buf.length) {
        const newline = buf.indexOf(10, start);
        const part = buf.subarray(start, newline < 0 ? buf.length : newline + 1);
        length += part.length;
        end += part.length;
        if (limit !== undefined && end > limit) throw Error('Codex 历史边界不在完整记录结尾。');
        prefix?.update(part);
        if (length <= maxLine) chunks.push(part);
        else chunks = [];
        if (newline < 0) break;
        yield { data: chunks.length ? Buffer.concat(chunks) : null, end, complete: true };
        if (end === limit) return;
        length = 0;
        chunks = [];
        start = newline + 1;
      }
    }
    if (limit !== undefined && end !== limit) throw Error('Codex 历史前缀不完整。');
    if (length) yield { data: chunks.length ? Buffer.concat(chunks) : null, end, complete: false };
  } finally {
    source.destroy();
    raw.destroy();
  }
}

interface Header {
  threadId: string;
  sessionId: string;
  cwd: string;
  remote: string | null;
  branch: string;
  ordinal: number;
  inherited: number;
  prefixBytes: number;
  historyThreadId: string;
}
export interface SessionFile {
  path: string;
  meta: Header;
  mtime: number;
}

export async function readSessionFile(path: string, signal?: AbortSignal): Promise<SessionFile> {
  if (!/\.jsonl(?:\.zst)?$/i.test(path)) throw Error('请指定 Codex .jsonl 或 .jsonl.zst 会话文件。');
  const info = await stat(path);
  if (!info.isFile()) throw Error('Codex 会话路径必须是文件。');
  for await (const line of lines(path, signal)) {
    let event: RecordValue = {};
    try {
      event = record(JSON.parse(line.data?.toString('utf8').replace(/^\uFEFF/, '') ?? ''));
    } catch {
      break;
    }
    const p = record(event.payload),
      g = record(p.git);
    const id = p.id,
      session = p.session_id ?? id;
    const valid = (v: unknown): v is string => typeof v === 'string' && /^[a-z\d_-]{1,128}$/i.test(v);
    if (event.type !== 'session_meta' || !valid(id) || !valid(session) || typeof p.cwd !== 'string') break;
    const base = record(p.history_base),
      ordinal = Number(event.ordinal ?? 0);
    if (
      p.history_base &&
      (!valid(base.thread_id) ||
        !Number.isSafeInteger(ordinal) ||
        ordinal <= 0 ||
        base.end_ordinal_exclusive !== ordinal ||
        !Number.isSafeInteger(base.end_byte_offset) ||
        Number(base.end_byte_offset) <= 0)
    )
      throw Error('Codex 续写历史的边界无效。');
    return {
      path: resolve(path),
      mtime: info.mtimeMs,
      meta: {
        threadId: id,
        sessionId: session,
        cwd: p.cwd,
        remote: gitRemoteId(g.repository_url),
        branch: typeof g.branch === 'string' ? g.branch : '',
        ordinal: p.history_base ? ordinal : 0,
        // Only the first segment of a fork inherits a different conversation. Later
        // resumptions can name an earlier physical segment of this same logical thread.
        prefixBytes:
          base.thread_id !== id && p.forked_from_ordinal_exclusive === ordinal
            ? 0
            : Number(base.end_byte_offset ?? 0),
        historyThreadId: typeof base.thread_id === 'string' ? base.thread_id : '',
        inherited: Number(p.forked_from_ordinal_exclusive ?? 0),
      },
    };
  }
  throw Error('文件缺少有效的 Codex session_meta 会话头。');
}

async function codeIdentity(dir: string) {
  const [common, remote] = await Promise.all([
    git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    projectRemote(dir),
  ]);
  return { common: await realpath(resolve(dir, common)), remote };
}
function localDirectory(hint: string) {
  if (hint.startsWith('file://')) {
    const url = URL.parse(hint);
    if (!url || (url.host && url.host !== 'localhost')) return null;
    try {
      hint = fileURLToPath(url);
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') hint = hint.replace(/^\/mnt\/([a-z])\//i, '$1:/');
  return isAbsolute(hint) ? hint : null;
}

async function uniqueBinding(dirs: string[], remote: string | null, common?: string) {
  let found: { project: Project; remote: string | null } | undefined;
  for (const dir of new Set(dirs)) {
    const identity = await codeIdentity(dir).catch(() => null);
    if (!identity || (common && identity.common !== common) || (remote && identity.remote !== remote))
      continue;
    const project = await findBinding(dir);
    if (!project || relative(project.projectDir, await realpath(dir)) !== '') continue;
    if (found && found.project.projectDir !== project.projectDir)
      throw new SuperWikiError(
        'INVALID_ARGUMENT',
        '同一代码仓库有多个已接入的检出，无法确定成员 Inbox。请在会话原检出接入对应的团队 Wiki。',
      );
    found = { project, remote: identity.remote };
  }
  return found;
}

export async function sessionProject(meta: Header) {
  const cwd = localDirectory(meta.cwd);
  const identity = cwd ? await codeIdentity(cwd).catch(() => null) : null;
  const remote = meta.remote ?? identity?.remote ?? null;
  if (cwd && identity) {
    if (meta.remote && identity.remote && meta.remote !== identity.remote)
      throw new SuperWikiError('INVALID_ARGUMENT', 'Codex 会话记录的代码仓库与原工作目录的当前仓库不匹配。');
    const project = await findBinding(cwd);
    if (project) return { project, remote: identity.remote };
    const list = await git(cwd, ['worktree', 'list', '--porcelain', '-z']);
    const dirs = list
      .split('\0')
      .filter((field) => field.startsWith('worktree '))
      .map((field) => field.slice(9));
    const linked = await uniqueBinding(dirs, remote, identity.common);
    if (linked) return linked;
  }
  if (remote) {
    const registered = await uniqueBinding(await knownProjectLocations(remote), remote);
    if (registered) return registered;
  }
  throw new SuperWikiError(
    'PROJECT_NOT_JOINED',
    '未找到这条 Codex 会话所属代码项目的 Wiki 绑定。请在该项目的本地检出执行 superwiki project join <owner/wiki> 后重试。',
  );
}

export async function projectMatcher(dir: string) {
  const identity = await codeIdentity(dir);
  const cache = new Map<string, boolean>();
  async function matches(meta: Header) {
    if (identity.remote && meta.remote && identity.remote !== meta.remote) return false;
    const cwd = localDirectory(meta.cwd);
    const key = JSON.stringify([cwd, meta.remote]);
    if (cache.has(key)) return cache.get(key)!;
    const actual = cwd ? await codeIdentity(cwd).catch(() => null) : null;
    const match = actual
      ? actual.common === identity.common || (!!identity.remote && actual.remote === identity.remote)
      : !!identity.remote && meta.remote === identity.remote;
    cache.set(key, match);
    return match;
  }
  return { remote: identity.remote, matches };
}

async function* files(dir: string, recursive: boolean, signal?: AbortSignal): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(dir, entry.name);
    if (recursive && entry.isDirectory()) yield* files(path, true, signal);
    else if (entry.isFile() && /\.jsonl(?:\.zst)?$/i.test(entry.name)) yield path;
  }
}
export async function* codexFiles(signal?: AbortSignal) {
  const home = process.env.SUPERWIKI_CODEX_TRACE_HOME || process.env.CODEX_HOME || join(homedir(), '.codex');
  for (const folder of ['sessions', 'archived_sessions']) yield* files(join(home, folder), true, signal);
}

async function history(file: SessionFile, signal?: AbortSignal) {
  const chain = [{ file, limit: undefined as number | undefined }];
  if (!file.meta.prefixBytes) return chain;
  const candidates: SessionFile[] = [];
  const paths = new Set<string>();
  for await (const path of files(dirname(file.path), false, signal)) paths.add(path);
  for await (const path of codexFiles(signal)) if (path.includes(file.meta.threadId)) paths.add(path);
  paths.delete(file.path);
  for (const path of paths) {
    const other = await readSessionFile(path, signal).catch(() => null);
    if (other?.meta.threadId === file.meta.threadId && other.meta.sessionId === file.meta.sessionId)
      candidates.push(other);
  }
  for (let child = file; child.meta.prefixBytes;) {
    let parent: SessionFile | undefined,
      prefixHash = '';
    for (const other of candidates
      .filter((p) => {
        if (p.meta.ordinal >= child.meta.ordinal) return false;
        const reference = child.meta.historyThreadId;
        if (reference === child.meta.threadId) return true;
        const name = basename(p.path).replace(/\.jsonl(?:\.zst)?$/i, '');
        return name.endsWith('-' + child.meta.threadId + '_' + reference);
      })
      .sort((a, b) => b.meta.ordinal - a.meta.ordinal)) {
      if (parent && parent.meta.ordinal !== other.meta.ordinal) break;
      const hash = createHash('sha256');
      let ordinal = other.meta.ordinal - 1;
      try {
        for await (const row of lines(other.path, signal, child.meta.prefixBytes, hash)) {
          ordinal++;
          if (
            row.end === child.meta.prefixBytes &&
            row.data &&
            JSON.parse(row.data.toString()).ordinal !== ordinal
          )
            throw Error('Codex 历史记录序号不连续。');
        }
      } catch {
        signal?.throwIfAborted();
        continue;
      }
      if (ordinal !== child.meta.ordinal - 1) continue;
      const digest = hash.digest('hex');
      if (parent && digest !== prefixHash) throw Error('同一 Codex 线程存在不一致的历史前缀。');
      parent = other;
      prefixHash = digest;
    }
    if (!parent) throw Error('缺少 Codex 续写引用的历史分段，请同时提供原始归档。');
    chain.unshift({ file: parent, limit: child.meta.prefixBytes });
    child = parent;
  }
  return chain;
}

export async function* sessionEvents(file: SessionFile, signal?: AbortSignal) {
  for (const part of await history(file, signal)) {
    let lineNumber = 0;
    for await (const line of lines(part.file.path, signal, part.limit)) {
      lineNumber++;
      if (!line.data || lineNumber === 1) continue;
      const text = line.data.toString('utf8').trim();
      if (!text) continue;
      let row: RecordValue;
      try {
        row = record(JSON.parse(text));
      } catch {
        if (!line.complete) break;
        throw Error('Codex JSONL 第 ' + lineNumber + ' 行格式无效。');
      }
      if (file.meta.inherited && typeof row.ordinal === 'number' && row.ordinal < file.meta.inherited)
        continue;
      yield row;
    }
  }
}
