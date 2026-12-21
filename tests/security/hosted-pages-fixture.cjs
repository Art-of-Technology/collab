const { load, matches } = require('./helpers.cjs');
function fixture() {
  const members = new Set(['owner','seat','reader','admin']);
  const objects = new Map();
  const rows = [];
  const input = { workspaceId: 'w', ownerId: 'owner', title: 'Plan', bytes: Buffer.from('<html>') };
  function write(row, { shares, version, ...fields }) {
    Object.assign(row, fields);
    if (shares) row.shares = shares.create;
    if (version) row.version += version.increment;
    return { ...row };
  }
  const prisma = {
    $transaction: fn => fn(prisma),
    workspace: { findUnique: async () => ({ ownerId: 'primary', slug: 'team' }) },
    workspaceMember: { findMany: async ({ where }) => [...members].map(userId => ({ userId, workspaceId: 'w', status: true })).filter(m => matches(m, where)) },
    hostedPage: {
      create: async ({ data }) => {
        const row = write({ id: String(rows.length), version: 1, shares: [], updatedAt: new Date(0), deletedAt: null }, data);
        rows.push(row);
        return { ...row };
      },
      findFirst: async ({ where }) => { const row = rows.find(item => matches(item, where)); return row && { ...row }; },
      findMany: async ({ where, cursor, skip, take }) => {
        const visible = rows.filter(row => matches(row, where)).sort((a, b) => b.id.localeCompare(a.id));
        const start = cursor ? visible.findIndex(row => row.id === cursor.id) + skip : 0;
        return visible.slice(start, start + take);
      },
      update: async ({ where, data }) => write(rows.find(row => matches(row, where)), data),
    },
  };
  const storage = {
    fileStorageConfigured: () => true,
    storeObject: async (prefix, bytes) => { const key = prefix + '/' + objects.size; objects.set(key, bytes); return key; },
    openObject: async key => objects.get(key),
    removeObject: async key => objects.delete(key),
    FileStorageError: class extends Error {},
  };
  const globals = { process: { env: { NEXT_PUBLIC_APP_URL: 'https://collab.test' } }, Response, TextDecoder, URL, Buffer, console };
  const deps = {
    '@/lib/prisma': { prisma },
    '@/lib/file-storage': storage,
    '@/lib/hosted-page-html': load('src/lib/hosted-page-html.ts', {}, globals),
    '@/lib/hosted-page-access': load('src/lib/hosted-page-access.ts'),
    '@/lib/workspace-authority': {
      getWorkspaceAuthority: async id => members.has(id) ? { level: id === 'admin' ? 'ADMIN' : 'STANDARD' } : null,
      may: actor => actor?.level === 'ADMIN',
    },
  };
  const lib = load('src/lib/hosted-pages.ts', deps, globals);
  deps['@/lib/hosted-pages'] = lib;
  return { members, objects, rows, input, prisma, storage, lib, deps, globals };
}
module.exports = { fixture };
