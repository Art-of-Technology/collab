import { createHash, randomBytes, randomInt } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { HandoffError } from '@/lib/agent-handoffs';
import { createAgentToken } from '@/lib/agent-tokens';
import * as capacity from '@/lib/agent-seats';
import { bestRoom, IDLE_MS, markNoRoom, ROOM_FRESH_MS, runnerRoom, runnerRooms, saysNoRoom, seatRoom } from '@/lib/agent-seats';
import { accessOnPeople, getWorkspaceAuthority, may } from '@/lib/workspace-authority';

export { HandoffError };
type DB = Prisma.TransactionClient | typeof prisma;

/** A pairing waits this long for a person. After that its code and its credential never work. */
const PAIRING_MS = 15 * 60_000;
/** Pairings that may wait at once on the whole deployment: starting one needs no sign-in. */
const PAIRING_CAP = 50;
/** A token a runner fetches lasts this many days. */
export const RUNNER_TOKEN_DAYS = 30;
/** A held token enters the renewal window with this many days left. */
export const RUNNER_RENEW_DAYS = 7;
/** A paused or disk-full runner contributes no room to its seats. Other runners can still serve them. */
export const RUNNER_STATES = ['working', 'paused', 'disk_full'] as const;
// No 0, O, 1, I, L or U: the code is read off one screen and typed into another.
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

// A reused name keeps its seat ID. Compare retirement events with those seen under the seat lock
// at admission so an offline runner cannot inherit a replacement seat.
const retiredTrial = () => Prisma.sql`EXISTS (
  SELECT 1 FROM "AppAuditLog" e
  LEFT JOIN "AppAuditLog" a ON a."workspaceId" = e."workspaceId" AND a.action = 'agent_runner.admitted'
    AND a.details->>'runnerId' = r.id
  WHERE e."workspaceId" = r."workspaceId" AND e.action = 'agent_seat.retired'
    AND e.details->>'seatId' = r."trialSeatId" AND ((a.details->'priorRetirements') ? e.id) IS NOT TRUE
)`;

async function retiredTrials(db: DB, runnerIds: string[]) {
  const rows = runnerIds.length ? await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM "AgentRunner" r WHERE r.id = ANY(${runnerIds}) AND ${retiredTrial()}` : [];
  return new Set(rows.map(row => row.id));
}

type TrialReply = { tokenId: string | null; expiresAt: Date | null };

const trialStatus = (runnerId: string, seatId: string, seat?: SeatIdentity, reply?: TrialReply) => Prisma.sql`
    SELECT r."trialUsedAt" AS "usedAt", s."userId", t."tokenExpiresAt",
      (SELECT MAX(j."leaseUntil") FROM "AgentRun" j
        JOIN "Issue" i ON i.id = j."issueId" AND i."workspaceId" = r."workspaceId" AND i."deletedAt" IS NULL
        JOIN "Project" p ON p.id = i."projectId" AND p."workspaceId" = r."workspaceId" AND p."isArchived" IS NOT TRUE
        WHERE j."runnerId" = r.id AND j."seatId" = r."trialSeatId" AND j."workspaceId" = r."workspaceId"
        AND (s."projectId" IS NULL OR s."projectId" = i."projectId")
        AND j."endedAt" IS NULL AND j.state IN ('running', 'waiting')) AS "leaseUntil"
    FROM "AgentRunner" r
    LEFT JOIN "AgentSeat" s ON s.id = r."trialSeatId" AND s."workspaceId" = r."workspaceId"
      AND s."byRunner" AND s."retiredAt" IS NULL AND s."ownerId" IS NOT NULL
      ${seat ? Prisma.sql`AND s."userId" = ${seat.userId} AND s."ownerId" = ${seat.ownerId} AND s.role = ${seat.role}
        AND s."projectId" IS NOT DISTINCT FROM ${seat.projectId} AND s."customRoleId" IS NOT DISTINCT FROM ${seat.customRoleId}` : Prisma.empty}
      AND (s."projectId" IS NULL OR EXISTS (SELECT 1 FROM "Project" p WHERE p.id = s."projectId" AND p."isArchived" IS NOT TRUE))
      AND (EXISTS (SELECT 1 FROM "Workspace" w WHERE w.id = s."workspaceId" AND w."ownerId" = s."ownerId")
        OR EXISTS (SELECT 1 FROM "WorkspaceMember" m WHERE m."workspaceId" = s."workspaceId" AND m."userId" = s."ownerId" AND m.status))
    LEFT JOIN "AppToken" t ON t.id = ${reply?.tokenId ?? null} AND t."runnerId" = r.id
      AND t."workspaceId" = r."workspaceId" AND t."userId" = s."userId" AND NOT t."isRevoked" AND t."tokenExpiresAt" = ${reply?.expiresAt ?? null}
      AND EXISTS (SELECT 1 FROM "WorkspaceMember" m WHERE m."workspaceId" = t."workspaceId" AND m."userId" = t."userId" AND m.status)
    WHERE r.id = ${runnerId} AND r."trialSeatId" = ${seatId} AND r."removedAt" IS NULL AND NOT ${retiredTrial()}`;

async function trialDelivery(db: DB, runnerId: string, seatId: string, seat?: SeatIdentity, reply?: TrialReply) {
  const read = () => db.$queryRaw<{ usedAt: Date | null; leaseUntil: Date | null; userId: string | null; tokenExpiresAt: Date | null }[]>(
    trialStatus(runnerId, seatId, seat, reply));
  let [current] = await read();
  let now = new Date();
  if (current?.leaseUntil && current.leaseUntil < now) {
    // Object.is avoids expanding both Prisma client types.
    if (Object.is(db, prisma) || reply) await db.$executeRaw`
      SELECT 1 FROM "AgentRun" WHERE "runnerId" = ${runnerId} AND "seatId" = ${seatId}
        AND "endedAt" IS NULL AND state IN ('running', 'waiting') FOR SHARE`;
    [current] = await read();
    now = new Date();
  }
  if (!current) throw new HandoffError('runner_refused', 'This runner credential is not accepted', 401);
  const { usedAt, leaseUntil, userId, tokenExpiresAt } = current;
  const tokenCurrent = !reply?.tokenId || (!!tokenExpiresAt && tokenExpiresAt > now);
  return { usedAt, tokenCurrent, deliver: !!userId && (!usedAt || (leaseUntil != null && leaseUntil >= now)) };
}

const hash = (credential: string) => createHash('sha256').update(credential).digest('hex');
/** A code as it is stored: what a person typed, without the dash, spaces or lower case. */
const stored = (typed: string) => typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
const inWorkspace = (workspaceId: string, userId: string) =>
  ({ id: workspaceId, OR: [{ ownerId: userId }, { members: { some: { userId, status: true } } }] });

/**
 * A runner asks to be connected. It gets its credential now and a short code to show; the credential fetches nothing
 * until a person has typed the code into Collab, so nothing secret is ever typed or shown to a person.
 */
export async function startPairing(name: string) {
  const now = new Date();
  return prisma.$transaction(async tx => {
    // One at a time, so the cap is counted on settled rows.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('agent-runner-pairing'))`;
    await tx.agentRunner.deleteMany({ where: { workspaceId: null, pairingExpiresAt: { lt: now } } });
    if (await tx.agentRunner.count({ where: { workspaceId: null } }) >= PAIRING_CAP) {
      throw new HandoffError('pairing_busy', 'Too many runners are waiting to be connected; try again in a few minutes', 429);
    }
    const credential = `collab_rc_${randomBytes(32).toString('base64url')}`;
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const expiresAt = new Date(now.getTime() + PAIRING_MS);
    await tx.agentRunner.create({ data: { name, credentialHash: hash(credential), pairingCode: code, pairingExpiresAt: expiresAt } });
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, credential, expiresAt };
  });
}

/**
 * The actor's verdict on each of these people's runners: an actor holding `runners.manage` acts on a person strictly
 * below them, and no level counts as below everyone. Both levels come from one snapshot (`accessOnPeople`).
 */
async function runnerAccessFor(actorId: string, workspaceId: string, personIds: string[]) {
  return (await accessOnPeople(actorId, workspaceId, personIds, 'runners.manage')).access;
}

/** Whether the actor may act on `personId`'s runner. */
const readRunnerAccess = async (actorId: string, workspaceId: string, personId: string) => (await runnerAccessFor(actorId, workspaceId, [personId]))(personId);

/** Of these people, those whose runners the actor may act on besides their own: to connect one, an active person below them; an existing one also when its person has no level any more. */
export async function runnerPeopleBelow(actorId: string, workspaceId: string, personIds: string[], purpose: 'connect' | 'existing') {
  const access = await runnerAccessFor(actorId, workspaceId, personIds);
  return new Set(personIds.filter(userId => access(userId) === 'below' || (purpose === 'existing' && access(userId) === 'inactive')));
}

type RoomSeat = Prisma.AgentSeatGetPayload<{ select: typeof roomFields }>;

