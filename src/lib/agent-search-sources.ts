import type { prisma } from '@/lib/prisma';
import type { SearchDocument, SearchType } from './agent-search-query';
import type { SearchScope, SearchSource, SearchSourceKind } from './agent-search-scope';

/**
 * The records search reads, and how each is shown (CLB-1564, docs/agent-search.md § Sources and indexes).
 * Comments, replies and exit notes keep the public type activity; sourceKind and sourceId name the record itself,
 * and (sourceKind, sourceId) is a result's canonical identity.
 */

/** The tables ranked for each public type. A comment row is a comment or a reply by its parentId. */
export type LexicalSource = SearchType | 'comment' | 'exitNote';
export const LEXICAL_SOURCES: Record<SearchType, LexicalSource[]> = { issue: ['issue'], note: ['note'], activity: ['activity', 'comment', 'exitNote'] };

/** Activity entries that only point at a comment. The comment is read instead, so an edit or a deletion leaves no stale copy to find. */
export const MIRRORED_ACTIONS = ['COMMENTED'] as const;
/**
 * A finished run's event copies the run's note as "content" beside what only it carries (pull request, commit, waits,
 * ask). The note is read at the run; the event stays findable by the rest. Matches the JSON string value written there.
 */
export const EXIT_NOTE_EVENT = 'AGENT_RUN_FINISHED';
export const COPIED_NOTE = String.raw`"content":"(\\.|[^"\\])*"`;
/**
 * Activity entries left out of vector scope. The producer embeds an event's whole details, so the stored vector of a
 * finished run's event still holds the copied note: these rank lexically only, where the note is blanked.
 */
export const LEXICAL_ONLY_ACTIONS = [EXIT_NOTE_EVENT] as const;
export const withoutCopiedNote =(action: string, details: string | null) =>
  action === EXIT_NOTE_EVENT && details ? details.replace(new RegExp(COPIED_NOTE, 'g'), '"content":""') : details;

export type WorkSource = {
  sourceKind: SearchSourceKind; sourceId: string; issueId?: string; title: string; url: string; updatedAt: string;
  projectId: string | null; excerpt: string;
};

/** The source a ranked document stands for, as recheck reads it. */
export const searchSource = (document: Pick<SearchDocument, 'id' | 'type' | 'sourceKind'>): SearchSource =>
  ({ type: document.sourceKind ?? document.type, id: document.id });

/** Children link to their current parent issue, by its key when it has one. */
export const issueUrl = (path: string, issue: { id: string; issueKey: string | null }) => `${path}/issues/${encodeURIComponent(issue.issueKey || issue.id)}`;

/** Comments, replies and exit notes among the selected documents, read now under the scope's parent predicates. */
export async function hydrateWorkSources(db: typeof prisma, scope: SearchScope, path: string, excerpt: (text: string | null) => string,
  selected: ReadonlyArray<Pick<SearchDocument, 'id' | 'type' | 'sourceKind'>>): Promise<WorkSource[]> {
  const ids = (...kinds: SearchSourceKind[]) => selected.filter(d => d.sourceKind && kinds.includes(d.sourceKind)).map(d => d.id);
  const parent = { select: { id: true, issueKey: true, projectId: true } };
  const [comments, runs] = await Promise.all([
    ids('comment', 'reply').length && scope.where.comment ? db.issueComment.findMany({ where: { AND: [scope.where.comment, { id: { in: ids('comment', 'reply') } }] },
      select: { id: true, content: true, parentId: true, updatedAt: true, issue: parent } }) : [],
    ids('exitNote').length && scope.where.exitNote ? db.agentRun.findMany({ where: { AND: [scope.where.exitNote, { id: { in: ids('exitNote') } }] },
      select: { id: true, note: true, endedAt: true, issue: parent } }) : [],
  ]);
  return [
    ...comments.map(c => ({ sourceKind: c.parentId ? 'reply' as const : 'comment' as const, sourceId: c.id, issueId: c.issue.id,
      title: c.parentId ? 'Reply' : 'Comment', excerpt: excerpt(c.content), projectId: c.issue.projectId,
      updatedAt: c.updatedAt.toISOString(), url: issueUrl(path, c.issue) })),
    ...runs.map(r => ({ sourceKind: 'exitNote' as const, sourceId: r.id, issueId: r.issue.id, title: 'Exit note', excerpt: excerpt(r.note),
      projectId: r.issue.projectId, updatedAt: r.endedAt!.toISOString(), url: issueUrl(path, r.issue) })),
  ];
}
