import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  atomicWrite,
  binding,
  checked,
  local,
  locked,
  readJson,
  writeJson,
  writeNewFile,
  type Project,
} from './local.js';
import { submissionStateFile, type Submission } from './submission-state.js';
import { currentLogin, gitBytes } from './adapters.js';
import { markdownTitle, memberInbox, validWikiSegment } from './wiki-format.js';

export interface Draft {
  readOnly?: boolean;
  memberEdit?: boolean;
  id: string;
  file: string;
  body: string;
  title: string;
}
interface SkillFile {
  path: string;
  mode: string;
  bytes: Buffer;
}
export interface Preview extends Draft {
  base?: string | null;
  changes?: {
    path: string;
    before: string | null;
    localBefore?: string;
    after: string | null;
    reason: string;
  }[];
  projectDir: string;
  repo: string;
  hash: string;
  pr?: { title: string; path: string; body: string; login: string };
  files?: { path: string; size: number; mode: string; hash: string; text?: string }[];
}

const idPattern = /^[a-z\d][a-z\d_-]{0,119}$/i;
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function existingStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function draftPath(p: Project, input: string) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请选择草稿文件或 Skill 目录。');
  const drafts = await local(p, 'drafts');
  const target =
    input.includes('/') || input.includes('\\') || isAbsolute(input)
      ? resolve(p.projectDir, input)
      : join(drafts, input);
  const dir = dirname(target);
  const inbox = p.memberLogin ? await local(p, 'members', p.memberLogin, 'inbox') : undefined;
  const inboxLogin = dir === inbox ? p.memberLogin : undefined;
  const name = basename(target);
  const id = name.replace(/\.md$/i, '');
  if ((dir !== drafts && dir !== inbox) || !idPattern.test(id))
    throw new Error('请选择 .superwiki/drafts/ 或当前成员 inbox/ 下的 Markdown 文件或 Skill 目录。');
  const file = await checked(dir, name);
  if (id === name && (await existingStat(file))?.isDirectory()) {
    return { id, inboxLogin, file, entry: await checked(dir, name, 'SKILL.md'), skill: true };
  }
  const entry = await checked(dir, id === name ? name + '.md' : name);
  return { id, inboxLogin, file: entry, entry, skill: false };
}
function describe(id: string, file: string, body: string): Draft {
  return { id, file, body, title: markdownTitle(body, id) };
}
async function boundDraft(p: Project, input: string) {
  const { id, file, entry } = await draftPath(p, input);
  return describe(id, file, decode(await readFile(entry)));
}
export async function readDraft(projectDir: string, file: string) {
  return boundDraft(await binding(projectDir), file);
}
export async function saveDraft(projectDir: string, file: string, body: string, previous?: string) {
  if (typeof body !== 'string') throw new Error('草稿正文必须是文本。');
  const project = await binding(projectDir);
  const target = await draftPath(project, file || randomUUID());
  return locked(await submissionStateFile(project, target, 'lock'), async () => {
    if (previous !== undefined) {
      const current = decode(await readFile(target.entry));
      if (current !== previous && current !== body)
        throw Error('草稿已在其他位置更改。请保留你的编辑，重新载入草稿后再保存。');
    }
    await atomicWrite(target.entry, body);
    return describe(target.id, target.file, body);
  });
}
/** Install a complete new draft atomically without replacing the member's edits. */
export async function createAssistantDraft(projectDir: string, id: string, body: string) {
  const project = await binding(projectDir);
  const target = await draftPath(project, id);
  return writeNewFile(target.entry, body);
}
async function* draftSources(p: Project, onlyId?: string) {
  const directories = [await local(p, 'drafts')];
  if (p.memberLogin) directories.push(await local(p, 'members', p.memberLogin, 'inbox'));
  for (const dir of directories) {
    const files = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const f of files) {
      const id = f.name.replace(/\.md$/i, '');
      if (!idPattern.test(id) || (onlyId !== undefined && id !== onlyId)) continue;
      if (f.isDirectory() && id === f.name) {
        const entry = await checked(dir, id, 'SKILL.md');
        if (!(await existingStat(entry))?.isFile()) continue;
      } else if (!f.isFile() || id === f.name) continue;
      yield { id, inboxLogin: dir === directories[1] ? p.memberLogin : undefined, file: join(dir, f.name) };
    }
  }
}

export async function listDrafts(projectDir: string) {
  const p = await binding(projectDir);
  const drafts: Draft[] = [];
  for await (const draft of draftSources(p)) {
    const record = await readJson<Submission>(await submissionStateFile(p, draft, 'receipt'));
    if (record?.repo === p.repo && record.number > 0) continue;
    drafts.push(await boundDraft(p, draft.file));
  }
  return drafts.sort((a, b) => a.title.localeCompare(b.title));
}