/** Lock shared seats in ID order because personal and company reports lock different runner rows. */
async function lockSeats(tx: Prisma.TransactionClient, ids: string[], previous?: { workspaceId: string; runnerId: string; seen: Date }) {
  if (!previous) {
    if (ids.length) await tx.$queryRaw`SELECT id FROM "AgentSeat" WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
    return [];
  }
  // A report on another seat can overwrite the last heartbeat that dates a loss. Lock both sets in one order.
  const rows = await tx.$queryRaw<(RoomSeat & { disconnected: boolean })[]>`
    SELECT * FROM (
      SELECT s.id, s."userId", s."ownerId", s."projectId", s.role, s."customRoleId", s.room, s."roomAt", s."roomProgram",
      s."byRunner" AND s."retiredAt" IS NULL AND s."ownerId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM "AppToken" t WHERE t."runnerId" = ${previous.runnerId}
          AND t."userId" = s."userId" AND t."workspaceId" = s."workspaceId" AND ${currentSeatToken}
          AND LEAST(t."revokedAt", t."tokenExpiresAt") BETWEEN ${previous.seen} AND
            ${previous.seen}::timestamp + ${IDLE_MS} * interval '1 millisecond'
      ) AND NOT EXISTS (
        SELECT 1 FROM "AppToken" n WHERE n."runnerId" = ${previous.runnerId} AND n."userId" = s."userId"
          AND n."workspaceId" = s."workspaceId" AND NOT n."isRevoked" AND n."tokenExpiresAt" > ${new Date()}
      ) AS disconnected
      FROM "AgentSeat" s WHERE s."workspaceId" = ${previous.workspaceId}
    ) seats WHERE id = ANY(${ids}) OR disconnected ORDER BY id FOR UPDATE`;
  return rows.filter(row => row.disconnected);
}

/** A report can commit before its reply fails, so check the audit record when dating a loss of room. */
const unconfirmedToken = (id: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM "AppAuditLog" a WHERE a."workspaceId" = t."workspaceId" AND a.action = 'agent_token.created'
    AND a.details->>'tokenId' = ${id} AND (a.details ? 'pending' OR a.details->>'withdrawn' = 'true')
)`;

const currentSeatToken = Prisma.sql`NOT ${unconfirmedToken(Prisma.sql`t.id`)} AND NOT EXISTS (
  SELECT 1 FROM "AppAuditLog" e WHERE e."workspaceId" = s."workspaceId" AND e.action = 'agent_seat.retired'
    AND e.details->>'seatId' = s.id AND ((e.details->'revokedTokens') ? t.id OR NOT EXISTS (
      SELECT 1 FROM "AppAuditLog" c JOIN "AppAuditLog" a ON a."workspaceId" = c."workspaceId"
        AND a.action = 'agent_token.created' AND a.details->>'tokenId' = t.id AND a."createdAt" >= c."createdAt"
      WHERE c."workspaceId" = s."workspaceId" AND c.action = 'agent_seat.created' AND c.details->>'seatId' = s.id
        AND c.details->>'ownerId' = s."ownerId" AND c.details->>'serviceUserId' = s."userId"
        AND c.details->>'projectId' IS NOT DISTINCT FROM s."projectId" AND c."createdAt" > e."createdAt"
    ))
)`;

const contributes = (room: ReturnType<typeof seatRoom>, roomAt?: Date | null) =>
  room.kind === 'room' || (room.kind === 'unknown' && !!(room.live || roomAt));

const replacedAtExpiry = Prisma.sql`EXISTS (
  SELECT 1 FROM "AppToken" n WHERE n."runnerId" = t."runnerId" AND n."userId" = t."userId"
    AND n."workspaceId" = t."workspaceId" AND n."createdAt" > t."createdAt" AND n."createdAt" >= t."tokenExpiresAt"
)`;

const historicalToken = (now: Date) => Prisma.sql`${currentSeatToken}
  AND (r."trialSeatId" IS NOT NULL OR t."tokenExpiresAt" <= ${now} OR NOT ${replacedAtExpiry})`;

type LossChecks = Map<string, { latest?: { action: string; createdAt: Date }; observed?: Parameters<typeof bestRoom>[0]; withdrawn?: Set<string> }>;

async function roomLosses(tx: Prisma.TransactionClient, checks: LossChecks, now: Date) {
  const cutoffs = Array.from(checks, ([id, { latest, observed, withdrawn }]) =>
    Prisma.sql`(${id}, ${latest?.createdAt ?? null}::timestamp, ${latest?.action === 'agent_seat.no_room'}::boolean, ${!!observed}::boolean, ${withdrawn ? [...withdrawn] : []}::text[])`);
  const losses = cutoffs.length ? await tx.$queryRaw<{
    seatId: string; id: string; at: Date; state: string | null; statusAt: Date; peerRoom: number | null;
    lastSeenAt: Date | null; room: number | null; roomAt: Date | null;
  }[]>`
    WITH periods AS (
      SELECT s.id AS "seatId", r.id, began AS "createdAt", LEAST(t."revokedAt", t."tokenExpiresAt") AS at,
        r.state, r."updatedAt" AS "statusAt", f.room, f.at AS "roomAt",
        CASE WHEN r."lastSeenAt" > LEAST(t."revokedAt", t."tokenExpiresAt")
          THEN GREATEST(began, r."updatedAt", f.at) ELSE r."lastSeenAt" END AS "lastSeenAt",
        cutoff.waiting, cutoff.since,
        CASE WHEN (cutoff.observed AND r."trialSeatId" IS NOT NULL)
          OR (r."trialSeatId" IS NULL AND t.id = ANY(cutoff.withdrawn))
          THEN began ELSE GREATEST(r."updatedAt", f.at,
            CASE WHEN r."trialSeatId" IS NULL AND r.state = 'working' AND NOT cutoff.waiting THEN cutoff.since END,
            CASE WHEN (NOT cutoff.waiting OR r."lastSeenAt" > began
              OR (r."trialSeatId" IS NULL AND r."lastSeenAt" > cutoff.since AND r."lastSeenAt" < began))
              AND r."lastSeenAt" <= LEAST(t."revokedAt", t."tokenExpiresAt") THEN r."lastSeenAt" END) END AS contact,
        range_agg(tsrange(began, LEAST(t."revokedAt", t."tokenExpiresAt"), '[]'))
          OVER (PARTITION BY s.id, r.id) AS coverage
      FROM (VALUES ${Prisma.join(cutoffs)}) cutoff(id, since, waiting, observed, withdrawn)
      JOIN "AgentSeat" s ON s.id = cutoff.id
      JOIN "AppToken" t ON t."userId" = s."userId" AND t."workspaceId" = s."workspaceId"
      CROSS JOIN LATERAL (SELECT CASE WHEN t.id = ANY(cutoff.withdrawn)
        THEN LEAST(t."createdAt", t."revokedAt") ELSE t."createdAt" END AS began) start_time
      JOIN "AgentRunner" r ON r.id = t."runnerId" AND r."workspaceId" = s."workspaceId"
        AND (r.kind = 'company' OR r."ownerId" = s."ownerId")
        AND (r."trialSeatId" IS NULL OR (r."trialUsedAt" IS NULL AND r."trialSeatId" = s.id AND NOT ${retiredTrial()}))
      LEFT JOIN "AgentSeatRoom" f ON f."seatId" = s.id AND f."runnerId" = r.id
      WHERE t."tokenExpiresAt" IS NOT NULL AND (NOT t."isRevoked" OR t."revokedAt" IS NOT NULL)
        AND began <= ${now} AND LEAST(t."revokedAt", t."tokenExpiresAt") >= began
        AND (cutoff.since IS NULL OR LEAST(t."revokedAt", t."tokenExpiresAt") >= LEAST(cutoff.since, GREATEST(r."lastSeenAt", r."updatedAt", f.at)))
        AND ${historicalToken(now)}
    ), connections AS (
      SELECT "seatId", id, "createdAt", at, state, "statusAt", room, "roomAt", "lastSeenAt", waiting, since FROM periods
      WHERE (since IS NULL OR at >= since) AND coverage @> tsrange(LEAST(contact, "createdAt"), "createdAt", '[]')
    ), last_connection AS (
      SELECT DISTINCT ON ("seatId", id) * FROM connections ORDER BY "seatId", id, at DESC, "createdAt" DESC
    )
    SELECT loss.*, (
      SELECT MAX(peer.room) FROM connections peer WHERE peer."seatId" = loss."seatId" AND peer.id <> loss.id
        AND peer."roomAt" > loss.at - ${ROOM_FRESH_MS} * interval '1 millisecond'
        AND peer."lastSeenAt" > loss.at - ${IDLE_MS} * interval '1 millisecond'
        AND (peer.state IS NULL OR peer.state = 'working' OR (peer.room = 0 AND peer.waiting AND peer."statusAt" > loss.at))
        AND ((peer.room = 0 AND loss.at BETWEEN peer."createdAt" AND peer.at
            AND CASE WHEN peer.waiting THEN peer.since < loss.at ELSE peer."roomAt" <= loss.at END)
          OR (peer.room > 0 AND GREATEST(peer."createdAt", peer."statusAt") <= GREATEST(loss.at, peer."roomAt")
            AND GREATEST(loss.at, peer."roomAt") < peer.at))
    ) AS "peerRoom" FROM last_connection loss WHERE loss.at <= ${now} ORDER BY loss.at DESC` : [];
  const bySeat = new Map<string, Date>();
  for (const row of losses) {
    if (bySeat.has(row.seatId) || (row.peerRoom ?? 0) > 0) continue;
    const { observed } = checks.get(row.seatId)!;
    let source = observed ? observed.find(item => item.id === row.id) : row;
    if (source?.lastSeenAt && source.lastSeenAt > row.at) source = { ...source, lastSeenAt: row.lastSeenAt };
    if (!source || (source.roomAt && source.roomAt > row.at) || (source.lastSeenAt && source.lastSeenAt > row.at)
      || (!observed && row.statusAt > row.at)) continue;
    const reading = seatRoom({ ...source, byRunner: true, roomProgram: null }, source, row.at);
    if (contributes(reading, source.roomAt) && (reading.kind === 'room' || row.peerRoom === null)) bySeat.set(row.seatId, row.at);
  }
  return bySeat;
}

type Peer = { id: string; updatedAt: Date; roomAt: Date | null };
type RoomChanges = Map<string, Set<string> | 'recovered' | Peer[]>;

async function roomHistory(tx: Prisma.TransactionClient, workspaceId: string, seats: RoomSeat[], at: Date, departing?: string, handoff: string | null = null) {
  const rows = await tx.$queryRaw<{ actorId: string; action: string | null; createdAt: Date | null; unconfirmed: string[]; coveredAt: Date | null; repeated: boolean | null; pendingOnly: boolean }[]>`
    SELECT s."userId" AS "actorId", a.action, a."createdAt", ARRAY(
      SELECT r.id FROM "AppToken" t JOIN "AgentRunner" r ON r.id = t."runnerId"
      WHERE a.action = 'agent_seat.no_room' AND t."workspaceId" = a."workspaceId" AND t."userId" = a."actorId"
        AND r."trialSeatId" IS NULL AND NOT t."isRevoked" AND t."tokenExpiresAt" > ${at} AND NOT ${replacedAtExpiry}
      GROUP BY r.id HAVING bool_and(${unconfirmedToken(Prisma.sql`t.id`)}
        OR (t."updatedAt" = t."createdAt" AND t."createdAt" >= GREATEST(a."createdAt", r."lastSeenAt")))
    ) AS unconfirmed, pending.*
    FROM "AgentSeat" s LEFT JOIN LATERAL (
      SELECT MAX((evidence->>'loss')::timestamp) AS "coveredAt",
        bool_or(evidence ? 'repeated') AS repeated,
        count(*) > 0 AND NOT EXISTS (
          SELECT 1 FROM "AppToken" t WHERE t."runnerId" = ${departing ?? null} AND t."userId" = s."userId"
            AND t."workspaceId" = s."workspaceId" AND NOT t."isRevoked" AND t."tokenExpiresAt" > ${at}
            AND NOT ${replacedAtExpiry} AND NOT ${unconfirmedToken(Prisma.sql`t.id`)}
        ) AS "pendingOnly"
      FROM "AppAuditLog" e
      CROSS JOIN LATERAL (SELECT COALESCE(e.details->'pending', ${handoff}::jsonb->e.id) AS evidence) saved
      WHERE e."workspaceId" = s."workspaceId" AND e.action = 'agent_token.created' AND evidence IS NOT NULL AND NOT (e.details ? 'withdrawn')
        AND e.details->>'runnerId' = ${departing ?? null} AND e.details->>'serviceUserId' = s."userId"
    ) pending ON TRUE LEFT JOIN LATERAL (
      SELECT "workspaceId", "actorId", action, "createdAt" FROM "AppAuditLog" WHERE "workspaceId" = s."workspaceId" AND "actorId" = s."userId"
        AND action IN ('agent_seat.no_room', 'agent_seat.room_back')
      ORDER BY "createdAt" DESC, id DESC LIMIT 1
    ) a ON TRUE WHERE s."workspaceId" = ${workspaceId} AND s.id = ANY(${seats.map(seat => seat.id)})`;
  return new Map(rows.map(({ actorId, action, createdAt, unconfirmed, coveredAt, repeated, pendingOnly }) =>
    [actorId, { latest: action && createdAt ? { action, createdAt, unconfirmed } : undefined, coveredAt, repeated, pendingOnly }] as const));
}

// A repeated report can replace the only reading from the instant a peer lost its last connection.
async function pendingLosses(tx: Prisma.TransactionClient, workspaceId: string, runnerId: string,
  before: Awaited<ReturnType<typeof runnerRooms>>, seats: RoomSeat[], at: Date, positive: Set<string>) {
  const ids = seats.filter(seat => positive.has(seat.id)
    || before.get(seat.id)?.some(row => row.id === runnerId && (row.room ?? 0) > 0)).map(seat => seat.id);
  if (!ids.length) return [];
  const losses = await tx.$queryRaw<{ id: string; seat: string; loss: Date; moment: Date | null }[]>`
    WITH losses AS (
      SELECT a.id, s.id AS seat, MAX(LEAST(t."revokedAt", t."tokenExpiresAt")) AS loss
      FROM "AgentSeat" s JOIN "AppAuditLog" a ON a."workspaceId" = s."workspaceId" AND a.action = 'agent_token.created'
        AND a.details->>'serviceUserId' = s."userId" AND a.details ? 'pending'
      JOIN "AppToken" t ON t."runnerId" = a.details->>'runnerId' AND t."userId" = s."userId" AND t."workspaceId" = s."workspaceId"
      WHERE s.id = ANY(${ids}) AND s."workspaceId" = ${workspaceId} AND t."runnerId" <> ${runnerId}
        AND t."tokenExpiresAt" IS NOT NULL AND LEAST(t."revokedAt", t."tokenExpiresAt") <= ${at}
        AND ${currentSeatToken} GROUP BY a.id, s.id
    )
    SELECT l.*, CASE WHEN moment <= ${at} AND EXISTS (
      SELECT 1 FROM "AppToken" t
      WHERE t."runnerId" = r.id AND t."userId" = s."userId" AND t."workspaceId" = s."workspaceId"
        AND t."createdAt" <= moment AND t."tokenExpiresAt" > moment AND (NOT t."isRevoked" OR t."revokedAt" > moment)
        AND ${historicalToken(at)}
    ) THEN moment END AS moment FROM losses l JOIN "AgentSeat" s ON s.id = l.seat
    JOIN "AgentRunner" r ON r.id = ${runnerId} AND r."workspaceId" = s."workspaceId"
    LEFT JOIN "AgentSeatRoom" f ON f."seatId" = s.id AND f."runnerId" = r.id
    CROSS JOIN LATERAL (SELECT GREATEST(l.loss, f.at, r."updatedAt") AS moment) v`;
  return losses.map(({ id, seat, loss, moment }) => {
    const peer = before.get(seat)?.find(row => row.id === runnerId);
    return { id, seat, loss, covered: !!moment && !!peer && runnerRoom(peer, moment).kind === 'room' };
  });
}

async function refreshRoom(tx: Prisma.TransactionClient, workspaceId: string, seats: RoomSeat[],
  at: Date, before: Awaited<ReturnType<typeof runnerRooms>> | undefined,
  event: { runnerId: string; allowed: Set<string>; report: () => Promise<Set<string>> } | { runnerId: string; history: Awaited<ReturnType<typeof roomHistory>>; changes?: RoomChanges; ahead?: Set<string> }) {
  const reporting = 'report' in event;
  if (!before || !seats.length) {
    if (reporting) await event.report();
    return before;
  }
  const changes = reporting ? undefined : event.changes;
  const sources = [...before.values()].flat();
  const quiet = new Set(sources
    .filter(row => row.kind === 'company' && row.state === null && row.room === null).map(row => row.id));
  const ids = changes ? new Set(sources.map(row => row.id)) : quiet;
  const statuses = new Map(ids.size ? (await tx.agentRunner.findMany({
    where: { workspaceId, id: { in: [...ids] } }, select: { id: true, trialSeatId: true, updatedAt: true },
  })).map(row => [row.id, row] as const) : []);
  const silentTrials = new Set([...quiet].filter(id => statuses.get(id)?.trialSeatId));
  if (!reporting && silentTrials.has(event.runnerId)) return;
  const history = reporting ? await roomHistory(tx, workspaceId, seats, at) : event.history;
  const snapshots = [];
  const priorChecks: LossChecks = new Map();
  const seatIds = seats.map(seat => seat.id);
  const settled = !reporting ? await runnerRooms(tx, seatIds, at) : undefined;
  for (const seat of seats) {
    const change = changes?.get(seat.id);
    const pending = Array.isArray(change) ? change : undefined;
    const { latest, coveredAt, repeated, pendingOnly } = history.get(seat.userId)!;
    // Removing a runner with only undelivered tokens must not turn an old pause into a new report.
    const unproven = !reporting && !changes && pendingOnly;
    const confirmed = (row: typeof sources[number]) => !latest?.unconfirmed.includes(row.id)
      || (row.roomAt && row.roomAt > latest.createdAt) || !contributes(runnerRoom(row, at));
    const prior = ((pending || unproven) && settled ? settled : before).get(seat.id)!.filter(row => !silentTrials.has(row.id) && confirmed(row));
    const concurrentPause = (pending || (unproven && repeated)) && !statuses.get(event.runnerId)?.trialSeatId
      && prior.some(row => (row.usable || !row.tokens) && saysNoRoom(row, row.state, at) && (repeated || !pending?.some(old =>
        old.id === row.id && +old.updatedAt === +statuses.get(row.id)!.updatedAt && old.roomAt?.getTime() === row.roomAt?.getTime())));
    const previous = bestRoom(prior, at);
    const available = !previous.saysNoRoom && contributes(previous.room);
    // A committed report proves this runner contributed even if the issuer's clock was ahead.
    const withdrawn = change instanceof Set ? change : reporting ? undefined : event.ahead;
    if (!available && (!reporting || previous.saysNoRoom || latest || seat.roomAt)) {
      priorChecks.set(seat.id, { latest, withdrawn });
    }
    snapshots.push({ seat, prior, previous, available, latest, change, concurrentPause, pending: pending || unproven, confirmed, coveredAt, withdrawn });
  }
  const past = await roomLosses(tx, priorChecks, at);
  const reported = reporting ? await event.report() : undefined;
  const checkedAt = reporting ? new Date() : at;
  const rows = settled ?? await runnerRooms(tx, seatIds, checkedAt, reported);
  const transitions = [];
  const interveningChecks: LossChecks = new Map();
  for (const snapshot of snapshots) {
    const { seat, prior, available, latest, change } = snapshot;
    const current = rows.get(seat.id)!.filter(row => (row.state !== null || row.room !== null || !silentTrials.has(row.id))
      && ((reporting && row.id === event.runnerId) || snapshot.confirmed(row)));
    const connected = !reporting && current.find(row => row.id === event.runnerId && row.usable);
    if (connected && change !== 'recovered') {
      // A later pending reply may have taken its snapshot after this pause.
      if (snapshot.concurrentPause) await tx.$executeRaw`
        UPDATE "AppAuditLog" SET details = jsonb_set(details, '{pending,repeated}', 'true')
        WHERE "workspaceId" = ${workspaceId} AND action = 'agent_token.created' AND details ? 'pending'
          AND details->>'runnerId' = ${event.runnerId} AND details->>'serviceUserId' = ${seat.userId}`;
      continue;
    }
    const next = bestRoom(current, checkedAt);
    if (connected && !next.saysNoRoom && !contributes(runnerRoom(connected, checkedAt))) continue;
    const lostCapacity = available && !contributes(next.room);
    if (lostCapacity || snapshot.previous.room.kind === 'unknown') {
      const gone = prior.filter(row => row.usable && contributes(runnerRoom(row, at), row.roomAt)
        && !current.some(source => source.id === row.id && source.usable));
      if (gone.length) interveningChecks.set(seat.id, { latest, observed: gone, withdrawn: snapshot.withdrawn });
    }
    const known = reporting && snapshot.previous.room.kind === 'unknown'
      && prior.some(row => (row.usable || !row.tokens) && saysNoRoom(row, row.state, at))
      && bestRoom(prior.filter(row => row.state !== null || row.room !== null), at);
    const previous = known && known.saysNoRoom ? known : snapshot.previous;
    transitions.push({ ...snapshot, previous, current, connected, next, lostCapacity });
  }
  const intervening = await roomLosses(tx, interveningChecks, new Date());
  const spells = [];
  for (const { seat, prior, previous, latest, current, connected, next, lostCapacity, concurrentPause, pending, coveredAt } of transitions) {
    const departing = !reporting && !connected;
    const holder = departing ? prior.find(row => row.id === event.runnerId && row.usable) : undefined;
    const waiting = latest?.action === 'agent_seat.no_room';
    const { figure: best, room: availability } = next;
    const silent = availability.kind === 'unknown' && !availability.live;
    const fromUnknown = reporting && previous.room.kind === 'unknown' && next.saysNoRoom;
    const staleDeparture = !previous.saysNoRoom && holder && holder.roomAt && runnerRoom(holder, at).kind === 'unknown';
    const candidate = intervening.get(seat.id) ?? (fromUnknown || staleDeparture ? undefined : past.get(seat.id));
    const masked = coveredAt && coveredAt.getTime() === candidate?.getTime();
    const loss = masked ? undefined : candidate;
    const newLoss = lostCapacity || staleDeparture || (!!loss && (!latest || loss > latest.createdAt));
    const after = next.saysNoRoom || (silent && (lostCapacity || staleDeparture || !!loss || (waiting && previous.saysNoRoom))
      && !current.some(row => row.usable && row.roomAt && runnerRoom(row, checkedAt).kind === 'unknown')
      && bestRoom(current.filter(row => runnerRoom(row, checkedAt).kind === 'no_room'), checkedAt).saysNoRoom);
    const figure = departing && !best && after
      ? current.find(row => row.usable && row.room === 0 && (row.state === 'paused' || row.state === 'disk_full')) : best;
    const matches = (reading: typeof figure, stored?: Pick<typeof seat, 'room' | 'roomAt' | 'roomProgram'>) =>
      (reading?.room ?? null) === (stored?.room ?? null) && (reading?.roomProgram ?? null) === (stored?.roomProgram ?? null)
        && reading?.roomAt?.getTime() === stored?.roomAt?.getTime();
    const unchanged = matches(figure, seat);
    if (departing && !newLoss && !concurrentPause && !masked && previous.saysNoRoom === after) {
      if (pending && !best && !previous.figure) continue;
      if (unchanged && (!after || changes || pending)) continue;
      if (holder?.room === null && holder.state === null && matches(best, previous.figure) && (!after || waiting)) continue;
    }
    if (!unchanged && (!reporting || event.allowed.has(seat.id))) {
      const room = figure?.room ?? null, roomAt = figure?.roomAt ?? null, roomProgram = figure?.roomProgram ?? null;
      await tx.agentSeat.update({ where: { id: seat.id }, data: { room, roomProgram, roomAt } });
    }
    if (departing && silent && !after) continue;
    if (changes && !newLoss && (departing || after) && after === waiting) continue;
    spells.push({ id: seat.id, userId: seat.userId, before: !newLoss && (!reporting || previous.saysNoRoom || !!loss),
      after, at: after && loss && (!latest || loss > latest.createdAt) ? loss : at });
  }
  for (const group of Map.groupBy(spells, spell => spell.at.getTime()).values()) {
    await markNoRoom(tx, workspaceId, group, group[0].at);
  }
  return rows;
}

const seatIdentity = { id: true, userId: true, ownerId: true, projectId: true, role: true, customRoleId: true } as const;
type SeatIdentity = Prisma.AgentSeatGetPayload<{ select: typeof seatIdentity }>;
const roomFields = { ...seatIdentity, room: true, roomAt: true, roomProgram: true } as const;

const retirements = (tx: DB, workspaceId: string, ids: string[]) =>
  tx.$queryRaw<{ id: string; seatId: string }[]>`SELECT id, details->>'seatId' AS "seatId" FROM "AppAuditLog"
    WHERE "workspaceId" = ${workspaceId} AND action = 'agent_seat.retired' AND details->>'seatId' = ANY(${ids})`;

async function matchingSeats(db: DB, workspaceId: string, selected: SeatIdentity[], prior: Set<string> | undefined, where: Prisma.AgentSeatWhereInput) {
  const original = new Map(selected.map(seat => [seat.id, seat]));
  if (prior && original.size) {
    for (const row of await retirements(db, workspaceId, [...original.keys()])) {
      if (!prior.has(row.id)) original.delete(row.seatId);
    }
  }
  if (!original.size) return [];
  const current = await db.agentSeat.findMany({ where: { workspaceId, retiredAt: null, byRunner: true, ...where, id: { in: [...original.keys()] } }, select: roomFields });
  return current.filter(row => {
    const seat = original.get(row.id)!;
    return seat.ownerId === row.ownerId && seat.userId === row.userId && seat.projectId === row.projectId
      && seat.role === row.role && seat.customRoleId === row.customRoleId;
  });
}

/** Capture the spell before removal or revocation. A paused runner can have no
 * cached figure even while the seat has an open spell. */
async function prepareSharedRefresh(tx: Prisma.TransactionClient, workspaceId: string, runnerId: string, selected?: SeatIdentity[], prior?: Set<string>, handoff?: string | null) {
  // Take the history for the linked seats in the same snapshot as their identity.
  const linked = selected ? [] : await tx.$queryRaw<(SeatIdentity & { company: boolean; retired: string[] })[]>`
    SELECT s.id, s."userId", s."ownerId", s."projectId", s.role, s."customRoleId", r.kind = 'company' AS company,
      ARRAY(SELECT e.id FROM "AppAuditLog" e WHERE e."workspaceId" = s."workspaceId"
        AND e.action = 'agent_seat.retired' AND e.details->>'seatId' = s.id) AS retired
    FROM "AgentSeat" s JOIN "AgentRunner" r ON r."workspaceId" = s."workspaceId"
    LEFT JOIN "AgentSeatRoom" f ON f."seatId" = s.id AND f."runnerId" = r.id
    WHERE r.id = ${runnerId} AND s."workspaceId" = ${workspaceId} AND s."byRunner" AND s."retiredAt" IS NULL
      AND s."ownerId" IS NOT NULL AND (r.kind = 'company' OR r."ownerId" = s."ownerId")
      AND (r."trialSeatId" IS NULL OR (r."trialSeatId" = s.id AND (r.state IS NOT NULL OR f.room IS NOT NULL)))
      AND ((s.room = f.room AND s."roomAt" = f.at AND s."roomProgram" IS NOT DISTINCT FROM f.program)
        OR EXISTS (
          SELECT 1 FROM "AppToken" t
          WHERE t."runnerId" = r.id AND t."workspaceId" = s."workspaceId" AND t."userId" = s."userId"
            AND (NOT t."isRevoked" OR ((s.room IS NULL OR f.room > 0 OR r.state = 'working') AND t."revokedAt" < t."tokenExpiresAt" AND ${currentSeatToken}
              AND NOT EXISTS (SELECT 1 FROM "AgentSeatRoom" x WHERE x."seatId" = s.id AND x.at > t."revokedAt")
              AND (EXISTS (SELECT 1 FROM "AppToken" p
                WHERE p."workspaceId" = s."workspaceId" AND p."userId" = s."userId" AND p."runnerId" <> r.id
                  AND p."createdAt" <= t."revokedAt" AND p."tokenExpiresAt" > t."revokedAt"
                  AND (NOT p."isRevoked" OR p."revokedAt" > t."revokedAt") AND NOT ${unconfirmedToken(Prisma.sql`p.id`)})
                OR EXISTS (SELECT 1 FROM "AgentRunner" o
                  WHERE o."workspaceId" = s."workspaceId" AND o."ownerId" = s."ownerId" AND o.kind = 'person'
                    AND o.id <> r.id AND o."removedAt" IS NULL AND o."admittedAt" <= t."revokedAt"))))
        )) ORDER BY s.id FOR UPDATE OF s`;
  const ids = (selected ?? linked).map(row => row.id);
  if (!ids.length) return;
  if (selected) await lockSeats(tx, ids);
  if (!prior && (await retiredTrials(tx, [runnerId])).size) return;
  const observedAt = new Date();
  const sources = await runnerRooms(tx, ids, observedAt);
  const shared = selected ? ids : linked.filter(({ id, company }) => {
    const rows = sources.get(id)!;
    return company || (rows.some(row => row.id === runnerId) && rows.some(row => row.kind === 'company'));
  }).map(row => row.id);
  const known = selected ? prior : new Set(linked.flatMap(row => row.retired));
  const seats = await matchingSeats(tx, workspaceId, selected ?? linked, known, {
    OR: [{ id: { in: shared } }, { rooms: { some: { runnerId } }, AND: { rooms: { some: { runner: { kind: 'company' } } } } }],
  });
  if (!seats.length) return;
  const history = await roomHistory(tx, workspaceId, seats, observedAt, runnerId, handoff);
  return (at: Date, changes?: RoomChanges, revoked: { id: string; createdAt: Date }[] = []) => {
    // History already excludes unconfirmed tokens. Only correct IDs from this revocation.
    const ahead = new Set(revoked.filter(row => row.createdAt > at).map(row => row.id));
    return refreshRoom(tx, workspaceId, seats, at, sources, { runnerId, history, changes, ahead });
  };
}

/** End a runner inside a transaction: its credential is refused from now on and the tokens it fetched are revoked. */
async function end(tx: Prisma.TransactionClient, workspaceId: string, actorId: string | null, runner: { id: string; name: string; kind: string }, reason: 'removed' | 'replaced' | 'goodbye') {
  // The row first: a fetch that is making a token holds it, so this waits for that token and revokes it too.
  await tx.$queryRaw`SELECT "id" FROM "AgentRunner" WHERE "id" = ${runner.id} FOR UPDATE`;
  const refresh = await prepareSharedRefresh(tx, workspaceId, runner.id);
  const now = new Date();
  if (!await tx.$executeRaw`UPDATE "AgentRunner" SET "removedAt" = ${now} WHERE id = ${runner.id} AND "removedAt" IS NULL`) return 0;
  const revoked = await tx.appToken.updateManyAndReturn({ where: { runnerId: runner.id, isRevoked: false }, data: { isRevoked: true, revokedAt: now }, select: { id: true, createdAt: true } });
  await refresh?.(now, undefined, revoked);
  await tx.appAuditLog.create({ data: { workspaceId, actorId, action: 'agent_runner.removed',
    details: { runnerId: runner.id, name: runner.name, kind: runner.kind, reason, revokedTokens: revoked.map(token => token.id) } } });
  return revoked.length;
}

/**
 * A person admits the runner that shows `code`. A member admits a runner for themselves; an Owner admits one for someone
 * below their own level, the primary owner for anyone. A person has one runner per workspace: admitting another ends the one before, the way
 * a rebuilt machine replaces a lost one. Company runners coexist and belong to the workspace.
 */
export async function admitRunner(input: { workspaceId: string; actorId: string; code: string; kind?: 'person' | 'company'; ownerId?: string | null;
  trial?: { seatId: string } }) {
  const { workspaceId, actorId, kind = 'person' } = input;
  const trialSeatId = input.trial?.seatId;
  if (input.trial !== undefined && (kind !== 'company' || typeof trialSeatId !== 'string' ||
    !/^\S{1,128}$/.test(trialSeatId) || /[\u0000\uD800-\uDFFF]/u.test(trialSeatId))) {
    throw new HandoffError('invalid_request', 'A company trial needs one selected seat', 400);
  }
  const ownerId = kind === 'company' ? null : input.ownerId ?? actorId;
  // Read before the transaction, which must not wait for a second connection, and only for someone else's runner.
  const access = ownerId === null || ownerId === actorId ? 'self' : await readRunnerAccess(actorId, workspaceId, ownerId);
  return prisma.$transaction(async tx => {
    const workspace = await tx.workspace.findFirst({ where: inWorkspace(workspaceId, actorId), select: { id: true } });
    if (!workspace) throw new HandoffError('not_found', 'Workspace not found', 404);
    if (ownerId === null) {
      const requireManager = async () => {
        if (!may(await getWorkspaceAuthority(actorId, workspaceId, tx), 'companyRunners.manage')) {
          throw new HandoffError('admin_only', 'Only workspace Admins and Owners connect company runners', 403);
        }
      };
      await requireManager();
      if (trialSeatId) {
        if (!await lockTrialSeat(tx, workspaceId, trialSeatId, actorId)
          || !await tx.agentSeat.count({ where: eligibleSeats(workspaceId, null, trialSeatId) })) {
          throw new HandoffError('trial_seat_unavailable', 'Choose an available seat in this workspace', 422);
        }
        await requireManager();
      }
    } else if (access !== 'self') {
      if (access === 'denied') throw new HandoffError('owner_only', "Only a workspace Owner connects a runner for someone below their own level", 403);
      // A person: an agent's service account has no email and no logins a runner could run under.
      if (access === 'inactive' || !await tx.user.findFirst({ where: { id: ownerId, email: { not: null }, OR: [{ ownedWorkspaces: { some: { id: workspaceId } } },
        { workspaceMemberships: { some: { workspaceId, status: true } } }] }, select: { id: true } })) {
        throw new HandoffError('owner_not_found', "The runner's person is not an active member of this workspace");
      }
    }
    if (ownerId !== null) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-runner:${workspaceId}:${ownerId}`}))`;
    const now = new Date();
    // The code is used up by the update that finds it, so two people cannot admit the same runner.
    const [runner] = await tx.agentRunner.updateManyAndReturn({ where: { pairingCode: stored(input.code), workspaceId: null, pairingExpiresAt: { gt: now } },
      data: { workspaceId, kind, ownerId, trialSeatId, admittedById: actorId, admittedAt: now, pairingCode: null, pairingExpiresAt: null }, select: { id: true, name: true } });
    if (!runner) throw new HandoffError('code_not_found', 'No runner is waiting with this code. A code works once and for 15 minutes: start the pairing on the runner again', 404);
    const before = ownerId === null ? [] : await tx.agentRunner.findMany({ where: { workspaceId, kind: 'person', ownerId, removedAt: null, id: { not: runner.id } }, select: { id: true, name: true, kind: true } });
    for (const old of before) await end(tx, workspaceId, actorId, old, 'replaced');
    // Transaction start times can predate a wait for the seat lock. Record which retirements were already visible.
    const priorRetirements = trialSeatId ? await retirements(tx, workspaceId, [trialSeatId]) : [];
    await tx.appAuditLog.create({ data: { workspaceId, actorId, action: 'agent_runner.admitted',
      details: { runnerId: runner.id, name: runner.name, kind, ownerId, ...(trialSeatId && { trialSeatId,
        priorRetirements: priorRetirements.map(row => row.id) }), replaced: before.map(old => old.id) } } });
    return { runner: { ...runner, kind, ownerId, ...(trialSeatId && { trial: { seatId: trialSeatId, usedAt: null } }) }, replaced: before.map(old => old.name) };
  });
}

type RunnerAction = { workspaceId: string; actorId: string; runnerId: string };

/** Decide delegated personal access outside the transaction, then match the same runner and owner inside. */
async function managedRunner({ workspaceId, actorId, runnerId }: RunnerAction) {
  const where = { id: runnerId, workspaceId, removedAt: null };
  const runner = await prisma.agentRunner.findFirst({ where, select: { kind: true, ownerId: true } });
  const absent = () => new HandoffError('not_found', 'Runner not found', 404);
  if (!runner) throw absent();
  const { kind, ownerId } = runner;
  if (kind !== 'company' && (!ownerId || (ownerId !== actorId && await readRunnerAccess(actorId, workspaceId, ownerId) === 'denied'))) {
    throw absent();
  }
  return async (tx: Prisma.TransactionClient) => {
    if (kind === 'company' && !may(await getWorkspaceAuthority(actorId, workspaceId, tx), 'companyRunners.manage')) throw absent();
    const found = await tx.agentRunner.findFirst({ where: { ...where, kind, ownerId }, select: { id: true, name: true, kind: true } });
    if (!found) throw absent();
    return found;
  };
}

export async function removeRunner(input: RunnerAction) {
  const find = await managedRunner(input);
  return prisma.$transaction(async tx => ({
    revokedTokens: await end(tx, input.workspaceId, input.actorId, await find(tx), 'removed'),
  }));
}

/** Revoke only this runner's tokens. Renewal never resets a trial or changes its selected seat. */
export async function renewRunnerTokens(input: RunnerAction) {
  const find = await managedRunner(input);
  return prisma.$transaction(async tx => {
    const found = await find(tx);
    // The row first, as removing does: a fetch that is making a token holds it, so this waits for that token and revokes it too.
    await tx.$queryRaw`SELECT "id" FROM "AgentRunner" WHERE "id" = ${found.id} FOR UPDATE`;
    if (!await tx.agentRunner.count({ where: { id: found.id, removedAt: null } })) throw new HandoffError('not_found', 'Runner not found', 404);
    const refresh = await prepareSharedRefresh(tx, input.workspaceId, found.id);
    const now = new Date();
    const revoked = await tx.appToken.updateManyAndReturn({ where: { runnerId: found.id, isRevoked: false }, data: { isRevoked: true, revokedAt: now }, select: { id: true, createdAt: true } });
    await refresh?.(now, undefined, revoked);
    await tx.appAuditLog.create({ data: { workspaceId: input.workspaceId, actorId: input.actorId, action: 'agent_runner.renewed',
      details: { runnerId: found.id, name: found.name, kind: found.kind, revokedTokens: revoked.map(token => token.id) } } });
    return { revokedTokens: revoked.length };
  });
}

/**
 * A runner says it is going, with its credential, as its last act before its machine is deleted (decided by Cem on
 * 16 Nov 2026 on CLB-517): the tokens it fetched are revoked at once instead of at their expiry, and the credential
 * is refused from now on, so a terminal on that machine keeps nothing. A machine that is lost says nothing, which is
 * what expiry covers. Other runners keep their tokens for shared seats. A machine returning after goodbye pairs again.
 */
export async function runnerGoodbye(credential: string) {
  const runner = await prisma.agentRunner.findUnique({ where: { credentialHash: hash(credential) }, select: { id: true, name: true, kind: true, workspaceId: true, ownerId: true, removedAt: true } });
  if (!runner || runner.removedAt) throw new HandoffError('runner_refused', 'This runner credential is not accepted', 401);
  const { workspaceId, ownerId } = runner;
  // Never admitted: there is no token and no workspace to record this in, so the waiting pairing is simply dropped.
  if (!workspaceId) {
    await prisma.agentRunner.deleteMany({ where: { id: runner.id, workspaceId: null } });
    return { revokedTokens: 0 };
  }
  // A company runner disconnects itself without a human actor.
  return prisma.$transaction(async tx => ({ revokedTokens: await end(tx, workspaceId, ownerId, runner, 'goodbye') }));
}

function eligibleSeats(workspaceId: string, ownerId: string | null, trialSeatId?: string | null): Prisma.AgentSeatWhereInput {
  return { workspaceId, byRunner: true, retiredAt: null,
    // Keep the binding even where callers also constrain IDs from a capacity report.
    ...(trialSeatId != null && { AND: [{ id: trialSeatId }] }),
    OR: [{ projectId: null }, { project: { OR: [{ isArchived: null }, { isArchived: false }] } }],
    ...(ownerId !== null && { ownerId }),
    owner: { OR: [
      { ownedWorkspaces: { some: { id: workspaceId } } },
      { workspaceMemberships: { some: { workspaceId, status: true } } },
    ] },
  };
}

async function lockTrialSeat(tx: Prisma.TransactionClient, workspaceId: string, id: string, actorId?: string) {
  const [seat] = await tx.$queryRaw<{ ownerId: string | null; projectId: string | null }[]>`
    SELECT "ownerId", "projectId" FROM "AgentSeat" WHERE id = ${id} AND "workspaceId" = ${workspaceId}
    ${actorId === undefined ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  if (!seat?.ownerId) return false;
  if (seat.projectId) await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${seat.projectId} FOR SHARE`;
  const [workspace] = await tx.$queryRaw<{ ownerId: string }[]>`SELECT "ownerId" FROM "Workspace" WHERE id = ${workspaceId} FOR SHARE`;
  const members = await tx.$queryRaw<{ userId: string }[]>`SELECT "userId" FROM "WorkspaceMember" WHERE "workspaceId" = ${workspaceId}
    AND "userId" IN (${actorId ?? null}, ${seat.ownerId}) ORDER BY "userId" FOR SHARE`;
  return workspace?.ownerId === seat.ownerId || members.some(member => member.userId === seat.ownerId);
}

/**
 * The runners a person may see: company runners, their own, and those of the people they may act on (`runnerPeopleBelow`). `owner` says
 * the viewer holds `runners.manage`. Null when the workspace is not the person's.
 */
export async function listRunners(workspaceId: string, viewerId: string) {
  const workspace = await prisma.workspace.findFirst({ where: inWorkspace(workspaceId, viewerId), select: { id: true } });
  if (!workspace) return null;
  const viewer = await getWorkspaceAuthority(viewerId, workspaceId);
  const owner = may(viewer, 'runners.manage');
  const rows = await prisma.agentRunner.findMany({ where: { workspaceId, removedAt: null, ...(!owner && { OR: [{ ownerId: viewerId }, { kind: 'company' }] }) },
    orderBy: { admittedAt: 'desc' }, select: { id: true, name: true, ownerId: true, kind: true, state: true, admittedAt: true, lastSeenAt: true, trialSeatId: true, trialUsedAt: true,
      owner: { select: { name: true } } } });
  const listed = rows.filter(row => row.kind === 'person' && row.ownerId);
  // The viewer's own level is read again with theirs, in one snapshot; `owner` above only widened what was listed.
  const others = owner ? await runnerPeopleBelow(viewerId, workspaceId, listed.map(runner => runner.ownerId!), 'existing') : new Set<string>();
  const runners = listed.filter(runner => runner.ownerId === viewerId || others.has(runner.ownerId!));
  const seats = await prisma.agentSeat.groupBy({ by: ['ownerId'], where: { workspaceId, byRunner: true, retiredAt: null, ownerId: { in: runners.map(runner => runner.ownerId!) } }, _count: true });
  const seatCounts = new Map(seats.map(row => [row.ownerId, row._count]));
  const company = rows.filter(row => row.kind === 'company');
  const manager = may(viewer, 'companyRunners.manage');
  const eligible = eligibleSeats(workspaceId, null);
  const choices = manager ? await prisma.agentSeat.findMany({ where: eligible, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true, role: true, customRole: { select: { name: true } }, project: { select: { id: true, name: true } } } }) : [];
  const mayManageCompany = manager && may(await getWorkspaceAuthority(viewerId, workspaceId), 'companyRunners.manage');
  const count = manager ? choices.length : company.length ? await prisma.agentSeat.count({ where: eligible }) : 0;
  const bound = company.flatMap(row => row.trialSeatId ? [row.trialSeatId] : []);
  const current = manager ? choices : bound.length ? await prisma.agentSeat.findMany({ where: { ...eligible, id: { in: bound } }, select: { id: true } }) : [];
  const selectable = new Set(current.map(seat => seat.id));
  const retired = await retiredTrials(prisma, company.filter(row => row.trialSeatId).map(row => row.id));
  return { owner, mayManageCompany,
    ...(mayManageCompany && { trialSeats: choices.map(({ customRole, ...seat }) => ({ ...seat, customRole: customRole?.name ?? null })) }),
    company: company.filter(row => !retired.has(row.id)).map(({ id, name, admittedAt, lastSeenAt, state, trialSeatId, trialUsedAt }) => ({
      id, name, admittedAt, lastSeenAt, state, seats: trialSeatId ? Number(!trialUsedAt && selectable.has(trialSeatId)) : count,
      ...(trialSeatId && { trial: { ...(mayManageCompany && { seatId: trialSeatId }), usedAt: trialUsedAt } }),
    })),
    runners: runners.map(({ id, name, admittedAt, lastSeenAt, ownerId, owner: person }) => ({ id, name, admittedAt, lastSeenAt, ownerId,
      ownerName: person?.name ?? null, seats: seatCounts.get(ownerId) ?? 0 })) };
}

