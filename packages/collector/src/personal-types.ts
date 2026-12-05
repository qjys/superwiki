import type { CodeProject, ExperienceConflict, Submission } from '@superwiki/core';
export interface Candidate {
  key: string;
  session: string;
  thread: string;
  version: string;
  slug: string;
  markdown: string;
  file: string;
  repo: string | null;
  codeProject?: CodeProject | null;
  commit?: string | null;
}
export interface Evidence {
  ref: string;
  quote: string;
}
export interface Page {
  id: string;
  name: string;
  body: string;
  remote: string | null;
  localFile?: string;
  group?: string;
}
export interface Change {
  name: string;
  before: string | null;
  localBefore?: string;
  after: string | null;
  reason: string;
  evidence: Evidence[];
}
export interface Group {
  id: string;
  keys: string[];
  title: string;
  reason: string;
  changes: Change[];
  base: string | null;
  basis: string;
  conflict?: ExperienceConflict;
  selected?: { file: string };
  published?: Submission;
  obsolete?: boolean;
  memberEdit?: boolean;
  previewHash?: string;
  intent?: { base: string; tree: string; hash: string };
}
export interface Ledger {
  projections?: Record<string, { name: string; hash: string; group: string; source?: boolean }>;
  runs: Record<string, { candidate: Candidate; groups: string[]; reason: string }>;
  groups: Record<string, Group>;
}
export interface View {
  pages: Map<string, Page>;
  base: string | null;
  fingerprint: string;
}
export interface Query {
  kind: 'search' | 'document' | 'history' | 'session';
  ref: string;
  query: string;
  offset: number;
}
export interface Proposal {
  target: string;
  action: 'create' | 'update' | 'retract';
  title: string;
  markdown: string;
  reason: string;
  evidence: Evidence[];
}
export interface Dispute {
  scope: 'personal' | 'team';
  question: string;
  observations: string[];
  options: string[];
  targets: string[];
  evidence: Evidence[];
}
export interface Decision {
  phase: 'inspect' | 'finish';
  reason: string;
  queries: Query[];
  edits: Proposal[];
  conflicts: Dispute[];
}
