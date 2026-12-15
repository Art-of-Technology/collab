import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { commentHtml } from '@/lib/comment-html';
import { repositoryAccessWhere } from '@/lib/github/access';
import { stripHtmlTags } from '@/lib/html-sanitizer';
import { issueReadAccessWhere } from '@/lib/issue-finder';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { prisma } from '@/lib/prisma';
import { isDone, legacyStatusLabel, resolveLegacyStatus } from '@/lib/project-overview';
import { getCurrentUser } from '@/lib/session';

const statusFields = { projectId: true, name: true, displayName: true, category: true, isFinal: true };
const issueFields = {
  id: true, issueKey: true, title: true, projectId: true, status: true, statusValue: true, statusId: true,
  projectStatus: { select: statusFields },
} satisfies Prisma.IssueSelect;
type Issue = Prisma.IssueGetPayload<{ select: typeof issueFields }>;

function summary(issue: Issue, statuses: NonNullable<Issue['projectStatus']>[]) {
  const legacy = legacyStatusLabel(issue);
  const linked = issue.projectStatus?.projectId === issue.projectId ? issue.projectStatus : null;
  const status = issue.statusId ? linked : resolveLegacyStatus(legacy, statuses);
  const name = (linked?.name ?? legacy).toLowerCase();
  const cancelled = /^(cancelled|canceled|deprecated)$/.test(name);
  const active = status?.category ?? name.replace(/[\s-]+/g, '_');
  const group = cancelled ? 'cancelled' : isDone({ ...issue, projectStatus: status }) ? 'done'
    : active === 'blocked' ? 'blocked' : ['in_review', 'code_review'].includes(active) ? 'in_review'
      : active === 'in_progress' ? 'in_progress' : 'todo';
  return {
    id: issue.id, issueKey: issue.issueKey, title: issue.title, group,
    status: cancelled && !linked ? 'Cancelled' : status?.displayName || legacy || 'No status',
  } as const;
}

// Only explicit checkboxes record a result. A numbered plan is evidence of scope alone.
function workCard(description: string | null) {
  // The editor stores HTML, whereas CLI cards are already Markdown.
  const raw = description ?? '';
  const source = /<(?:h[1-4]|li|p)\b/i.test(raw) ? commentHtml(raw, null, true)
    .replace(/<h[1-4]\b[^>]*>/gi, '\n## ')
    .replace(/<li\b[^>]*>/gi, tag => /\bdata-checked="true"/i.test(tag) ? '\n- [x] ' : '\n- ')
    .replace(/<input\b[^>]*>/gi, tag => !/\stype="checkbox"/i.test(tag) ? '' : /\schecked=/i.test(tag) ? '[x] ' : '[ ] ')
    .replace(/<br\s*\/?>|<\/(?:p|li|h[1-4])>/gi, '\n') : raw;
  const text = stripHtmlTags(source).trim();
  const sections = text.split(/^##[ \t]+/m);
  const section = (name: string) => sections.slice(1).find(part => part.split('\n', 1)[0].trim().toLowerCase() === name);
  const work = section('work card');
  const wave = work?.match(/^-\s*Wave:\s*(\d{1,4})\b/im)?.[1];
  const release = work && /^-\s*Kind:\s*release\s*$/im.test(work);
  const explicit = section('release checks');
  const checklist = explicit ?? (release ? text.split(/^Check after deploy:\s*$/im)[1]?.split(/^## /m)[0] ?? section('done when') : null);
  const releaseChecks = release || explicit ? (checklist ?? '').split('\n').flatMap(line => {
    const item = line.trim().match(/^(?:[-*]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.+)$/);
    return item ? [{ text: item[2].slice(0, 240), checked: item[1] ? item[1] !== ' ' : null }] : [];
  }) : null;
  const goal = section('goal') ?? section('what') ?? section('user story');
  const brief = (goal ? goal.slice(goal.indexOf('\n') + 1) : sections[0]).trim().split(/\n\s*\n/, 1)[0];
  return { wave: wave ? Number(wave) : null, releaseChecks, brief: brief.slice(0, 280) };
}

async function progress(projectId: string, epicId: string, userId: string) {
  const readable = { agentRequestRole: null, deletedAt: null, AND: [issueReadAccessWhere(userId)] };
  const epic = await prisma.issue.findFirst({
    where: { ...readable, id: epicId, type: 'EPIC', projectId, project: { workspace: postWorkspaceAccessWhere(userId) } },
    select: {
      ...issueFields, workspaceId: true, description: true,
      project: { select: { workspaceId: true, statuses: { where: { isActive: true }, select: statusFields } } },
    },
  });
  if (!epic || epic.workspaceId !== epic.project.workspaceId) return null;
  const { workspaceId } = epic;
  const related = { ...readable, workspaceId, project: { workspaceId }, type: { not: 'MILESTONE' as const } };
  const relations = { in: ['BLOCKS', 'BLOCKED_BY'] } satisfies Prisma.IssueRelationWhereInput['relationType'];
  // Select issues, not edges. A direct parent and a PARENT relation can describe the same child.
  const children = await prisma.issue.findMany({
    where: {
      ...related, projectId, id: { not: epicId },
      OR: [{ parentId: epicId }, { sourceRelations: { some: { relationType: 'PARENT', targetIssueId: epicId } } }],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      ...issueFields, description: true,
      sourceRelations: {
        where: { relationType: relations, targetIssue: related },
        select: { relationType: true, targetIssue: { select: issueFields } },
      },
      targetRelations: {
        where: { relationType: relations, sourceIssue: related },
        select: { relationType: true, sourceIssue: { select: issueFields } },
      },
      pullRequests: {
        where: { repository: { ...repositoryAccessWhere(userId), projectId, isActive: true } },
        orderBy: { githubPrId: 'desc' },
        select: {
          githubPrId: true, state: true, repository: { select: { fullName: true } },
          checks: { select: { status: true } },
        },
      },
    },
  });

  const describe = (issue: Issue) => summary(issue, issue.projectId === projectId ? epic.project.statuses : []);
  const cards = children.map(child => {
    const dependsOn = new Map<string, ReturnType<typeof describe>>();
    const blocks = new Map<string, ReturnType<typeof describe>>();
    for (const { relationType, targetIssue } of child.sourceRelations) {
      (relationType === 'BLOCKS' ? blocks : dependsOn).set(targetIssue.id, describe(targetIssue));
    }
    for (const { relationType, sourceIssue } of child.targetRelations) {
      (relationType === 'BLOCKS' ? dependsOn : blocks).set(sourceIssue.id, describe(sourceIssue));
    }
    return {
      ...describe(child), ...workCard(child.description), dependsOn: [...dependsOn.values()], blocks: [...blocks.values()],
      pulls: child.pullRequests.map(pr => ({
        number: pr.githubPrId, state: pr.state, url: 'https://github.com/' + pr.repository.fullName + '/pull/' + pr.githubPrId,
        checks: pr.checks.length, passed: pr.checks.filter(check => check.status === 'SUCCESS').length,
      })),
    };
  });
  return { epic: { ...describe(epic), brief: workCard(epic.description).brief }, cards };
}

export type EpicProgress = NonNullable<Awaited<ReturnType<typeof progress>>>;

export async function GET(request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const user = await getCurrentUser();
  if (!user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { projectId } = await params;
  const epicId = new URL(request.url).searchParams.get('epicId');
  if (!epicId) return NextResponse.json({ error: 'Choose an epic' }, { status: 400 });
  const data = await progress(projectId, epicId, user.id);
  if (!data) return NextResponse.json({ error: 'Epic not found' }, { status: 404 });
  return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } });
}
