// Card v1: the Work card of an issue description, read the way the description is displayed.
// Stub: the reader is written after its tests.

export const WORK_CARD_FIELDS = ['context', 'needs', 'tests', 'size'] as const;
export type WorkCardField = typeof WORK_CARD_FIELDS[number];

export interface WorkCardTrusted { issueKey: string; revision: string; repositoryId: string }
export interface WorkCardTest { file: string; name: string }
export interface WorkCardV1 {
  version: 1;
  issueKey: string;
  revision: string;
  repositoryId: string;
  context: string;
  mode: 'write' | 'no-write';
  paths: string[];
  needs: string[];
  consumes: string[];
  produces: string[];
  tests: WorkCardTest[];
  size: number;
}
export type WorkCardReading =
  | { ok: true; card: WorkCardV1 }
  | { ok: false; reason: 'no-card' | 'unreadable' | 'incomplete'; missing: WorkCardField[] };

export function readWorkCard(description: unknown, trusted: WorkCardTrusted): WorkCardReading {
  void description; void trusted;
  return { ok: false, reason: 'no-card', missing: [] };
}
