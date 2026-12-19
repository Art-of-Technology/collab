import { ROLE_CATALOGUE } from '@/lib/agent-role-catalogue';
import { prisma } from '@/lib/prisma';
import { z } from 'zod';
import { HandoffError } from '@/lib/agent-handoffs';
import { agentModeState, setAgentMode } from '@/lib/agent-mode';
import { RUNNER_TOKEN_DAYS, runnerSeats } from '@/lib/agent-runners';
import { MEMBER_ROLES, createSeat, lockMemberSeatProject, retireSeat } from '@/lib/agent-seats';
import { AGENT_APP_SLUG } from '@/lib/agent-tokens';
import type { AppAuthContext } from '@/lib/apps/auth-middleware';
import { issueAccessWhere } from '@/lib/issue-finder';
import { Permission, checkUserPermission } from '@/lib/permissions';
import { seatOwnerAccess } from '@/lib/workspace-authority';

export { HandoffError };
type Caller = Pick<AppAuthContext, 'user' | 'app' | 'workspace'>;

/** The seats a project is given, in the order they are made. The first of a role becomes its default. */
export const SETUP_ROLES = ROLE_CATALOGUE.roles.filter(role => role.setupDefault).map(role => role.id);
/** What stops the setup. While one of these holds, the preview is all there is and nothing is made. */
const STOPS = {
  workspace_scope_forbidden: 'Creating a workspace seat requires permission to manage workspace permissions',
  no_default_seat: 'Carrying claims requires a default developer seat. Include developer or choose an empty carry-over list',
  project_archived: 'This project is archived: an archived project keeps no seat token a runner fetched. Unarchive it first',
  status_groups: 'Before this project uses seats, put a status in the in progress group and one in the done group: a run moves its issue there when it starts and when it is done',
  no_runner: "No runner is connected to this workspace, so nothing would fetch the seats' tokens. Start the pairing on the machine that runs the seats and type its code under Agents, Runners",
  runner_choice: 'Several runners are connected here and none of them is yours. Connect a runner for yourself, or create the seats in the web app',
  runner_above: 'The only runner connected here belongs to someone at or above your own level, and the seats would be theirs. Connect a runner for yourself, or ask them to set the project up',
} as const;

export const setupSchema = z.object({
  /** Issue keys or ids of the claims to carry over; without it every claim in the preview is carried. */
  projects: z.array(z.string().min(1).max(128)).max(49).optional(),
  roles: z.array(z.string().trim().min(1).max(128)).min(1).max(100).optional(),
  carryOver: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
}).strict();

const seatName = (project: string, role: string) => `${project} ${role[0].toUpperCase()}${role.slice(1)}`;

/** Rule 5: a person sets a project up. An agent token, seat or not, is refused before anything is read or made. */
async function managingPerson(context: Caller) {
  if (context.app.slug === AGENT_APP_SLUG) {
    throw new HandoffError('person_required', 'A person with permission to manage the workspace sets a project up; an agent token or a seat token cannot', 403);
  }
  if (!(await checkUserPermission(context.user.id, context.workspace.id, Permission.MANAGE_AGENTS)).hasPermission) {
    throw new HandoffError('forbidden', "This needs permission to manage the workspace's agents", 403);
  }
}

type Selection = z.infer<typeof setupSchema>;

/** Validate the whole batch before any project can change. Count a shared creation only once. */
async function previewProjects(context: Caller, projectRef: string, input: Selection) {
  await managingPerson(context);
  const roles = new Set((input.roles ?? SETUP_ROLES).map((value, roleIndex) => {
    const role = ROLE_CATALOGUE.getRole(value) ?? ROLE_CATALOGUE.roles.find(entry => entry.name.toLowerCase().replaceAll(' ', '-') === value);
    if (!role) throw Object.assign(new HandoffError('invalid_role', `Unknown catalogue role: ${value}`), { body: { roleIndex } });
    return role.id;
  }));
  const projects = [];
  const ids = new Set<string>();
  const shared = new Set<string>();
  for (const ref of new Set([projectRef, ...(input.projects ?? [])])) {
    const preview = await previewSetup(context.workspace.id, context.user.id, ref, roles, input, shared);
    if (ids.has(preview.project.id)) continue;
    ids.add(preview.project.id);
    for (const seat of preview.seats) if (seat.scope === 'workspace' && seat.create) shared.add(seat.role);
    projects.push(preview);
  }
  return projects;
}

