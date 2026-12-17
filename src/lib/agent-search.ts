import { Prisma } from '@prisma/client';
import type { AppAuthContext } from '@/lib/apps/auth-middleware';
import { prisma } from '@/lib/prisma';
import { noteSearchBatch, resolveSearchScope, searchCallerFromAppContext, type SearchCaller, type SearchScope } from './agent-search-scope';
import { stripHtmlToPlainText } from '@/lib/html-sanitizer';
import { documentKey, fuseSearchResults, rankedMethods, responseBytes, SearchError, type RankedDocument, type SearchMethod, type SearchQuery, type SearchType } from './agent-search-query';
import { searchLexical, noteLinksRecheckQuery, rankedByWords, rankedNoteLinksQuery, vectorScope, type RankedNoteLink } from './agent-search-lexical';
import { searchVectors, vectorLimit } from './agent-search-vectors';
import { hydrateWorkSources, issueUrl, searchSource, withoutCopiedNote } from './agent-search-sources';
import type { SearchSourceKind } from './agent-search-scope';

/** How long after its deadline a related Note lookup stops waiting for the database (CLB-1716). */
const RELATED_CUTOFF_GRACE_MS = 100;
/** At most this many related Note batches at once, each counted until it settles, so lookups whose callers gave up
 * cannot pile up waiting for connections (CLB-1716). */
const RELATED_BATCHES = 4;
let relatedBatches = 0;

export type SearchResult = {
  id: string; type: SearchType; sourceKind: SearchSourceKind; sourceId: string; title: string; excerpt: string; url: string; projectId: string | null;
  updatedAt: string; issueKey?: string | null; status?: string | null; assignee?: { id: string; name: string | null } | null;
  issueId?: string; matchType: string; methods: SearchMethod[]; score: number;
};

async function hydrate(path: string, scope: SearchScope, selected: RankedDocument[]) {
  // Comments, replies and exit notes are activity too, read from their own tables.
  const ids = (type: SearchType) => selected.filter(d => d.type === type && (d.sourceKind ?? type) === type).map(d => d.id);
  const excerpt = (text: string | null) => stripHtmlToPlainText(text || '').slice(0, 1200);
  const [issues, notes, activities, sources] = await Promise.all([
    ids('issue').length ? prisma.issue.findMany({ where: { AND: [scope.where.issue!], id: { in: ids('issue') } },
      select: { id: true, title: true, description: true, issueKey: true, status: true, statusValue: true, projectId: true, updatedAt: true,
        projectStatus: { select: { name: true } }, assignee: { select: { id: true, name: true } } } }) : [],
    ids('note').length ? prisma.note.findMany({ where: { AND: [scope.where.note!], id: { in: ids('note') } },
      select: { id: true, title: true, content: true, projectId: true, updatedAt: true } }) : [],
    ids('activity').length ? prisma.issueActivity.findMany({ where: { workspaceId: scope.workspaceId, itemType: 'ISSUE', id: { in: ids('activity') } },
      select: { id: true, action: true, itemId: true, projectId: true, fieldName: true, details: true, oldValue: true, newValue: true, createdAt: true } }) : [],
    hydrateWorkSources(prisma, scope, path, excerpt, selected),
  ]);
  // Activities have no Issue FK; recheck the current parent before returning historical content.
  const parents = activities.length ? await prisma.issue.findMany({ where: { AND: [scope.where.parent!],
    id: { in: activities.map(a => a.itemId) } }, select: { id: true, issueKey: true, projectId: true } }) : [];
  const parentIssues = new Map(parents.map(i => [i.id, i]));
  const results: Array<Omit<SearchResult, 'matchType' | 'methods' | 'score'>> = [
    ...issues.map(i => ({ id: i.id, type: 'issue' as const, sourceKind: 'issue' as const, sourceId: i.id, title: i.title, excerpt: excerpt(i.description), issueKey: i.issueKey,
      status: i.projectStatus?.name ?? (i.statusValue || i.status), assignee: i.assignee, projectId: i.projectId,
      updatedAt: i.updatedAt.toISOString(), url: issueUrl(path, i) })),
    ...notes.map(n => ({ id: n.id, type: 'note' as const, sourceKind: 'note' as const, sourceId: n.id, title: n.title, excerpt: excerpt(n.content), projectId: n.projectId,
      updatedAt: n.updatedAt.toISOString(), url: `${path}/notes/${encodeURIComponent(n.id)}` })),
    ...activities.filter(a => parentIssues.has(a.itemId) && (!a.projectId || parentIssues.get(a.itemId)!.projectId === a.projectId)).map(a => ({
      id: a.id, type: 'activity' as const, sourceKind: 'activity' as const, sourceId: a.id, issueId: a.itemId, title: `${a.action}${a.fieldName ? `: ${a.fieldName}` : ''}`,
      excerpt: excerpt([withoutCopiedNote(a.action, a.details), a.oldValue, a.newValue].filter(Boolean).join('\n')), projectId: parentIssues.get(a.itemId)!.projectId,
      updatedAt: a.createdAt.toISOString(), url: issueUrl(path, parentIssues.get(a.itemId)!) })),
    ...sources.map(s => ({ id: s.sourceId, type: 'activity' as const, ...s })),
  ];
  return new Map(results.map(r => [documentKey(r), r]));
}

