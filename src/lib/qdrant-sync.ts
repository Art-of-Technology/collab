import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import { authErrorDiagnostics } from '@/lib/auth-error-diagnostics';
import type { vectorNotes } from './agent-search-scope';
import { qdrantClient, withQdrantRetry } from './qdrant-client';
import { createEmbeddingService, type EmbeddingService } from './embedding';

/**
 * Qdrant vector sync pipeline for Collab.
 *
 * See docs/agent-search.md § Semantic index for Note eligibility and
 * the payload restrictions on single and bulk writes.
 *
 * Environment variables:
 *   QDRANT_COLLECTION — Collection name (default: collab_context)
 */

const COLLECTION_NAME = process.env.QDRANT_COLLECTION || 'collab_context';
const DEFAULT_DIMENSIONS = parseInt(process.env.EMBEDDING_DIMENSIONS || '384', 10);

let embeddingService: EmbeddingService | null = null;
let initialized = false;

// ---------------------------------------------------------------------------
// ID conversion: Qdrant requires UUID or integer point IDs.
// Prisma cuid() produces strings like "cm8ofi0bt0000wjbg8nrb6ld4".
// We deterministically map them to UUID v5-style via SHA-256 → UUID format.
// ---------------------------------------------------------------------------

export function cuidToUuid(cuid: string): string {
  const hash = crypto.createHash('sha256').update(cuid).digest('hex');
  // Format as UUID: 8-4-4-4-12
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join('-');
}

export async function ensureCollection(): Promise<void> {
  if (initialized) return;

  try {
    // Use retry logic for transient DNS/connection failures
    const collections = await withQdrantRetry(() => qdrantClient.getCollections());
    const exists = collections.collections.some((c) => c.name === COLLECTION_NAME);

    if (!exists) {
      embeddingService = createEmbeddingService();
      const dimensions = embeddingService?.dimensions || DEFAULT_DIMENSIONS;

      await withQdrantRetry(() =>
        qdrantClient.createCollection(COLLECTION_NAME, {
          vectors: { size: dimensions, distance: 'Cosine' },
        })
      );
      console.log(`✅ Created Qdrant collection: ${COLLECTION_NAME} (${dimensions}d)`);
    } else {
      // Still need to initialise the embedding service even if collection exists
      embeddingService = embeddingService ?? createEmbeddingService();
    }

    initialized = true;
  } catch (error) {
    // Log but don't throw - allows app to start even if Qdrant is temporarily unavailable
    console.error('❌ Failed to initialize Qdrant collection:', error);
  }
}

// ---------------------------------------------------------------------------
// Issue sync
// ---------------------------------------------------------------------------

export async function syncIssueToQdrant(issue: {
  id: string;
  title: string;
  description?: string | null;
  issueKey?: string | null;
  type?: string;
  priority?: string;
  status?: string;
  statusId?: string | null;
  projectId?: string;
  workspaceId: string;
  assigneeId?: string | null;
  reporterId?: string | null;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}): Promise<void> {
  await ensureCollection();

  const text = [issue.title, issue.description].filter(Boolean).join('\n\n');
  if (!text.trim()) return;

  const vector = embeddingService
    ? await embeddingService.embed(text)
    : new Array(DEFAULT_DIMENSIONS).fill(0);

  await withQdrantRetry(() =>
    qdrantClient.upsert(COLLECTION_NAME, {
      points: [
        {
          id: cuidToUuid(issue.id),
          vector,
          payload: {
            type: 'issue',
            source_id: issue.id,
            issueKey: issue.issueKey || '',
            embeddingModel: embeddingService?.model || null,
            statusId: issue.statusId || '',
            projectId: issue.projectId || '',
            workspaceId: issue.workspaceId,
            assigneeId: issue.assigneeId || '',
            reporterId: issue.reporterId || '',
            createdAt: issue.createdAt ? new Date(issue.createdAt).toISOString() : '',
            updatedAt: issue.updatedAt ? new Date(issue.updatedAt).toISOString() : '',
          },
        },
      ],
    })
  );
}

// ---------------------------------------------------------------------------
// Context / Note sync
// ---------------------------------------------------------------------------

