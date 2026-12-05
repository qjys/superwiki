import { randomUUID } from 'node:crypto';
import { publish } from '@superwiki/collector';
import type { ProjectSelection, PublishedPreview, ShareStatus } from '../shared.js';

const successNoticeMs = 5000;

export class DraftShares {
  private preview?: PublishedPreview & { token: string };
  private jobs = new Map<string, ShareStatus & ProjectSelection>();

  constructor(
    private selection: () => ProjectSelection | null,
    private notify: () => void,
  ) {}

  remember(preview: PublishedPreview) {
    this.preview = { ...preview, token: randomUUID() };
    return this.preview;
  }

  invalidatePreview() {
    this.preview = undefined;
  }

  list() {
    const active = this.selection();
    return [...this.jobs.values()].filter((job) => job.dir === active?.dir && job.repo === active?.repo);
  }

  dismiss(token: string) {
    const job = this.list().find((item) => item.token === token);
    if (job?.result || job?.error) {
      this.jobs.delete(token);
      this.notify();
    }
  }

  start(token: string) {
    const preview = this.preview;
    if (!preview || preview.token !== token || preview.projectDir !== this.selection()?.dir)
      throw Error('预览已过期，请重新预览草稿。');
    const previous = this.list().find((job) => job.file === preview.file);
    if (previous && !previous.error && !previous.result) throw Error('这篇草稿正在分享。');
    if (previous) this.jobs.delete(previous.token);
    const job = {
      token,
      file: preview.file,
      title: preview.title,
      dir: preview.projectDir,
      repo: preview.repo,
      progress: '正在核对草稿',
    };
    this.jobs.set(token, job);
    this.notify();
    const update = (change: Partial<ShareStatus>) => {
      Object.assign(job, change);
      this.notify();
    };
    void publish(preview, undefined, (progress) => update({ progress })).then(
      (result) => {
        if (this.preview === preview) this.invalidatePreview();
        update({ result: { url: result.url, number: result.number } });
        setTimeout(() => {
          if (this.jobs.has(token)) update({ notificationExpired: true });
        }, successNoticeMs).unref();
      },
      (err) => update({ error: err instanceof Error ? err.message : String(err) }),
    );
  }
}