/**
 * For one seat on one runner, one usable token means `held`, two mean `renewing` and none means `expired`.
 * A runner can still show `renewing` after first use if retiring the old token needs a retry.
 */
export type SeatTokenState = { runner: string | null; fetchedAt: Date | null; expiresAt: Date | null; state: 'held' | 'renewing' | 'expired' };

type RunnerToken = { id: string; runnerId: string; userId: string; createdAt: Date; tokenExpiresAt: Date | null; unavailable: boolean };
const runnerTokenFields = Prisma.sql`t.id, t."runnerId", t."userId", t."createdAt", t."tokenExpiresAt",
  t."isRevoked" OR EXISTS (
    SELECT 1 FROM "AgentRunner" r WHERE r.id = t."runnerId" AND r."trialSeatId" IS NULL AND ${replacedAtExpiry}
  ) AS unavailable`;
const usableAt = (token: { tokenExpiresAt: Date | null; unavailable?: boolean; active?: boolean }, now: Date) =>
  token.active !== false && !token.unavailable && token.tokenExpiresAt !== null && token.tokenExpiresAt > now;

/**
 * Report the runner with the newest usable token for each seat account. Its renewal may still be in transit.
 * Omit accounts with no unrevoked runner tokens.
 */
export async function fetchedBy(db: DB, userIds: string[]): Promise<Map<string, SeatTokenState>> {
  const now = new Date();
  const tokens = userIds.length ? await db.$queryRaw<RunnerToken[]>`
    SELECT ${runnerTokenFields} FROM "AppToken" t WHERE t."userId" = ANY(${userIds})
      AND t."runnerId" IS NOT NULL AND NOT t."isRevoked" ORDER BY t."createdAt" DESC` : [];
  const runners = tokens.length ? await db.agentRunner.findMany({ where: { id: { in: tokens.map(token => token.runnerId) } }, select: { id: true, name: true } }) : [];
  const states = new Map<string, SeatTokenState>();
  for (const userId of new Set(tokens.map(token => token.userId))) {
    const mine = tokens.filter(token => token.userId === userId);
    const usable = mine.filter(token => usableAt(token, now));
    const current = usable[0] ?? mine[0];
    states.set(userId, {
      runner: usable.length ? runners.find(runner => runner.id === current.runnerId)?.name ?? null : null,
      fetchedAt: usable.length ? current.createdAt : null, expiresAt: current.tokenExpiresAt,
      state: !usable.length ? 'expired' : usable.some(token => token !== current && token.runnerId === current.runnerId) ? 'renewing' : 'held',
    });
  }
  return states;
}

