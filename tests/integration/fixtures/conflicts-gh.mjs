import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const [command, action, ...args] = process.argv.slice(2),
  file = process.env.GH_STATE,
  state = JSON.parse(readFileSync(file));
const emit = (v) => process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v));
if (command === 'pr' && action === 'list') {
  if (state.pr)
    state.pr.headRefOid = execFileSync('git', ['rev-parse', 'refs/heads/' + state.pr.headRefName], {
      cwd: process.env.GH_BARE,
      encoding: 'utf8',
    }).trim();
  emit(state.pr ? [state.pr] : []);
} else if (command === 'pr' && action === 'create') {
  if (state.pr) throw Error('duplicate PR');
  state.pr = {
    number: 1,
    url: 'https://github.com/example/wiki/pull/1',
    state: 'OPEN',
    isCrossRepository: false,
    isDraft: args.includes('--draft'),
    headRefName: args[args.indexOf('--head') + 1],
    baseRefName: 'main',
  };
  emit(state.pr.url);
} else if (command === 'pr' && action === 'ready') {
  state.pr.isDraft = args.includes('--undo');
  emit('ok');
} else if (command === 'api' && action === 'user') emit('curator-test');
else if (command === 'api' && action === '--paginate')
  emit([args.some((s) => s.includes('/issues/1/comments')) ? state.comments : []]);
else if (command === 'api' && action.includes('/collaborators/'))
  emit({ permission: action.includes('/maintainer/') ? 'admin' : 'read' });
else if (command === 'api' && action === '--method' && args.includes('POST')) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { body } = JSON.parse(Buffer.concat(chunks));
  const c = {
    id: 1000 + state.comments.length,
    body,
    user: { login: 'curator-test' },
    updated_at: new Date().toISOString(),
  };
  state.comments.push(c);
  emit(c);
} else throw Error('unexpected gh ' + [command, action, ...args].join(' '));
if (command !== 'api' || action === '--method') writeFileSync(file, JSON.stringify(state));
