import type { AppAuthContext } from '@/lib/apps/auth-middleware';
import { prisma } from '@/lib/prisma';
import { resolveSearchScope, searchCallerFromAppContext, type SearchScope } from './agent-search-scope';
import { stripHtmlToPlainText } from '@/lib/html-sanitizer';
import { documentKey, fuseSearchResults, responseBytes, SearchError, type SearchQuery, type SearchType } from './agent-search-query';
import { searchLexical, vectorScope } from './agent-search-lexical';
import { searchVectors, vectorLimit } from './agent-search-vectors';

export type SearchResult = {
  id: string; type: SearchType; title: string; excerpt: string; url: string; projectId: string | null;
  updatedAt: string; issueKey?: string | null; status?: string | null; assignee?: { id: string; name: string | null } | null;
  issueId?: string; matchType: string; score: number;
};

async function hydrate(context: AppAuthContext, scope: SearchScope, selected: Array<{ id: string; type: SearchType }>) {
  const ids = (type: SearchType) => selected.filter(d => d.type === type).map(d => d.id);
  const [issues, notes, activities] = await Promise.all([
    ids('issue').length ? prisma.issue.findMany({ where: { AND: [scope.where.issue!], id: { in: ids('issue') } },
      select: { id: true, title: true, description: true, issueKey: true, status: true, statusValue: true, projectId: true, updatedAt: true,
        projectStatus: { select: { name: true } }, assignee: { select: { id: true, name: true } } } }) : [],
    ids('note').length ? prisma.note.findMany({ where: { AND: [scope.where.note!], id: { in: ids('note') } },
      select: { id: true, title: true, content: true, projectId: true, updatedAt: true } }) : [],
    ids('activity').length ? prisma.issueActivity.findMany({ where: { workspaceId: scope.workspaceId, itemType: 'ISSUE', id: { in: ids('activity') } },
      select: { id: true, action: true, itemId: true, projectId: true, fieldName: true, details: true, oldValue: true, newValue: true, createdAt: true } }) : [],
  ]);
  // Activities have no Issue FK; recheck the current parent before returning historical content.
  const parents = activities.length ? await prisma.issue.findMany({ where: { AND: [scope.where.parent!],
    id: { in: activities.map(a => a.itemId) } }, select: { id: true, projectId: true } }) : [];
  const parentProjects = new Map(parents.map(i => [i.id, i.projectId]));
  const path = `/${encodeURIComponent(context.workspace.slug || context.workspace.id)}`;
  const excerpt = (text: string | null) => stripHtmlToPlainText(text || '').slice(0, 1200);
  const results: Array<Omit<SearchResult, 'matchType' | 'score'>> = [
    ...issues.map(i => ({ id: i.id, type: 'issue' as const, title: i.title, excerpt: excerpt(i.description), issueKey: i.issueKey,
      status: i.projectStatus?.name ?? (i.statusValue || i.status), assignee: i.assignee, projectId: i.projectId,
      updatedAt: i.updatedAt.toISOString(), url: `${path}/issues/${encodeURIComponent(i.issueKey || i.id)}` })),
    ...notes.map(n => ({ id: n.id, type: 'note' as const, title: n.title, excerpt: excerpt(n.content), projectId: n.projectId,
      updatedAt: n.updatedAt.toISOString(), url: `${path}/notes/${encodeURIComponent(n.id)}` })),
    ...activities.filter(a => parentProjects.has(a.itemId) && (!a.projectId || parentProjects.get(a.itemId) === a.projectId)).map(a => ({
      id: a.id, type: 'activity' as const, issueId: a.itemId, title: `${a.action}${a.fieldName ? `: ${a.fieldName}` : ''}`,
      excerpt: excerpt([a.details, a.oldValue, a.newValue].filter(Boolean).join('\n')), projectId: parentProjects.get(a.itemId)!,
      updatedAt: a.createdAt.toISOString(), url: `${path}/issues/${encodeURIComponent(a.itemId)}` })),
  ];
  return new Map(results.map(r => [documentKey(r), r]));
}

export async function searchProjectContent(context: AppAuthContext, query: SearchQuery) {
  const started = Date.now();
  const page = await searchPage(context, query, started) ?? await searchPage(context, query, started);
  if (!page) throw new SearchError('scope_changed', 'Search access changed. Retry the search.', 503);
  return page;
}