export async function seatSetupState(context: Caller, projectRef: string, input: Selection = {}) {
  const projects = await previewProjects(context, projectRef, input);
  return input.projects?.length ? { projects } : projects[0];
}

/** The runner a person's new seats go to: their own, or with none of their own the workspace's single runner. */
async function setupRunner(workspaceId: string, personId: string) {
  const runners = await prisma.agentRunner.findMany({ where: { workspaceId, removedAt: null }, orderBy: { admittedAt: 'asc' },
    select: { id: true, name: true, ownerId: true, lastSeenAt: true } });
  return { runners, runner: runners.find(runner => runner.ownerId === personId) ?? (runners.length === 1 ? runners[0] : null) };
}

/** The preview of `seatSetupState` for `actorId`, who is known to set projects up here: a person who manages agents, or the owner's rule. */
async function previewSetup(workspaceId: string, actorId: string, projectRef: string, roles = new Set(SETUP_ROLES), input: Selection = {}, shared = new Set<string>()) {
  const project = await prisma.project.findFirst({ where: { workspaceId, OR: [{ id: projectRef }, { issuePrefix: projectRef }] },
    select: { id: true, name: true, issuePrefix: true, isArchived: true } });
  if (!project) throw new HandoffError('project_not_found', 'Project not found in this workspace', 404);

  const state = await agentModeState(prisma, project.id);
  const existing = await prisma.agentSeat.findMany({ where: { workspaceId, OR: [{ projectId: project.id }, { projectId: null }], retiredAt: null },
    orderBy: { createdAt: 'asc' }, select: { projectId: true, name: true, role: true, byRunner: true, isDefault: true } });
  const rows = ROLE_CATALOGUE.roles.map(entry => {
    const role = entry.id, scope = entry.setupScope ?? 'project';
    const has = existing.find(seat => seat.role === role && seat.projectId === project.id)
      ?? (scope === 'workspace' ? existing.find(seat => seat.role === role && seat.projectId === null) : undefined);
    const selected = roles.has(role);
    return { role, scope: has?.projectId ? 'project' : scope, selected, exists: !!has, create: selected && !has && !shared.has(role),
      name: has?.name ?? seatName(scope === 'workspace' ? 'Workspace' : project.name, entry.name),
      byRunner: has?.byRunner ?? true, isDefault: has?.isDefault ?? true };
  });
  const workspaceDenied = rows.some(seat => seat.create && seat.scope === 'workspace') &&
    !(await checkUserPermission(actorId, workspaceId, Permission.MANAGE_WORKSPACE_PERMISSIONS)).hasPermission;
  const catalogue = workspaceDenied && !input.roles
    ? rows.map(row => row.create && row.scope === 'workspace'
      ? { ...row, create: false, reason: STOPS.workspace_scope_forbidden } : row)
    : rows;
  const seats = catalogue.filter(row => row.selected);
  // The person's own runner runs the new seats; with none of their own, the workspace's single runner does.
  const { runners, runner } = await setupRunner(workspaceId, actorId);
  // Only the switch needs the groups, so a project already on seats is not held up by them.
  const missingGroups = state.mode === 'seats' ? []
    : (['in_progress', 'done'] as const).filter(group => !state.statuses.some(status => status.category === group));
  const missing = seats.filter(seat => seat.create);
  // The seats would be the runner's person's, and someone else's seat follows the rank rule (CLB-1185): the apply would refuse.
  const above = !!missing.length && !!runner && (await seatOwnerAccess(actorId, workspaceId, runner.ownerId))() === 'refused';
  const needsDeveloper = !state.carryTo && !roles.has('developer') && state.claims.some(claim =>
    !input.carryOver || input.carryOver.includes(claim.issueId) || input.carryOver.includes(claim.issueKey ?? ''));
  const blocked = workspaceDenied && input.roles ? 'workspace_scope_forbidden' : needsDeveloper ? 'no_default_seat' : project.isArchived ? 'project_archived' : missingGroups.length ? 'status_groups'
    : !missing.length ? null : !runner ? runners.length ? 'runner_choice' : 'no_runner' : above ? 'runner_above' : null;

  return {
    project: { id: project.id, name: project.name, issuePrefix: project.issuePrefix, mode: state.mode },
    catalogue, seats, missing: missing.map(seat => seat.role), statuses: state.statuses, missingGroups,
    runner: runner ? { id: runner.id, name: runner.name, ownerId: runner.ownerId, lastSeenAt: runner.lastSeenAt, yours: runner.ownerId === actorId } : null,
    claims: state.claims.map(claim => ({ issueId: claim.issueId, issueKey: claim.issueKey, title: claim.title, agent: claim.agent, touchedAt: claim.touchedAt })),
    blocked, reason: blocked ? STOPS[blocked] : null,
  };
}

