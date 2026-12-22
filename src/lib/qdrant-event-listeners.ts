import { eventBus } from './event-bus';
import type { WebhookEvent } from './webhooks';
import { prisma } from './prisma';
import { vectorNotes } from './agent-search-scope';
import { syncIssueToQdrant, syncContextToQdrant, removeFromQdrant } from './qdrant-sync';

/**
 * Register Qdrant sync listeners on the EventBus.
 * Call this once at app startup (e.g., via server-init.ts).
 *
 * All listeners are fire-and-forget — they never block the
 * request that triggered the event.
 */
export function registerQdrantListeners(): void {
  if (!process.env.QDRANT_URL) {
    console.log('ℹ️ QDRANT_URL not configured — Qdrant sync disabled');
    return;
  }

  console.log('📡 Registering Qdrant sync listeners...');

  // ---- Issue events -------------------------------------------------------

  eventBus.on('issue.created', async (event) => {
    try {
      const { issue } = event.data;
      await syncIssueToQdrant({
        ...issue,
        workspaceId: event.workspace.id,
      });
      console.log(`🔄 Synced issue to Qdrant: ${issue.id}`);
    } catch (error: any) {
      console.error('Failed to sync issue to Qdrant:', error.message);
    }
  });

  eventBus.on('issue.updated', async (event) => {
    try {
      const { issue } = event.data;
      await syncIssueToQdrant({
        ...issue,
        workspaceId: event.workspace.id,
      });
      console.log(`🔄 Updated issue in Qdrant: ${issue.id}`);
    } catch (error: any) {
      console.error('Failed to update issue in Qdrant:', error.message);
    }
  });

  eventBus.on('issue.deleted', async (event) => {
    try {
      const { issue } = event.data;
      await removeFromQdrant(issue.id);
      console.log(`🗑️ Removed issue from Qdrant: ${issue.id}`);
    } catch (error: any) {
      console.error('Failed to remove issue from Qdrant:', error.message);
    }
  });

  // ---- Context (note) events ----------------------------------------------

  async function syncNote(event: WebhookEvent) {
    const id = event.data.context?.id;
    if (typeof id !== 'string' || !id || !event.workspace.id) return;
    try {
      // Events can be stale and omit isEncrypted. Only send content from a fresh, eligible row.
      const { where, select } = vectorNotes(event.workspace.id);
      const note = await prisma.note.findFirst({ where: { ...where, id }, select });
      if (note) await syncContextToQdrant({ ...note, workspaceId: event.workspace.id });
      else if (event.type === 'context.updated') await removeFromQdrant(id);
    } catch {
      console.error('Failed to sync Note to Qdrant', id);
    }
  }
  eventBus.on('context.created', syncNote);
  eventBus.on('context.updated', syncNote);

  eventBus.on('context.deleted', async (event) => {
    try {
      const { context } = event.data;
      await removeFromQdrant(context.id);
      console.log(`🗑️ Removed context from Qdrant: ${context.id}`);
    } catch (error: any) {
      console.error('Failed to remove context from Qdrant:', error.message);
    }
  });

  console.log('✅ Qdrant sync listeners registered');
}
