import { z } from 'zod';
import type { SearchSourceKind } from './agent-search-scope';

export const searchModes = ['exact', 'keyword', 'semantic', 'hybrid', 'fuzzy'] as const;
export const searchTypes = ['issue', 'note', 'activity'] as const;
const identifier = z.string().trim().min(1).max(128);
const integer = (fallback: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(fallback);

export const searchQuerySchema = z.object({
  query: z.string().trim().min(1).max(500),
  mode: z.enum(searchModes).default('hybrid'),
  type: z.enum(['all', ...searchTypes]).default('all'),
  projectId: identifier.optional(),
  status: identifier.optional(),
  assigneeId: identifier.optional(),
  after: z.string().datetime({ offset: true }).optional(),
  before: z.string().datetime({ offset: true }).optional(),
  limit: integer(20, 1, 50),
  offset: integer(0, 0, Number.MAX_SAFE_INTEGER - 50),
  maxTokens: integer(8000, 1024, 64000),
}).strict().refine(value => !value.after || !value.before || new Date(value.after) <= new Date(value.before), {
  message: 'after must not be later than before', path: ['after'],
});

export type SearchQuery = z.infer<typeof searchQuerySchema>;
export type SearchType = typeof searchTypes[number];
export type SearchMode = typeof searchModes[number];
/** sourceKind names the record behind the public type: comments, replies and exit notes are activity. Absent means the type itself. */
export type SearchDocument = { id: string; type: SearchType; sourceKind?: SearchSourceKind; updatedAt: Date; projectId: string | null };
/** A ranking that contributed to a result. Exact, keyword and fuzzy searches have one; hybrid fuses keyword, fuzzy and semantic. */
export type SearchMethod = 'exact' | 'keyword' | 'fuzzy' | 'semantic';
const METHOD_ORDER: SearchMethod[] = ['exact', 'keyword', 'fuzzy', 'semantic'];
/** `methods` lists each contributing ranking once; absent means the one its matchType names. */
export type RankedDocument = { id: string; type: SearchType; sourceKind?: SearchSourceKind; score: number; exactIdentifier: boolean; matchType: SearchMode; methods?: SearchMethod[] };

export class SearchError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

/** A source's canonical identity, its kind and its own ID: a comment and an event never share a key. */
export function documentKey(document: Pick<SearchDocument, 'id' | 'type' | 'sourceKind'>) {
  return `${document.sourceKind ?? document.type}:${document.id}`;
}

/** Each contributing ranking once, in a fixed order. */
export function searchMethods(methods: Iterable<SearchMethod>) {
  const set = new Set(methods);
  return METHOD_ORDER.filter(method => set.has(method));
}

/** The rankings that found a document. */
export const rankedMethods = (item: RankedDocument): SearchMethod[] => item.methods?.length ? searchMethods(item.methods)
  : [item.matchType === 'hybrid' ? 'keyword' : item.matchType];

/** Why a result appeared: a complete identifier, else the rankings that found it. */
export function matchTypeOf(exactIdentifier: boolean, methods: readonly SearchMethod[]): SearchMode {
  if (exactIdentifier || methods.includes('exact')) return 'exact';
  if (methods.includes('semantic')) return methods.length > 1 ? 'hybrid' : 'semantic';
  return methods.includes('keyword') ? 'keyword' : 'fuzzy';
}

/**
 * Reciprocal rank fusion: every ranking adds 1 / (60 + one-based rank) to each document it holds. Complete identifiers
 * lead; ties keep type, then source identity. With `keywordFused`, the first list was already fused from keyword and
 * typo rankings (in SQL) and brings its own sums.
 */
export function fuseSearchResults(keyword: RankedDocument[], semantic: RankedDocument[], keywordFused = false) {
  const merged = new Map<string, RankedDocument & { methods: SearchMethod[] }>();
  const add = (item: RankedDocument, score: number) => {
    const key = documentKey(item), previous = merged.get(key);
    const methods = searchMethods([...(previous?.methods ?? []), ...rankedMethods(item)]);
    const exactIdentifier = item.exactIdentifier || !!previous?.exactIdentifier;
    merged.set(key, { ...(previous ?? item), exactIdentifier, methods, score: (previous?.score || 0) + score, matchType: matchTypeOf(exactIdentifier, methods) });
  };
  keyword.forEach((item, rank) => add(item, keywordFused ? item.score : 1 / (60 + rank + 1)));
  semantic.forEach((item, rank) => add(item, 1 / (60 + rank + 1)));
  return [...merged.values()].sort((a, b) => Number(b.exactIdentifier) - Number(a.exactIdentifier) || b.score - a.score
    || a.type.localeCompare(b.type) || documentKey(a).localeCompare(documentKey(b)));
}

// A UTF-8 byte budget conservatively bounds byte-based model tokenizers without choosing an agent's model.
export function responseBytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