/**
 * Rule 5: give an existing project its seats and switch it, in one call. The seats that are missing are created to be
 * run by the runner, which fetches their tokens on its next ask, so none is made here and none is shown to anyone; a
 * seat of a role that already exists is left alone. Then the project is switched to seats and the chosen claims are
 * carried over to its developer seat. Asking again creates nothing: the seats are there, the project is on seats, and
 * an issue that already belongs to a seat is no longer a claim to carry.
 */
export async function setupSeats(context: Caller, projectRef: string, input: z.infer<typeof setupSchema>) {
  const previews = await previewProjects(context, projectRef, input);
  for (const preview of previews) {
    if (preview.blocked === 'workspace_scope_forbidden') throw new HandoffError(preview.blocked, STOPS.workspace_scope_forbidden, 403);
    if (preview.blocked) throw Object.assign(new HandoffError('setup_blocked', preview.reason!, 409),
      { body: { project: preview.project.issuePrefix, blocked: preview.blocked, missingGroups: preview.missingGroups } });
  }
  const projects = [];
  for (const preview of previews) {
    try {
      projects.push(await applySetup(context.workspace.id, context.user.id, preview, input));
    } catch (error) {
      if (error instanceof HandoffError && input.projects?.length) {
        throw Object.assign(error, { body: { project: preview.project.issuePrefix, completedProjects: projects.map(result => result.project.issuePrefix) } });
      }
      throw error;
    }
  }
  return input.projects?.length ? { projects } : projects[0];
}

/** What `setupSeats` does once its preview stops nothing, for `actorId`. */
async function applySetup(workspaceId: string, actorId: string, preview: Awaited<ReturnType<typeof previewSetup>>, input: z.infer<typeof setupSchema>) {
  const projectId = preview.project.id;

  const created: string[] = [];
  for (const seat of preview.seats.filter(row => row.create)) {
    const made = await createSeat({ workspaceId, actorId, projectId: seat.scope === 'workspace' ? null : projectId, role: seat.role, ownerId: preview.runner?.ownerId ?? null,
      name: seat.name, expiresInDays: RUNNER_TOKEN_DAYS, byRunner: true });
    if (made.error) throw new HandoffError(made.error, `The ${seat.role} seat could not be created (${made.error}); the seats made before it stay`, 409);
    created.push(seat.name);
  }
  // Without --carry-over every claim the preview listed is carried; a key names one of them and nothing else.
  const chosen = input.carryOver
    ? preview.claims.filter(claim => input.carryOver!.includes(claim.issueKey ?? '') || input.carryOver!.includes(claim.issueId))
    : preview.claims;
  const state = await setAgentMode({ workspaceId, projectId, actorId, mode: 'seats', carryOver: chosen.map(claim => claim.issueId) });
  return {
    project: { ...preview.project, mode: state.mode }, created,
    carriedOver: chosen.map(claim => claim.issueKey ?? claim.issueId),
    // Each seat with whether a runner has fetched its token yet. The token itself is never part of this.
    seats: await runnerSeats(prisma, projectId),
  };
}

