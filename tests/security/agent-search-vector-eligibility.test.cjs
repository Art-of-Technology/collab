const { test, assert, load } = require('./helpers.cjs');
const crypto = require('node:crypto');

const note = {
  id: 'n', title: 'Private fixture title', content: 'Private fixture content',
  type: 'GENERAL', scope: 'WORKSPACE', isEncrypted: false, workspaceId: 'w', projectId: 'p',
  isRestricted: false, expiresAt: null, version: 1, updatedAt: new Date('2026-01-01'),
  createdAt: new Date('2025-12-01'), authorId: 'owner',
};
const excluded = [
  ...['ENV_VARS', 'API_KEYS', 'CREDENTIALS'].map(type => ({ type })),
  { isEncrypted: true }, { scope: 'PERSONAL' }, { scope: 'SHARED' },
  { isRestricted: true }, { expiresAt: new Date('2020-01-01') },
];
const incomplete = [
  { scope: undefined }, { type: undefined }, { isEncrypted: undefined },
  { isRestricted: undefined }, { expiresAt: undefined },
];
function fixture(database) {
  const vectors = new Map(), sent = [], writes = [], listeners = {};
  const lookups = [], diagnostics = [];
  let current = note;
  const prisma = database || { note: {
    findFirst: async args => { lookups.push(args); return current; },
    findMany: async () => current ? [current] : [],
  } };
  const embed = async text => { sent.push(text); return [1, 0, 0]; };
  const embedding = { dimensions: 3, model: 'fixture', embed, embedBatch: texts => Promise.all(texts.map(embed)) };
  function matches({ id, payload }, condition) {
    if (condition.has_id) return condition.has_id.includes(id);
    if (condition.is_empty) return payload[condition.is_empty.key] == null;
    if (condition.match?.any) return condition.match.any.includes(payload[condition.key]);
    if (condition.match) return payload[condition.key] === condition.match.value;
    if (condition.range) return Date.parse(payload[condition.key]) < Date.parse(condition.range.lt);
    const test = c => matches({ id, payload }, c);
    return (!condition.must || condition.must.every(test)) && (!condition.should || condition.should.some(test));
  }
  const qdrantClient = {
    getCollections: async () => ({ collections: [{ name: 'collab_context' }] }),
    upsert: async (_, { points, update_filter }) => points.forEach(p => {
      writes.push(p);
      const prior = vectors.get(p.id);
      if (!prior || !update_filter || matches(prior, update_filter)) vectors.set(p.id, p);
    }),
    retrieve: async (_, { ids, with_payload }) => ids.filter(id => vectors.has(id)).map(id => ({
      id, payload: Object.fromEntries(with_payload.map(key => [key, vectors.get(id).payload[key]])),
    })),
    delete: async (_, { points, filter }) => {
      if (points) return points.forEach(id => vectors.delete(id));
      for (const [id, point] of vectors) if (matches(point, filter)) vectors.delete(id);
    },
  };
  const context = { process: { env: { QDRANT_URL: 'fixture' } }, console: { log() {}, error(...args) { diagnostics.push(args); } } };
  const scope = load('src/lib/agent-search-scope.ts', {
    '@/lib/issue-finder': {}, '@/lib/secrets/access': {}, '@/lib/oauth-scopes': {}, './agent-search-query': {},
  });
  const { withQdrantRetry } = load('src/lib/qdrant-client.ts', { '@qdrant/js-client-rest': {} }, {
    ...context, global: { qdrantClient }, setTimeout: fn => fn(),
  });
  const sync = load('src/lib/qdrant-sync.ts', {
    crypto: { default: crypto }, './agent-search-scope': scope, './prisma': { prisma },
    './embedding': { createEmbeddingService: () => embedding },
    './qdrant-client': { withQdrantRetry, qdrantClient },
  }, context);
  load('src/lib/qdrant-event-listeners.ts', {
    './event-bus': { eventBus: { on: (key, fn) => { listeners[key] = fn; } } },
    './qdrant-sync': sync, './agent-search-scope': scope,
    './prisma': { prisma },
  }, context).registerQdrantListeners();
  const event = (kind, context, record = null) => {
    current = record;
    return listeners[kind]({ type: kind, data: { context }, workspace: { id: 'w' } });
  };
  const revokeDuringWrite = () => {
    const upsert = qdrantClient.upsert;
    qdrantClient.upsert = async (...args) => {
      qdrantClient.upsert = upsert;
      await upsert(...args);
      current = null;
    };
  };
  return { scope, sync, vectors, sent, writes, event, context, lookups, diagnostics, embedding, qdrantClient, revokeDuringWrite };
}
test('Sensitive, private or incompletely classified Notes never reach an embedding or upsert', async () => {
  const { sync, event, sent, writes } = fixture({ note: { findFirst: async () => null, findMany: async () => [note] } });
  for (const fields of [...excluded, ...incomplete]) {
    const candidate = { ...note, ...fields };
    await sync.syncContextToQdrant(candidate);
    await sync.batchSyncContextsToQdrant([candidate]);
    await event('context.created', candidate);
    await event('context.updated', candidate);
    assert.equal(sent.length, 0);
    assert.equal(writes.length, 0);
  }
});
test('Changing an indexed workspace Note to personal deletes its point without embedding it again', async () => {
  const { sync, event, vectors, sent } = fixture();
  await sync.syncContextToQdrant(note);
  assert.ok(vectors.has(sync.cuidToUuid(note.id)));
  await event('context.updated', { ...note, scope: 'PERSONAL' });
  assert.equal(sent.length, 1);
  assert.equal(vectors.size, 0);
});
test('Note events re-read the current eligible row and never send stale event text', async () => {
  const { event, vectors, sent, lookups } = fixture();
  const stale = { id: note.id, title: 'Old title', content: 'no longer permitted', type: note.type, scope: note.scope };
  await event('context.created', stale, note);
  assert.deepEqual(sent, [note.title+'\n\n'+note.content]);
  assert.equal(vectors.size, 1);
  assert.equal(lookups[0].where.id, note.id);
  assert.equal(lookups[0].where.isEncrypted, false);
  assert.ok(!lookups[0].select.encryptedContent);
  assert.ok(!lookups[0].select.secretVariables);
  await event('context.updated', { ...stale, isEncrypted: false }, null);
  assert.equal(sent.length, 1);
  assert.equal(vectors.size, 0);
  const reads = lookups.length;
  await event('context.created', { ...stale, id: undefined }, note);
  assert.equal(lookups.length, reads);
  assert.equal(sent.length, 1);
});
test('A revocation during embedding cannot be undone by the older Note event', async () => {
  const { event, embedding, vectors, writes } = fixture();
  await event('context.created', { id: note.id }, note);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  embedding.embed = async () => { started.resolve(); return resume.promise; };
  const pending = event('context.updated', { id: note.id }, note);
  await started.promise;
  await event('context.updated', { id: note.id }, null);
  assert.equal(vectors.size, 0);
  resume.resolve([0, 1, 0]);
  await pending;
  assert.equal(writes.length, 1);
  assert.equal(vectors.size, 0);
});
for (const bulk of [false, true]) test('Revocation during a ' + (bulk ? 'bulk' : 'single') + ' write leaves no point', async () => {
  const { event, sync, qdrantClient, writes, vectors } = fixture();
  const upsert = qdrantClient.upsert;
  qdrantClient.upsert = async (...args) => {
    await event('context.updated', { id: note.id }, null);
    await upsert(...args);
  };
  if (bulk) assert.equal((await sync.batchSyncContextsToQdrant([note])).synced, 0);
  else await sync.syncContextToQdrant(note);
  assert.equal(writes.length, 1);
  assert.equal(vectors.size, 0);
});
for (const path of ['single', 'bulk', 'context.updated', 'context.deleted']) {
  test('Delayed ' + path + ' cleanup preserves a republished Note in the same workspace', async () => {
    const { sync, event, vectors, qdrantClient, revokeDuringWrite } = fixture();
    const newer = { ...note, content: 'Republished', updatedAt: new Date('2026-02-01') };
    if (path.startsWith('context.')) await sync.syncContextToQdrant(note);
    else revokeDuringWrite();
    const remove = qdrantClient.delete;
    qdrantClient.delete = async (...args) => {
      await event('context.updated', { id: note.id }, newer);
      await remove(...args);
    };
    if (path === 'single') await sync.syncContextToQdrant(note);
    else if (path === 'bulk') assert.deepEqual({ ...await sync.batchSyncContextsToQdrant([note]) }, { synced: 0, errors: 0 });
    else await event(path, { id: note.id });
    assert.equal(vectors.get(sync.cuidToUuid(note.id))?.payload.updatedAt, newer.updatedAt.toISOString());
  });
}
test('A stale cleanup cannot target a Note republished before the stored revision is read', async () => {
  const { sync, event, vectors, qdrantClient } = fixture();
  const newer = { ...note, content: 'Restored', updatedAt: new Date('2026-03-01') };
  await sync.syncContextToQdrant(note);
  const retrieve = qdrantClient.retrieve;
  qdrantClient.retrieve = async (...args) => {
    qdrantClient.retrieve = retrieve;
    await event('context.updated', { id: note.id }, newer);
    return retrieve(...args);
  };
  await event('context.updated', { id: note.id });
  assert.equal(vectors.get(sync.cuidToUuid(note.id))?.payload.updatedAt, newer.updatedAt.toISOString());
});
test('A failed single-write cleanup retries deletion without embedding or writing again', async () => {
  const { sync, vectors, sent, writes, qdrantClient, revokeDuringWrite } = fixture();
  revokeDuringWrite();
  const remove = qdrantClient.delete;
  let attempts = 0;
  qdrantClient.delete = async (...args) => {
    if (++attempts === 1) throw new Error('fetch failed');
    await remove(...args);
  };
  await sync.syncContextToQdrant(note);
  assert.equal(attempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(vectors.size, 0);
});
for (const bulk of [false, true]) {
  for (const outcome of ['pending', 'republished', 'exhausted']) {
    test(`A ${bulk ? 'bulk' : 'single'} cleanup retries only the superseded same-millisecond write (${outcome})`, async () => {
      const exhausted = outcome === 'exhausted';
      let row = note;
      const { sync, vectors, sent, writes, qdrantClient, embedding } = fixture({ note: {
        findMany: async () => [row], findFirst: async () => row,
      } });
      const upsert = qdrantClient.upsert, remove = qdrantClient.delete;
      qdrantClient.upsert = async (...args) => {
        await upsert(...args);
        row = { ...note, title: 'Replacement' };
      };
      let attempts = 0;
      qdrantClient.delete = async (...args) => {
        attempts++;
        if (attempts === 1 && outcome === 'republished') {
          embedding.embed = async text => { sent.push(text); return [0, 1, 0]; };
          await sync.syncContextToQdrant(row);
        }
        if (attempts === 1 || exhausted) throw new Error('fetch failed');
        await remove(...args);
      };
      if (bulk) {
        const result = await sync.batchSyncContextsToQdrant([note]);
        assert.deepEqual({ ...result }, { synced: 0, errors: exhausted ? 1 : 0 });
      } else if (exhausted) await assert.rejects(sync.syncContextToQdrant(note), /fetch failed/);
      else await sync.syncContextToQdrant(note);
      assert.equal(attempts, exhausted ? 3 : 2);
      const publications = outcome === 'republished' ? 2 : 1;
      assert.equal(sent.length, publications);
      assert.equal(writes.length, publications);
      if (outcome === 'republished') assert.deepEqual(vectors.get(sync.cuidToUuid(note.id))?.vector, [0, 1, 0]);
      else assert.equal(vectors.size, exhausted ? 1 : 0);
    });
  }
}
test('Rejected Note cleanup reaches the caller while issue deletion remains best effort', async () => {
  const { sync, qdrantClient, revokeDuringWrite } = fixture();
  revokeDuringWrite();
  qdrantClient.delete = async () => { throw new Error('delete rejected'); };
  await assert.rejects(sync.syncContextToQdrant(note), /delete rejected/);
  await sync.removeFromQdrant('issue');
});
test('Bulk cleanup errors count each rejected deletion and preserve successful siblings', async () => {
  const batch = ['before', 'embedding', 'writing', 'kept'].map(id => ({ ...note, id }));
  let current = batch.slice(1);
  const { sync, vectors, embedding, qdrantClient } = fixture({ note: {
    findMany: async () => current,
    findFirst: async ({ where }) => current.find(row => row.id === where.id),
  } });
  for (const row of batch.slice(0, 2)) {
    const id = sync.cuidToUuid(row.id);
    vectors.set(id, { id, payload: { workspaceId: 'w', updatedAt: row.updatedAt.toISOString() } });
  }
  const embed = embedding.embedBatch, upsert = qdrantClient.upsert;
  embedding.embedBatch = async texts => { current = batch.slice(2); return embed(texts); };
  qdrantClient.upsert = async (...args) => { await upsert(...args); current = batch.slice(3); };
  qdrantClient.delete = async () => { throw new Error('delete rejected'); };
  assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(batch) }, { synced: 1, errors: 3 });
  assert.ok(vectors.has(sync.cuidToUuid('kept')));

  current = batch.slice(1);
  qdrantClient.upsert = async () => { throw new Error('upsert rejected'); };
  assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(batch) }, { synced: 0, errors: 4 });
});
for (const bulk of [false, true]) {
  for (const target of ['same', 'moved', 'pending']) {
    test(`An in-flight ${bulk ? 'bulk' : 'single'} write respects a restored Note (${target})`, async () => {
      const newer = { ...note, workspaceId: target === 'moved' ? 'other' : 'w',
        content: 'Restored content', updatedAt: new Date('2026-02-01') };
      let row = note;
      const { sync, qdrantClient, vectors } = fixture({ note: {
        findMany: async ({ where }) => row && where.OR.some(c => c.workspaceId === row.workspaceId) ? [row] : [],
        findFirst: async ({ where }) => row?.workspaceId === where.workspaceId ? row : null,
      } });
      const save = qdrantClient.upsert;
      qdrantClient.upsert = async (...args) => {
        qdrantClient.upsert = save;
        row = null;
        await sync.removeFromQdrant(note.id, note.workspaceId);
        row = newer;
        if (target !== 'pending') await sync.syncContextToQdrant(newer);
        await save(...args);
      };
      if (bulk) assert.deepEqual({ ...await sync.batchSyncContextsToQdrant([note]) }, { synced: 0, errors: 0 });
      else await sync.syncContextToQdrant(note);
      const saved = vectors.get(sync.cuidToUuid(note.id));
      if (target === 'pending') assert.equal(saved, undefined);
      else {
        assert.equal(saved?.payload.workspaceId, newer.workspaceId);
        assert.equal(saved?.payload.updatedAt, newer.updatedAt.toISOString());
      }
    });
  }
}
for (const bulk of [false, true]) {
  for (const timing of ['before write', 'after write', 'during removal', 'pending']) {
    test(`A ${bulk ? 'bulk' : 'single'} Note edit in the same millisecond stays current (${timing})`, async () => {
      const replacement = { ...note, title: 'Replacement' };
      let row = note;
      const { sync, vectors, qdrantClient, embedding } = fixture({ note: {
        findMany: async () => row ? [row] : [], findFirst: async () => row,
      } });
      embedding.embed = async text => text.startsWith('Replacement') ? [0, 1, 0] : [1, 0, 0];
      embedding.embedBatch = texts => Promise.all(texts.map(embedding.embed));
      const send = async record => bulk ? sync.batchSyncContextsToQdrant([record]) : sync.syncContextToQdrant(record);
      const replace = async () => {
        row = replacement;
        if (timing !== 'pending') await send(replacement);
      };
      if (timing === 'during removal') {
        await send(note);
        row = null;
        const remove = qdrantClient.delete;
        qdrantClient.delete = async (...args) => { await replace(); return remove(...args); };
        await sync.removeFromQdrant(note.id, note.workspaceId);
      } else {
        const upsert = qdrantClient.upsert;
        qdrantClient.upsert = async (...args) => {
          qdrantClient.upsert = upsert;
          if (timing === 'before write') await replace();
          await upsert(...args);
          if (timing !== 'before write') await replace();
        };
        const result = await send(note);
        if (bulk) assert.deepEqual({ ...result }, { synced: 0, errors: 0 });
      }
      const saved = vectors.get(sync.cuidToUuid(note.id));
      if (timing === 'pending') assert.equal(saved, undefined);
      else assert.deepEqual(saved?.vector, [0, 1, 0]);
    });
  }
}
test('A current bulk edit retries a conditional write overtaken in the same millisecond', async () => {
  let row = note;
  const { sync, vectors, qdrantClient, embedding } = fixture({ note: {
    findMany: async () => [row], findFirst: async () => row,
  } });
  const older = Promise.withResolvers(), newer = Promise.withResolvers();
  const written = Promise.withResolvers(), delivered = Promise.withResolvers();
  const upsert = qdrantClient.upsert;
  qdrantClient.upsert = async (...args) => {
    older.resolve();
    await newer.promise;
    await upsert(...args);
    written.resolve();
    await delivered.promise;
  };
  const pending = sync.syncContextToQdrant(note);
  await older.promise;
  row = { ...note, title: 'Replacement' };
  embedding.embedBatch = async () => [[0, 1, 0]];
  qdrantClient.upsert = async (...args) => {
    qdrantClient.upsert = upsert;
    newer.resolve();
    await written.promise;
    await upsert(...args);
  };
  const result = await sync.batchSyncContextsToQdrant([row]);
  delivered.resolve();
  await pending;
  assert.deepEqual({ ...result }, { synced: 1, errors: 0 });
  assert.deepEqual(vectors.get(sync.cuidToUuid(note.id))?.vector, [0, 1, 0]);
});
for (const bulk of [false, true]) {
  const kind = bulk ? 'bulk' : 'single';
  const timeout = new Error('PostgreSQL timeout');
  for (const [scenario, lost, readError] of [
    [`A lost ${kind} write response`, true],
    [`A lost ${kind} write response followed by a read timeout`, true, timeout],
    [`An acknowledged ${kind} write followed by a read timeout`, false, timeout],
    [`A lost ${kind} write response followed by a Prisma disconnect`, true,
      Object.assign(new Error('Server has closed the connection'), { code: 'P1017' })],
    [`An acknowledged ${kind} write followed by a Prisma connection failure`, false,
      Object.assign(new Error('Cannot reach database server'), { errorCode: 'P1001' })],
  ]) {
    test(`${scenario} still cleans up a superseded Note`, async () => {
      for (const state of ['private', 'pending', 'republished']) {
        let row = note, failRead = false;
        const { sync, vectors, qdrantClient, writes, sent } = fixture({ note: {
          findMany: async () => {
            if (failRead) {
              failRead = false;
              throw readError;
            }
            return row ? [row] : [];
          },
          findFirst: async () => row,
        } });
        const save = qdrantClient.upsert, remove = qdrantClient.delete;
        const deleted = [];
        qdrantClient.delete = async (collection, request) => {
          const { match } = request.filter.must.find(c => c.key === 'writeId');
          deleted.push(...(match.any ?? [match.value]));
          return remove(collection, request);
        };
        qdrantClient.upsert = async (...args) => {
          await save(...args);
          row = state === 'private' ? null : { ...note, title: 'Revised' };
          qdrantClient.upsert = save;
          if (state === 'republished') await sync.syncContextToQdrant(row);
          failRead = Boolean(readError);
          if (lost) throw new Error('fetch failed');
        };
        if (bulk) assert.deepEqual({ ...await sync.batchSyncContextsToQdrant([note]) }, { synced: 0, errors: lost ? 1 : 0 });
        else if (lost) await assert.rejects(sync.syncContextToQdrant(note), /fetch failed/);
        else await sync.syncContextToQdrant(note);
        assert.deepEqual(deleted, [writes[0].payload.writeId]);
        if (state === 'republished') {
          assert.equal(writes.length, 2);
          assert.equal(vectors.get(sync.cuidToUuid(note.id))?.payload.writeId, writes[1].payload.writeId);
        } else {
          assert.equal(writes.length, 1);
          assert.equal(vectors.size, 0);
        }
        assert.equal(sent.length, writes.length);
      }
    });
  }
  test(`A ${kind} write reports the original failure when post-write reads keep timing out`, async () => {
    const rows = bulk ? [note, { ...note, id: 'other' }] : [note];
    let attempts = 0;
    const { sync, qdrantClient, writes, sent, vectors } = fixture({ note: {
      findMany: async () => {
        if (!writes.length) return rows;
        attempts++;
        throw new Error('PostgreSQL timeout');
      },
    } });
    const save = qdrantClient.upsert;
    qdrantClient.upsert = async (...args) => {
      await save(...args);
      throw new Error('fetch failed');
    };
    if (bulk) assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(rows) }, { synced: 0, errors: 2 });
    else await assert.rejects(sync.syncContextToQdrant(note), /fetch failed/);
    assert.equal(attempts, 3);
    assert.equal(vectors.size, 0);
    assert.equal(writes.length, rows.length);
    assert.equal(sent.length, rows.length);
  });
}
test('An acknowledged write reports the Prisma read error after only the permitted attempts', async () => {
  for (const [code, attempts] of [['P1017', 3], ['P2025', 1]]) {
    const failure = Object.assign(new Error('PostgreSQL read error'), { code });
    let reads = 0;
    const { sync, writes, sent, vectors } = fixture({ note: {
      findMany: async () => {
        if (!writes.length) return [note];
        reads++;
        throw failure;
      },
    } });
    await assert.rejects(sync.syncContextToQdrant(note), error => error === failure);
    assert.equal(reads, attempts);
    assert.equal(vectors.size, 0);
    assert.equal(writes.length, 1);
    assert.equal(sent.length, 1);
  }
});
for (const lost of [false, true]) {
  test(`Unverified ${lost ? 'unacknowledged' : 'acknowledged'} Note writes remove only their own points`, async () => {
    const rows = [note, { ...note, id: 'replaced' }, { ...note, id: 'blocked' }];
    let reads = 0;
    const { sync, qdrantClient, writes, sent, vectors } = fixture({ note: {
      findMany: async () => {
        if (!writes.length) return rows;
        reads++;
        throw new Error('PostgreSQL timeout');
      },
    } });
    const save = qdrantClient.upsert, remove = qdrantClient.delete;
    const replaced = sync.cuidToUuid('replaced'), blocked = sync.cuidToUuid('blocked');
    qdrantClient.upsert = async (...args) => {
      await save(...args);
      const old = vectors.get(replaced);
      vectors.set(replaced, { ...old, payload: { ...old.payload, writeId: 'new-write' } });
      if (lost) throw new Error('fetch failed');
    };
    qdrantClient.delete = async (collection, request) => {
      if (request.filter.must.some(c => c.has_id?.includes(blocked))) throw new Error('delete rejected');
      await remove(collection, request);
    };
    assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(rows) }, { synced: 0, errors: 4 });
    assert.equal(vectors.has(sync.cuidToUuid(note.id)), false);
    assert.equal(vectors.get(replaced)?.payload.writeId, 'new-write');
    assert.equal(vectors.has(blocked), true);
    assert.equal(reads, 3);
    assert.equal(sent.length, rows.length);
    assert.equal(writes.length, rows.length);
  });
}
test('Unverified single writes report failed cleanup separately and preserve the original error', async () => {
  for (const lost of [false, true]) for (const blocked of [false, true]) {
    const readError = new Error('PostgreSQL timeout'), writeError = new Error('fetch failed');
    let reads = 0;
    const { sync, qdrantClient, writes, sent, vectors, diagnostics } = fixture({ note: {
      findMany: async () => {
        if (!writes.length) return [note];
        reads++;
        throw readError;
      },
    } });
    const save = qdrantClient.upsert;
    if (lost) qdrantClient.upsert = async (...args) => { await save(...args); throw writeError; };
    if (blocked) qdrantClient.delete = async () => { throw new Error(note.content); };
    await assert.rejects(sync.syncContextToQdrant(note), error => error === (lost ? writeError : readError));
    assert.deepEqual(diagnostics, blocked ? [['Qdrant Note cleanup failed']] : []);
    assert.equal(vectors.size, blocked ? 1 : 0);
    assert.equal(reads, 3);
    assert.equal(writes.length, 1);
    assert.equal(sent.length, 1);
  }
});
test('A lost single reply needs a confirmed retry to clear the original error', async () => {
  for (const result of ['published', 'revoked on retry', 'cleanup failed']) {
    let row = note;
    const { sync, qdrantClient, writes, sent, vectors, diagnostics } = fixture({ note: {
      findMany: async () => row ? [row] : [],
      findFirst: async () => row,
    } });
    const lost = new Error('fetch failed');
    const save = qdrantClient.upsert, read = qdrantClient.retrieve;
    qdrantClient.upsert = async (...args) => {
      await save(...args);
      if (writes.length > 1) return;
      if (result === 'cleanup failed') row = { ...note, title: 'Revised' };
      throw lost;
    };
    qdrantClient.retrieve = async (...args) => {
      if (writes.length && result === 'revoked on retry') row = null;
      return read(...args);
    };
    if (result === 'cleanup failed') qdrantClient.delete = async () => { throw new Error('delete rejected'); };
    if (result === 'published') await sync.syncContextToQdrant(note);
    else await assert.rejects(sync.syncContextToQdrant(note), error => error === lost);
    assert.equal(diagnostics.length > 0, result === 'cleanup failed');
    for (const args of diagnostics) assert.deepEqual(args, ['Qdrant Note cleanup failed']);
    assert.equal(sent.length, 1);
    assert.equal(writes.length, result === 'published' ? 2 : 1);
    assert.equal(vectors.size, result === 'revoked on retry' ? 0 : 1);
  }
});
test('Edits during backoff remove only the pending write, even after a contested retry', async () => {
  const stages = ['first', 'second', 'contested', 'delayed', 'contested delayed'];
  for (const stage of stages) for (const replaced of [false, true]) {
    let row = note, calls = 0, failures = 0, delayed;
    const contested = stage.startsWith('contested');
    const { sync, qdrantClient, writes, sent, vectors } = fixture({ note: {
      findMany: async () => [row],
      findFirst: async () => row,
    } });
    const save = qdrantClient.upsert, read = qdrantClient.retrieve;
    const id = sync.cuidToUuid(note.id);
    qdrantClient.upsert = async (...args) => {
      if (++calls === 1 && contested) return;
      if (!failures++) {
        if (stage.endsWith('delayed')) delayed = args;
        else await save(...args);
      }
      throw new Error('fetch failed');
    };
    qdrantClient.retrieve = async (...args) => {
      const prior = await read(...args);
      if (delayed) {
        assert.equal(prior.length, 0);
        await save(...delayed);
        delayed = undefined;
      }
      if (failures === (stage === 'second' ? 2 : 1)) {
        row = { ...note, title: 'Same timestamp edit' };
        if (replaced) {
          const point = vectors.get(id);
          vectors.set(id, { ...point, payload: { ...point.payload, writeId: 'replacement' } });
        }
      }
      return prior;
    };
    await assert.rejects(sync.syncContextToQdrant(note), /fetch failed/);
    assert.equal(vectors.get(id)?.payload.writeId, replaced ? 'replacement' : undefined);
    assert.equal(sent.length, 1);
    assert.equal(writes.length, 1);
    assert.equal(calls, contested || stage === 'second' ? 2 : 1);
  }
});
for (const stage of ['retrieve', 'eligibility']) {
  test(`A failed ${stage} check before retry removes only this sync’s unverified point`, async () => {
    for (const contested of [false, true]) for (const outcome of ['pending', 'replaced', 'blocked']) {
      const lost = new Error('fetch failed'), timeout = new Error('read timeout');
      let attempts = 0, failing = false, failures = 0;
      const { sync, qdrantClient, vectors, sent, diagnostics } = fixture({ note: {
        findMany: async () => {
          if (failing) throw timeout;
          if (attempts === 1 && !contested) failing = true;
          return [note];
        },
      } });
      const id = sync.cuidToUuid(note.id), save = qdrantClient.upsert, read = qdrantClient.retrieve;
      qdrantClient.upsert = async (...args) => {
        if (++attempts === 1) { await save(...args); throw lost; }
        if (attempts === 2) throw new Error('fetch failed');
      };
      qdrantClient.retrieve = async (...args) => {
        if (failing) {
          failures++;
          if (failures === 1 && outcome === 'replaced') {
            const point = vectors.get(id);
            vectors.set(id, { ...point, vector: [0, 1, 0], payload: { ...point.payload, writeId: 'replacement' } });
          }
          if (stage === 'retrieve') throw timeout;
        }
        if (contested && attempts === 3) failing = true;
        return read(...args);
      };
      if (outcome === 'blocked') qdrantClient.delete = async () => { throw new Error(note.content); };
      await assert.rejects(sync.syncContextToQdrant(note), error => error === lost);
      assert.equal(failures, contested ? 1 : 2);
      assert.equal(attempts, contested ? 3 : 1);
      assert.equal(sent.length, 1);
      assert.deepEqual(diagnostics, outcome === 'blocked' ? [['Qdrant Note cleanup failed']] : []);
      if (outcome === 'replaced') assert.equal(vectors.get(id)?.payload.writeId, 'replacement');
      else assert.equal(vectors.has(id), outcome === 'blocked');
    }
  });
}
test('A temporary pre-write timeout leaves the point in place until a confirmed retry', async () => {
  const { sync, qdrantClient, vectors, sent, writes } = fixture();
  const save = qdrantClient.upsert, read = qdrantClient.retrieve;
  let timedOut = false;
  qdrantClient.upsert = async (...args) => {
    await save(...args);
    if (writes.length === 1) throw new Error('fetch failed');
  };
  qdrantClient.retrieve = async (...args) => {
    if (writes.length === 1 && !timedOut) {
      timedOut = true;
      throw new Error('read timeout');
    }
    return read(...args);
  };
  qdrantClient.delete = async () => assert.fail('premature cleanup');
  await sync.syncContextToQdrant(note);
  assert.equal(sent.length, 1);
  assert.equal(writes.length, 2);
  assert.equal(vectors.get(sync.cuidToUuid(note.id)), writes[1]);
});
test('A failed readback preserves a Note that passed the post-write eligibility check', async () => {
  const { sync, qdrantClient, vectors, sent, writes } = fixture();
  const read = qdrantClient.retrieve, failure = new Error('read rejected');
  qdrantClient.retrieve = async (...args) => {
    if (writes.length) throw failure;
    return read(...args);
  };
  await assert.rejects(sync.syncContextToQdrant(note), error => error === failure);
  assert.equal(sent.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(vectors.get(sync.cuidToUuid(note.id)), writes[0]);
});
test('An unapplied retry removes only this sync’s writes when access changes or cannot be verified', async () => {
  for (const contested of [false, true]) for (const outcome of ['pending', 'replaced', 'unverified', 'unverified replacement']) {
    const replaced = outcome === 'replaced' || outcome === 'unverified replacement';
    const unverified = outcome.startsWith('unverified');
    const lost = new Error('fetch failed');
    const finalAttempt = contested ? 4 : 3;
    let attempts = 0, reads = 0;
    const { sync, qdrantClient, vectors, sent, writes } = fixture({ note: {
      findMany: async () => {
        if (attempts < finalAttempt) return [note];
        if (++reads === 1) throw new Error('PostgreSQL timeout');
        if (reads === 2 && replaced) {
          const point = vectors.get(id);
          vectors.set(id, { ...point, vector: [0, 1, 0], payload: { ...point.payload, writeId: 'replacement' } });
        }
        if (unverified) throw new Error('PostgreSQL timeout');
        return [{ ...note, title: 'Same timestamp edit' }];
      },
    } });
    const id = sync.cuidToUuid(note.id), save = qdrantClient.upsert;
    qdrantClient.upsert = async (...args) => {
      if (++attempts === 1) { await save(...args); throw lost; }
      if (contested && attempts === 3) return;
      throw new Error('fetch failed');
    };
    await assert.rejects(sync.syncContextToQdrant(note), error => error === lost);
    if (replaced) assert.equal(vectors.get(id)?.payload.writeId, 'replacement');
    else assert.equal(vectors.has(id), false);
    assert.equal(attempts, finalAttempt);
    assert.equal(reads, unverified ? 3 : 2);
    assert.equal(writes.length, 1);
    assert.equal(sent.length, 1);
  }
});
test('A failed bulk write counts only failed operations after successful cleanup', async () => {
  let rows = [note, { ...note, id: 'other' }];
  const { sync, embedding, qdrantClient, vectors } = fixture({ note: {
    findMany: async () => rows,
    findFirst: async ({ where }) => rows.find(r => r.id === where.id),
  } });
  await sync.syncContextToQdrant(note);
  const embed = embedding.embedBatch;
  embedding.embedBatch = async texts => { rows = rows.slice(1); return embed(texts); };
  qdrantClient.upsert = async () => { throw new Error('write rejected'); };
  assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(rows) }, { synced: 0, errors: 1 });
  assert.equal(vectors.size, 0);
});
test('A delayed deletion removes the old point while the new eligible revision is pending', async () => {
  let current = note;
  const { sync, vectors } = fixture({ note: { findFirst: async () => current, findMany: async () => [current] } });
  await sync.syncContextToQdrant(note);
  assert.equal(vectors.size, 1);
  current = { ...note, updatedAt: new Date('2026-03-01') };
  await sync.removeFromQdrant(note.id, note.workspaceId);
  assert.equal(vectors.size, 0);
});
test('An eligible refresh replaces undated legacy Note payloads without retaining their text', async () => {
  for (const date of [{}, { updatedAt: '' }]) {
    const { sync, vectors } = fixture();
    const id = sync.cuidToUuid(note.id);
    vectors.set(id, { id, payload: { workspaceId: note.workspaceId, title: 'legacy', ...date } });
    await sync.syncContextToQdrant(note);
    assert.equal(vectors.get(id)?.payload.updatedAt, note.updatedAt.toISOString());
    assert.ok(!('title' in vectors.get(id).payload));
  }
});
test('A stale event or batch cannot remove the current point in another workspace', async () => {
  const { sync, vectors, sent, event } = fixture();
  const pointId = sync.cuidToUuid(note.id);
  vectors.set(pointId, { id: pointId, payload: { workspaceId: 'other' } });
  await event('context.updated', { id: note.id });
  assert.ok(vectors.has(pointId));
  await sync.batchSyncContextsToQdrant([note]);
  assert.ok(vectors.has(pointId));
  await event('context.deleted', { id: note.id });
  assert.ok(vectors.has(pointId));
  assert.equal(sent.length, 0);
  vectors.set(pointId, { id: pointId, payload: { workspaceId: 'w' } });
  await event('context.deleted', { id: note.id });
  assert.equal(vectors.size, 0);
});
test('Bulk sync counts only stored Note revisions when a conditional write is skipped', async () => {
  const batch = [note, { ...note, id: 'saved' }];
  const { sync, vectors, qdrantClient } = fixture({ note: { findMany: async () => batch } });
  const id = sync.cuidToUuid(note.id), savedId = sync.cuidToUuid('saved');
  const retrieve = qdrantClient.retrieve;
  const reads = [];
  qdrantClient.retrieve = async (collection, request) => {
    reads.push(new Set(request.ids));
    return (await retrieve(collection, request)).reverse();
  };
  for (const prior of [
    { workspaceId: 'other' },
    { workspaceId: 'other', updatedAt: '' },
    { workspaceId: 'other', updatedAt: note.updatedAt.toISOString() },
    { workspaceId: note.workspaceId, updatedAt: '2026-02-01T00:00:00.000Z' },
  ]) {
    const protectedPoint = { id, payload: { source_id: note.id, ...prior } };
    vectors.set(id, protectedPoint);
    assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(batch) }, { synced: 1, errors: 0 });
    assert.equal(vectors.get(id), protectedPoint);
    assert.equal(vectors.get(savedId).payload.updatedAt, note.updatedAt.toISOString());
    assert.deepEqual(reads.splice(0), [new Set([id, savedId]), new Set([id, savedId])]);
  }
});
test('A failed bulk read counts only Notes still eligible after the write', async () => {
  const batch = [note, { ...note, id: 'kept' }];
  let rows = batch;
  const { sync, vectors, qdrantClient } = fixture({ note: { findMany: async () => rows } });
  const upsert = qdrantClient.upsert;
  qdrantClient.upsert = async (...args) => { await upsert(...args); rows = batch.slice(1); };
  const retrieve = qdrantClient.retrieve;
  qdrantClient.retrieve = async (...args) => {
    if (vectors.size) throw new Error('read rejected');
    return retrieve(...args);
  };
  assert.deepEqual({ ...await sync.batchSyncContextsToQdrant(batch) }, { synced: 0, errors: 1 });
  assert.deepEqual([...vectors.keys()], [sync.cuidToUuid('kept')]);
});
test('An existing upsert retry rechecks the Note after access changes', async () => {
  const { event, sync, qdrantClient, sent } = fixture();
  let attempts = 0;
  qdrantClient.upsert = async () => {
    attempts++;
    await event('context.updated', { id: note.id }, null);
    throw new Error('fetch failed');
  };
  await assert.rejects(sync.syncContextToQdrant(note), /fetch failed/);
  assert.equal(attempts, 1);
  assert.equal(sent.length, 1);
});
test('An older eligible version cannot overwrite or remove the newer point', async () => {
  const { sync, event, embedding, writes, sent, vectors } = fixture();
  const newer = { ...note, updatedAt: new Date('2026-02-01') };
  const embed = embedding.embed;
  embedding.embed = async text => {
    embedding.embed = embed;
    await event('context.updated', { id: note.id }, newer);
    return embed(text);
  };
  await sync.syncContextToQdrant(note);
  await sync.batchSyncContextsToQdrant([{ ...newer, content: 'Outdated body' }]);
  assert.equal(sent.length, 2);
  assert.equal(writes.length, 1);
  assert.equal(vectors.get(sync.cuidToUuid(note.id)).payload.updatedAt, newer.updatedAt.toISOString());
});
test('Single and bulk producers retain identifiers and dates without source text', async () => {
  const { sync, writes } = fixture();
  const issue = { id: 'i', issueKey: 'CLB-1758', workspaceId: 'w', title: 'Private fixture', description: 'Private fixture' };
  const activity = { id: 'a', workspaceId: 'w', itemId: 'i', action: 'UPDATED', fieldName: 'Private fixture',
    details: 'Private fixture', oldValue: 'Private fixture', newValue: 'Private fixture' };
  await sync.syncIssueToQdrant(issue);
  await sync.batchSyncIssuesToQdrant([issue]);
  await sync.syncIssueActivityToQdrant(activity);
  await sync.batchSyncActivitiesToQdrant([activity]);
  await sync.syncContextToQdrant(note);
  await sync.batchSyncContextsToQdrant([note, { ...note, id: 'bad', type: 'CREDENTIALS' }]);
  assert.equal(writes.length, 6);
  assert.deepEqual(writes.filter(p => p.payload.type === 'issue').map(p => p.payload.issueKey), ['CLB-1758', 'CLB-1758']);
  for (const { payload } of writes) {
    assert.ok(['i', 'a', 'n'].includes(payload.source_id));
    assert.equal(payload.workspaceId, 'w');
    assert.doesNotMatch(JSON.stringify(payload), /Private fixture/);
    for (const prop of ['title', 'content', 'description', 'details', 'oldValue', 'newValue']) assert.ok(!(prop in payload));
  }
});
function migration(prisma, { scope, context, sync }) {
  const route = load('src/app/api/workspaces/[workspaceId]/qdrant/migrate/route.ts', {
    'next/server': { NextResponse: Response }, '@/lib/request-session': { getServerSession: async () => ({ user: { id: 'owner' } }) },
    '@/lib/auth-options': {}, '@/lib/gateway-identity': { authMode: () => 'nextauth' }, '@/lib/prisma': { prisma },
    '@/lib/agent-search-scope': scope, '@/lib/qdrant-sync': { ...sync, getCollectionInfo: async () => ({ status: 'green' }) },
  }, context);
  return method => route[method](new Request('https://example.test', { method }), { params: Promise.resolve({ workspaceId: 'w' }) });
}
test('The authorized bulk operation constrains Note eligibility before it fetches bodies', async () => {
  let read;
  const prisma = {
    issue: { findMany: async () => [] }, issueActivity: { findMany: async () => [] },
    note: { findMany: async args => { read = args; return []; } },
    workspace: { findFirst: async () => ({ ownerId: 'owner' }) },
    workspaceMember: { findFirst: async () => null },
  };
  const response = await migration(prisma, fixture(prisma))('POST');
  assert.equal(response.status, 200);
  assert.equal(read.where.workspaceId, 'w');
  assert.equal(read.where.isEncrypted, false);
  assert.deepEqual([...read.where.scope.in].sort(), ['PROJECT', 'PUBLIC', 'WORKSPACE']);
  assert.deepEqual([...read.where.type.notIn].sort(), ['API_KEYS', 'CREDENTIALS', 'ENV_VARS']);
  assert.equal(read.select.isEncrypted, true);
  assert.equal(read.where.isRestricted, false);
  assert.equal(read.select.expiresAt, true);
});