async function searchPage(context: AppAuthContext, query: SearchQuery, started: number) {
  const scope = await resolveSearchScope(prisma, searchCallerFromAppContext(context), query);
  const useVectors = query.mode === 'hybrid' || query.mode === 'semantic';
  const limit = useVectors ? vectorLimit() : 0;
  // Without a provider only the displayed count is needed. Take it after hydration.
  const audit = limit ? await vectorScope(scope, limit) : null;
  const semantic = useVectors ? await searchVectors(query.query, audit?.documents ?? [], audit?.total ?? 0) : null;
  if (query.mode === 'semantic' && semantic?.coverage.status === 'unavailable') throw new SearchError('semantic_unavailable', `Semantic search unavailable: ${semantic.coverage.reason}. Use keyword or hybrid mode.`, 503);
  const fallback = useVectors && semantic?.coverage.status === 'unavailable';
  // Fusion needs the full lexical ranking only for a verified, bounded scope.
  const fuse = !!semantic?.results.length;
  const lexical = await searchLexical(query, scope, fuse ? 0 : query.offset, fuse ? limit : query.limit + 1);
  const ranked = fuse && semantic ? fuseSearchResults(query.mode === 'semantic' ? lexical.filter(r => r.exactIdentifier) : lexical, semantic.results) : lexical;
  const start = fuse ? query.offset : 0;
  const selected = ranked.slice(start, start + query.limit);
  const hydrated = await hydrate(context, scope, selected);
  const lookahead = ranked.slice(start + query.limit, start + query.limit + 1);
  if (semantic && !audit?.documents.length) semantic.coverage.total = (await vectorScope(scope, 0)).total;
  const allowed = await scope.recheck([...selected, ...lookahead, ...(audit?.documents ?? [])]);
  const indexedDates = new Map((audit?.documents ?? []).map(d => [documentKey(d), d.updatedAt.toISOString()]));
  const positions = new Map(selected.map((d, i) => [documentKey(d), query.offset + i + 1]));
  const results = selected.flatMap(r => {
    const current = hydrated.get(documentKey(r));
    if (!allowed.has(documentKey(r)) || !current || (['semantic', 'hybrid'].includes(r.matchType) && current.updatedAt !== indexedDates.get(documentKey(r)))) return [];
    return [{ ...current, title: current.title.slice(0, 300), matchType: r.matchType, score: r.score }];
  });
  if (audit?.documents.some(d => !allowed.has(documentKey(d)))) {
    // A stale ranking or its coverage counters could describe a revoked source.
    throw new SearchError('semantic_unavailable', 'Search access changed. Retry the search.', 503);
  }
  // A revoked page entry shifts the next offset, and a lost lookahead
  // can hide later results. Re-rank once under fresh access in either case.
  if ([...selected, ...lookahead].some(d => !allowed.has(documentKey(d)))) {
    return null;
  }
  const hasMore = lookahead.length > 0;
  const next = query.offset + selected.length;
  const response = { query: query.query, requestedMode: query.mode, mode: fallback ? 'keyword' : query.mode, results,
    pagination: { offset: query.offset, nextOffset: hasMore ? next : null, hasMore },
    metadata: { generatedAt: new Date().toISOString(), elapsedMs: Date.now() - started,
      searchedTypes: scope.types,
      vectorCoverage: semantic?.coverage || null, fallback: fallback ? { from: query.mode, to: 'keyword', reason: semantic!.coverage.reason } : null,
      budget: { maxTokens: query.maxTokens, tokenUpperBound: 0, estimator: 'utf8_bytes', truncated: false } } };
  response.metadata.budget.tokenUpperBound = responseBytes(response) + 8;
  while (response.metadata.budget.tokenUpperBound > query.maxTokens && response.results.length) {
    const last = response.results.pop()!;
    response.pagination.nextOffset = positions.get(documentKey(last))! - 1;
    response.pagination.hasMore = true;
    response.metadata.budget.truncated = true;
    response.metadata.budget.tokenUpperBound = responseBytes(response) + 8;
  }
  if (response.metadata.budget.tokenUpperBound > query.maxTokens || (results.length === 0 && hydrated.size > 0 && response.metadata.budget.truncated)) {
    throw new SearchError('budget_too_small', 'Increase maxTokens to include at least one search result', 422);
  }
  return response;
}

export type IndexedPage = Awaited<ReturnType<typeof searchProjectContent>>;