/** All non-revoked token holders for each seat, with each runner's own reading. */
export async function seatRunners(db: DB, seatIds: string[]) {
  const now = new Date();
  return seatRunnerHolders(await runnerRooms(db, seatIds, now), now);
}

/** Use the same readings for a seat's capacity and its list of token holders. */
export function seatRunnerHolders(sources: Awaited<ReturnType<typeof runnerRooms>>, now: Date) {
  return new Map(Array.from(sources, ([seatId, rows]) => [seatId, rows.filter(row => row.tokens).map(row => ({
    runnerId: row.id, name: row.name, kind: row.kind,
    tokenState: !row.usable ? 'expired' as const : row.usable > 1 ? 'renewing' as const : 'held' as const,
    room: runnerRoom(row, now),
  }))]));
}

/** A project's seats that a runner runs, each with how it stands with its runner and when the seat last asked for work. */
export async function runnerSeats(db: DB, projectId: string) {
  const seats = await db.agentSeat.findMany({ where: { projectId, byRunner: true, retiredAt: null }, orderBy: [{ role: 'asc' }, { name: 'asc' }],
    select: { id: true, userId: true, name: true, role: true, lastSeenAt: true, owner: { select: { name: true } }, customRole: { select: { name: true } } } });
  const fetched = await fetchedBy(db, seats.map(seat => seat.userId));
  return seats.map(({ userId, owner, customRole, ...seat }) => ({ ...seat, customRole: customRole?.name ?? null, owner: owner?.name ?? null, runner: fetched.get(userId)?.runner ?? null,
    fetchedAt: fetched.get(userId)?.fetchedAt ?? null, expiresAt: fetched.get(userId)?.expiresAt ?? null, state: fetched.get(userId)?.state ?? null }));
}

