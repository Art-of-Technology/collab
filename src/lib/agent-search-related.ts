import { searchWork } from './agent-search';
import { searchQuerySchema } from './agent-search-query';
import type { SearchCaller } from './agent-search-scope';

/**
 * Notes related to a piece of work, for a run's context (CLB-1567, docs/agent-search.md § Ranking and handoffs).
 * Lexical only, so no provider wait; read through the one search service, so the caller's current Note access,
 * a seat's project and revocation apply as they do to any search.
 */
export type RelatedNoteCandidate = { id: string; projectId: string | null; title: string; url: string; score: number };

export async function relatedNoteCandidates(caller: SearchCaller, text: string,
  options: { projectId?: string; workspaceSlug?: string | null; limit?: number } = {}): Promise<RelatedNoteCandidate[]> {
  const query = searchQuerySchema.parse({ query: text.trim().slice(0, 500), mode: 'keyword', type: 'note',
    projectId: options.projectId, limit: options.limit ?? 20 });
  const page = await searchWork(caller, query, options.workspaceSlug);
  return page.results.map(note => ({ id: note.id, projectId: note.projectId, title: note.title, url: note.url, score: note.score }));
}
