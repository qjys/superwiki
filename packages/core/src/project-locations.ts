import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { git } from './adapters.js';
import { readJson, writeJson } from './local.js';

export function gitRemoteId(value: unknown) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value.trim().replace(/^(?:[^@/:]+@)?([\w.-]+):([^/\\].*)$/, 'ssh://$1/$2'));
  if (!url?.hostname || !['ssh:', 'https:', 'http:', 'git:'].includes(url.protocol)) return null;
  const path = url.pathname.replace(/\.git\/?$/i, '').replace(/\/$/, '');
  return url.host.toLowerCase() + (url.hostname === 'github.com' ? path.toLowerCase() : path);
}

export async function projectRemote(dir: string) {
  return gitRemoteId(await git(dir, ['config', '--get', 'remote.origin.url']).catch(() => null));
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function locations(remote: string) {
  return join(
    process.env.SUPERWIKI_PROJECTS_HOME || join(homedir(), '.superwiki', 'projects'),
    digest(remote),
  );
}

// One local entry per checkout lets concurrent joins coexist. Callers recheck both
// the live Git origin and the local Wiki binding before using an indexed path.
export async function rememberProjectLocation(dir: string) {
  const remote = await projectRemote(dir);
  if (remote) await writeJson(join(locations(remote), digest(dir) + '.json'), dir);
}

export async function knownProjectLocations(remote: string) {
  const folder = locations(remote);
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const dirs = await Promise.all(
    entries
      .filter((e) => e.isFile() && /^[a-f0-9]{64}\.json$/.test(e.name))
      .map((e) => readJson<unknown>(join(folder, e.name))),
  );
  return dirs.filter((dir): dir is string => typeof dir === 'string' && isAbsolute(dir));
}
