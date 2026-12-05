import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { git, gitBytes, github } from './adapters.js';
import { local, maybeRead, readJson, writeJson, type Project } from './local.js';
import { snapshotState } from './knowledge.js';
import { validWikiSegment } from './wiki-format.js';

export const projectsHome = () =>
  process.env.SUPERWIKI_PROJECTS_HOME || join(homedir(), '.superwiki', 'projects');
export const repositoryIndex = 'wiki/repos/index.md';
export interface CodeRepository {
  id: number;
  name: string;
}
interface Network {
  actual: CodeRepository;
  source: CodeRepository;
  parent: CodeRepository | null;
}
export interface CodeProject extends CodeRepository {
  directory?: string;
}

const slug = /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i;
export function githubCodeName(remote: string | null) {
  const name = remote?.startsWith('github.com/') ? remote.slice(11) : '';
  return slug.test(name) ? name : null;
}
function repository(value: unknown): CodeRepository | null {
  if (!value || typeof value !== 'object') return null;
  const { id, full_name: name } = value as { id?: number; full_name?: string };
  return id && Number.isSafeInteger(id) && id > 0 && typeof name === 'string' && slug.test(name)
    ? { id, name }
    : null;
}
function network(value: unknown): Network | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as { fork?: boolean; parent?: unknown; source?: unknown };
  const actual = repository(row);
  if (!actual) return null;
  if (row.fork === false) return { actual, source: actual, parent: null };
  const source = repository(row.source),
    parent = repository(row.parent);
  return row.fork === true && source && actual.id !== source.id ? { actual, parent, source } : null;
}

// The marker is maintained in the team's versioned Markdown index. An explicit
// downstream ID applies to its own descendants, before the network root.
function* proseLines(markdown: string) {
  let fence = '';
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = '';
    } else if (marker) fence = marker[1]!;
    else if (!/^(?: {4}|\t)/.test(line)) yield line;
  }
}
export function repositoryDirectories(markdown: string) {
  const directories = new Map<number, string>();
  const used = new Set<string>();
  for (const line of proseLines(markdown)) {
    if (!line.trimStart().startsWith('<!-- superwiki-project:')) continue;
    const match = /^\s*<!-- superwiki-project:\s*github\.com:([1-9]\d*)\s+(.+?)\s*-->\s*$/.exec(line);
    const id = Number(match?.[1]),
      dir = match?.[2] ?? '';
    const key = dir.normalize('NFC').toLowerCase();
    if (
      !Number.isSafeInteger(id) ||
      !validWikiSegment(dir) ||
      dir.includes('/') ||
      key === 'index.md' ||
      directories.has(id) ||
      used.has(key)
    )
      throw Error('wiki/repos/index.md 的 superwiki-project 仓库 ID 或目录无效或重复。');
    directories.set(id, dir);
    used.add(key);
  }
  return directories;
}
export async function boundRepositoryDirectories(p: Project) {
  const snap = await snapshotState(p);
  if (!snap || !(await maybeRead(await local(p, 'wiki-git', '.git', 'HEAD'))))
    return new Map<number, string>();
  const dir = await local(p, 'wiki-git');
  const entry = await git(dir, ['ls-tree', snap.commit, '--', repositoryIndex]);
  if (!entry) return new Map<number, string>();
  const blob = /^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(entry);
  if (!blob) throw Error('代码仓库索引必须是普通文件。');
  return repositoryDirectories((await gitBytes(dir, ['cat-file', 'blob', blob[1]!])).toString());
}

// A resolver is scoped to one join, collection or Dreaming run. Negative
// lookups stay in this run. Only verified GitHub metadata is saved for offline use.
export class CodeRepositories {
  private readonly pending = new Map<string, Promise<Network | null>>();
  constructor(private readonly signal?: AbortSignal) {}
  lookup(remote: string | null) {
    const name = githubCodeName(remote)?.toLowerCase();
    if (!name) return Promise.resolve(null);
    let result = this.pending.get(name);
    if (!result) {
      result = this.fetch(name);
      this.pending.set(name, result);
    }
    return result;
  }
  private async fetch(name: string) {
    const file = join(
      projectsHome(),
      'github-metadata',
      createHash('sha256').update(name).digest('hex') + '.json',
    );
    const saved = await readJson<{ at: number; metadata: unknown }>(file).catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const previous = network(saved?.metadata);
    if (previous && saved && Date.now() - saved.at < 24 * 60 * 60 * 1000) return previous;
    let metadata: unknown;
    try {
      const filter = '{id,full_name,fork,parent:(.parent|{id,full_name}),source:(.source|{id,full_name})}';
      metadata = JSON.parse(
        await github(name, ['api', 'repos/' + name, '--hostname', 'github.com', '--jq', filter], {
          signal: this.signal,
          timeout: 6000,
        }),
      );
    } catch {
      this.signal?.throwIfAborted();
      return previous;
    }
    const verified = network(metadata);
    if (verified) await writeJson(file, { at: Date.now(), metadata });
    return verified;
  }
  async project(info: Network | null, directories: Map<number, string>): Promise<CodeProject | null> {
    if (!info) return null;
    let node = info;
    const visited = new Set<number>();
    const hasDownstream = [...directories.keys()].some((id) => id !== info.source.id);
    while (hasDownstream && node.actual.id !== info.source.id) {
      const directory = directories.get(node.actual.id);
      if (directory) return { ...node.actual, directory };
      const parent = node.parent;
      if (!parent) return null;
      if (parent.id === info.source.id) break;
      const parentDir = directories.get(parent.id);
      if (parentDir) return { ...parent, directory: parentDir };
      if (visited.has(parent.id)) return null;
      visited.add(parent.id);
      const next = await this.lookup('github.com/' + parent.name);
      if (!next || next.actual.id !== parent.id || next.source.id !== info.source.id) return null;
      node = next;
    }
    return { ...info.source, directory: directories.get(info.source.id) };
  }
}

// Accept the Collector's explicit source field, including pre-fork-aware drafts.
// Other GitHub links in the narrative may be dependencies or unrelated examples.
export function experienceOrigins(body: string) {
  const origins: { remote: string; line: string }[] = [];
  for (const line of proseLines(body)) {
    const match = /^代码仓库：\[[^\]\n]+\]\(https:\/\/github\.com\/([^/)\s]+\/[^/)\s]+)\)/.exec(line);
    if (match && slug.test(match[1]!))
      origins.push({ remote: 'github.com/' + match[1]!.toLowerCase(), line });
  }
  return origins;
}
export function experienceRemotes(body: string) {
  return [...new Set(experienceOrigins(body).map((item) => item.remote))];
}
