// CLB-1301: every OpenAI text call asks for the one current model (Cem's pick,
// gpt-6.2-sol), with the parameters that model accepts. GPT-6.x reasoning models
// answer 400 to `max_tokens`, to any `temperature` but the default and to
// reasoning effort `none`, and count their hidden reasoning against
// `max_completion_tokens`. These short text tasks ask for low reasoning effort.
const { test, assert, load } = require('./helpers.cjs');
const { NextResponse } = require('next/server');

const MODEL = 'gpt-6.2-sol';
const REASONING_EFFORT = 'low';
const REASONING_ROOM = 16_000;

// Checks one request body sent to OpenAI's Chat Completions.
function assertRequest(body, label, visibleTokens) {
  assert.equal(body.model, MODEL, `${label}: model`);
  assert.equal(body.reasoning_effort, REASONING_EFFORT, `${label}: reasoning effort`);
  assert.ok(!('temperature' in body), `${label}: sends no temperature`);
  assert.ok(!('max_tokens' in body), `${label}: sends no max_tokens`);
  if (visibleTokens) {
    assert.ok(body.max_completion_tokens >= visibleTokens + REASONING_ROOM,
      `${label}: max_completion_tokens ${body.max_completion_tokens} leaves room for reasoning`);
  }
}

// A stand-in for the OpenAI SDK that records each request and answers `reply`.
function fakeOpenAI(reply = 'answer') {
  const calls = [];
  class OpenAI {
    chat = { completions: { create: async body => {
      calls.push(body);
      if (body.stream) return (async function* () { yield { choices: [{ delta: { content: reply } }] }; })();
      return { choices: [{ message: { content: typeof reply === 'function' ? reply(body) : reply } }] };
    } } };
  }
  return { calls, module: { default: OpenAI } };
}

const signedIn = { getCurrentUser: async () => ({ id: 'alice' }) };
const quiet = { log() {}, error() {}, warn() {} };

test('the shared constant names the current OpenAI text model', () => {
  const shared = load('src/lib/ai/openai-model.ts');
  assert.equal(shared.OPENAI_TEXT_MODEL, MODEL);
  assert.equal(shared.OPENAI_REASONING_EFFORT, REASONING_EFFORT);
  assert.ok(shared.openAIOutputLimit(100) >= 100 + REASONING_ROOM);
});

test('Improve sends the current model with low reasoning effort and no temperature', async () => {
  const sent = [];
  const axios = { default: { post: async (url, body) => { sent.push(body); return { data: { choices: [{ message: { content: 'This sentence has two mistakes.' } }] } }; } } };
  const route = load('src/app/api/ai/improve/route.ts', { axios, '@/lib/session': signedIn, 'next/server': { NextResponse } },
    { process: { env: { OPENAI_API_KEY: 'test' } }, console: quiet });
  const response = await route.POST(new Request('https://fixture.test', { method: 'POST', body: JSON.stringify({ text: 'this sentense have two mistake' }) }));
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
  assertRequest(sent[0], 'improve');
});

test('Shorten sends the current model with low reasoning effort and no temperature', async () => {
  const sent = [];
  const axios = { default: { post: async (url, body) => { sent.push(body); return { data: { choices: [{ message: { content: '{"message":"Short.","category":"Update","invalid_content":false}' } }] } }; } } };
  const route = load('src/app/api/ai/shorten/route.ts', { axios, '@/lib/session': signedIn, 'next/server': { NextResponse } },
    { process: { env: { OPENAI_API_KEY: 'test' } }, console: quiet });
  const response = await route.POST(new Request('https://fixture.test', { method: 'POST', body: JSON.stringify({ text: 'a long update about the work' }) }));
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
  assertRequest(sent[0], 'shorten');
});

test('summaries fall back to OpenAI with the current model and a reasoning-sized cap', async () => {
  const openai = fakeOpenAI('Summary');
  const prisma = {
    workspace: { findFirst: async () => ({ id: 'workspace' }) },
    issue: { findMany: async () => [{ id: 'i', title: 'Fix it', issueKey: 'A-1', status: 'open', priority: 'high', type: 'BUG', assignee: null }] },
  };
  const route = load('src/app/api/ai/summarize/route.ts', { '@/lib/session': signedIn, '@/lib/prisma': { prisma }, 'next/server': { NextResponse },
    '@anthropic-ai/sdk': { default: class {} }, openai: openai.module }, { process: { env: { OPENAI_API_KEY: 'test' } }, console: quiet });
  const response = await route.POST(new Request('https://fixture.test', { method: 'POST', body: JSON.stringify({ workspaceId: 'workspace', type: 'issues', issueIds: ['i'] }) }));
  assert.equal(response.status, 200);
  assert.equal(openai.calls.length, 1);
  assertRequest(openai.calls[0], 'summarize', 1024);
});

