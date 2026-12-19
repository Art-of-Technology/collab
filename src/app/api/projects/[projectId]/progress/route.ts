import type { Prisma } from '@prisma/client';
import DOMPurify from 'isomorphic-dompurify';
import { marked } from 'marked';
import { NextResponse } from 'next/server';
import { commentHtml } from '@/lib/comment-html';
import { repositoryAccessWhere } from '@/lib/github/access';
import { issueReadAccessWhere } from '@/lib/issue-finder';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { prisma } from '@/lib/prisma';
import { isDone, legacyStatusLabel, matchLegacyStatus } from '@/lib/project-overview';
import { getCurrentUser } from '@/lib/session';

const statusFields = { projectId: true, name: true, displayName: true, category: true, isFinal: true };
const issueFields = {
  id: true, issueKey: true, title: true, projectId: true, status: true, statusValue: true, statusId: true,
  projectStatus: { select: statusFields },
  project: { select: { statuses: { where: { isActive: true }, select: statusFields } } },
} satisfies Prisma.IssueSelect;
type Issue = Prisma.IssueGetPayload<{ select: typeof issueFields }>;

function describe(issue: Issue) {
  const legacy = issue.statusId ? '' : legacyStatusLabel(issue);
  const linked = issue.projectStatus?.projectId === issue.projectId ? issue.projectStatus : null;
  const status = issue.statusId ? linked : matchLegacyStatus(legacy, issue.project.statuses);
  const cancelled = [status?.name, status?.displayName, legacy].some(label => /^cancell?ed$/i.test(label?.trim() ?? ''));
  const category = status ? status.category ?? (status.isFinal ? 'done' : 'todo')
    : isDone({ ...issue, projectStatus: null }) ? 'done' : legacy.toLowerCase().replace(/[\s-]+/g, '_');
  const group = cancelled ? 'cancelled'
    : category === 'blocked' || category === 'in_review' || category === 'in_progress' || category === 'done' ? category : 'todo';
  return {
    id: issue.id, issueKey: issue.issueKey, title: issue.title, group,
    status: status?.displayName || legacy || 'No status',
  } as const;
}

const heading = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const checkbox = 'input[type="checkbox"]';

function checkText(box: HTMLInputElement) {
  const label = box.closest('label') ?? box.labels?.[0];
  const row = label?.textContent?.trim() ? label : box.closest('li,p');
  if (!row) return box.nextSibling?.textContent?.trim() ?? '';
  const boxes = [...row.querySelectorAll(checkbox)];
  if (boxes.length < 2) return row.textContent?.trim() ?? '';
  const range = box.ownerDocument.createRange();
  range.selectNodeContents(row);
  range.setStartAfter(box);
  const next = boxes[boxes.indexOf(box) + 1];
  if (next) range.setEndBefore(next);
  return range.toString().trim();
}

function numberedStep(node: Element, text: string, label: string) {
  if (node.tagName === 'P') {
    if (node.closest('li') && !node.matches('ol > li > p')) return;
    const marker = label.match(/^\d+[.)]\s+/);
    const first = node.matches('ol > li > p:first-child') && !node.previousSibling?.textContent?.trim();
    if ((marker || first) && !node.querySelector(checkbox)) return text.slice(marker?.[0].length ?? 0);
    return;
  }
  if (node.parentElement?.tagName !== 'OL') return;
  const block = node.querySelector('p,' + checkbox);
  if (!block) return text;
  const boundary = block.closest('p,label');
  if (!boundary) return;
  const lead = node.ownerDocument.createRange();
  lead.selectNodeContents(node);
  lead.setEndBefore(boundary);
  return lead.toString().trim();
}

