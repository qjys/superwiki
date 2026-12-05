import MarkdownIt from 'markdown-it';
import {
  CodeRepositories,
  experienceRemotes,
  gitBytes,
  gitRemoteId,
  githubCodeName,
  repositoryDirectories,
  repositoryIndex,
  type CodeProject,
  type TreeEdit,
} from '@superwiki/core';
import type { BlobEntry } from './dream-snapshot.js';
import type { Decision } from './dream-edits.js';

interface Attribution {
  remote: string;
  project: CodeProject | null;
  directoryChoices?: string[];
}
// Older Wikis pair a repository link with its local knowledge entry in a table.
// Take only unambiguous rows that point to a directory in this Git snapshot.
function indexedDirectories(index: string, files: Map<string, BlobEntry>) {
  const existing = new Set([...files.keys()].map((path) => /^wiki\/repos\/([^/]+)\//.exec(path)?.[1]));
  const rows: { remote: string; folder: string }[] = [];
  let row: { remotes: Set<string>; folders: Set<string> } | undefined;
  for (const token of new MarkdownIt().parse(index, {})) {
    if (token.type === 'tr_open') row = { remotes: new Set(), folders: new Set() };
    if (!row) continue;
    for (const child of token.children ?? []) {
      const href = child.type === 'link_open' && child.attrGet('href');
      if (!href) continue;
      const remote = gitRemoteId(href);
      if (remote && githubCodeName(remote)) row.remotes.add(remote);
      else {
        const match = /^(?:\.\/)?([^/#?]+)\//.exec(href);
        if (!match) continue;
        let folder: string;
        try {
          folder = decodeURIComponent(match[1]!);
        } catch {
          continue;
        }
        if (existing.has(folder)) row.folders.add(folder);
      }
    }
    if (token.type === 'tr_close') {
      if (row.remotes.size === 1 && row.folders.size === 1)
        rows.push({ remote: [...row.remotes][0]!, folder: [...row.folders][0]! });
      row = undefined;
    }
  }
  return rows;
}
export async function dreamRepositoryIndex(dir: string, files: Map<string, BlobEntry>) {
  const blob = files.get(repositoryIndex);
  const index = blob ? (await gitBytes(dir, ['cat-file', 'blob', blob.oid])).toString() : '';
  return { index, directories: repositoryDirectories(index) };
}
export async function dreamRepositories(
  dir: string,
  files: Map<string, BlobEntry>,
  sources: string[],
  pages: Record<string, string>,
  lookup: CodeRepositories,
  policy: Awaited<ReturnType<typeof dreamRepositoryIndex>>,
) {
  async function body(path: string) {
    if (Object.hasOwn(pages, path)) return pages[path]!;
    const entry = files.get(path);
    return entry ? (await gitBytes(dir, ['cat-file', 'blob', entry.oid])).toString() : '';
  }
  const origins: Record<string, Attribution[]> = Object.create(null);
  for (const path of sources) {
    if (!path.endsWith('.md')) continue;
    const remotes = experienceRemotes(await body(path));
    if (remotes.length)
      origins[path] = await Promise.all(
        remotes.map(async (remote) => ({
          remote,
          project: await lookup.project(await lookup.lookup(remote), policy.directories),
        })),
      );
  }
  const unresolved = Object.values(origins)
    .flat()
    .filter((item) => item.project && !item.project.directory);
  const legacyOwners = new Map<string, Set<number>>();
  if (unresolved.length) {
    const legacy = new Map<number, Set<string>>();
    for (const { remote, folder } of indexedDirectories(policy.index, files)) {
      const project = await lookup.project(await lookup.lookup(remote), policy.directories);
      if (!project || project.directory) continue;
      const known = legacy.get(project.id) ?? new Set<string>();
      known.add(folder);
      legacy.set(project.id, known);
      const key = folder.normalize('NFC').toLowerCase();
      const owners = legacyOwners.get(key) ?? new Set<number>();
      owners.add(project.id);
      legacyOwners.set(key, owners);
    }
    for (const item of unresolved) {
      const project = item.project!;
      const options = [...(legacy.get(project.id) ?? [])];
      if (options.length === 1) item.project = { ...project, directory: options[0] };
      if (options.length > 1) item.directoryChoices = options;
    }
  }
  return { ...policy, origins, legacyOwners };
}

// Learn the directory actually adopted by the Wiki, so later submissions from
// differently named forks reuse it. Maintainers alone declare independent forks.
export function bindDreamDirectories(
  state: Awaited<ReturnType<typeof dreamRepositories>>,
  decision: Decision,
  edits: TreeEdit[],
) {
  const indexEdit = edits.find((e) => e.path === repositoryIndex);
  if (indexEdit && !('body' in indexEdit)) throw Error('代码仓库索引必须保留。');
  const index = indexEdit ? String(indexEdit.body) : state.index;
  const directories = repositoryDirectories(index);
  if (
    directories.size !== state.directories.size ||
    [...state.directories].some(([id, name]) => directories.get(id) !== name)
  )
    throw Error('Dreaming 不能修改维护者登记的代码项目归属。');
  const mapped = new Map([...directories].map(([id, name]) => [name.normalize('NFC').toLowerCase(), id]));
  const additions: string[] = [];
  for (const outcome of decision.outcomes) {
    const evidence = state.origins[outcome.source];
    if (!evidence?.length || !['stored', 'covered'].includes(outcome.status)) continue;
    const targets = [
      ...outcome.pages,
      ...decision.bundles.filter((b) => b.source === outcome.source).map((b) => b.target + '/SKILL.md'),
    ];
    const folders = new Set(
      targets.map((p) => /^wiki\/repos\/([^/]+)\//.exec(p)?.[1]).filter((v): v is string => !!v),
    );
    if (!folders.size) continue;
    if (evidence.some((item) => !item.project))
      throw Error('来源的 GitHub 代码项目尚未核实，请保留待求证状态。');
    const ids = new Set(evidence.map((item) => item.project!.id));
    for (const folder of folders) {
      const key = folder.normalize('NFC').toLowerCase();
      const assigned = mapped.get(key);
      if (assigned !== undefined && ids.has(assigned) && directories.get(assigned) === folder) continue;
      const id = evidence[0]!.project!.id;
      if (evidence.some((item) => item.directoryChoices?.length))
        throw Error('同一代码项目已有多个目录，请维护者在 wiki/repos/index.md 登记采用的目录。');
      const expected = evidence[0]!.project!.directory;
      const owners = state.legacyOwners.get(key);
      if (
        assigned !== undefined ||
        ids.size !== 1 ||
        directories.has(id) ||
        (expected && expected !== folder) ||
        (owners && (owners.size !== 1 || !owners.has(id)))
      )
        throw Error('收录目录与来源的代码项目不符：' + folder + '（' + outcome.source + '）。');
      // Apply the same path and collision checks to automatic and human registrations.
      const marker = '<!-- superwiki-project: github.com:' + id + ' ' + folder + ' -->';
      repositoryDirectories(marker);
      mapped.set(key, id);
      directories.set(id, folder);
      additions.push(marker);
    }
  }
  if (additions.length) {
    const body = index.trimEnd() + '\n\n' + additions.join('\n') + '\n';
    if (indexEdit) indexEdit.body = body;
    else edits.push({ path: repositoryIndex, mode: '100644', body });
  }
  return directories;
}