/** Run context needs only titles and links. Keep the same scope and final access check as a full page. */
export async function searchNoteLinks(caller: SearchCaller, query: SearchQuery,
  { workspaceSlug, preferredProjectId, deadline }: { workspaceSlug?: string | null; preferredProjectId?: string; deadline?: number }
): Promise<Array<RankedNoteLink & { url: string }>> {
  const notes = { ...query, type: 'note' as const, mode: 'keyword' as const };
  const timeout = () => new SearchError('timeout', 'Related Note lookup timed out', 503);
  const budget = deadline === undefined ? undefined : deadline - Date.now();
  if (budget !== undefined && budget <= 0) throw timeout(); // PostgreSQL treats zero as unlimited.
  const { scope, reads, confirm } = noteSearchBatch(prisma, caller, notes);
  // A busy app takes tens of milliseconds to send each next statement, so the access reads, the ranking and the
  // recheck go to the database as one batch: one transaction on one connection, and the app is asked once (CLB-1716).
  // Before each statement the database sets what is left of the deadline: by its own clock since the batch began, and
  // by the app's deadline should the batch have waited for a connection. With nothing left, the setting is out of range
  // and the batch stops there, so a lookup admitted late never ranks. Local settings disappear on commit or rollback.
  // Whole-word ranking reads in full only the Notes the trigram indexes name; reading every readable body instead made
  // a caller who can see many Notes time out (CLB-1716). The first statement keeps the session's own scan settings and
  // the recheck plans with them again. These settings also end with the transaction.
  const words = rankedByWords(notes);
  const kept = words ? Prisma.sql`, set_config('collab.seqscan', current_setting('enable_seqscan'), true),
    set_config('collab.indexscan', current_setting('enable_indexscan'), true)` : Prisma.empty;
  const indexed = words
    ? Prisma.sql`, set_config('enable_seqscan', 'off', true), set_config('enable_indexscan', 'off', true)` : Prisma.empty;
  const restored = words ? Prisma.sql`, set_config('enable_seqscan', current_setting('collab.seqscan'), true),
    set_config('enable_indexscan', current_setting('collab.indexscan'), true)` : Prisma.empty;
  const limit = (plan = Prisma.empty) => budget === undefined ? prisma.$queryRaw`SELECT set_config('jit', 'off', true) ${plan}`
    : prisma.$queryRaw`SELECT set_config('jit', 'off', true) ${plan}, set_config('statement_timeout', (SELECT CASE WHEN left_ms > 0 THEN left_ms ELSE -1 END
      FROM (SELECT least(${budget}::int - (extract(epoch FROM clock_timestamp() - transaction_timestamp()) * 1000)::int,
        ${deadline}::bigint - (extract(epoch FROM clock_timestamp()) * 1000)::bigint) AS left_ms) remaining)::text, true)`;
  if (relatedBatches >= RELATED_BATCHES) throw new SearchError('busy', 'Too many related Note lookups are waiting for the database', 503);
  const batch = prisma.$transaction([
    ...reads.flatMap((read, i) => [limit(i ? Prisma.empty : kept), read]),
    limit(indexed), prisma.$queryRaw<RankedNoteLink[]>(rankedNoteLinksQuery(notes, scope, preferredProjectId)),
    // A fresh snapshot: access revoked while the ranking ran removes its Notes.
    limit(restored), prisma.$queryRaw<{ id: string }[]>(noteLinksRecheckQuery(scope)),
  ], { isolationLevel: 'ReadCommitted' });
  relatedBatches++;
  batch.catch(() => undefined).finally(() => { relatedBatches--; });
  // The batch cannot give up its wait for a connection: stop waiting for it shortly after the deadline instead.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutoff = budget === undefined ? null
    : new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout()), budget + RELATED_CUTOFF_GRACE_MS); });
  const results = await (cutoff ? Promise.race([batch, cutoff]) : batch).catch((error: unknown) => {
    const db = error as { code?: string; meta?: { code?: string } };
    if (deadline !== undefined && (db.meta?.code === '57014' || db.meta?.code === '22023' || Date.now() >= deadline)) throw timeout();
    throw error;
  }).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  confirm(results.filter((_, i) => i % 2 === 1).slice(0, reads.length));
  if (deadline !== undefined && Date.now() >= deadline) throw timeout();
  const rows = results[results.length - 3] as RankedNoteLink[];
  const allowed = new Set((results[results.length - 1] as { id: string }[]).map(row => row.id));
  const path = `/${encodeURIComponent(workspaceSlug || caller.workspaceId)}`;
  return rows.filter(row => allowed.has(row.id)).map(row => ({
    ...row, title: row.title.slice(0, 300), url: `${path}/notes/${encodeURIComponent(row.id)}`,
  }));
}