/** Seats rule 6: how many new projects a workspace's rule gives seats in one UTC day. Fixed here: nothing a caller sends changes it. */
export const AUTO_SEATS_PER_DAY = 5;
const utcDay = () => new Date().toISOString().slice(0, 10);
const inWorkspace = (workspaceId: string, userId: string) =>
  ({ id: workspaceId, OR: [{ ownerId: userId }, { members: { some: { userId, status: true } } }] });

/**
 * Seats rule 6: whether the workspace's rule is on, how many projects it gave seats today (UTC) out of how many it may,
 * and whether the viewer is the owner, who alone switches it. The owner also sees the runner new seats would go to.
 * Null for someone who is not in the workspace.
 */
export async function seatRuleState(workspaceId: string, viewerId: string) {
  const workspace = await prisma.workspace.findFirst({ where: inWorkspace(workspaceId, viewerId),
    select: { ownerId: true, autoSeats: true, autoSeatsDay: true, autoSeatsCount: true } });
  if (!workspace) return null;
  const owner = workspace.ownerId === viewerId;
  const runner = owner ? (await setupRunner(workspaceId, workspace.ownerId)).runner : null;
  return { on: workspace.autoSeats, owner, perDay: AUTO_SEATS_PER_DAY,
    today: workspace.autoSeatsDay?.toISOString().slice(0, 10) === utcDay() ? workspace.autoSeatsCount : 0, runner: runner?.name ?? null };
}

/**
 * Seats rule 6: the workspace's owner switches the rule. Switching it on needs the runner its seats would go to, the
 * owner's own or the workspace's single one; switching it off is always possible, and leaves every seat it made.
 * Called from a signed-in person's session only: no token reaches it.
 */
export async function setSeatRule(input: { workspaceId: string; actorId: string; on: boolean }) {
  const { workspaceId, actorId } = input;
  const workspace = await prisma.workspace.findFirst({ where: inWorkspace(workspaceId, actorId), select: { ownerId: true, autoSeats: true } });
  if (!workspace) throw new HandoffError('not_found', 'Workspace not found', 404);
  if (workspace.ownerId !== actorId) throw new HandoffError('owner_only', "Only the workspace's owner switches the rule that gives new projects their seats", 403);
  if (input.on) {
    const { runners, runner } = await setupRunner(workspaceId, actorId);
    if (!runner) throw new HandoffError(runners.length ? 'runner_choice' : 'no_runner', runners.length ? 'Several runners are connected here and none of them is yours. Connect a runner for yourself first' : STOPS.no_runner, 409);
  }
  if (input.on !== workspace.autoSeats) {
    await prisma.$transaction([
      prisma.workspace.update({ where: { id: workspaceId }, data: { autoSeats: input.on } }),
      prisma.appAuditLog.create({ data: { workspaceId, actorId, action: 'workspace.auto_seats', details: { to: input.on } } }),
    ]);
  }
  return (await seatRuleState(workspaceId, actorId))!;
}

/**
 * Seats rule 6: a project was just created. With the workspace's rule on, it gets its default seats as `collab seat setup`
 * gives them, on the owner's word: run by the owner's runner (or the single one), which fetches their tokens on its
 * next ask, and the project switches to seats. Nothing is minted here, so whoever created the project is handed no
 * token and their own token is unchanged. Past the day's limit, or when the setup is stopped, the project stays in
 * handoffs and the owner is told once, with the project and who created it. It never throws: the project exists either way.
 */
