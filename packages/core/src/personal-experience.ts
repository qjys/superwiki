import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { memberInbox, validWikiSegment } from './wiki-format.js';

export const experienceDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const experienceBranch = /^(pe-[0-9a-f]{24}|pc-[0-9a-f]{24})-[0-9a-f]{12}$/;
export function personalPage(login: string, name: string) {
  if (
    !/^[a-z\d][a-z\d-]*$/i.test(login) ||
    !validWikiSegment(name) ||
    !/^[^/\\]+\.md$/i.test(name) ||
    name.startsWith('.') ||
    name.toLowerCase() === 'skill.md'
  )
    throw Error('无效的成员经验文件名。');
  return memberInbox(login) + '/' + name;
}
export interface ExperienceConflict {
  id: string;
  login: string;
  scope: 'personal' | 'team';
  question: string;
  observations: string[];
  options: string[];
  sources: string[];
  targets: string[];
}
export function conflictPath(login: string, id: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(login) || !/^pc-[a-f0-9]{24}$/.test(id)) throw Error('无效的冲突编号。');
  return 'curator/conflicts/' + login.toLowerCase() + '/' + id + '.json';
}
export function checkConflict(value: ExperienceConflict, login: string, id: string) {
  const strings = (v: unknown, n: number) =>
    Array.isArray(v) &&
    v.length >= n &&
    v.length <= 64 &&
    v.every((s) => typeof s === 'string' && s.trim() && s.length <= 16000);
  if (
    !value ||
    Object.keys(value).some(
      (key) =>
        !['id', 'login', 'scope', 'question', 'observations', 'options', 'sources', 'targets'].includes(key),
    ) ||
    value.id !== id ||
    value.login !== login ||
    !['personal', 'team'].includes(value.scope) ||
    typeof value.question !== 'string' ||
    !value.question.trim() ||
    value.question.length > 4000 ||
    !strings(value.observations, 2) ||
    !strings(value.options, 1) ||
    !strings(value.sources, 2) ||
    !Array.isArray(value.targets) ||
    value.targets.length > 64 ||
    !value.targets.every((p) => typeof p === 'string' && personalPage(login, posix.basename(p)) === p)
  )
    throw Error('冲突材料缺少有效双方证据、范围或来源。');
  return value;
}
