// Shared executable-module loader and existing regression fixtures.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

// Stands in for the handoff service's error class where a fixture does not load that service.
class HandoffError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

function load(file, dependencies = {}, globals = {}) {
  dependencies = { ...dependencies };
  if (file === 'src/lib/permissions.ts') {
    dependencies['server-only'] = {};
    dependencies['./permission-types'] = load('src/lib/permission-types.ts');
    dependencies['./workspace-authority'] ||= load('src/lib/workspace-authority.ts', { './prisma': dependencies['./prisma'] });
  }
  if (file === 'src/lib/issue-comment-acks.ts') {
    // A fixture that says nothing about the realtime channel publishes nowhere; the mention reader is pure.
    dependencies['@/lib/redis'] ||= { publishEvent: async () => {} };
    dependencies['@/utils/mentions'] ||= load('src/utils/mentions.ts');
  }
  const database = dependencies['@/lib/prisma'];
  if (file === 'src/lib/apps/auth-middleware.ts' && database?.prisma && !database.prisma.agentSeat) {
    // A fixture database that says nothing about seats has none, so no caller is a seat.
    dependencies['@/lib/prisma'] = { ...database, prisma: Object.assign(Object.create(database.prisma), { agentSeat: { findUnique: async () => null } }) };
  }
  const exports = {};
  const source = readFileSync(resolve(process.env.SECURITY_TEST_ROOT || resolve(__dirname, '../../'), file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  runInNewContext(outputText, {
    exports,
    ...globals,
    require(name) {
      if (!(name in dependencies) && name === '@/lib/agent-role-catalogue') return load('src/lib/agent-role-catalogue.ts');
      if (name === "@/lib/managed-worker-health") return load("src/lib/managed-worker-health.ts");
      if (!(name in dependencies) && ['@/lib/issue-trash', '@/lib/issue-trash-response', '@/lib/issue-trash-browser'].includes(name)) {
        // Keep error classes shared while exercising the actual lifecycle. A fixture must
        // supply every database operation and event needed by the path it invokes.
        const database = dependencies['@/lib/prisma'] || {};
        const trashDependencies = { ...dependencies, 'server-only': {},
          '@/lib/prisma': { ...database, issueTrashPrisma: database.issueTrashPrisma || database.prisma },
        };
        trashDependencies['@/lib/permissions'] ||= load('src/lib/permissions.ts', { './prisma': database }, globals);
        const unexpectedEvent = () => { throw new Error('Unexpected issue lifecycle event; provide a fixture'); };
        trashDependencies['@/lib/event-bus'] ||= { emitIssueCreated: unexpectedEvent, emitIssueDeleted: unexpectedEvent };
        dependencies['@/lib/forge/legacy-write-guard'] ||= load('src/lib/forge/legacy-write-guard.ts', {
          './reader': { readForgeBindings: async () => [] }, ...trashDependencies,
        }, globals);
        trashDependencies['@/lib/forge/legacy-write-guard'] = dependencies['@/lib/forge/legacy-write-guard'];
        dependencies['@/lib/issue-trash'] ||= load('src/lib/issue-trash.ts', trashDependencies, globals);
        if (!(name in dependencies)) dependencies[name] = load(`src/${name.slice(2)}.ts`, dependencies, globals);
        return dependencies[name];
      }
      // Context folders and files, and the responses that report their errors, share one error class.
      if (!(name in dependencies) && ['@/lib/context-folders', '@/lib/context-folders-response',
        '@/lib/context-files', '@/lib/context-files-response', '@/lib/context-file-type',
        '@/lib/context-file-preview'].includes(name)) {
        dependencies['@/lib/context-folders'] ||= load('src/lib/context-folders.ts', dependencies, globals);
        const shared = { ...dependencies, '@/lib/context-folders': dependencies['@/lib/context-folders'] };
        if (name === '@/lib/context-files') {
          // Reading the first bytes of a file, and saying what a preview of it is, need nothing but the bytes.
          shared['@/lib/context-file-type'] = dependencies['@/lib/context-file-type'] ||= load('src/lib/context-file-type.ts', {}, globals);
          shared['@/lib/context-file-preview'] = dependencies['@/lib/context-file-preview'] ||= load('src/lib/context-file-preview.ts', {}, globals);
        }
        if (name !== '@/lib/context-folders') dependencies[name] ||= load(`src/${name.slice(2)}.ts`, shared, globals);
        return dependencies[name];
      }
      // The real storage client: it signs its requests and sends them through the fixture's fetch.
      if (!(name in dependencies) && name === '@/lib/file-storage') {
        dependencies[name] = load('src/lib/file-storage.ts', { 'node:crypto': require('node:crypto') }, { setTimeout, clearTimeout, AbortController, ...globals });
        return dependencies[name];
      }
      if (!(name in dependencies) && name === '@/lib/forge/legacy-write-guard') {
        return load('src/lib/forge/legacy-write-guard.ts', {
          'server-only': {}, './reader': { readForgeBindings: async () => [] },
          ...dependencies,
          '@/lib/prisma': { ...dependencies['@/lib/prisma'], issueTrashPrisma: dependencies['@/lib/prisma']?.issueTrashPrisma || dependencies['@/lib/prisma']?.prisma },
        }, globals);
      }
      if (!(name in dependencies) && name === '@/lib/request-session') {
        // Existing tenant fixtures exercise the real adapter in explicit legacy mode.
        const legacyGlobals = { ...globals, process: { env: { COLLAB_AUTH_MODE: 'nextauth' } }, Buffer, TextDecoder, URL };
        return load('src/lib/request-session.ts', { ...dependencies, 'server-only': {},
          './gateway-identity': load('src/lib/gateway-identity.ts', { 'node:crypto': require('node:crypto') }, legacyGlobals),
          'next/headers': { headers() { throw new Error('Unexpected gateway header read in legacy fixture'); } },
        }, legacyGlobals);
      }
      // A fixture that says nothing about issue templates gets a workspace that does not enforce them.
      if (!(name in dependencies) && name === '@/lib/issue-template-store') return { getWorkspaceTemplates: async () => ({ enforced: false, templates: {} }) };
      // The real assignment rule, read through whatever database the fixture hands the code under test.
      if (!(name in dependencies) && name === '@/lib/issue-assignee') {
        const rule = load('src/lib/issue-assignee.ts', { './agent-handoffs': { HandoffError } });
        // A fixture database that says nothing about seats has none.
        return { ...rule, assertAssignable: (db, issue, userId) => rule.assertAssignable(db.agentSeat ? db : { ...db, agentSeat: { findUnique: async () => null } }, issue, userId) };
      }
      // A fixture that says nothing about seats is called by people and by tokens that are not seats.
      if (!(name in dependencies) && name === '@/lib/agent-seats') {
        return { HandoffError, seatWriteGuard: async () => {}, lockSeatWrite: async () => null, assertTokenMayAssign: async () => {}, leadPlaces: async () => false, assignCapReached: async () => false, recordSeatHandoff: async () => {} };
      }
      // A fixture that says nothing about seats has no project that uses them, so labels go to their subscribers, and no request to move.
      if (!(name in dependencies) && name === '@/lib/agent-requests') return { labelRequests: async () => false, moveUnstarted: async () => {} };
      // A fixture that says nothing about routines has none due: `tests/agents/routines.test.cjs` fires the real ones.
      if (!(name in dependencies) && name === '@/lib/agent-routines') return { fireDueRoutines: async () => [] };
      if (!(name in dependencies) && name === '@/lib/issue-templates') {
        return load('src/lib/issue-templates.ts', { '@/lib/comment-html': load('src/lib/comment-html.ts', { 'isomorphic-dompurify': { default: require('isomorphic-dompurify') }, marked: require('marked') }) });
      }
      if (!(name in dependencies) && ['@/lib/issue-comment-mentions', '@/lib/issue-template-enforcement', '@/lib/auth-error-diagnostics', '@/lib/issue-key-allocation', '@/lib/note-tag-access', '@/lib/issue-mutation', '@/lib/issue-milestones', '@/lib/post-access', '@/lib/workspace-membership', '@/lib/delete-post-comment', '@/lib/user-utils', '@/lib/notification-access', '@/lib/secrets/access', '@/lib/issue-finder', '@/lib/shared-issue-key-utils', '@/lib/agent-repository'].includes(name)) {
        return load(`src/${name.slice(2)}.ts`, dependencies, globals);
      }
      // The rule for when a stop is answered reads only the database its caller hands it.
      if (!(name in dependencies) && name === '@/lib/agent-stop-boundary') return load('src/lib/agent-stop-boundary.ts');
      // A fixture that says nothing about the declared-stop email sends none: `tests/agents/runs-finish.test.cjs` runs the real one.
      if (!(name in dependencies) && name === '@/lib/agent-stop-email') return { emailDeclaredStop: async () => {} };
      // A fixture that says nothing about Slack notifications sends none: `notification-issue-events.test.cjs` runs the real one.
      if (!(name in dependencies) && name === '@/lib/notification-issue-events') return { tellIssueEvent() {}, tellIssueEvents() {}, issueEventsSettled: async () => {} };
      // The status rules are pure, so no fixture has to stand in for them.
      if (!(name in dependencies) && name === '@/constants/project-statuses') return load('src/constants/project-statuses.ts');
      if (!(name in dependencies) && name === '@/lib/issue-requests') return load('src/lib/issue-requests.ts');
      // The Overview's status rules, read through whatever database the fixture hands the code under test.
      if (!(name in dependencies) && name === '@/lib/project-overview') {
        return load('src/lib/project-overview.ts', { ...dependencies, '@/lib/project-burn': load('src/lib/project-burn.ts') }, globals);
      }
      if (!(name in dependencies) && name === '@/lib/issue-list-snapshot') {
        return load('src/lib/issue-list-snapshot.ts', { '@/utils/issueRelations': load('src/utils/issueRelations.ts') });
      }
      if (!(name in dependencies) && name === '@/lib/agent-label-triggers') return load('src/lib/agent-label-triggers.ts', { 'node:crypto': require('node:crypto') });
      // The real authority module, read through whatever database the fixture hands the code under test.
      if (!(name in dependencies) && name === '@/lib/workspace-authority') return load('src/lib/workspace-authority.ts', { './prisma': dependencies['@/lib/prisma'] });
      // Where a run's comments window opens, read through whatever database and stop boundary the fixture hands its caller.
      if (!(name in dependencies) && name === '@/lib/agent-context-since') return load('src/lib/agent-context-since.ts', dependencies, globals);
      // The real ack module, read through whatever database the fixture hands the code under test.
      if (!(name in dependencies) && name === '@/lib/issue-comment-acks') return load('src/lib/issue-comment-acks.ts', { '@/lib/prisma': dependencies['@/lib/prisma'], '@/lib/redis': dependencies['@/lib/redis'] }, globals);
      if (!(name in dependencies) && name === './agent-search-scope') return load('src/lib/agent-search-scope.ts', dependencies, globals);
      // What search reads for each type and how a source is shown: pure, given the database its caller passes.
      if (!(name in dependencies) && name === './agent-search-sources') return load('src/lib/agent-search-sources.ts');
      if (!(name in dependencies) && name === '@prisma/client') return require('@prisma/client');
      if (!(name in dependencies) && name === 'crypto') return require('node:crypto');
      // The OpenAI model name is a constant, so no fixture has to stand in for it.
      if (!(name in dependencies) && name === '@/lib/ai/openai-model') return load('src/lib/ai/openai-model.ts');
      if (!(name in dependencies) && name === '@/lib/avatar-settings') return load('src/lib/avatar-settings.ts', { ...dependencies, zod: require('zod') }, globals);
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'AND') return value.every(clause => matches(row, clause));
    if (key === 'OR') return value.some(clause => matches(row, clause));
    if (key === 'NOT') return !matches(row, value);
    const actual = row?.[key];
    if (value === undefined) return true;
    if (value === null || typeof value !== 'object') return actual === value;
    if (Object.prototype.toString.call(value) === '[object Date]') return actual?.getTime() === value.getTime();
    if ('some' in value) return actual?.some(item => matches(item, value.some)) ?? false;
    if ('has' in value) return Array.isArray(actual) && actual.includes(value.has);
    if ('hasSome' in value) return Array.isArray(actual) && value.hasSome.some(item => actual.includes(item));
    if ('in' in value) return value.in.includes(actual);
    if ('notIn' in value) return !value.notIn.includes(actual);
    if ('not' in value) return actual !== value.not;
    if ('contains' in value) return typeof actual === 'string' && actual.toLowerCase().includes(value.contains.toLowerCase());
    if ('gte' in value) return actual != null && actual >= value.gte;
    if ('lt' in value) return actual != null && actual < value.lt;
    return actual != null && matches(actual, value);
  });
}

const workspaces = [
  { id: 'own', ownerId: 'alice', members: [] },
  { id: 'joined', ownerId: 'bob', members: [{ userId: 'alice', status: true }] },
  { id: 'revoked', ownerId: 'bob', members: [{ userId: 'alice', status: false }] },
  { id: 'foreign', ownerId: 'bob', members: [] },
];
const issues = workspaces.map(workspace => ({
  id: `id-${workspace.id}`, issueKey: `${workspace.id.toUpperCase()}-1`, workspaceId: workspace.id,
  workspace, project: { workspace }, statusId: null,
}));

// Evaluate the Prisma predicates against records, including absent predicates.
function matchesWorkspace(workspace, where) {
  return (!where.id || where.id === workspace.id) && (!where.OR || where.OR.some(clause => {
    if ('ownerId' in clause) return workspace.ownerId === clause.ownerId;
    const member = clause.members.some;
    return workspace.members.some(row => row.userId === member.userId &&
      (member.status === undefined || row.status === member.status));
  }));
}
const prisma = {
  issue: {
    async findFirst({ where }) {
      return issues.find(issue => matches(issue, where)) ?? null;
    },
    async findUnique({ where }) { return issues.find(issue => issue.id === where.id) ?? null; },
  },
  workspace: {
    async findFirst({ where }) { return workspaces.find(workspace => matchesWorkspace(workspace, where)) ?? null; },
  },
};
const { findIssueByIdOrKey, userHasWorkspaceAccess } = load('src/lib/issue-finder.ts', {
  '@/lib/prisma': { prisma },
  '@/lib/shared-issue-key-utils': load('src/lib/shared-issue-key-utils.ts'),
});

const enums = {
  NoteScope: Object.fromEntries(['PERSONAL', 'PROJECT', 'WORKSPACE', 'PUBLIC', 'SHARED'].map(v => [v, v])),
  NoteSharePermission: { EDIT: 'EDIT', VIEW: 'VIEW' },
  NoteActivityAction: {},
};
const { checkNoteAccess } = load('src/lib/secrets/access.ts', {
  '@/lib/prisma': { prisma }, '@prisma/client': enums, '@/lib/issue-finder': { userHasWorkspaceAccess },
});
const note = {
  id: 'note', authorId: 'bob', scope: 'WORKSPACE', workspaceId: 'joined', projectId: null,
  isRestricted: false, isEncrypted: true, expiresAt: null, sharedWith: [],
};
module.exports = { assert, test, readFileSync, resolve, runInNewContext, ts, load, matches, workspaces, issues, matchesWorkspace, prisma, findIssueByIdOrKey, userHasWorkspaceAccess, enums, checkNoteAccess, note };
