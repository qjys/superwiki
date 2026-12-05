import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const exampleExperience = {
  rollout_summary: '# 恢复前先核对检查点\n\n记录版本与产物一致时可以从检查点恢复。临时项目回放检查通过。',
  rollout_slug: 'verify-checkpoint',
};

export async function collectorService(t) {
  const requests = [],
    responses = [],
    managerRequests = [],
    managerResponses = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const frame = {
      method: req.method,
      path: req.url,
      body: JSON.parse(Buffer.concat(parts).toString('utf8')),
    };
    const manager = frame.body.text.format.name === 'personal_experience_decision';
    (manager ? managerRequests : requests).push(frame);
    let result;
    if (manager) {
      const input = JSON.parse(frame.body.input.map((m) => m.content[0].text).join(''));
      const next = managerResponses.shift();
      if (next !== undefined) result = typeof next === 'function' ? next(input) : next;
      else {
        const candidate = input.candidate.markdown,
          old = input.documents.find(
            (d) =>
              d.text.includes('Codex 会话 `' + input.candidate.session + '`') ||
              input.directory.find((row) => row.id === d.ref)?.name.startsWith('experience-'),
          ),
          first = candidate.split('\n')[0];
        const reason = '已核对会话与现有经验。';
        result = {
          phase: 'finish',
          reason,
          queries: [],
          conflicts: [],
          edits: old?.text.includes(candidate.trim())
            ? []
            : [
                {
                  action: old ? 'update' : 'create',
                  target: old?.ref ?? 'new-1',
                  title: first.replace(/^#\s*/, ''),
                  reason,
                  markdown: old ? old.text + '\n\n' + candidate : candidate,
                  evidence: [
                    { ref: 'candidate', quote: first },
                    ...(old ? [{ ref: old.ref, quote: old.text.split('\n')[0] }] : []),
                  ],
                },
              ],
        };
      }
    } else result = responses.shift() ?? exampleExperience;
    if (typeof result === 'number') {
      res.writeHead(result);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'data: ' +
        JSON.stringify({
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }],
          },
        }) +
        '\n\n',
    );
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  return {
    requests,
    responses,
    managerRequests,
    managerResponses,
    env: {
      SUPERWIKI_COLLECTOR_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
      SUPERWIKI_COLLECTOR_MODEL: 'fixture-model',
      SUPERWIKI_COLLECTOR_API_KEY: 'fixture-only-service-key-12345',
    },
  };
}

export function message(role, text) {
  return {
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    },
  };
}
export function output(id, text) {
  return { type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: text } };
}
export function command(id, cmd) {
  return {
    type: 'response_item',
    payload: { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) },
  };
}
export function jsonl(rows) {
  return rows.map((r) => JSON.stringify(r) + '\n').join('');
}
export async function rollout(
  path,
  cwd,
  id = 'fixture-thread',
  events = [message('user', '请核对恢复检查点。'), output('check', '回放检查通过。')],
) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonl([{ type: 'session_meta', payload: { id, cwd } }, ...events]));
  return path;
}
