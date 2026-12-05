import type { draftsLoader } from './loaders';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLoaderData, useLocation, useNavigate } from 'react-router-dom';
import { api, errorText } from './model';
import { Button, CopyPrompt, Empty, Heading, Modal, Refresh } from './ui';
import { useWorkbench } from './workbench';

type Draft = Awaited<ReturnType<typeof api.draft>>;
type Preview = Awaited<ReturnType<typeof api.preview>>;
const experiencePrompt =
  '请用 SuperWiki 整理刚完成的这次任务。本次会话实际验证了什么？如果缺少验证结果，告诉我还需要哪项观察，先不用建草稿。\n\n有可复用的发现时，把适用条件、做法和实测结果保存为当前项目的本地草稿，省略凭据和私人信息。如果本次任务已有草稿，请沿用它并保留我的编辑。完成后告诉我标题和保存路径，并提醒我到「待分享」点刷新，预览后确认分享。';

function Editor({ draft }: { draft: Draft }) {
  const { busy, run, report, save, shares } = useWorkbench();
  const publishing = shares.some((s) => s.file === draft.file && !s.error && !s.result);
  const navigate = useNavigate();
  const location = useLocation();
  const editor = useRef<HTMLTextAreaElement>(null);
  const saved = useRef(draft.body);
  const pending = useRef(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState('');
  const [conflict, setConflict] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const field = editor.current;
    if (!field) return Promise.resolve();
    const text = field.value;
    const normalized = text.replace(/\r\n?/g, '\n');
    const write = pending.current
      .catch(() => {})
      .then(async () => {
        if (normalized !== saved.current.replace(/\r\n?/g, '\n')) {
          const body = normalized.replace(/\n/g, saved.current.match(/\r\n|\r|\n/)?.[0] ?? '\n');
          try {
            await api.save(draft.file, body, saved.current);
          } catch (err) {
            setConflict(true);
            setStatus('编辑尚未保存');
            throw err;
          }
          saved.current = body;
        }
        setConflict(false);
        if (field.value === text) setStatus('已保存到本机');
      });
    pending.current = write;
    return write;
  }, [draft.file]);
  useLayoutEffect(() => {
    save.current = flush;
    return () => {
      save.current = null;
      clearTimeout(timer.current);
    };
  }, [flush, save]);
  useEffect(() => {
    // Vite can request a full reload for HTML edits. Finish outstanding edits first.
    const unload = (e: BeforeUnloadEvent) => {
      if (!editor.current || editor.current.value === saved.current.replace(/\r\n?/g, '\n')) return;
      e.preventDefault();
      e.returnValue = false;
      editor.current.readOnly = true;
      void flush().then(
        () => window.location.reload(),
        (err) => {
          if (editor.current) editor.current.readOnly = false;
          report(errorText(err));
        },
      );
    };
    window.addEventListener('beforeunload', unload);
    return () => window.removeEventListener('beforeunload', unload);
  }, [flush, report]);
  return (
    <section className="detail">
      <div className="toolbar flex flex-wrap items-center justify-between">
        <span
          className={conflict ? 'meta warning' : 'meta'}
          id="save-status"
          data-saved={status === '已保存到本机' || undefined}
          role="status"
        >
          {status || '已保存到本机'}
        </span>
        <button
          type="button"
          className="primary"
          disabled={publishing || busy}
          onClick={() => run(async () => setPreview(await api.preview(draft.file)))}
        >
          预览分享
        </button>
      </div>
      <textarea
        ref={editor}
        className="draft-editor"
        aria-label="草稿正文"
        spellCheck={false}
        readOnly={draft.readOnly || busy || publishing}
        defaultValue={draft.body}
        onChange={() => {
          setStatus('正在保存…');
          clearTimeout(timer.current);
          timer.current = setTimeout(() => void flush().catch((err) => report(errorText(err))), 180);
        }}
      />
      <div id="save-recovery" hidden={!conflict}>
        <Button
          action={() =>
            run(async () => {
              clearTimeout(timer.current);
              await pending.current.catch(() => {});
              await api.copyDraftText(editor.current!.value);
              await navigate(location.pathname + location.search);
              report('你的编辑已复制，编辑器已载入磁盘版本');
            }, false)
          }
        >
          复制我的编辑并载入磁盘版本
        </Button>
      </div>
      {preview && (
        <Modal
          title="确认分享草稿"
          close={() => setPreview(null)}
          preventCancel={busy}
          actions={
            <>
              <button type="button" className="secondary" disabled={busy} onClick={() => setPreview(null)}>
                继续编辑
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.startShare(preview.token);
                    setPreview(null);
                  })
                }
              >
                确认分享并提交 PR
              </button>
            </>
          }
        >
          <p>
            目标仓库　<strong>{preview.repo}</strong>
          </p>
          {preview.pr && (
            <div>
              <p>
                PR 标题　<strong>{preview.pr.title}</strong>
              </p>
              <p>PR 说明　{preview.pr.body}</p>
              <p>
                投稿路径　<code>{preview.pr.path}</code>
              </p>
            </div>
          )}
          <p className="meta">
            {preview.changes?.some((c) => c.before !== null || !!c.localBefore)
              ? '请核对各文件的原文与修订。'
              : preview.files
                ? '以下文件将一起提交到 GitHub。'
                : '以下为将提交到 GitHub 的完整 Markdown 正文。'}
          </p>
          <pre className="preview-body" data-testid="preview-body">
            {preview.changes?.length &&
            (preview.changes.length > 1 ||
              preview.changes[0].before !== null ||
              !!preview.changes[0].localBefore)
              ? preview.changes
                  .map(
                    (c) =>
                      c.path +
                      '\n' +
                      c.reason +
                      '\n修改前\n' +
                      (c.before ?? '（尚未归档）') +
                      (c.localBefore ? '\n本地原稿\n' + c.localBefore : '') +
                      '\n修改后\n' +
                      (c.after ?? '（撤回）'),
                  )
                  .join('\n\n')
              : preview.files
                ? preview.files
                    .map((f) => f.path + '  (' + f.size + ' B)\n' + (f.text ?? 'SHA-256  ' + f.hash))
                    .join('\n\n')
                : preview.body}
          </pre>
        </Modal>
      )}
    </section>
  );
}
export function Drafts() {
  const loaded = useLoaderData<typeof draftsLoader>();
  const location = useLocation();
  const { go, home, run, shares } = useWorkbench();
  const latestShare = shares.findLast((s) => s.result);
  const drafts = loaded.drafts.filter((item) => !shares.some((s) => s.file === item.file && s.result));
  const draft = drafts.find((item) => item.file === loaded.draft?.file) ?? drafts[0];
  const navigate = useNavigate();
  const [showPrompt, setShowPrompt] = useState(
    () => new URLSearchParams(location.search).get('guide') === 'prompt',
  );
  return (
    <>
      <Heading title="待分享" desc="内容保存在本地项目，确认分享后才会提交到团队知识库。">
        <div className="actions">
          <Button kind={draft ? 'secondary' : 'primary'} action={() => setShowPrompt(true)}>
            让 Agent 整理本次经验
          </Button>
          <Button
            action={() =>
              run(async () => {
                const file = await api.createExampleDraft();
                await navigate('/drafts?file=' + encodeURIComponent(file));
              })
            }
          >
            生成经验模版
          </Button>
          <Refresh to={'/drafts' + location.search} />
        </div>
      </Heading>
      {latestShare?.result && (
        <section className="submission-receipt" aria-label="分享回执">
          <div>
            <strong>
              《{latestShare.title}》已提交 PR #{latestShare.result.number}
            </strong>
            <p>接下来在「我的分享」查看审阅和合并进度。</p>
          </div>
          <Button action={() => go('/submissions?item=' + latestShare.result!.number)}>查看分享进度</Button>
        </section>
      )}
      {draft ? (
        <div className="split">
          <section className="index" aria-label="草稿列表">
            {drafts.map((item) => (
              <button
                type="button"
                className="list-button"
                data-act="draft"
                data-value={item.file}
                aria-current={item.file === draft.file}
                key={item.file}
                onClick={() => go('/drafts?file=' + encodeURIComponent(item.file))}
              >
                <strong>{item.title}</strong>
                <small>{item.id}</small>
              </button>
            ))}
          </section>
          <Editor key={location.key + draft.file} draft={draft} />
        </div>
      ) : (
        !latestShare && (
          <Empty
            icon="drafts"
            title="还没有待分享的内容"
            hint="在刚完成任务的 Agent 会话中整理经验。草稿写好后点「刷新」，选中标题即可预览。也可以点「生成经验模版」自己填写。"
          />
        )
      )}
      {showPrompt && (
        <Modal
          title="让 Agent 整理本次经验"
          close={() => setShowPrompt(false)}
          actions={
            <>
              <Button
                action={() =>
                  run(async () => {
                    await navigate('/drafts');
                    setShowPrompt(false);
                  })
                }
              >
                返回并刷新草稿
              </Button>
              <CopyPrompt text={experiencePrompt} />
            </>
          }
        >
          <p>
            把下面的提示词发到你在 <strong>{home.project?.dir}</strong> 刚完成任务的 Agent 会话。
          </p>
          <textarea className="member-prompt" aria-label="整理经验提示词" readOnly value={experiencePrompt} />
          <p>Agent 写好草稿后点「返回并刷新草稿」，选择它给出的标题，再点「预览分享」。</p>
        </Modal>
      )}
    </>
  );
}