export async function applySeatRule(input: { workspaceId: string; projectId: string; creatorId: string }) {
  const { workspaceId, projectId, creatorId } = input;
  const handoffs = { mode: 'handoffs' as const, seats: [] as string[] };
  let ownerId: string | null = null, claimedDay: string | null = null;
  let preview: Awaited<ReturnType<typeof previewSetup>> | null = null;
  // `nameHeld`: a seat's name was held by another agent. The owner can free it, or give that role a seat under another
  // name, which the setup then leaves alone.
  const skipped = async (reason: string, nameHeld = false) => {
    if (!ownerId) return handoffs;
    try {
      const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { name: true, issuePrefix: true } });
      // A setup stopped part of the way keeps the seats it made: say which, and that the setup makes only the rest.
      const active = await prisma.agentSeat.findMany({ where: { workspaceId, retiredAt: null, OR: [{ projectId }, { projectId: null }] },
        select: { projectId: true, role: true } });
      const made = new Set(active.filter(seat => seat.projectId === projectId).map(seat => seat.role));
      const shared = new Set(active.filter(seat => seat.projectId === null && ROLE_CATALOGUE.getRole(seat.role)?.setupScope === 'workspace').map(seat => seat.role));
      const have = SETUP_ROLES.filter(role => made.has(role)), still = SETUP_ROLES.filter(role => !made.has(role) && !shared.has(role));
      // The seats are made in the preview's order, so the first one still missing is the one that failed.
      const failed = nameHeld ? preview?.seats.find(seat => seat.create && still.includes(seat.role)) : undefined;
      const got = have.length ? `got only its ${have.length > 1 ? `${have.slice(0, -1).join(', ')} and ${have[have.length - 1]}` : have[0]} seat${have.length > 1 ? 's' : ''} and stays in handoffs` : 'got no seats';
      const then = failed ? `, or add its ${failed.role} seat under another name. Then, to` : '. To';
      await prisma.notification.create({ data: { type: 'AGENT_SEATS_SKIPPED', userId: ownerId, senderId: creatorId,
        content: `created the project ${project.name} (${project.issuePrefix}), which ${got}: ${reason.replace(/\.$/, '')}${then} give it the seats still missing (${still.join(', ')}), run collab seat setup ${project.issuePrefix}.` } });
    } catch (error) {
      console.error('The owner could not be told that a project got no seats:', error);
    }
    return handoffs;
  };
  try {
    const workspace = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { ownerId: true, autoSeats: true } });
    if (!workspace?.autoSeats) return handoffs;
    ownerId = workspace.ownerId;
    preview = await previewSetup(workspaceId, ownerId, projectId);
    if (preview.blocked) return skipped(preview.reason!);
    // A place in the day is taken in one statement, so two projects created at once cannot both take the last one.
    const day = utcDay();
    const taken = await prisma.$executeRaw`UPDATE "Workspace" SET
        "autoSeatsCount" = CASE WHEN "autoSeatsDay" = ${day}::date THEN "autoSeatsCount" + 1 ELSE 1 END, "autoSeatsDay" = ${day}::date
      WHERE "id" = ${workspaceId} AND "autoSeats" AND ("autoSeatsDay" IS DISTINCT FROM ${day}::date OR "autoSeatsCount" < ${AUTO_SEATS_PER_DAY})`;
    if (!taken) {
      // Switched off since it was read: as if it had been off.
      if (!(await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { autoSeats: true } }))?.autoSeats) return handoffs;
      return skipped(`the rule has given ${AUTO_SEATS_PER_DAY} new projects their seats today (UTC), its limit for a day`);
    }
    claimedDay = day;
    const done = await applySetup(workspaceId, ownerId, preview, { carryOver: [] });
    return { mode: done.project.mode, seats: done.created };
  } catch (error) {
    console.error('The workspace rule could not give a new project its seats:', error);
    // The place in the day goes back only when no seat was made, as when the preview stops the rule. Once a seat exists
    // the place stays used, so trying again can never make seats past the day's limit.
    if (claimedDay) {
      try {
        if (!await prisma.agentSeat.count({ where: { projectId, retiredAt: null } })) {
          await prisma.$executeRaw`UPDATE "Workspace" SET "autoSeatsCount" = "autoSeatsCount" - 1
            WHERE "id" = ${workspaceId} AND "autoSeatsDay" = ${claimedDay}::date AND "autoSeatsCount" > 0`;
        }
      } catch (release) {
        console.error('The place in the day could not be given back:', release);
      }
    }
    if (!(error instanceof HandoffError)) return skipped('its seats could not be created');
    return skipped(error.message, ['seat_exists', 'name_taken'].includes(error.code));
  }
}

type Own = { workspaceId: string; userId: string; projectId: string };

