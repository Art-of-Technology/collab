import type { Prisma } from '@prisma/client';
import DOMPurify from 'isomorphic-dompurify';
import { marked } from 'marked';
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
  project: { select: { workspaceId: true, statuses: { where: { isActive: true }, select: statusFields } } },
} satisfies Prisma.IssueSelect;
type Issue = Prisma.IssueGetPayload<{ select: typeof issueFields }>;

function describe(issue: Issue) {
  const legacy = legacyStatusLabel(issue);
  const linked = issue.projectStatus?.projectId === issue.projectId ? issue.projectStatus : null;
  const status = issue.statusId ? linked : resolveLegacyStatus(legacy, issue.project.statuses);
  const name = (status?.name ?? legacy).toLowerCase();
  const cancelledStatus = /^cancell?ed$/.test(name);
  const cancelled = cancelledStatus || (!issue.statusId && /^cancell?ed$/i.test(legacy));
  const active = status?.category ?? name.replace(/[\s-]+/g, '_');
  const group = cancelled ? 'cancelled' : isDone({ ...issue, projectStatus: status }) ? 'done'
    : active === 'blocked' ? 'blocked' : ['in_review', 'code_review'].includes(active) ? 'in_review'
      : active === 'in_progress' ? 'in_progress' : 'todo';
  return {
    id: issue.id, issueKey: issue.issueKey, title: issue.title, group,
    status: cancelled && !cancelledStatus ? 'Cancelled' : status?.displayName || legacy || 'No status',
  } as const;
}

// Most CLI cards need only Markdown tokens. Use the visible editor DOM for HTML and task boxes.
function* workBlocks(description: string) {
  if (!description.includes('<') && !/\[[ x]\]/i.test(description)) {
    for (const block of marked.lexer(description, { gfm: true })) {
      if (block.type === 'heading' || block.type === 'paragraph') {
        yield { type: block.type, text: stripHtmlTags(marked.Parser.parseInline(block.tokens ?? [])).trim(), checked: null };
      } else if (block.type === 'list') {
        for (const item of block.items) {
          yield { type: 'item', text: stripHtmlTags(marked.Parser.parse(item.tokens)).trim(), checked: null };
        }
      }
    }
    return;
  }
  const body = DOMPurify.sanitize(commentHtml(description, null, true), { RETURN_DOM_FRAGMENT: true });
  for (const sample of body.querySelectorAll('pre, blockquote, code input')) sample.remove();
  for (const br of body.querySelectorAll('br')) br.replaceWith('\n');
  for (const node of body.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li')) {
    const text = node.textContent?.trim();
    if (!text) continue;
    if (node.tagName === 'LI') {
      const box = node.querySelector<HTMLInputElement>('input[type="checkbox"]');
      const checked = box?.closest('li') === node ? box.checked
        : node.matches('[data-type="taskItem"][data-checked]') ? node.getAttribute('data-checked') === 'true' : null;
      yield { type: 'item', text, checked };
    } else if (!node.closest('li')) {
      yield { type: node.tagName === 'P' ? 'paragraph' : 'heading', text, checked: null };
    }
  }
}

// A rendered task box records a result. Ordinary numbered instructions only describe the plan.
function workCard(description: string | null) {
  if (!description) return { wave: null, releaseChecks: null, brief: '' };
  let section = '';
  let wave: number | null = null;
  let release = false;
  let explicit = false;
  let brief = '';
  const items: { section: string; text: string; checked: boolean | null }[] = [];
  for (const { type, text, checked } of workBlocks(description)) {
    if (type === 'heading') {
      section = text.toLowerCase();
      if (section === 'release checks') explicit = true;
    } else if (type === 'paragraph') {
      if (/(^|\n)check after deploy:$/i.test(text)) section = 'check after deploy';
      else if (!brief && ['', 'goal', 'what', 'user story'].includes(section)) brief = text.slice(0, 280);
    } else {
      if (section === 'work card') {
        const value = text.match(/^Wave:\s*(\d{1,4})\b/i);
        if (value) wave = Number(value[1]);
        if (/^Kind:\s*release$/i.test(text)) release = true;
      }
      items.push({ section, text: text.slice(0, 240), checked });
    }
  }
  const plan = items.some(item => item.section === 'check after deploy') ? 'check after deploy' : 'done when';
  const releaseChecks = release || explicit ? items.filter(item =>
    item.section === 'release checks' || (release && (item.checked !== null || (!explicit && item.section === plan)))
  ).map(({ text, checked }) => ({ text, checked })) : null;
  return { wave, releaseChecks, brief };
}

async function progress(projectId: string, epicId: string, userId: string) {
  const readable = { agentRequestRole: null, deletedAt: null, AND: [issueReadAccessWhere(userId)] };
  const epic = await prisma.issue.findFirst({
    where: { ...readable, id: epicId, type: 'EPIC', projectId, project: { workspace: postWorkspaceAccessWhere(userId) } },
    select: { ...issueFields, workspaceId: true, description: true },
  });
  if (!epic || epic.workspaceId !== epic.project.workspaceId) return null;
  const { workspaceId } = epic;
  const related = { ...readable, workspaceId, project: { workspaceId } };
  const relations = { in: ['BLOCKS', 'BLOCKED_BY'] } satisfies Prisma.IssueRelationWhereInput['relationType'];
  // Select issues, not edges. A direct parent and a PARENT relation can describe the same child.
  const children = await prisma.issue.findMany({
    where: {
      ...related, projectId, id: { not: epicId }, type: { not: 'MILESTONE' },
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
          checks: { select: { status: true, conclusion: true } },
        },
      },
    },
  });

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
        // A completed GitHub run stores SUCCESS regardless of its conclusion.
        checks: pr.checks.length,
        passed: pr.checks.filter(check => check.status === 'SUCCESS' && check.conclusion === 'success').length,
        unverified: pr.checks.filter(check => check.status === 'SUCCESS' && !check.conclusion).length,
      })),
    };
  });
  return { epic: { ...describe(epic), ...workCard(epic.description) }, cards };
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