/** Search for an app token: its user, workspace and scopes. */
export async function searchProjectContent(context: AppAuthContext, query: SearchQuery) {
  return searchWork(searchCallerFromAppContext(context), query, context.workspace.slug);
}

/**
 * The one search service, for a verified session or a token caller. Links use the workspace slug when given; the
 * workspace searched is always the caller's.
 */
export async function searchWork(caller: SearchCaller, query: SearchQuery, workspaceSlug?: string | null) {
  const started = Date.now();
  const path = `/${encodeURIComponent(workspaceSlug || caller.workspaceId)}`;
  const page = await searchPage(caller, path, query, started) ?? await searchPage(caller, path, query, started);
  if (!page) throw new SearchError('scope_changed', 'Search access changed. Retry the search.', 503);
  return page;
}

async function searchPage(caller: SearchCaller, path: string, query: SearchQuery, started: number) {
  const scope = await resolveSearchScope(prisma, caller, query);
  const useVectors = query.mode === 'hybrid' || query.mode === 'semantic';
  const limit = useVectors ? vectorLimit() : 0;
  // Without a provider only the displayed count is needed. Take it after hydration.
  const audit = limit ? await vectorScope(scope, limit) : null;
  // With a provider, rank lexically while it answers: the first `limit` places hold both a fused page and a fallback page.
  const early = limit && query.offset + query.limit + 1 <= limit ? searchLexical(query, scope, 0, limit) : null;
  early?.catch(() => undefined);
  const semantic = useVectors ? await searchVectors(query.query, audit?.documents ?? [], audit?.total ?? 0) : null;
  if (query.mode === 'semantic' && semantic?.coverage.status === 'unavailable') throw new SearchError('semantic_unavailable', `Semantic search unavailable: ${semantic.coverage.reason}. Use keyword or hybrid mode.`, 503);
  const fallback = useVectors && semantic?.coverage.status === 'unavailable';
  // Fusion needs the full lexical ranking only for a verified, bounded scope. Hybrid's lexical half is
  // already fused from keyword and typo rankings; semantic mode keeps only complete identifiers from it.
  const fuse = !!semantic?.results.length;
  const lexical = early ? (await early).slice(fuse ? 0 : query.offset, fuse ? limit : query.offset + query.limit + 1)
    : await searchLexical(query, scope, fuse ? 0 : query.offset, fuse ? limit : query.limit + 1);
  const ranked = fuse && semantic ? (query.mode === 'semantic' ? fuseSearchResults(lexical.filter(r => r.exactIdentifier), semantic.results)
    : fuseSearchResults(lexical, semantic.results, true)) : lexical;
  const start = fuse ? query.offset : 0;
  const selected = ranked.slice(start, start + query.limit);
  const hydrated = await hydrate(path, scope, selected);
  const lookahead = ranked.slice(start + query.limit, start + query.limit + 1);
  if (semantic && !audit?.documents.length) semantic.coverage.total = (await vectorScope(scope, 0)).total;
  const allowed = await scope.recheck([...selected, ...lookahead, ...(audit?.documents ?? [])].map(searchSource));
  const indexedDates = new Map((audit?.documents ?? []).map(d => [documentKey(d), d.updatedAt.toISOString()]));
  const positions = new Map(selected.map((d, i) => [documentKey(d), query.offset + i + 1]));
  const results = selected.flatMap(r => {
    const current = hydrated.get(documentKey(r));
    const methods = rankedMethods(r);
    if (!allowed.has(documentKey(r)) || !current || (methods.includes('semantic') && current.updatedAt !== indexedDates.get(documentKey(r)))) return [];
    return [{ ...current, title: current.title.slice(0, 300), matchType: r.matchType, methods, score: r.score }];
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
