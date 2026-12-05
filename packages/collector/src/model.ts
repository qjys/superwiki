import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { assetsRoot } from '@superwiki/core';
import { redact } from './privacy.js';
import { record, type SessionFile, type RecordValue } from './sessions.js';

export interface Experience {
  summary: string;
  slug: string;
}
export function chunks(text: string) {
  const data = Buffer.from(text),
    messages = [];
  for (let start = 0; start < data.length;) {
    let end = Math.min(data.length, start + 8900);
    while (end < data.length && (data[end] & 0xc0) === 0x80) end--;
    messages.push({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: data.toString('utf8', start, end) }],
    });
    start = end;
  }
  return messages;
}
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['rollout_summary', 'rollout_slug'],
  properties: { rollout_summary: { type: 'string' }, rollout_slug: { type: 'string' } },
};

function outputText(result: RecordValue) {
  if (result.status !== 'completed') throw Error('模型请求未完整结束，请重试。');
  if (typeof result.output_text === 'string') return result.output_text;
  return (Array.isArray(result.output) ? result.output : [])
    .filter((m) => m?.type === 'message')
    .flatMap((m) =>
      Array.isArray(m.content)
        ? m.content
            .filter((c: RecordValue) => c.type === 'output_text' && typeof c.text === 'string')
            .map((c: RecordValue) => c.text)
        : [],
    )
    .join('');
}
async function responseText(res: Response) {
  if (!res.headers.get('content-type')?.includes('text/event-stream'))
    return outputText(record(await res.json()));
  if (!res.body) throw Error('模型服务没有返回内容。');
  const decoder = new TextDecoder(),
    reader = res.body.getReader();
  let buffer = '',
    deltas = '',
    done = '',
    terminal: RecordValue | undefined;
  function consume(line: string) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const event = record(JSON.parse(data));
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') deltas += event.delta;
    if (event.type === 'response.output_text.done' && typeof event.text === 'string') done += event.text;
    if (event.type === 'response.completed') terminal = record(event.response);
    if (['error', 'response.failed', 'response.incomplete'].includes(String(event.type)))
      throw Error('模型服务返回未完成的响应。');
  }
  try {
    for (;;) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (chunk.done) break;
    }
    consume(buffer);
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!terminal) throw Error('模型响应中断，请重试。');
  return outputText(terminal) || done || deltas;
}

export async function requestStructured(
  instructions: string,
  input: ReturnType<typeof chunks>,
  name: string,
  format: RecordValue,
  signal?: AbortSignal,
) {
  const endpoint = process.env.SUPERWIKI_COLLECTOR_BASE_URL,
    model = process.env.SUPERWIKI_COLLECTOR_MODEL,
    key = process.env.SUPERWIKI_COLLECTOR_API_KEY;
  if (!endpoint || !model || !key)
    throw Error(
      '请设置 SUPERWIKI_COLLECTOR_BASE_URL、SUPERWIKI_COLLECTOR_MODEL 和 SUPERWIKI_COLLECTOR_API_KEY。',
    );
  const url = URL.parse(endpoint);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('模型服务地址需要 HTTPS（本机测试允许 HTTP）。');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/responses';
  const body = {
    model,
    instructions,
    input,
    tools: [],
    parallel_tool_calls: false,
    reasoning: { effort: 'low' },
    text: { format: { type: 'json_schema', name, strict: true, schema: format } },
    stream: true,
    store: false,
  };
  const timeout = AbortSignal.timeout(8 * 60_000);
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw Error('经验提取服务返回 HTTP ' + res.status + '，本次未完成。');
  }

  try {
    const text = await responseText(res);
    if (text.includes(key)) throw Error('响应包含凭据。');
    return record(JSON.parse(text));
  } catch (cause) {
    throw Error('模型响应无效或不完整，请重试。', { cause });
  }
}

export async function extract(
  file: SessionFile,
  rendered: string,
  signal?: AbortSignal,
): Promise<Experience> {
  const assets = join(assetsRoot(), 'collector');
  const [system, template] = await Promise.all(
    ['stage_one_system_v2.md', 'stage_one_input_v2.md'].map((f) => readFile(join(assets, f), 'utf8')),
  );
  const fields: Record<string, string> = {
    rollout_path: 'codex/' + file.meta.threadId + '.jsonl',
    rollout_cwd: redact(basename(file.meta.cwd.replace(/\\/g, '/'))),
    rollout_git_branch: redact(file.meta.branch),
    rollout_contents: rendered,
  };
  const value = await requestStructured(
    system.replaceAll('\r\n', '\n').trimEnd(),
    chunks(template.replaceAll('\r\n', '\n').replace(/{{\s*(\w+)\s*}}/g, (_, name: string) => fields[name])),
    'codex_output_schema',
    schema,
    signal,
  );
  const summary = value.rollout_summary,
    slug = value.rollout_slug;
  if (
    Object.keys(value).length !== 2 ||
    typeof summary !== 'string' ||
    typeof slug !== 'string' ||
    !!summary !== !!slug ||
    (summary && (!summary.trim() || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)))
  )
    throw Error('模型返回的经验正文或短名不符合格式，请重试。');
  if ([summary, slug].some((value) => redact(value) !== value))
    throw Error('经验包含敏感内容，未写入 Inbox。');
  return { summary, slug };
}