test('every content-generator call sends the current model and a reasoning-sized cap', async () => {
  const openai = fakeOpenAI(body => body.response_format ? '{"summary":"ok","findings":{"security":[],"bugs":[],"performance":[],"codeQuality":[],"suggestions":[]}}' : 'text');
  const { AIContentGenerator } = load('src/lib/ai/content-generator.ts', { openai: openai.module, '@prisma/client': { IssueType: {}, AIPRReviewSeverity: {} } },
    { process: { env: { OPENAI_API_KEY: 'test' } }, console: quiet });
  const generator = new AIContentGenerator();
  const issues = [{ title: 'Add export', type: 'TASK' }, { title: 'Fix crash', type: 'BUG' }];
  const calls = [
    ['enhanceIssueTitle', 100, () => generator.enhanceIssueTitle('fix thing')],
    ['generateIssueSummary', 200, () => generator.generateIssueSummary('fix thing', 'details', 'BUG')],
    ['generateVersionChangelog', 1500, () => generator.generateVersionChangelog(issues)],
    ['generateVersionSummary', 300, () => generator.generateVersionSummary(issues)],
    ['generateDeploymentNotes', 150, () => generator.generateDeploymentNotes(issues, 'production')],
    ['generatePRReview', 2000, () => generator.generatePRReview('+a', 'Title', 'Body', ['a.ts'])],
  ];
  for (const [label, visible, call] of calls) {
    const before = openai.calls.length;
    await call();
    assert.equal(openai.calls.length, before + 1, `${label}: one OpenAI call`);
    assertRequest(openai.calls[before], label, visible);
  }
});

test('changelog generation sends the current model for the changelog and its summary', async () => {
  const openai = fakeOpenAI('Changelog');
  const repo = { id: 'own' };
  const version = { id: 'v-own', version: '1.0.0', issues: [{ issue: { issueKey: 'A-1', title: 'Feature', type: 'TASK' } }] };
  const prisma = { repository: { findFirst: async () => repo }, release: { findFirst: async () => null },
    version: { findFirst: async () => version, update: async () => ({}) }, commit: { findMany: async () => [] }, pullRequest: { findMany: async () => [] } };
  const route = load('src/app/api/github/repositories/[repositoryId]/generate-changelog/route.ts', { '@/lib/prisma': { prisma }, '@/lib/session': signedIn,
    '@/lib/github/access': { repositoryAccessWhere: () => ({}) }, '@/lib/github/version-access': { versionAccessWhere: () => ({}) },
    'next/server': { NextResponse }, zod: require('zod'), openai: openai.module }, { process: { env: {} }, console: quiet });
  const response = await route.POST(new Request('https://fixture.test', { method: 'POST', body: JSON.stringify({ versionId: 'v-own' }) }), { params: Promise.resolve({ repositoryId: 'own' }) });
  assert.equal(response.status, 200);
  assert.equal(openai.calls.length, 2);
  assertRequest(openai.calls[0], 'changelog', 2500);
  assertRequest(openai.calls[1], 'changelog summary', 150);
});

test('the OpenAI assistant sends the current model, streaming or not', async () => {
  const openai = fakeOpenAI('Hello');
  const agent = { slug: 'default', systemPrompt: 'You help.' };
  const { AgentAssistant } = load('src/lib/ai/assistant.ts', { openai: openai.module, '@anthropic-ai/sdk': { default: class {} },
    './agents/registry': { getAgent: async () => agent, getDefaultAgent: async () => agent } }, { process: { env: { OPENAI_API_KEY: 'test' } }, console: quiet });
  const assistant = new AgentAssistant({ provider: 'openai' });
  const context = { user: { id: 'alice', name: 'Alice', email: 'alice@example.test' }, workspace: { id: 'workspace', name: 'Workspace' } };
  const reply = await assistant.chat('hi', context);
  assert.equal(reply.content, 'Hello');
  let streamed = '';
  for await (const chunk of assistant.streamResponse('hi', context)) streamed += chunk;
  assert.equal(streamed, 'Hello');
  assert.equal(openai.calls.length, 2);
  assertRequest(openai.calls[0], 'assistant chat', 2048);
  assertRequest(openai.calls[1], 'assistant stream', 2048);
});