async function skillFiles(root: string) {
  const files: SkillFile[] = [];
  async function visit(prefix: string) {
    const dir = await checked(root, prefix);
    for (const name of (await readdir(dir)).sort()) {
      if (!validWikiSegment(name)) throw new Error('Skill 文件名无法在 Wiki 中保存：' + name);
      const path = prefix ? prefix + '/' + name : name;
      const file = await checked(root, path);
      const stat = await lstat(file);
      if (stat.isDirectory()) await visit(path);
      else if (stat.isFile())
        files.push({ path, mode: stat.mode & 0o100 ? '100755' : '100644', bytes: await readFile(file) });
      else throw new Error('Skill 只支持普通文件：' + path);
    }
  }
  await visit('');
  if (!files.length) return files;
  const [index, attributes] = await Promise.all([
    gitBytes(root, ['ls-files', '--stage', '-z', '--', '.']),
    gitBytes(root, ['check-attr', '-z', '--stdin', 'superwiki-executable'], {
      input: files.map((file) => file.path).join('\0') + '\0',
    }),
  ]);
  const modes = new Map<string, string>();
  for (const record of index.toString().split('\0')) {
    const match = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/s.exec(record);
    if (match) modes.set(match[2], match[1]);
  }
  const values = attributes.toString().split('\0');
  for (let i = 0; i + 2 < values.length; i += 3) {
    if (values[i + 2] === 'set') modes.set(values[i], '100755');
    if (values[i + 2] === 'unset') modes.set(values[i], '100644');
  }
  for (const file of files) file.mode = modes.get(file.path) ?? file.mode;
  return files;
}
export async function readSelection(p: Project, input: string) {
  const target = await draftPath(p, input);
  const files = target.skill
    ? await skillFiles(target.file)
    : [{ path: '', mode: '100644', bytes: await readFile(target.entry) }];
  const entry = target.skill ? files.find((f) => f.path === 'SKILL.md') : files[0];
  if (!entry) throw new Error('Skill 目录缺少 SKILL.md。');
  const body = decode(entry.bytes);
  if (!body.trim()) throw new Error('草稿为空，请先补充可分享的经验。');
  const manifest = files.map((f) => {
    let text: string | undefined;
    try {
      if (!f.bytes.includes(0)) text = decode(f.bytes);
    } catch {
      /* Binary attachment. */
    }
    return { path: f.path, mode: f.mode, size: f.bytes.length, hash: digest(f.bytes), text };
  });
  const preview: Preview = {
    ...describe(target.id, target.file, body),
    projectDir: p.projectDir,
    repo: p.repo,
    hash: target.skill
      ? digest(JSON.stringify(manifest.map((f) => [f.path, f.mode, f.hash])))
      : digest(entry.bytes),
    ...(target.skill ? { files: manifest } : {}),
  };

  return { preview, files };
}
// Both local source directories publish into the same per-account branch namespace.
export async function checkDraftIdentity(p: Project, draft: Preview, login: string) {
  const account = login.toLowerCase();
  for await (const other of draftSources(p, draft.id)) {
    if (other.file !== draft.file && (!other.inboxLogin || other.inboxLogin === account)) {
      if ((await realpath(other.file)) === (await realpath(draft.file))) continue;
      throw Error('两份草稿使用同一投稿标识，请先为其中一份改名：' + draft.file + '、' + other.file);
    }
  }
  // The other source may already have been removed after a successful or interrupted publish.
  if (account === p.memberLogin) {
    const drafts = await local(p, 'drafts');
    const other = { id: draft.id, inboxLogin: dirname(draft.file) === drafts ? account : undefined };
    const intent = await readJson<{ repo: string; login: string }>(
      await submissionStateFile(p, other, 'intent'),
    );
    const record = await readJson<Submission>(await submissionStateFile(p, other, 'receipt'));
    if (
      (intent?.repo === p.repo && intent.login.toLowerCase() === account) ||
      (record?.repo === p.repo && record.branch.split('/')[1]?.toLowerCase() === account)
    )
      throw Error('另一来源的草稿已使用投稿标识 ' + draft.id + '，请先为当前草稿改名。');
  }
}

export function submissionDescription(draft: Preview, login: string) {
  const path = memberInbox(login) + '/' + draft.id + (draft.files ? '' : '.md');
  return {
    login,
    title: draft.title.slice(0, 240),
    path,
    body: '来自成员的草稿 `' + path + '`。请将原始材料归档到此成员的 inbox。',
  };
}

export async function preview(projectDir: string, file: string) {
  const project = await binding(projectDir);
  return boundPreview(project, file);
}

async function boundPreview(project: Project, file: string) {
  const { preview } = await readSelection(project, file);
  const login = await currentLogin().catch(() => project.memberLogin);
  if (login) {
    await checkDraftIdentity(project, preview, login);
    preview.pr = submissionDescription(preview, login);
  }
  return preview;
}

/** Remember the exact selection shown by this CLI invocation, across processes. */
export async function previewForPublish(projectDir: string, file: string) {
  const project = await binding(projectDir);
  const path = await draftPath(project, file);
  return locked(await submissionStateFile(project, path, 'lock'), async () => {
    const preview = await boundPreview(project, file);
    const { repo, file: selected, hash } = preview;
    await writeJson(await submissionStateFile(project, path, 'preview'), {
      repo,
      file: selected,
      hash,
      pr: preview.pr,
    });
    return preview;
  });
}