/**
 * A person adds their own seats to a project they can see, in one step: a developer, a reviewer and a security seat
 * that they own, run by their own runner, named "<Project> <Role> (<first name>)"; when someone else's agent has
 * one of those names, all are named with the last initial, "(<First> <L>.)", and after that with the full name.
 * Refused as a whole unless the project's owner switched it on (`members_add_off`). Only the roles the person has no
 * seat of are made, and none takes a role's default from a seat that has it. There is no owner to name here: the
 * seats are the caller's.
 * Each seat is made on its own, as `setupSeats` makes them: a role that cannot be made is named in `refused` with the
 * reason, and the others stay.
 */
export async function addMySeats({ workspaceId, userId, projectId }: Own) {
  const project = await prisma.project.findFirst({ where: { id: projectId, workspaceId, ...issueAccessWhere(userId) }, select: { name: true } });
  if (!project) throw new HandoffError('project_not_found', 'Project not found in this workspace', 404);
  await prisma.$transaction(tx => lockMemberSeatProject(tx, workspaceId, projectId));
  const me = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, email: true } });
  const words = me.name?.trim().split(/\s+/) ?? [];
  const first = words[0] || (me.email || userId).split('@')[0];
  // What goes in the brackets, in the order it is tried: the first name, then with the last initial, then the full name.
  const forms = words.length > 1 ? [first, `${first} ${Array.from(words[words.length - 1])[0].toUpperCase()}.`, words.join(' ')] : [first];
  const mine = await prisma.agentSeat.findMany({ where: { projectId, ownerId: userId, retiredAt: null }, select: { role: true } });
  const roles = MEMBER_ROLES.filter(role => !mine.some(seat => seat.role === role));
  const named = (role: string, form: number) => `${seatName(project.name, role)} (${forms[form]})`;
  const created: string[] = [], refused: { name: string; code: string; reason: string }[] = [];
  // One form for the whole request, so a person is not "(Deniz)" on one seat and "(Deniz K.)" on another.
  let form = 0;
  for (const role of roles) {
    for (;;) {
      const name = named(role, form), last = form === forms.length - 1;
      try {
        // Before the last form a seat is made only if every name of its form is free, which is decided where it is
        // written, under the project's lock. In the last form each seat stands for itself.
        const made = await createSeat({ workspaceId, actorId: userId, projectId, role, ownerId: userId, name, expiresInDays: RUNNER_TOKEN_DAYS, byRunner: true, own: true,
          ...(!last && { together: roles.map(other => named(other, form)) }) });
        if (made.error) refused.push({ name, code: made.error, reason: `The seat could not be created (${made.error})` });
        else created.push(made.seat.name);
      } catch (error) {
        if (!(error instanceof HandoffError)) throw error;
        // A name of this form is someone else's: this seat again in the next form, and the seats after it too.
        if (error.code === 'name_taken' && !last) { form++; continue; }
        // The switch went off, or the project was archived or removed, after the check above. With nothing made that is
        // the answer to the whole request, as it is when the check finds it; once a seat exists the reply has to name it.
        if (['members_add_off', 'project_archived', 'project_not_found'].includes(error.code) && !created.length) throw error;
        // The person got a seat of this role while this ran, so the role is not missing after all.
        if (error.code !== 'own_seat_exists') refused.push({ name, code: error.code, reason: error.message });
      }
      break;
    }
  }
  return { created, refused };
}

/**
 * A person removes their own developer, reviewer and security seats of a project, whether or not adding is switched
 * on. Each is retired as any seat is: its open issues are unassigned, and a seat with a run open stays and is named
 * in `kept` with the reason.
 */
export async function removeMySeats({ workspaceId, userId, projectId }: Own) {
  const only = { projectId, ownerId: userId, role: { in: [...MEMBER_ROLES] } };
  const seats = await prisma.agentSeat.findMany({ where: { ...only, workspaceId, retiredAt: null }, orderBy: [{ role: 'asc' }, { name: 'asc' }], select: { id: true, name: true } });
  const removed: string[] = [], kept: { name: string; reason: string }[] = [];
  for (const seat of seats) {
    try {
      await retireSeat({ workspaceId, actorId: userId, seatId: seat.id, only });
      removed.push(seat.name);
    } catch (error) {
      if (!(error instanceof HandoffError)) throw error;
      kept.push({ name: seat.name, reason: error.message });
    }
  }
  return { removed, kept };
}