type VectorNote = Prisma.NoteGetPayload<ReturnType<typeof vectorNotes>>;
type EmbeddedNote = VectorNote & { vector: number[] };

async function withCurrentNotes<T extends VectorNote, R>(
  notes: T[],
  send: (current: T[]) => Promise<R>,
  { writeIds, onRemovalError }: { writeIds?: string[]; onRemovalError?: (error: unknown) => void } = {},
) {
  const { prisma } = await import('./prisma');
  const { canEmbedNote, vectorNotes } = await import('./agent-search-scope');
  const workspaces = new Set(notes.map(note => note.workspaceId));
  const scopes = [...workspaces].flatMap(id => id ? [vectorNotes(id)] : []);
  const rows = scopes.length ? await prisma.note.findMany({
    where: { OR: scopes.map(({ where }) => ({
      ...where,
      id: { in: notes.filter(note => note.workspaceId === where.workspaceId).map(note => note.id) },
    })) },
    select: scopes[0].select,
  }) : [];
  const current = new Map(rows.map(row => [row.id, row]));
  const removals: Promise<void>[] = [];
  const eligible: T[] = [];
  for (const note of notes) {
    const row = current.get(note.id);
    const allowed = row && canEmbedNote(row);
    if (allowed && canEmbedNote(note) && note.workspaceId === row.workspaceId
      && note.version === row.version && note.updatedAt.getTime() === row.updatedAt.getTime()
      && note.title === row.title && note.content === row.content) {
      eligible.push({ ...note, ...row });
    } else if (note.workspaceId && (!allowed || writeIds || note.updatedAt < row.updatedAt)) {
      const written = writeIds ? { writeIds, updatedAt: note.updatedAt } : undefined;
      removals.push(removeFromQdrant(note.id, note.workspaceId, written));
    }
  }
  const [result, ...deleted] = await Promise.allSettled([send(eligible), ...removals]);
  for (const deletion of deleted) {
    if (deletion.status === 'fulfilled') continue;
    if (!onRemovalError) throw deletion.reason;
    onRemovalError(deletion.reason);
  }
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

function sameWrite(writeId: unknown) {
  return typeof writeId === 'string' ? { key: 'writeId', match: { value: writeId } } : { is_empty: { key: 'writeId' } };
}

async function storedNotes(notes: EmbeddedNote[]) {
  const points = await qdrantClient.retrieve(COLLECTION_NAME, {
    ids: notes.map(note => cuidToUuid(note.id)),
    with_payload: ['source_id', 'workspaceId', 'updatedAt', 'writeId'], with_vector: false,
  });
  return new Map(points.map(point => [point.id, point.payload]));
}

async function upsertNotes(
  notes: EmbeddedNote[],
  onRemovalError: (error: unknown) => void,
  onWriteError: (error: unknown, count: number, canRetry: boolean) => void,
  publication?: { writeIds: string[]; checkingBeforeWrite: boolean },
  retry = true,
): Promise<number> {
  let attempted = notes.length;
  try {
    if (publication) publication.checkingBeforeWrite = true;
    // Read before the database recheck. Two different edits can share both version and millisecond.
    const prior = await storedNotes(notes);
    // An earlier write can land after retrieve. Match its ID atomically at deletion.
    const writeIds = publication?.writeIds ?? [];
    const writeId = crypto.randomUUID();
    const remaining = await withCurrentNotes(notes, async current => {
      if (publication) publication.checkingBeforeWrite = false;
      attempted = current.length;
      if (!attempted) return [];
      writeIds.push(writeId);
      const failure = await qdrantClient.upsert(COLLECTION_NAME, {
        wait: true,
        // Compare the stored revision atomically for each ID so a late write cannot replace a newer one.
        update_filter: { should: current.map(note => ({
          must: [{ has_id: [cuidToUuid(note.id)] }],
          should: [
            { key: 'updatedAt', range: { lt: note.updatedAt.toISOString() } },
            {
              must: [{ key: 'workspaceId', match: { value: note.workspaceId } }],
              should: [
                { must: [
                  { key: 'updatedAt', match: { value: note.updatedAt.toISOString() } },
                  sameWrite(prior.get(cuidToUuid(note.id))?.writeId),
                ] },
                // Legacy events could omit the date or store an empty string.
                { key: 'updatedAt', match: { value: '' } },
                { is_empty: { key: 'updatedAt' } },
              ],
            },
          ],
        })) },
        points: current.map(note => ({
          id: cuidToUuid(note.id),
          vector: note.vector,
          payload: {
            type: 'context',
            writeId,
            source_id: note.id,
            embeddingModel: embeddingService?.model || null,
            projectId: note.projectId || '',
            workspaceId: note.workspaceId,
            authorId: note.authorId,
            createdAt: note.createdAt.toISOString(),
            updatedAt: note.updatedAt.toISOString(),
          },
        })),
      }).then(() => null, (error: unknown) => ({ error }));
      // Qdrant can store the point even when its response never arrives.
      let valid: EmbeddedNote[];
      let readError: unknown;
      try {
        valid = await withQdrantRetry(() =>
          withCurrentNotes(current, async rows => rows, { writeIds, onRemovalError })
            .catch((error: unknown) => {
              readError = error;
              if (authErrorDiagnostics(error).transient) throw new Error('PostgreSQL fetch failed');
              throw error;
            }));
      } catch {
        // A failed retry may have left an earlier attempt as the stored point.
        await Promise.all(current.map(note => note.workspaceId
          ? removeFromQdrant(note.id, note.workspaceId, { writeIds, updatedAt: note.updatedAt })
            .catch(onRemovalError)
          : undefined));
        onWriteError(failure ? failure.error : readError, current.length, false);
        return [];
      }
      if (failure) {
        if (valid.length) throw failure.error;
        onWriteError(failure.error, current.length, false);
      }
      return valid;
    }, { writeIds: writeIds.length ? writeIds : undefined, onRemovalError });
    attempted = remaining.length;
    if (!attempted) return 0;
    const stored = await storedNotes(remaining);
    let synced = 0;
    const collisions: EmbeddedNote[] = [];
    for (const note of remaining) {
      const payload = stored.get(cuidToUuid(note.id));
      if (!payload) collisions.push(note);
      else if (payload.source_id === note.id && payload.workspaceId === note.workspaceId
        && payload.updatedAt === note.updatedAt.toISOString()) {
        if (payload.writeId === writeId) synced++;
        else collisions.push(note);
      }
    }
    // Recheck only a contested edit. A newer point or another workspace must stay untouched.
    if (retry && collisions.length) synced += await upsertNotes(collisions, onRemovalError, onWriteError, publication, false);
    return synced;
  } catch (error) {
    onWriteError(error, attempted, true);
    return 0;
  }
}

export async function syncContextToQdrant(context: VectorNote): Promise<void> {
  await ensureCollection();
  await withCurrentNotes([context], async ([note]) => {
    if (!note) return;
    const text = [note.title, note.content].filter(Boolean).join('\n\n');
    if (!text.trim()) return;
    const vector = embeddingService
      ? await embeddingService.embed(text)
      : new Array(DEFAULT_DIMENSIONS).fill(0);
    let failedCleanup: { error: unknown } | undefined;
    let failedWrite: { error: unknown } | undefined;
    const publication = { writeIds: [] as string[], checkingBeforeWrite: false };
    const onRemovalError = (error: unknown) => {
      console.error('Qdrant Note cleanup failed');
      failedCleanup ??= { error };
    };
    const synced = await withQdrantRetry(() => upsertNotes(
      [{ ...note, vector }],
      onRemovalError,
      (error, _count, canRetry) => {
        failedWrite ??= { error };
        if (canRetry) throw error;
      },
      publication,
    )).catch(async error => {
      if (publication.checkingBeforeWrite && publication.writeIds.length && note.workspaceId) {
        await removeFromQdrant(note.id, note.workspaceId, { writeIds: publication.writeIds, updatedAt: note.updatedAt })
          .catch(onRemovalError);
      }
      throw failedWrite ? failedWrite.error : error;
    });
    // A retry that skipped a superseded Note did not confirm the failed write.
    if (!synced && failedWrite) throw failedWrite.error;
    if (failedCleanup) throw failedCleanup.error;
  });
}

// ---------------------------------------------------------------------------
// Issue Activity sync
// ---------------------------------------------------------------------------

export async function syncIssueActivityToQdrant(activity: {
  id: string;
  action: string;
  itemId: string;
  fieldName?: string | null;
  oldValue?: string | null;
  newValue?: string | null;
  details?: string | null;
  workspaceId: string;
  projectId?: string | null;
  userId?: string;
  createdAt?: Date | string;
}): Promise<void> {
  await ensureCollection();

  const parts = [`Activity: ${activity.action} on issue ${activity.itemId}`];
  if (activity.fieldName) parts.push(`Field: ${activity.fieldName}`);
  if (activity.oldValue) parts.push(`From: ${activity.oldValue}`);
  if (activity.newValue) parts.push(`To: ${activity.newValue}`);
  if (activity.details) parts.push(`Details: ${activity.details}`);
  const text = parts.join('\n');

  const vector = embeddingService
    ? await embeddingService.embed(text)
    : new Array(DEFAULT_DIMENSIONS).fill(0);

  await withQdrantRetry(() =>
    qdrantClient.upsert(COLLECTION_NAME, {
      points: [
        {
          id: cuidToUuid(activity.id),
          vector,
          payload: {
            type: 'issue_activity',
            source_id: activity.id,
            embeddingModel: embeddingService?.model || null,
            itemId: activity.itemId,
            workspaceId: activity.workspaceId,
            projectId: activity.projectId || '',
            userId: activity.userId || '',
            createdAt: activity.createdAt ? new Date(activity.createdAt).toISOString() : '',
          },
        },
      ],
    })
  );
}

// ---------------------------------------------------------------------------
// Deletion
// ---------------------------------------------------------------------------

export async function removeFromQdrant(
  id: string, noteWorkspaceId?: string, written?: { updatedAt: Date; writeIds: string[] },
): Promise<void> {
  await ensureCollection();
  if (noteWorkspaceId === undefined) {
    try {
      await qdrantClient.delete(COLLECTION_NAME, { points: [cuidToUuid(id)] });
    } catch (error) {
      console.error(`Failed to remove ${id} from Qdrant:`, error);
    }
    return;
  }

  const ids = [cuidToUuid(id)];
  let revision: unknown = written?.updatedAt.toISOString();
  let writeId: unknown;
  if (!written) {
    const [point] = await withQdrantRetry(() => qdrantClient.retrieve(COLLECTION_NAME, {
      ids, with_payload: ['updatedAt', 'writeId'], with_vector: false,
    }));
    if (!point) return;
    const { prisma } = await import('./prisma');
    const { vectorNotes } = await import('./agent-search-scope');
    const { where } = vectorNotes(noteWorkspaceId);
    revision = point.payload?.updatedAt;
    writeId = point.payload?.writeId;
    const live = await prisma.note.findFirst({ where: { ...where, id }, select: { updatedAt: true } });
    if (live && live.updatedAt.toISOString() === revision) return;
  }
  await withQdrantRetry(() => qdrantClient.delete(COLLECTION_NAME, {
    wait: true,
    filter: { must: [
      { has_id: ids },
      written ? { key: 'writeId', match: { any: written.writeIds } } : sameWrite(writeId),
      { key: 'workspaceId', match: { value: noteWorkspaceId } },
      typeof revision === 'string' ? { key: 'updatedAt', match: { value: revision } } : { is_empty: { key: 'updatedAt' } },
    ] },
  }));
}

// ---------------------------------------------------------------------------
// Batch sync (for migration)
// ---------------------------------------------------------------------------

const BATCH_SIZE = 64; // Points per upsert batch
const EMBED_BATCH_SIZE = 128; // Texts per embedding API call

export interface MigrationStats {
  issues: { total: number; synced: number; errors: number };
  activities: { total: number; synced: number; errors: number };
  contexts: { total: number; synced: number; errors: number };
}

export async function batchSyncIssuesToQdrant(
  issues: Array<{
    id: string;
    title: string;
    description?: string | null;
    issueKey?: string | null;
    type?: string;
    priority?: string;
    status?: string;
    statusId?: string | null;
    projectId?: string;
    workspaceId: string;
    assigneeId?: string | null;
    reporterId?: string | null;
    createdAt?: Date | string;
    updatedAt?: Date | string;
  }>
): Promise<{ synced: number; errors: number }> {
  await ensureCollection();
  let synced = 0;
  let errors = 0;

  // Process in embed batches
  for (let i = 0; i < issues.length; i += EMBED_BATCH_SIZE) {
    const batch = issues.slice(i, i + EMBED_BATCH_SIZE);
    const texts = batch.map((issue) =>
      [issue.title, issue.description].filter(Boolean).join('\n\n')
    );

    let vectors: number[][];
    try {
      vectors = embeddingService
        ? await embeddingService.embedBatch(texts)
        : texts.map(() => new Array(DEFAULT_DIMENSIONS).fill(0));
    } catch (err) {
      console.error(`Embedding batch failed at offset ${i}:`, err);
      errors += batch.length;
      continue;
    }

    // Build points
    const points = batch.map((issue, j) => ({
      id: cuidToUuid(issue.id),
      vector: vectors[j],
      payload: {
        type: 'issue' as const,
        source_id: issue.id,
        issueKey: issue.issueKey || '',
        embeddingModel: embeddingService?.model || null,
        statusId: issue.statusId || '',
        projectId: issue.projectId || '',
        workspaceId: issue.workspaceId,
        assigneeId: issue.assigneeId || '',
        reporterId: issue.reporterId || '',
        createdAt: issue.createdAt ? new Date(issue.createdAt).toISOString() : '',
        updatedAt: issue.updatedAt ? new Date(issue.updatedAt).toISOString() : '',
      },
    }));

    // Upsert in smaller batches
    for (let j = 0; j < points.length; j += BATCH_SIZE) {
      const upsertBatch = points.slice(j, j + BATCH_SIZE);
      try {
        await qdrantClient.upsert(COLLECTION_NAME, { points: upsertBatch });
        synced += upsertBatch.length;
      } catch (err) {
        console.error(`Qdrant upsert failed at offset ${i + j}:`, err);
        errors += upsertBatch.length;
      }
    }
  }

  return { synced, errors };
}

export async function batchSyncContextsToQdrant(
  contexts: VectorNote[]
): Promise<{ synced: number; errors: number }> {
  await ensureCollection();
  let synced = 0;
  let errors = 0;
  const onError = (_error: unknown, count = 1) => {
    console.error('Qdrant Note sync failed for %d records', count);
    errors += count;
  };

  for (let i = 0; i < contexts.length; i += EMBED_BATCH_SIZE) {
    const candidates = contexts.slice(i, i + EMBED_BATCH_SIZE);
    const embedded = await withCurrentNotes(candidates, async batch => {
      if (!batch.length) return [];
      const texts = batch.map(note => [note.title, note.content].filter(Boolean).join('\n\n'));
      try {
        const vectors = embeddingService
          ? await embeddingService.embedBatch(texts)
          : texts.map(() => new Array(DEFAULT_DIMENSIONS).fill(0));
        return batch.map((note, index) => ({ ...note, vector: vectors[index] }));
      } catch (err) {
        console.error(`Embedding batch failed at offset ${i}:`, err);
        errors += batch.length;
        return [];
      }
    }, { onRemovalError: onError });

    for (let j = 0; j < embedded.length; j += BATCH_SIZE) {
      synced += await upsertNotes(embedded.slice(j, j + BATCH_SIZE), onError, onError);
    }
  }

  return { synced, errors };
}

export async function batchSyncActivitiesToQdrant(
  activities: Array<{
    id: string;
    action: string;
    itemId: string;
    fieldName?: string | null;
    oldValue?: string | null;
    newValue?: string | null;
    details?: string | null;
    workspaceId: string;
    projectId?: string | null;
    userId?: string;
    createdAt?: Date | string;
  }>
): Promise<{ synced: number; errors: number }> {
  await ensureCollection();
  let synced = 0;
  let errors = 0;

  for (let i = 0; i < activities.length; i += EMBED_BATCH_SIZE) {
    const batch = activities.slice(i, i + EMBED_BATCH_SIZE);
    const texts = batch.map((act) => {
      const parts = [`Activity: ${act.action} on issue ${act.itemId}`];
      if (act.fieldName) parts.push(`Field: ${act.fieldName}`);
      if (act.oldValue) parts.push(`From: ${act.oldValue}`);
      if (act.newValue) parts.push(`To: ${act.newValue}`);
      if (act.details) parts.push(`Details: ${act.details}`);
      return parts.join('\n');
    });

    let vectors: number[][];
    try {
      vectors = embeddingService
        ? await embeddingService.embedBatch(texts)
        : texts.map(() => new Array(DEFAULT_DIMENSIONS).fill(0));
    } catch (err) {
      console.error(`Embedding batch failed at offset ${i}:`, err);
      errors += batch.length;
      continue;
    }

    const points = batch.map((act, j) => ({
      id: cuidToUuid(act.id),
      vector: vectors[j],
      payload: {
        type: 'issue_activity' as const,
        source_id: act.id,
        embeddingModel: embeddingService?.model || null,
        itemId: act.itemId,
        workspaceId: act.workspaceId,
        projectId: act.projectId || '',
        userId: act.userId || '',
        createdAt: act.createdAt ? new Date(act.createdAt).toISOString() : '',
      },
    }));

    for (let j = 0; j < points.length; j += BATCH_SIZE) {
      const upsertBatch = points.slice(j, j + BATCH_SIZE);
      try {
        await qdrantClient.upsert(COLLECTION_NAME, { points: upsertBatch });
        synced += upsertBatch.length;
      } catch (err) {
        console.error(`Qdrant upsert failed at offset ${i + j}:`, err);
        errors += upsertBatch.length;
      }
    }
  }

  return { synced, errors };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export async function searchQdrant(
  query: string,
  options: {
    workspaceId: string;
    type?: 'issue' | 'context' | 'issue_activity';
    projectId?: string;
    limit?: number;
  } = { workspaceId: '' }
): Promise<any[]> {
  await ensureCollection();

  if (!embeddingService) {
    console.warn('No embedding service configured — semantic search unavailable');
    return [];
  }

  const queryVector = await embeddingService.embed(query);

  const filter: any = {
    must: [{ key: 'workspaceId', match: { value: options.workspaceId } }],
  };

  if (options.type) {
    filter.must.push({ key: 'type', match: { value: options.type } });
  }
  if (options.projectId) {
    filter.must.push({ key: 'projectId', match: { value: options.projectId } });
  }

  const results = await qdrantClient.search(COLLECTION_NAME, {
    vector: queryVector,
    filter,
    limit: options.limit || 10,
    with_payload: true,
  });

  // Vector payloads can outlive their source. Recheck current issue visibility.
  const { prisma } = await import('./prisma');
  const issueIds = results.flatMap(result => result.payload?.type === 'issue' && typeof result.payload.source_id === 'string' ? [result.payload.source_id] : []);
  const activityIds = results.flatMap(result => result.payload?.type === 'issue_activity' && typeof result.payload.source_id === 'string' ? [result.payload.source_id] : []);
  const activities = activityIds.length ? await prisma.issueActivity.findMany({
    where: { id: { in: activityIds }, workspaceId: options.workspaceId, itemType: 'ISSUE' },
    select: { id: true, itemId: true },
  }) : [];
  const issues = await prisma.issue.findMany({
    where: { id: { in: [...issueIds, ...activities.map(activity => activity.itemId)] }, workspaceId: options.workspaceId,
      ...(options.projectId ? { projectId: options.projectId } : {}) },
    select: { id: true },
  });
  const visibleIds = new Set(issues.map(issue => issue.id));
  const visibleActivities = new Set(activities.filter(activity => visibleIds.has(activity.itemId)).map(activity => activity.id));
  return results.filter(result => result.payload?.type === 'issue'
    ? visibleIds.has(String(result.payload.source_id))
    : result.payload?.type === 'issue_activity' ? visibleActivities.has(String(result.payload.source_id)) : true);
}

// ---------------------------------------------------------------------------
// Collection info (for migration status)
// ---------------------------------------------------------------------------

export async function getCollectionInfo(): Promise<{
  exists: boolean;
  pointCount: number;
  status: string;
} | null> {
  try {
    const info = await qdrantClient.getCollection(COLLECTION_NAME);
    return {
      exists: true,
      pointCount: info.points_count ?? 0,
      status: info.status as string,
    };
  } catch {
    return { exists: false, pointCount: 0, status: 'not_found' };
  }
}