/**
 * Rule 4 for a project that is archived: its seats keep no token a runner fetched, and a runner's next ask no longer
 * lists them (an archived project's seats are not fetched). Tokens made by hand are left alone. Returns how many were
 * revoked. Unarchiving changes nothing: the runner fetches again. Call it in the transaction that archives the
 * project, which holds the project's row: a token being made for one of its seats is waited for and revoked here too,
 * and a failure leaves the project unarchived with its tokens as they were.
 */
export async function revokeProjectRunnerTokens(tx: Prisma.TransactionClient, workspaceId: string, actorId: string, projectId: string) {
  const seats = await tx.agentSeat.findMany({ where: { projectId, workspaceId, byRunner: true }, select: { userId: true } });
  if (!seats.length) return 0;
  const revoked = await tx.appToken.updateManyAndReturn({ where: { userId: { in: seats.map(seat => seat.userId) }, runnerId: { not: null }, isRevoked: false },
    data: { isRevoked: true, revokedAt: new Date() }, select: { id: true } });
  if (revoked.length) await tx.appAuditLog.create({ data: { workspaceId, actorId, action: 'agent_runner.project_archived',
    details: { projectId, revokedTokens: revoked.map(token => token.id) } } });
  return revoked.length;
}

/** Delivery retries must not replay the report. See docs/design/company-runner/README.md. */
export async function fetchSeats(credential: string, have: string[],
  report: { state?: typeof RUNNER_STATES[number]; rooms?: { seat: string; room: number; program: string }[]; ended?: { run: string; program: string }[] } = {}) {
  const refused = () => new HandoffError('runner_refused', 'This runner credential is not accepted', 401);
  const now = new Date();
  const runner = await prisma.agentRunner.findUnique({ where: { credentialHash: hash(credential) } });
  if (!runner || runner.removedAt) throw refused();
  const { workspaceId, ownerId } = runner;
  if (!workspaceId) {
    if (!runner.pairingExpiresAt || runner.pairingExpiresAt < now) throw refused();
    throw new HandoffError('runner_pending', 'No person has connected this runner yet', 403);
  }
  const company = runner.kind === 'company';
  if (company !== (ownerId === null)) throw refused();
  // A personal runner runs under a person's logins: when that person is no longer in the workspace it gets nothing.
  if (ownerId !== null && !await prisma.workspace.findFirst({ where: inWorkspace(workspaceId, ownerId), select: { id: true } })) throw refused();
  const { trialSeatId } = runner;
  const capacityReport = !!(report.state || report.rooms?.length);
  const reportedContact = !!runner.lastSeenAt && !trialSeatId && capacityReport;
  const cutoff = new Date(now.getTime() - 60_000);
  // CLB-1555 records a proven loss before a silent or refused poll replaces the last contact.
  const heartbeat = (db: DB) => {
    const touchCompany = company && !trialSeatId && runner.lastSeenAt && Reflect.get(capacity, 'touchCompanyRunner');
    if (typeof touchCompany === 'function') return touchCompany(db, workspaceId, runner.id, now, cutoff);
    return db.$executeRaw`UPDATE "AgentRunner" SET "lastSeenAt" = ${now} WHERE id = ${runner.id}
      AND "removedAt" IS NULL AND ("lastSeenAt" IS NULL OR "lastSeenAt" < ${cutoff})`;
  };
  if (!reportedContact && (!runner.lastSeenAt || runner.lastSeenAt < cutoff)) await heartbeat(prisma);

  const deliver = !trialSeatId || (await trialDelivery(prisma, runner.id, trialSeatId)).deliver;
  const mine = eligibleSeats(workspaceId, ownerId, trialSeatId);
  const readSeats = (db: DB = prisma) => db.agentSeat.findMany({ where: mine, orderBy: { createdAt: 'asc' },
    select: { ...seatIdentity, name: true, project: { select: { id: true, name: true, issuePrefix: true } } } });
  // Read both from the same snapshot so retirement and reuse cannot slip between them.
  const selection = trialSeatId ? { seats: await readSeats(), prior: undefined } : await prisma.$transaction(async tx => {
    const seats = await readSeats(tx);
    const history = seats.length ? await retirements(tx, workspaceId, seats.map(seat => seat.id)) : [];
    return { seats, prior: new Set(history.map(row => row.id)) };
  }, { isolationLevel: 'RepeatableRead' });
  const priorRetirements = selection.prior;
  let seats = selection.seats;
  const notStored: string[] = [], runsNotStored: string[] = [];
  type Claim = RunnerToken & { revokedAt: Date | null; active: boolean };
  const claimFields = Prisma.sql`${runnerTokenFields}, t."revokedAt", EXISTS (
    SELECT 1 FROM "WorkspaceMember" m WHERE m."workspaceId" = t."workspaceId" AND m."userId" = t."userId" AND m.status
  ) AS active`;
  const readClaims = (db: DB, ids: string[] | null) => !ids || ids.length ? db.$queryRaw<Claim[]>`
    SELECT ${claimFields} FROM "AppToken" t WHERE t."runnerId" = ${runner.id} AND t."workspaceId" = ${workspaceId}
      AND t."userId" = ANY(${seats.map(seat => seat.userId)}) ${ids ? Prisma.sql`AND t.id = ANY(${ids})` : Prisma.empty}
      ORDER BY t."createdAt" DESC` : [];
  const issued = new Map<string, { seatId: string; auditId: string; peers: Peer[] }>();
  let handoff: string | null = null;
  let confirmation: ((tx: Prisma.TransactionClient) => Promise<boolean>) | undefined;
  const confirm = async (ids: string[], tx?: Prisma.TransactionClient) => {
    const audits = ids.flatMap(id => issued.has(id) ? [issued.get(id)!.auditId] : []);
    if (trialSeatId || !audits.length) return;
    const scope = Prisma.sql`id = ANY(${audits}) AND "workspaceId" = ${workspaceId} AND action = 'agent_token.created'`;
    const clear = (db: Prisma.TransactionClient) => db.$executeRaw`UPDATE "AppAuditLog" SET details = details - 'pending' WHERE ${scope} AND details ? 'pending'`;
    if (tx) return clear(tx);
    try {
      await prisma.$transaction(async tx => {
        const [row] = await tx.$queryRaw<{ pending: string | null }[]>`
          SELECT jsonb_object_agg(id, details->'pending')::text AS pending FROM (
            SELECT id, details FROM "AppAuditLog" WHERE ${scope} AND details ? 'pending' ORDER BY id FOR UPDATE
          ) locked`;
        handoff = row.pending;
        await clear(tx);
      });
    } catch (error) {
      // Wait out the write before deciding whether only its acknowledgement was lost.
      confirmation = async tx => {
        const rows = await tx.$queryRaw<{ confirmed: boolean }[]>`
          SELECT NOT (details ?| ARRAY['pending', 'withdrawn']) AS confirmed FROM "AppAuditLog" WHERE ${scope} FOR UPDATE`;
        if (rows.length !== audits.length || rows.some(row => row.confirmed !== rows[0].confirmed)) throw error;
        return rows[0].confirmed;
      };
      if (!await reconcile()) throw error;
      confirmation = undefined;
    }
  };
  let contributions = new Map<string, string>();
  let reportTransaction: string | undefined;
  let capacityAccepted = false;
  let confirmState: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
  let withdrawals = 0;
  const cleanup = async (ids = [...issued.keys()], claims = [...contributions.keys()], recovered?: string) => {
    const seatIds = new Set(claims.map(id => contributions.get(id)!));
    if (recovered && trialSeatId) {
      if (capacityAccepted) contributions.set(recovered, trialSeatId);
      seatIds.add(trialSeatId);
    }
    const related = [...contributions].flatMap(([id, seat]) => seatIds.has(seat) ? [id] : []);
    for (const id of ids) seatIds.add(issued.get(id)!.seatId);
    if (!seatIds.size) return false;
    if (!recovered || !confirmState) withdrawals++;
    const confirmed = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT 1 FROM "AgentRunner" WHERE id = ${runner.id} FOR UPDATE`;
      if (recovered && confirmState) return confirmState(tx);
      // A lost acknowledgement can follow either a committed report or a rolled back one.
      if (reportTransaction) {
        const [report] = await tx.$queryRaw<{ status: string }[]>`SELECT pg_xact_status(${reportTransaction}::xid8) AS status`;
        if (report.status === 'aborted') contributions.clear();
        else if (report.status !== 'committed') throw new HandoffError('handoff_unavailable', 'Report outcome unknown', 503);
        reportTransaction = undefined;
      }
      const audits = ids.filter(id => !contributions.has(id)).map(id => issued.get(id)!.auditId);
      const refresh = await prepareSharedRefresh(tx, workspaceId, runner.id, seats.filter(seat => seatIds.has(seat.id)), priorRetirements, handoff);
      if (confirmation && await confirmation(tx)) return true;
      const now = new Date();
      const deliveries = audits.length ? await tx.$queryRaw<{ id: string }[]>`
        WITH delivery AS (
          SELECT a.id, t."userId", COALESCE(a.details->'pending', ${handoff}::jsonb->a.id) AS pending, t."isRevoked" OR t."updatedAt" = t."createdAt" AS unused
          FROM "AppAuditLog" a JOIN "AppToken" t ON t.id = a.details->>'tokenId' AND t."runnerId" = ${runner.id}
          WHERE a.id = ANY(${audits}) AND a."workspaceId" = ${workspaceId} AND a.action = 'agent_token.created'
            AND NOT (a.details ? 'withdrawn') FOR UPDATE OF a
        ), withdrawn AS (
          UPDATE "AppAuditLog" a SET details = CASE WHEN a.id = d.id THEN (a.details - 'pending') || '{"withdrawn":true}'::jsonb
            ELSE jsonb_set(a.details, '{pending}', d.pending || (a.details->'pending')) END
          FROM delivery d WHERE a."workspaceId" = ${workspaceId} AND a.action = 'agent_token.created'
            AND d.unused AND (a.id = d.id OR (d.pending <> '{}'::jsonb
            AND a.details->>'runnerId' = ${runner.id} AND a.details->>'serviceUserId' = d."userId" AND a.details ? 'pending'))
        )
        SELECT id FROM delivery` : [];
      const count = ids.length && (await tx.appToken.updateMany({
        where: { id: { in: ids }, runnerId: runner.id, isRevoked: false }, data: { isRevoked: true, revokedAt: now },
      })).count;
      const changes: RoomChanges = new Map();
      const tokens = await readClaims(tx, recovered ? null : related);
      const returned = recovered && tokens.find(token => token.id === recovered && token.active && usableAt(token, now));
      const mintedAt = returned && issued.has(returned.id) ? returned.createdAt : undefined;
      let connectedSince: Date | undefined, continuous = false;
      for (const token of tokens) {
        const seatId = contributions.get(token.id);
        if (seatId && !usableAt(token, now)) {
          const lost = changes.get(seatId);
          if (lost instanceof Set) lost.add(token.id);
          else changes.set(seatId, new Set([token.id]));
        }
        if (!returned || !token.tokenExpiresAt || (mintedAt && token.createdAt >= mintedAt) || (token.unavailable && !token.revokedAt)) continue;
        const until = token.revokedAt && token.revokedAt < token.tokenExpiresAt ? token.revokedAt : token.tokenExpiresAt;
        if (connectedSince ? until < connectedSince : until <= (mintedAt ?? now)) continue;
        connectedSince = token.createdAt;
        if (claims.includes(token.id)) continuous = true;
      }
      if (refresh && returned && trialSeatId && !continuous) {
        changes.set(trialSeatId, 'recovered');
        await tx.agentRunner.updateMany({
          where: { id: runner.id, trialSeatId, trialUsedAt: null, removedAt: null,
            lastSeenAt: { lt: returned.createdAt }, updatedAt: { lt: returned.createdAt } },
          data: { updatedAt: returned.createdAt },
        });
      }
      if (!count && !deliveries.length && !changes.size) return;
      for (const tokenId of ids) {
        const { seatId, peers } = issued.get(tokenId)!;
        if (!changes.has(seatId)) changes.set(seatId, peers);
      }
      await refresh?.(now, changes);
    });
    withdrawals = 0;
    if (confirmed) return 'confirmed';
    for (const id of ids) issued.delete(id);
    for (const id of claims) if (id !== recovered) contributions.delete(id);
    return true;
  };
  const reconcile = async () => {
    const attempts = contributions.size ? 3 : 2;
    while (withdrawals < attempts && (issued.size || contributions.size)) {
      const result = await cleanup().catch(() => undefined);
      if (result !== undefined) return result === 'confirmed';
    }
    return false;
  };
  const selectedConnections = new Set<string>();
  const prepareSeats = async () => {
    const now = new Date();
    const held = !seats.length ? [] : trialSeatId ? await prisma.appToken.findMany({
      where: { runnerId: runner.id, workspaceId, userId: seats[0].userId, isRevoked: false, tokenExpiresAt: { gt: now },
        workspace: { members: { some: { userId: seats[0].userId, status: true } } } },
      orderBy: { createdAt: 'desc' }, select: { id: true, userId: true, tokenExpiresAt: true } }) : (await readClaims(prisma, have)).filter(token => token.active);
    const trialDeadline = trialSeatId ? held.at(-1)?.tokenExpiresAt : null;
    const renewFrom = new Date(now.getTime() + RUNNER_RENEW_DAYS * 86_400_000);
    type HeldToken = { id: string; tokenExpiresAt: Date | null };
    const answer = [];
    for (const selected of seats) {
      const { userId, ownerId: seatOwner, projectId, customRoleId, ...details } = selected;
      if (!seatOwner) continue;
      const seat = company ? { ...details, ownerId: seatOwner } : details;
      // Even stale ordinary claims affect retries.
      const claimed = held.filter(token => token.userId === userId && have.includes(token.id));
      let kept: HeldToken | undefined = claimed.find(token => usableAt(token, now)
        && (!trialDeadline || (token.tokenExpiresAt && token.tokenExpiresAt >= trialDeadline)));
      if (kept) selectedConnections.add(seat.id);
      const holding = (token?: HeldToken) => ({
        ...seat, tokenId: token?.id ?? null, expiresAt: token?.tokenExpiresAt ?? null,
      });
      if (kept?.tokenExpiresAt && kept.tokenExpiresAt > renewFrom) {
        answer.push(holding(kept));
        continue;
      }
      try {
        let peers: Peer[] = [];
        const minted = await createAgentToken({ workspaceId, actorId: ownerId ?? userId, name: seat.name, access: 'write', expiresInDays: RUNNER_TOKEN_DAYS, runnerId: runner.id,
          seat: async (tx, account) => {
            // Hold runner, membership, seat and project through issuance so removal or archive revokes this token too.
            if (!(await tx.$queryRaw<unknown[]>`SELECT 1 FROM "AgentRunner" WHERE "id" = ${runner.id} AND "removedAt" IS NULL FOR SHARE`).length) throw refused();
            await tx.$queryRaw`SELECT "id" FROM "WorkspaceMember" WHERE "userId" = ${seatOwner} AND "workspaceId" = ${workspaceId} FOR SHARE`;
            if (!await tx.workspace.findFirst({ where: inWorkspace(workspaceId, seatOwner), select: { id: true } })) {
              if (company) throw new HandoffError('owner_inactive', 'The seat owner left the workspace');
              throw refused();
            }
            await tx.$queryRaw`SELECT "id" FROM "AgentSeat" WHERE "id" = ${seat.id} FOR SHARE`;
            if (account.id !== userId || !(await matchingSeats(tx, workspaceId, [selected], priorRetirements, { name: seat.name })).length) {
              throw new HandoffError('seat_changed', 'The seat changed while its token was made');
            }
            if (projectId && !(await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Project" WHERE "id" = ${projectId} AND "isArchived" IS NOT TRUE FOR SHARE`).length) {
              throw new HandoffError('seat_changed', "The seat's project was archived while its token was made");
            }
            let live: (HeldToken & { createdAt: Date; unavailable?: boolean })[] = trialSeatId
              ? await tx.appToken.findMany({ where: { runnerId: runner.id, userId: account.id, isRevoked: false },
                orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true, tokenExpiresAt: true } })
              : await tx.$queryRaw<RunnerToken[]>`
                SELECT ${runnerTokenFields} FROM "AppToken" t
                WHERE t."runnerId" = ${runner.id} AND t."userId" = ${account.id} AND NOT t."isRevoked"
                ORDER BY t."createdAt" DESC, t.id FOR UPDATE OF t`;
            if (!trialSeatId) peers = await tx.$queryRaw<Peer[]>`
              SELECT r.id, r."updatedAt", f.at AS "roomAt" FROM "AgentRunner" r
              LEFT JOIN "AgentSeatRoom" f ON f."runnerId" = r.id AND f."seatId" = ${seat.id}
              WHERE r."workspaceId" = ${workspaceId} AND r."removedAt" IS NULL
                AND (r.kind = 'company' OR r."ownerId" = ${seatOwner})`;
            const claimedIds = claimed.map(token => token.id);
            if (trialSeatId && claimedIds.length && live.length > 1) {
              const current = await tx.$queryRaw<typeof live>`
                SELECT id, "createdAt", "tokenExpiresAt" FROM "AppToken"
                WHERE id = ANY(${claimedIds}) AND "runnerId" = ${runner.id} AND "userId" = ${account.id}
                  AND NOT "isRevoked" ORDER BY "createdAt" DESC, id FOR UPDATE`;
              live = live.flatMap(row => claimedIds.includes(row.id) ? current.filter(token => token.id === row.id) : [row]);
            }
            const checkedAt = new Date();
            const usable = live.filter(row => usableAt(row, checkedAt));
            const deadline = trialSeatId ? usable.at(-1)?.tokenExpiresAt : null;
            kept = usable.find(row => claimedIds.includes(row.id) && (!deadline || (row.tokenExpiresAt && row.tokenExpiresAt >= deadline)));
            if (kept) selectedConnections.add(seat.id);
            let original = kept ?? (trialSeatId || claimedIds.length ? usable.at(-1) : usable[0]);
            if (trialSeatId && usable.length && usable[0].createdAt >= checkedAt) {
              throw new HandoffError('shorter_renewal', 'The renewal must follow the previous token', 409);
            }
            const [later, earlier] = usable;
            const newerExpiresFirst = usable.length === 2 && later.tokenExpiresAt && earlier.tokenExpiresAt && later.tokenExpiresAt < earlier.tokenExpiresAt;
            if (usable.length === 2 && (kept || later.tokenExpiresAt?.getTime() === earlier.tokenExpiresAt?.getTime())) {
              const pair = await tx.$queryRaw<{ id: string; used: boolean }[]>`
                SELECT t.id, t."updatedAt" <> t."createdAt" AS used FROM "AppToken" t
                JOIN "AppAuditLog" e ON e."workspaceId" = t."workspaceId" AND e.action = 'agent_token.created'
                  AND e.details->>'runnerId' = t."runnerId" AND e.details->>'tokenId' = t.id AND e.details ? 'renewal'
                WHERE t.id IN (${earlier.id}, ${later.id}) AND NOT t."isRevoked"
                ORDER BY t."createdAt" DESC, t.id FOR UPDATE OF t`;
              const used = pair.filter(row => row.used);
              if (pair.length !== 2 || used.length > 1 || (kept && used.length && kept.id !== used[0].id)) {
                throw new HandoffError('handoff_unavailable', 'Keep both runner connections', 503);
              }
              if (used.length) original = used[0].id === earlier.id ? earlier : later;
            } else if (usable.length === 2 && (!trialSeatId || !newerExpiresFirst)) {
              const [shorter, longer] = newerExpiresFirst ? [later, earlier] : [earlier, later];
              const [prior] = await tx.$queryRaw<{ pending: boolean }[]>`
                SELECT (t."updatedAt" = t."createdAt" AND p."revokedAt" >= p."tokenExpiresAt"
                  AND p."tokenExpiresAt" <= ${checkedAt} AND n.details->'renewal'->>'held' = 'false') IS TRUE AS pending
                FROM "AppToken" t
                LEFT JOIN "AppAuditLog" e ON e."workspaceId" = t."workspaceId" AND e.action = 'agent_token.created'
                  AND e.details->>'runnerId' = t."runnerId" AND e.details->>'tokenId' = ${earlier.id}
                LEFT JOIN "AppToken" p ON p.id = e.details->'renewal'->>'tokenId' AND p."workspaceId" = t."workspaceId"
                  AND p."runnerId" = t."runnerId" AND p."userId" = t."userId" AND p."isRevoked"
                  AND p."createdAt" < ${earlier.createdAt}
                LEFT JOIN "AppAuditLog" n ON n."workspaceId" = t."workspaceId" AND n.action = 'agent_token.created'
                  AND n.details->>'runnerId' = t."runnerId" AND n.details->>'tokenId' = ${later.id} AND n.details->'renewal'->>'tokenId' = ${earlier.id}
                WHERE t.id = ${shorter.id} AND NOT t."isRevoked"
                  AND (n.details->'renewal'->>'held' IS DISTINCT FROM 'false'
                    OR p."tokenExpiresAt" <= ${later.createdAt}
                    OR t."updatedAt" <> t."createdAt" OR (e.details->'renewal' IS DISTINCT FROM 'null'::jsonb AND p."tokenExpiresAt" IS NULL))
                FOR UPDATE OF t`;
              if (prior || newerExpiresFirst) original = prior?.pending ? longer : shorter;
            }
            const newest = live.find(token => token.tokenExpiresAt !== null);
            const expired = !trialSeatId && newest && !usableAt(newest, checkedAt) ? newest : undefined;
            const retained = original ?? newest;
            const before = live.filter(token => token.id !== retained?.id && token.id !== expired?.id).map(token => token.id);
            const pruned = before.length ? await tx.appToken.updateManyAndReturn({
              where: { id: { in: before }, isRevoked: false }, data: { isRevoked: true, revokedAt: new Date() }, select: { id: true, tokenExpiresAt: true },
            }) : [];
            // The run can end while waiting for locks.
            if (trialSeatId && (seat.id !== trialSeatId || !(await trialDelivery(tx, runner.id, trialSeatId)).deliver)) {
              throw new HandoffError('runner_trial_used', 'This trial has finished', 409);
            }
            return { original, predecessorId: retained?.id, checkedAt: trialSeatId ? checkedAt : undefined,
              latest: newest?.createdAt, expiredAt: expired?.unavailable ? null : expired?.tokenExpiresAt,
              pruned: pruned.filter(row => !live.some(token => token.id === row.id && token.unavailable)) };
          },
          checkRenewal: async (result, issuedAt, written) => {
            if (written) {
              // First use changes updatedAt, so link the predecessor before checking expiry.
              const renewal = result?.predecessorId ? { tokenId: result.predecessorId, held: !!kept } : null;
              const recorded = await written.tx.$executeRaw`
                WITH pending AS (
                  UPDATE "AppToken" SET "updatedAt" = "createdAt" WHERE id = ${written.tokenId} RETURNING id
                )
                UPDATE "AppAuditLog" a SET details = a.details || ${JSON.stringify({ renewal, ...(!trialSeatId && { pending: {} }) })}::jsonb
                FROM pending WHERE a.id = ${written.auditId} AND a.details->>'tokenId' = pending.id`;
              if (recorded !== 1) throw new HandoffError('handoff_unavailable', 'Could not record the renewal', 503);
            }
            // First use orders ordinary renewals by the issuer timestamp.
            if (!trialSeatId && result?.latest && result.latest >= issuedAt) {
              throw new HandoffError('handoff_unavailable', 'The renewal must follow the previous token', 503);
            }
            const deadline = result?.original?.tokenExpiresAt;
            if (deadline && (result?.expiredAt || result?.pruned.length)) {
              const now = new Date();
              if (result.expiredAt && (result.expiredAt > issuedAt || result.expiredAt > now)) {
                throw new HandoffError('handoff_unavailable', 'Two runner tokens are still usable', 503);
              }
              // A delayed COMMIT can outlast the held token even after the last check.
              if (result.pruned.some(row => row.tokenExpiresAt && row.tokenExpiresAt > now && row.tokenExpiresAt > deadline)) {
                throw new HandoffError('handoff_unavailable', 'Keep the pending renewal through commit', 503);
              }
            }
            if (written) issued.set(written.tokenId, { seatId: seat.id, auditId: written.auditId, peers });
            return result?.checkedAt;
          } });
        // The expiry predates the account lock and can be earlier on retry.
        if (trialSeatId && !minted.error && minted.id) {
          const { original } = minted.seat;
          if (original?.tokenExpiresAt && minted.expiresAt < original.tokenExpiresAt) {
            await cleanup(undefined, []);
            answer.push({ ...holding(have.includes(original.id) ? original : undefined), problem: 'shorter_renewal' });
            continue;
          }
        }
        answer.push(minted.error ? { ...holding(kept), problem: minted.error }
          : { ...seat, tokenId: minted.id, expiresAt: minted.expiresAt, token: minted.token });
      } catch (error) {
        if (!(error instanceof HandoffError) || error.code === 'runner_refused') throw error;
        if (error.code === 'owner_inactive' || error.code === 'runner_trial_used') continue;
        if (error.code === 'handoff_unavailable') {
          if (kept?.tokenExpiresAt && kept.tokenExpiresAt > new Date()) {
            answer.push(holding(kept));
            continue;
          }
          if (trialSeatId) continue;
          kept = undefined;
        }
        answer.push({ ...holding(error.code === 'seat_changed' ? undefined : kept), problem: error.code });
      }
    }
    return answer;
  };
  let trial;
  try {
    let answer = deliver ? await prepareSeats() : [];
    if (capacityReport || report.ended?.length) await prisma.$transaction(async tx => {
      const [held] = await tx.$queryRaw<(Pick<typeof runner, 'trialUsedAt' | 'lastSeenAt' | 'state' | 'updatedAt'> & { xid: string })[]>`
        SELECT "trialUsedAt", "lastSeenAt", state, "updatedAt", pg_current_xact_id()::text AS xid
        FROM "AgentRunner" WHERE "id" = ${runner.id} AND "removedAt" IS NULL FOR UPDATE`;
      if (!held) throw refused();
      if (ownerId !== null) {
        await tx.$queryRaw`SELECT "id" FROM "WorkspaceMember" WHERE "userId" = ${ownerId} AND "workspaceId" = ${workspaceId} FOR SHARE`;
        if (!await tx.workspace.findFirst({ where: inWorkspace(workspaceId, ownerId), select: { id: true } })) throw refused();
      }
      let selected = seats;
      let former: RoomSeat[] = [];
      if (trialSeatId) {
        const available = await lockTrialSeat(tx, workspaceId, trialSeatId);
        if ((await retiredTrials(tx, [runner.id])).has(runner.id)) throw refused();
        if (!available) selected = [];
        else if (!seats.length) selected = seats = await readSeats(tx);
      } else former = await lockSeats(tx, seats.map(seat => seat.id), company && capacityReport && held.lastSeenAt
        ? { workspaceId, runnerId: runner.id, seen: held.lastSeenAt } : undefined);
      const at = new Date();
      const current = await matchingSeats(tx, workspaceId, selected, priorRetirements, mine);
      const allowed = new Set(current.map(seat => seat.id));
      const runSeatIds = trialSeatId ? [...allowed] : answer.map(row => row.id).filter(id => allowed.has(id));
      const accounts = new Map(current.map(seat => [seat.userId, seat.id]));
      const last = held.lastSeenAt;
      const contact = last && last > held.updatedAt ? last : held.updatedAt;
      const coverage = !trialSeatId ? Prisma.sql`,
        CASE WHEN t."createdAt" > ${contact} THEN (
          SELECT range_agg(tsrange(p."createdAt", LEAST(p."revokedAt", p."tokenExpiresAt"), '[]'))
            @> tsrange(GREATEST(${contact}::timestamp, MIN(p."createdAt")), t."createdAt", '[]')
          FROM "AppToken" p WHERE p."runnerId" = t."runnerId" AND p."userId" = t."userId" AND p."workspaceId" = t."workspaceId"
            AND p."createdAt" <= t."createdAt" AND p."tokenExpiresAt" IS NOT NULL AND NOT ${unconfirmedToken(Prisma.sql`p.id`)}
            AND (NOT p."isRevoked" OR p."revokedAt" IS NOT NULL) AND LEAST(p."revokedAt", p."tokenExpiresAt") >= p."createdAt"
        ) END AS covered` : Prisma.empty;
      const connections = !held.trialUsedAt && current.length && capacityReport ? await tx.$queryRaw<(Claim & { covered?: boolean | null })[]>`
        SELECT ${claimFields}${coverage} FROM "AppToken" t WHERE t."workspaceId" = ${workspaceId} AND t."runnerId" = ${runner.id}
          AND t."userId" = ANY(${[...accounts.keys()]}) AND NOT t."isRevoked" AND t."tokenExpiresAt" > ${at}` : [];
      // Keep late reports from a connection selected before revocation, never from a refused seat.
      const connected = new Set([...selectedConnections].filter(id => allowed.has(id)));
      for (const row of answer) if (row.tokenId && allowed.has(row.id)) connected.add(row.id);
      if (trialSeatId && !answer.length && connections.some(token => token.active && !token.unavailable && have.includes(token.id))) connected.add(trialSeatId);
      const rooms = (report.rooms ?? []).filter(({ seat }) => {
        if (!held.trialUsedAt && connected.has(seat)) return true;
        notStored.push(seat);
        return false;
      });
      const denied = !connected.size && (trialSeatId
        ? !held.trialUsedAt || answer.length > 0
        : seats.length > 0 || notStored.length > 0);
      const state = denied ? undefined : report.state;
      const stateChanged = state && state !== held.state;
      capacityAccepted = (!!state || rooms.length > 0) && (!trialSeatId || (!held.trialUsedAt && connected.has(trialSeatId)));
      // Pauses affect even seats with refused figures.
      const measured = new Set(rooms.map(room => room.seat));
      const reportedSeats = state ? connected : measured;
      // Rechecking an owner can restore eligibility without restoring a lost connection.
      const disconnected = former.filter(seat => !connected.has(seat.id));
      for (const seat of disconnected) allowed.delete(seat.id);
      const affected = [...current.filter(seat => (stateChanged && allowed.has(seat.id)) || reportedSeats.has(seat.id)), ...disconnected];
      const sources = capacityAccepted ? await runnerRooms(tx, affected.map(row => row.id), at) : undefined;
      // A refused seat keeps waiting across two unavailable states.
      const changed = stateChanged ? affected.filter(seat => {
        if (reportedSeats.has(seat.id) || !allowed.has(seat.id)) return true;
        const rows = sources?.get(seat.id) ?? [];
        const prior = rows.find(source => source.id === runner.id);
        return prior && (prior.usable || bestRoom(rows, at).figure === prior)
          && !(saysNoRoom(prior, held.state, at) && saysNoRoom(prior, state, at));
      }) : affected;
      const positive = new Set(rooms.filter(row => row.room > 0).map(row => row.seat));
      const losses = sources ? await pendingLosses(tx, workspaceId, runner.id, sources, changed, at, positive) : [];
      const readings = await refreshRoom(tx, workspaceId, changed, at, sources, { runnerId: runner.id, allowed, report: async () => {
        const touch = reportedContact && (!last || last < cutoff);
        // Overlapping renewals preserve contact. A figure confirms only its seat.
        const reconnected = connections.some(token => token.active && reportedSeats.has(accounts.get(token.userId)!)
          && !token.unavailable && token.createdAt > contact && !token.covered
          && (company || sources?.get(accounts.get(token.userId)!)?.some(row => row.kind === 'company' && row.usable)));
        const seen = reconnected && !trialSeatId && (!last || at > last) ? at : touch ? now : undefined;
        // Order used trial reports even when state repeats.
        const version = trialSeatId && held.trialUsedAt && state ? new Date(Math.max(+at, +held.updatedAt + 1)) : undefined;
        if (stateChanged && trialSeatId && version && !connected.size) {
          await tx.agentRunner.update({ where: { id: runner.id }, data: { updatedAt: version } });
          confirmState = async tx => {
            const current = await trialDelivery(tx, runner.id, trialSeatId, seats[0], answer[0]);
            if (!current.deliver || !current.tokenCurrent) return;
            const now = new Date();
            await tx.$executeRaw`
              UPDATE "AgentRunner" SET state = ${state} WHERE id = ${runner.id} AND "updatedAt" = ${version}
                AND "lastSeenAt" IS NOT DISTINCT FROM ${last} AND state IS NOT DISTINCT FROM ${held.state}
                AND EXISTS (SELECT 1 FROM (${trialStatus(runner.id, trialSeatId, seats[0], answer[0])}) live
                  WHERE "usedAt" = ${held.trialUsedAt} AND "leaseUntil" >= ${now} AND "tokenExpiresAt" > ${now})`;
            confirmState = undefined;
          };
        } else if (touch && !capacityAccepted && company) await heartbeat(tx);
        else if (state || touch || reconnected) await tx.agentRunner.update({ where: { id: runner.id }, data: {
          ...(state && { state }), ...(seen && { lastSeenAt: seen }),
          updatedAt: version ?? (state === 'paused' || state === 'disk_full'
            ? new Date(Math.max(+at, +held.updatedAt + 1)) : (reconnected && trialSeatId) || stateChanged ? at : held.updatedAt),
        } });
        for (const { seat: seatId, room, program } of rooms) {
          const key = { seatId, runnerId: runner.id };
          await tx.agentSeatRoom.upsert({ where: { seatId_runnerId: key }, create: { ...key, room, program, at }, update: { room, program, at } });
        }
        return measured;
      } });
      // Finished trials can report a run even with no seat in the reply.
      const ours = { seatId: { in: runSeatIds }, seat: mine, ...(trialSeatId && {
        runnerId: runner.id, workspaceId, issue: { workspaceId, projectId: current[0]?.projectId ?? undefined,
          project: { workspaceId, OR: [{ isArchived: null }, { isArchived: false }] } },
      }) };
      for (const { run: id, program } of report.ended ?? []) {
        if (!(await tx.agentRun.updateMany({ where: { id, ...ours, program: null }, data: { program } })).count
          && !await tx.agentRun.count({ where: { id, ...ours } })) runsNotStored.push(id);
      }
      const accepted = new Map<string, string>();
      const resumed = new Set<string>();
      for (const connection of connections) {
        const seatId = accounts.get(connection.userId)!;
        const source = readings?.get(seatId)?.find(row => row.id === runner.id && row.usable);
        if (!connection.unavailable && source) {
          accepted.set(connection.id, seatId);
          if (losses.length && connection.active && (state === 'working' || positive.has(seatId)) && connected.has(seatId)
            && runnerRoom(source, at).kind === 'room') resumed.add(seatId);
        }
      }
      // Management can revoke a pending delivery before its own cleanup can compare peer versions.
      if ((state === 'paused' || state === 'disk_full') && changed.length) await tx.$executeRaw`
        UPDATE "AppAuditLog" SET details = jsonb_set(details, '{pending,repeated}', 'true')
        WHERE "workspaceId" = ${workspaceId} AND action = 'agent_token.created' AND details ? 'pending'
          AND details->>'runnerId' <> ${runner.id} AND details->>'serviceUserId' = ANY(${changed.map(seat => seat.userId)})`;
      const evidence = losses.flatMap(({ id, seat, loss, covered }) => covered || resumed.has(seat)
        ? [Prisma.sql`(${id}, ${loss}::timestamp)`] : []);
      if (evidence.length) await tx.$executeRaw`
        UPDATE "AppAuditLog" a SET details = jsonb_set(details, '{pending,loss}', to_jsonb(c.loss))
        FROM (VALUES ${Prisma.join(evidence)}) c(id, loss) WHERE a.id = c.id AND a.details ? 'pending'`;
      await confirm([...accepted.keys()], tx);
      contributions = accepted;
      if (accepted.size) reportTransaction = held.xid;
    });
    reportTransaction = undefined;
    // Held tokens skipped the mint checks.
    if (!trialSeatId && answer.length) {
      const original = new Map(seats.map(seat => [seat.id, seat]));
      let pending = [...issued.keys()].filter(id => !contributions.has(id));
      while (answer.length) {
        const ids = [...new Set([...contributions.keys(), ...answer.flatMap(row => row.tokenId ? [row.tokenId] : [])])];
        const { tokens, current } = await prisma.$transaction(async tx => {
          const tokens = await readClaims(tx, ids);
          const current = await matchingSeats(tx, workspaceId, answer.map(row => original.get(row.id)!), priorRetirements, mine);
          return { tokens, current };
        }, { isolationLevel: 'RepeatableRead' });
        const eligible = new Set(current.map(row => row.id));
        // Personal runners still need the seat change notice.
        answer = answer.filter(row => eligible.has(row.id) ||
          (!company && !row.tokenId && 'problem' in row && row.problem === 'seat_changed'));
        const usable = new Set(tokens.map(row => row.id));
        const now = new Date();
        for (const token of tokens) if (!usableAt(token, now)) usable.delete(token.id);
        const withheld = (id: string, seat: string) => !eligible.has(seat) || !usable.has(id);
        const omitted = [...issued].flatMap(([id, { seatId }]) => withheld(id, seatId) ? [id] : []);
        const lost = [...contributions].flatMap(([id, seat]) => withheld(id, seat) ? [id] : []);
        if (omitted.length || lost.length) {
          await cleanup(omitted, lost);
          continue;
        }
        if (pending.length) {
          // Membership or another token can change during confirmation, even if only the reply was lost.
          await confirm(pending);
          pending = [];
          continue;
        }
        answer = answer.map(row => {
          if (!row.tokenId || usable.has(row.tokenId)) return row;
          if ('token' in row) delete row.token;
          return { ...row, tokenId: null, expiresAt: null, problem: ('problem' in row && row.problem) || 'handoff_unavailable' };
        });
        break;
      }
    }
    // Recover a late renewal without replaying the report.
    for (let retries = 0; trialSeatId; retries++) {
      const prepared = answer[0];
      trial = await trialDelivery(prisma, runner.id, trialSeatId, seats[0], prepared);
      if (!trial.deliver) break;
      if (prepared && (trial.tokenCurrent || 'problem' in prepared)) {
        if (!trial.tokenCurrent) {
          prepared.tokenId = null;
          prepared.expiresAt = null;
        }
        if (!prepared.tokenId && await cleanup()) trial = await trialDelivery(prisma, runner.id, trialSeatId, seats[0], prepared);
        break;
      }
      if (retries === 2) throw new HandoffError('handoff_unavailable', 'The trial seat changed during refresh', 503);
      await cleanup(undefined, []);
      if (!seats.length) seats = await readSeats();
      answer = await prepareSeats();
      const recovered = answer[0]?.tokenId;
      if (recovered && (capacityAccepted || confirmState)) await cleanup([], undefined, recovered);
    }
    const delivered = trial && !trial.deliver ? [] : answer;
    if (!delivered.length) await cleanup();
    return { runner: { id: runner.id, name: runner.name, workspaceId, ownerId, ...(company && { kind: 'company' as const }),
      ...(trial && { trial: { seatId: trialSeatId, usedAt: trial.usedAt } }) },
      seats: delivered, ...(notStored.length > 0 && { refused: notStored }),
      ...(runsNotStored.length > 0 && { refusedRuns: runsNotStored }) };
  } catch (error) {
    await reconcile();
    throw error;
  }
}