// A rendered task box records a result. Ordinary numbered instructions only describe the plan.
function workCard(description: string | null) {
  if (!description) return { wave: null, releaseChecks: null, brief: '' };
  const html = description.includes('<') ? commentHtml(description, null, true)
    : marked.parse(description, { async: false, gfm: true, breaks: true });
  const body = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
  for (const sample of body.querySelectorAll(
    'pre, code input, blockquote, q, details:not([open]), [aria-hidden="true" i], .hidden, .invisible, .opacity-0, .sr-only'
  )) sample.remove();
  for (const br of body.querySelectorAll('br')) br.replaceWith('\n');
  let section = '';
  let exampleDepth = 0;
  let wave: number | null = null;
  let release = false;
  let explicit = false;
  let brief = '';
  const items: { section: string; text: string; checked: boolean | null }[] = [];
  for (const node of body.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,' + checkbox)) {
    if (node.closest('code')) continue;
    const depth = node.tagName.startsWith('H') ? Number(node.tagName[1]) : 0;
    if (exampleDepth && (!depth || depth > exampleDepth)) continue;
    if (node.tagName === 'INPUT') {
      const box = node as HTMLInputElement;
      items.push({ section, text: checkText(box).slice(0, 240), checked: box.checked });
      continue;
    }
    const item = node.tagName === 'LI';
    if (item) for (const nested of node.querySelectorAll('ol,ul')) nested.remove();
    const text = node.textContent?.trim() ?? '';
    let label = text;
    if (node.querySelector('code')) {
      const plain = node.cloneNode(true) as Element;
      for (const code of plain.querySelectorAll('code')) code.replaceWith('…');
      label = plain.textContent?.trim() ?? '';
    }
    if (depth) {
      section = heading(label);
      exampleDepth = /^examples?\b/.test(section) ? depth : 0;
      if (section === 'release checks') explicit = true;
      continue;
    }
    if (!text) continue;
    const step = numberedStep(node, text, label);
    if (step) items.push({ section, text: step.slice(0, 240), checked: null });
    if (!item && node.closest('li')) continue;
    if (!item && ['work card', 'what'].includes(section) && heading(label.slice(label.lastIndexOf('\n') + 1)) === 'check after deploy') {
      if (!brief && section === 'what') brief = text.slice(0, text.lastIndexOf('\n') + 1).trim().slice(0, 280);
      section = 'check after deploy';
      continue;
    }
    if (!brief && ['', 'goal', 'what', 'user story', 'summary'].includes(section)) brief = text.slice(0, 280);
    if (item && section === 'work card') {
      const value = text.match(/^Wave:\s*(\d{1,4})\b/i);
      if (value) wave = Number(value[1]);
      if (/^Kind:\s*release$/i.test(label)) release = true;
    }
  }
  const releaseChecks = release || explicit ? items.filter(({ section, checked }) =>
    section === 'release checks' || (release && (section === 'check after deploy' || section === 'done when' ||
      (section === 'work card' && checked !== null)))
  ).map(({ text, checked }) => ({ text, checked })) : null;
  return { wave, releaseChecks, brief };
}

async function progress(projectId: string, epicId: string, userId: string) {
  const readable = { agentRequestRole: null, deletedAt: null, AND: [issueReadAccessWhere(userId)] };
  const scope = await prisma.issue.findFirst({
    where: { ...readable, id: epicId, type: 'EPIC', projectId, project: { workspace: postWorkspaceAccessWhere(userId) } },
    select: { workspaceId: true },
  });
  if (!scope) return null;
  const { workspaceId } = scope;
  const related = { ...readable, workspaceId, project: { workspaceId } };
  const relations = { in: ['BLOCKS', 'BLOCKED_BY'] } satisfies Prisma.IssueRelationWhereInput['relationType'];
  // Select issues, not edges. A direct parent and a PARENT relation can describe the same child.
  const issues = await prisma.issue.findMany({
    where: {
      ...related, projectId, type: { not: 'MILESTONE' },
      OR: [{ id: epicId }, { parentId: epicId }, { sourceRelations: { some: { relationType: 'PARENT', targetIssueId: epicId } } }],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      ...issueFields, type: true, description: true,
      sourceRelations: {
        where: { relationType: relations, targetIssue: related },
        select: { relationType: true, targetIssue: { select: issueFields } },
      },
      targetRelations: {
        where: { relationType: relations, sourceIssue: related },
        select: { relationType: true, sourceIssue: { select: issueFields } },
      },
      pullRequests: {
        where: { issueId: { not: epicId }, repository: { ...repositoryAccessWhere(userId), projectId, isActive: true } },
        orderBy: { githubPrId: 'desc' },
        select: {
          githubPrId: true, state: true, repository: { select: { fullName: true } },
          checks: { select: { status: true, conclusion: true } },
        },
      },
    },
  });

  const epic = issues.find(issue => issue.id === epicId);
  if (epic?.type !== 'EPIC') return null;
  function projectIssue(issue: typeof issues[number]) {
    const dependsOn = new Map<string, ReturnType<typeof describe>>();
    const blocks = new Map<string, ReturnType<typeof describe>>();
    for (const { relationType, targetIssue } of issue.sourceRelations) {
      (relationType === 'BLOCKS' ? blocks : dependsOn).set(targetIssue.id, describe(targetIssue));
    }
    for (const { relationType, sourceIssue } of issue.targetRelations) {
      (relationType === 'BLOCKS' ? dependsOn : blocks).set(sourceIssue.id, describe(sourceIssue));
    }
    return {
      ...describe(issue), ...workCard(issue.description), dependsOn: [...dependsOn.values()], blocks: [...blocks.values()],
    };
  }
  const cards = issues.filter(issue => issue.id !== epicId).map(child => ({
    ...projectIssue(child),
    pulls: child.pullRequests.map(pr => ({
      number: pr.githubPrId, state: pr.state, url: 'https://github.com/' + pr.repository.fullName + '/pull/' + pr.githubPrId,
      // A completed GitHub run stores SUCCESS regardless of its conclusion.
      checks: pr.checks.length,
      passed: pr.checks.filter(check => check.status === 'SUCCESS' && check.conclusion === 'success').length,
      unverified: pr.checks.filter(check => check.status === 'SUCCESS' && !check.conclusion).length,
    })),
  }));
  return { epic: projectIssue(epic), cards };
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
