import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { git } from './adapters.js';
import { readJson, writeJson } from './local.js';
import { CodeRepositories, projectsHome } from './code-repositories.js';

function remoteIds(value: unknown) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value.trim().replace(/^(?:[^@/:]+@)?([\w.-]+):([^/\\].*)$/, 'ssh://$1/$2'));
  if (!url?.hostname || !['ssh:', 'https:', 'http:', 'git:'].includes(url.protocol)) return null;
  const path = url.pathname.replace(/\.git\/?$/i, '').replace(/\/$/, '');
  const host = url.host.toLowerCase();
  const previous = host + (url.hostname === 'github.com' ? path.toLowerCase() : path);
  const githubSsh = url.protocol === 'ssh:' && ['github.com:22', 'ssh.github.com:443'].includes(host);
  return { current: githubSsh ? 'github.com' + path.toLowerCase() : previous, previous };
}
export function gitRemoteId(value: unknown) {
  return remoteIds(value)?.current ?? null;
}

const origin = (dir: string) => git(dir, ['config', '--get', 'remote.origin.url']).catch(() => null);
export async function projectRemote(dir: string) {
  return gitRemoteId(await origin(dir));
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function locations(remote: string) {
  return join(projectsHome(), digest(remote));
}

// One local entry per checkout lets concurrent joins coexist. Callers recheck both
// the live Git origin and the local Wiki binding before using an indexed path.
export async function rememberProjectLocation(dir: string) {
  const remote = await projectRemote(dir);
  if (remote) {
    await writeJson(join(locations(remote), digest(dir) + '.json'), dir);
    await new CodeRepositories().lookup(remote);
  }
}

async function entriesIn(folder: string) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries;
}

export async function knownProjectLocations(remote?: string) {
  const home = projectsHome();
  const paths = new Set<string>();
  for (const bucket of await entriesIn(home)) {
    if (!bucket.isDirectory() || !/^[a-f0-9]{64}$/.test(bucket.name)) continue;
    const folder = join(home, bucket.name);
    for (const e of await entriesIn(folder)) {
      if (!e.isFile() || !/^[a-f0-9]{64}\.json$/.test(e.name)) continue;
      const dir = await readJson<unknown>(join(folder, e.name));
      if (typeof dir !== 'string' || !isAbsolute(dir)) continue;
      const ids = remoteIds(await origin(dir));
      if (
        ids &&
        (!remote || ids.current === remote || ids.previous === remote) &&
        (digest(ids.current) === bucket.name || digest(ids.previous) === bucket.name)
      )
        paths.add(dir);
    }
  }
  return [...paths];
}