test('PostgreSQL excludes secret, foreign, trashed and revoked rows before returning Note content', async t => {
  const { databaseFromSchema } = require('../agents/seats-db.cjs');
  const db = await databaseFromSchema(({ psql, schema }) => psql(schema));
  t.after(db.stop);
  const { user, workspace, project, contextFolder, note: notes } = db.prisma;
  await user.create({ data: { id: 'owner', name: 'Owner', email: 'owner@example.test' } });
  await workspace.createMany({ data: ['w','other'].map(id => ({ id, slug: id, name: id, ownerId: 'owner' })) });
  await project.create({ data: { id: 'foreign', name: 'Foreign', slug: 'foreign', issuePrefix: 'FR', workspaceId: 'other' } });
  await contextFolder.create({ data: { id: 'trash', name: 'T', workspaceId: 'w', createdById: 'owner', deletedAt: new Date() } });
  const row = { ...note, projectId: null };
  const hidden = [...excluded, { folderId: 'trash' }, { workspaceId: 'other' }, { projectId: 'foreign' }];
  await notes.createMany({ data: [row, ...hidden.map((extra,i) => ({ ...row, ...extra, id: 'hidden'+i, content: 'excluded' }))] });
  const writers = fixture(db.prisma);
  const { scope, event, sent, vectors } = writers;
  const migrate = migration(db.prisma, writers);
  assert.deepEqual((await notes.findMany(scope.vectorNotes('w'))).map(n => n.id), ['n']);
  const status = await migrate('GET');
  assert.equal(status.status, 200);
  assert.equal((await status.json()).postgresql.contexts, 1);
  for (const id of ['n', ...hidden.map((_,i) => 'hidden'+i)]) await event('context.created', { id });
  assert.deepEqual(sent, [note.title+'\n\n'+note.content]);
  assert.equal(vectors.size, 1);
  await notes.update({ where: { id: 'n' }, data: { scope: 'PERSONAL' } });
  await event('context.updated', note);
  assert.equal(vectors.size, 0);
  assert.equal(sent.length, 1);

  await t.test('Bulk sync rechecks each batch and keeps the next page when earlier Notes become private', async () => {
    await contextFolder.create({ data: { id: 'active', name: 'A', workspaceId: 'w', createdById: 'owner' } });
    await notes.createMany({ data: Array.from({ length: 501 }, (_, i) => ({
      ...row, id: 'bulk'+i, title: 'Note '+i, content: 'Body '+i, createdAt: new Date(2025, 0, 1, 0, 0, Math.min(i, 499)),
      folderId: i === 2 ? 'active' : null, expiresAt: new Date('2099-01-01'),
    })) });
    const bulk = fixture(db.prisma);
    const oldPoint = bulk.sync.cuidToUuid('bulk2');
    bulk.vectors.set(oldPoint, { id: oldPoint, payload: { workspaceId: 'w' } });
    bulk.embedding.embedBatch = async texts => {
      bulk.sent.push(...texts);
      if (bulk.sent.length === 128) {
        await notes.update({ where: { id: 'bulk128' }, data: { scope: 'PERSONAL' } });
        await bulk.event('context.updated', { id: 'bulk128' });
        await contextFolder.update({ where: { id: 'active' }, data: { deletedAt: new Date() } });
      }
      return texts.map(text => [Number(text.split(' ').at(-1)), 1, 0]);
    };
    const upsert = bulk.qdrantClient.upsert;
    bulk.qdrantClient.upsert = async (...args) => {
      bulk.qdrantClient.upsert = upsert;
      await upsert(...args);
      await notes.update({ where: { id: 'bulk100' }, data: { isRestricted: true } });
    };
    const response = await migration(db.prisma, bulk)('POST');
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).stats.contexts, { total: 501, synced: 498, errors: 0 });
    assert.equal(bulk.sent.length, 500);
    assert.ok(!bulk.sent.includes('Note 128\n\nBody 128'));
    assert.equal(bulk.vectors.has(oldPoint), false);
    assert.equal(bulk.writes.length, 498);
    assert.equal(bulk.vectors.size, 498);
    assert.ok(bulk.vectors.has(bulk.sync.cuidToUuid('bulk500')));
    for (const point of bulk.writes) {
      assert.ok(!['bulk2', 'bulk100', 'bulk128'].includes(point.payload.source_id));
      assert.equal(point.payload.source_id, 'bulk'+point.vector[0]);
    }
  });
});
