const { assert, test, load, readFileSync, resolve } = require('./helpers.cjs');
const yaml = require('js-yaml');

// A domain verified in the Resend account: a sender on any other domain is refused with 403.
const DEFAULT_SENDER = 'Collab <collab@updates.weezboo.com>';

// `response` may be a function that answers each request with the next response.
function fixture({ env = {}, response = new Response(JSON.stringify({ id: 'email-1' }), { status: 200 }), failure } = {}) {
  const calls = [];
  const logs = [];
  const api = load('src/lib/email.ts', {
    'server-only': {},
  }, {
    process: { env: { RESEND_API_KEY: 'test-resend-key', NEXT_PUBLIC_APP_URL: 'https://collab.example.test', ...env } },
    URL, AbortSignal,
    console: { error: (...args) => logs.push(args) },
    fetch: async (...args) => { calls.push(args); if (failure) throw failure; return typeof response === 'function' ? response() : response; },
  });
  return { ...api, calls, logs };
}

test('shared email sender uses Resend and the authorized Collab address', async () => {
  const f = fixture();
  const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Notification', html: '<p>Ready</p>', text: 'Ready' });
  assert.equal(result.success, true);
  assert.equal(result.messageId, 'email-1');
  assert.equal(f.calls.length, 1);
  const [url, options] = f.calls[0];
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer test-resend-key');
  const body = JSON.parse(options.body);
  assert.equal(body.from, DEFAULT_SENDER);
  assert.deepEqual(body.to, ['recipient@example.test']);
  assert.equal(body.text, 'Ready');
  assert.ok(options.signal instanceof AbortSignal);
});

test('the default sender is on updates.weezboo.com', async () => {
  // What a new deployment copies: the example shows the address Collab falls back to.
  const example = /^EMAIL_FROM="([^"]+)"$/m.exec(readFileSync(resolve(__dirname, '../../.env.example'), 'utf8'))?.[1];
  assert.equal(example, DEFAULT_SENDER);
  // Not set, and set to nothing, as the Swarm file forwards it when the deployment leaves it out.
  for (const EMAIL_FROM of [undefined, '', '   ']) {
    const f = fixture({ env: { EMAIL_FROM } });
    const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Notification', html: '<p>Ready</p>' });
    assert.equal(result.success, true);
    assert.equal(f.calls.length, 1);
    assert.equal(JSON.parse(f.calls[0][1].body).from, example);
  }
});

test('shared email sender only includes caller-supplied plain text', async () => {
  const html = '<scr<script>ipt>alert(1)</scr</script>ipt>';
  for (const text of [undefined, '', 'Ready']) {
    const f = fixture();
    const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Notification', html, text });
    assert.equal(result.success, true);
    assert.equal(f.calls.length, 1);
    const body = JSON.parse(f.calls[0][1].body);
    assert.equal(body.html, html);
    assert.equal(Object.hasOwn(body, 'text'), text !== undefined);
    assert.equal(body.text, text);
  }
});

test('missing credentials refuse delivery without contacting any provider', async () => {
  const f = fixture({ env: { RESEND_API_KEY: '' } });
  const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Invite', html: '<p>Invite</p>' });
  assert.equal(result.success, false);
  assert.equal(f.calls.length, 0);
  assert.equal(typeof result.error, 'string');
});

test('Swarm service forwards the Resend key and leaves the default sender to the library', async () => {
  const config = yaml.load(readFileSync(resolve(__dirname, '../../docker-compose.swarm.yml'), 'utf8'));
  const environment = Object.fromEntries(config.services.collab.environment.map(entry => {
    const separator = entry.indexOf('=');
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
  assert.equal(environment.RESEND_API_KEY, '${RESEND_API_KEY}');
  assert.equal(environment.EMAIL_FROM, '${EMAIL_FROM}');
  const f = fixture({ env: { EMAIL_FROM: '' } });
  const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Invite', html: '<p>Invite</p>' });
  assert.equal(result.success, true);
  assert.equal(JSON.parse(f.calls[0][1].body).from, DEFAULT_SENDER);
});

// A refused send: Resend's answer, what was sent, and the one line it must leave.
const token = '7f3c9a51e2d84b06a5c7';
const url = `https://collab.example.test/workspace-invitation/${token}`;
const email = { to: 'recipient@example.test', subject: 'Private subject', html: `<p>Accept: ${url}</p>`, text: 'Private text' };
const refused = 'The email service did not accept the message. Please retry from workspace invitations.';
const lines = f => f.logs.map(([line, fields]) => [line, { ...fields }]);
const send = async (status, answer, logged, sent = email, env = {}) => {
  const f = fixture({ env, response: answer instanceof Response ? answer : new Response(answer, { status }) });
  const result = await f.sendEmail(sent);
  assert.equal(result.success, false, answer);
  assert.equal(result.error, refused, answer);
  assert.equal(f.calls.length, 1, 'no automatic resend after rejection');
  // One line, with these fields and no other.
  assert.deepEqual(lines(f), [['Resend email request failed', logged]], String(answer));
};

test("a refused send logs the status and Resend's error name, never its message", async () => {
  // Resend's message is free text. It may repeat what it was sent, such as the subject, the token of a link or the
  // recipient, in another case and inside a longer word. So it is never logged, and nor is any other part of the answer.
  // The name is logged only when it is a short code of lower-case letters and underscores, and holds no value that was sent.
  // A name that is logged: with a message and without one, whatever else the answer holds.
  for (const [status, answer, name] of [
    // What Resend answers when the sender's domain is not verified.
    [403, '{"statusCode":403,"name":"validation_error","message":"The `weezboo.com` domain is not verified. Please, add and verify your domain."}',
      'validation_error'],
    // A message that repeats the subject, a token inside a longer word, the recipient and the key, each in another case.
    [422, JSON.stringify({ name: 'validation_error', message: 'Rejected xx7F3C9A51E2Dyy for RECIPIENT@EXAMPLE.TEST, "PRIVATE SUBJECT", key TEST-RESEND-KEY.' }),
      'validation_error'],
    [422, '{"name":"validation_error"}', 'validation_error'],
    [500, '{"statusCode":500,"name":"application_error","requestId":"private request id"}', 'application_error'],
    // A short code Resend does not document, and one of the greatest length that is logged.
    [422, '{"name":"unlisted_name"}', 'unlisted_name'],
    [422, `{"name":"${'a'.repeat(64)}"}`, 'a'.repeat(64)],
  ]) {
    await send(status, answer, { status, name });
  }
  // Only the status is logged when the answer holds no such name: another kind of name, no name, a body that is not JSON
  // or a body that cannot be read.
  for (const [status, answer, sent = email, env = {}] of [
    // Digits, capitals, a space, other characters, nothing, or more than 64 characters.
    [422, '{"name":"validation_error2"}'], [422, '{"name":"7f3c9a51e2d"}'], [422, '{"name":"Validation_Error"}'],
    [422, '{"name":"validation error"}'], [422, '{"name":"validation-error"}'], [422, '{"name":"recipient@example.test"}'],
    [422, `{"name":"${'a'.repeat(65)}"}`], [422, '{"name":""}'],
    // A name that is not text.
    [422, '{"name":123}'], [422, '{"name":["validation_error"]}'], [422, '{"name":null}'],
    [422, '{"message":"private provider detail"}'], [422, '{}'], [422, 'null'], [422, 'not JSON'], [502, ''],
    [502, new Response(new ReadableStream({ start(controller) { controller.error(new Error('private provider detail')); } }), { status: 502 })],
    // A name that is a value that was sent, when each is a short code: the key, the subject and a body.
    [422, '{"name":"collab_updates_weezboo"}', email, { RESEND_API_KEY: 'collab_updates_weezboo' }],
    [422, '{"name":"collab_updates_weezboo"}', email, { RESEND_API_KEY: 'Collab_Updates_Weezboo' }],
    [422, '{"name":"daily_summary"}', { ...email, subject: 'daily_summary' }],
    [422, '{"name":"daily_summary"}', { ...email, subject: 'Daily_Summary' }],
    [422, '{"name":"daily_summary"}', { ...email, text: 'daily_summary' }],
    [422, '{"name":"daily_summary"}', { ...email, html: 'daily_summary' }],
  ]) {
    await send(status, answer, { status }, sent, env);
  }
});

test('a name that holds a value that was sent is not logged, whatever its case or what stands between its letters', async () => {
  // A code can hold a whole value that was sent inside a longer name, such as the subject `daily_summary` in
  // `refused_daily_summary`. The value is then on the line, and criterion 2 says it never is. So a name is left out when
  // the letters of the key, the recipient, the subject or a body are in it in the same order, whatever their case and
  // whatever else either has between them.
  for (const [answer, sent = email, env = {}] of [
    // The subject: as the name, inside a longer name, in another case, with spaces for underscores, and with nothing.
    ['{"name":"daily_summary"}', { ...email, subject: 'Daily Summary' }],
    ['{"name":"refused_daily_summary"}', { ...email, subject: 'Daily Summary' }],
    ['{"name":"daily_summary_refused"}', { ...email, subject: 'daily summary' }],
    ['{"name":"refused_daily_summary_x"}', { ...email, subject: 'Daily, summary!' }],
    ['{"name":"refuseddailysummary"}', { ...email, subject: 'DaIlY sUmMaRy' }],
    // The key with its digits left out, the recipient, and both bodies. The letters of an HTML tag are letters too.
    ['{"name":"re_test_resend_key"}', email, { RESEND_API_KEY: 're_Test_Resend_Key_7351' }],
    ['{"name":"x_re_test_resend_key_x"}', email, { RESEND_API_KEY: 're_Test_Resend_Key_7351' }],
    ['{"name":"refused_recipient_example_test"}'],
    ['{"name":"refusedrecipientexampletest"}'],
    ['{"name":"refused_private_text"}'],
    ['{"name":"refusedprivatetext"}'],
    ['{"name":"refused_pprivatewordsp"}', { ...email, html: '<p>Private words</p>' }],
    ['{"name":"pprivatewordsp_refused"}', { ...email, html: '<p>Private words</p>' }],
    // A short value that a name Resend documents happens to hold.
    ['{"name":"validation_error"}', { ...email, subject: 'Error' }],
  ]) {
    await send(422, answer, { status: 422 }, sent, env);
  }
  // The names Resend documents are logged for the emails Collab sends: no value of theirs has its letters in one.
  const link = 'https://collab.weez.boo/weezboo/issues/CLB-1575';
  const label = 'CLB-1575: Collab email is refused by Resend: sender domain weezboo.com is not verified';
  for (const sent of [
    // The daily summary.
    { to: 'person@weezboo.com', subject: '1 issue in Collab is waiting for you',
      text: `Open the issue below to see what it needs from you.\n\n${label}\n${link}`,
      html: `<p>Open the issue below to see what it needs from you.</p><ul><li><a href="${link}">${label}</a></li></ul>` },
    { to: 'person@weezboo.com', subject: '11 issues in Collab are waiting for you', text: `Open each issue below to see what it needs from you.\n\n${label}\n${link}`, html: '<p>Open each issue below to see what it needs from you.</p>' },
    // The notice that a seat stopped.
    { to: 'person@weezboo.com', subject: 'CLB-1575: Collab Developer Key GLM is waiting for you to do something',
      text: `The run stopped. The next step is one only you can take.\n\n1. Open the issue.\n\nSee the issue: ${link}`,
      html: `<div style="font-family: Arial, sans-serif;"><p>The run stopped. The next step is one only you can take.</p><p>1. Open the issue.<a href="${link}">${link}</a></p></div>` },
    // An invitation, and an email without a plain text body.
    { to: 'person@weezboo.com', subject: 'Jo Bloggs invited you to join Acme',
      text: `Jo Bloggs invited you to join Acme on Collab.\n\nAccept invitation: ${url}\n\nThis invitation expires in 7 days.`,
      html: `<div style="font-family: Arial, sans-serif;"><h2>You've been invited to join Acme</h2><p>Jo Bloggs has invited you to collaborate on Collab.</p><p>Or copy and paste this URL into your browser:</p><a href="${url}">${url}</a></div>` },
    { to: 'person@weezboo.com', subject: 'Ready', html: '<p>Ready</p>' },
  ]) {
    for (const [status, name] of [
      [403, 'validation_error'], [401, 'missing_api_key'], [401, 'restricted_api_key'], [403, 'suspended_api_key'],
      [429, 'rate_limit_exceeded'], [500, 'application_error'], [503, 'service_unavailable'],
    ]) {
      await send(status, `{"name":"${name}","message":"private provider detail"}`, { status, name }, sent);
    }
  }
  // A value with no letters, such as a body of numbers, has nothing a name can hold.
  await send(403, '{"name":"validation_error"}', { status: 403, name: 'validation_error' }, { ...email, text: '123 456' });
});

test('unsuccessful headers report rejection without leaking provider details or retrying', async () => {
  for (const options of [
    { response: new Response(JSON.stringify({ message: 'private provider detail' }), { status: 403 }) },
    { response: new Response('not JSON', { status: 502 }) },
    { response: new Response(JSON.stringify({ id: 'email-1' }), { status: 429 }) },
  ]) {
    const f = fixture(options);
    const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Invite', html: '<p>Invite</p>' });
    assert.equal(result.success, false);
    assert.match(result.error, /did not accept/);
    assert.doesNotMatch(JSON.stringify([result, f.logs]), /private provider detail|test-resend-key/);
    assert.equal(f.calls.length, 1, 'no automatic resend after rejection');
  }
});

test('interrupted and malformed successful responses remain uncertain without retrying', async () => {
  for (const options of [
    ...[new Error('private provider detail'), new DOMException('private provider detail', 'TimeoutError')].map(error => ({
      response: new Response(new ReadableStream({ start(controller) { controller.error(error); } }), { status: 200 }),
    })),
    { response: new Response('private provider detail', { status: 200 }) },
    { response: new Response(null, { status: 204 }) },
    { response: new Response('{}', { status: 200 }) },
    { response: new Response('null', { status: 200 }) },
    ...[null, 123, {}, [], '', ' \t '].map(id => ({ response: new Response(JSON.stringify({ id }), { status: 200 }) })),
    { failure: new Error('private provider detail') },
    { failure: new DOMException('private provider detail', 'TimeoutError') },
  ]) {
    const f = fixture(options);
    const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Invite', html: '<p>Invite</p>' });
    assert.equal(result.success, false);
    assert.equal(result.error, 'Email delivery could not be confirmed. Check the recipient inbox before retrying.');
    assert.doesNotMatch(JSON.stringify([result, f.logs]), /private provider detail|test-resend-key/);
    assert.equal(f.calls.length, 1, 'no automatic resend after an uncertain result');
  }
});

test('invitation uses a canonical acceptance link and escapes names in HTML', async () => {
  for (const [scriptTag, imageTag] of [['script', 'img'], ['SCRIPT', 'IMG'], ['ScRiPt', 'ImG']]) {
    const f = fixture();
    await f.sendWorkspaceInvitationEmail({ to: 'recipient@example.test', inviterName: `<${imageTag} src=x onerror=evil()>`, workspaceName: `Team <${scriptTag}>bad()</${scriptTag}>`, invitationToken: 'token/with?characters' });
    assert.equal(f.calls.length, 1);
    const body = JSON.parse(f.calls[0][1].body);
    assert.match(body.html, /https:\/\/collab.example.test\/workspace-invitation\/token%2Fwith%3Fcharacters/);
    assert.doesNotMatch(body.html, /<(?:script|img)\b/i);
    assert.ok(body.html.includes(`&lt;${imageTag} src=x onerror=evil()&gt;`));
    assert.ok(body.html.includes(`Team &lt;${scriptTag}&gt;bad()&lt;/${scriptTag}&gt;`));
    assert.match(body.text, /https:\/\/collab.example.test\/workspace-invitation\/token%2Fwith%3Fcharacters/);
  }
});

test('invitation endpoint preserves access checks and pending links for rejected or uncertain delivery', async () => {
  for (const [permitted, providerResponse] of [
    [false, new Response('{"id":"email-1"}', { status: 200 })],
    [true, new Response('{"message":"private provider detail"}', { status: 403 })],
    [true, new Response(new ReadableStream({ start(controller) { controller.error(new Error('private provider detail')); } }), { status: 200 })],
    [true, new Response('private provider detail', { status: 200 })],
    [true, new Response('{}', { status: 200 })],
  ]) {
    const f = fixture({ response: providerResponse });
    const writes = [];
    const { POST } = load('src/app/api/workspaces/[workspaceId]/invitations/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) } },
      '@/lib/request-session': { getServerSession: async () => ({ user: { id: 'owner', name: 'Owner' } }) },
      '@/lib/auth-options': {}, 'node:crypto': { randomUUID: () => 'invitation-token' },
      '@/lib/email': f,
      '@/lib/permissions': { Permission: { INVITE_MEMBERS: 'invite' }, checkUserPermission: async () => ({ hasPermission: permitted }) },
      '@/lib/prisma': { prisma: {
        workspace: { findUnique: async () => ({ name: 'Workspace' }) },
        user: { findFirst: async () => null, findUnique: async () => null },
        workspaceInvitation: { findFirst: async () => null, create: async ({ data }) => { writes.push(data); return { id: 'invitation', ...data }; } },
      } },
    }, { console: { error() {} } });
    const response = await POST(new Request('https://collab.example.test/api/workspaces/workspace/invitations', {
      method: 'POST', body: JSON.stringify({ email: 'recipient@example.test' }),
    }), { params: Promise.resolve({ workspaceId: 'workspace' }) });
    assert.equal(response.status, permitted ? 201 : 403);
    assert.equal(writes.length, permitted ? 1 : 0);
    assert.equal(f.calls.length, permitted ? 1 : 0);
    if (permitted) {
      const result = await response.json();
      assert.equal(result.emailSent, false);
      assert.equal(result.status, 'pending');
      assert.equal(result.token, 'invitation-token');
      assert.equal(typeof result.emailDetails.error, 'string');
      if (providerResponse.ok) assert.match(result.emailDetails.error, /could not be confirmed/);
      assert.doesNotMatch(JSON.stringify(result), /private provider detail|test-resend-key/);
    }
  }
});

test('create and resend notifications preserve uncertain delivery without triggering another request', () => {
  const notifications = [];
  const calls = [];
  const hooks = load('src/components/workspace/components/invitation/hooks/useInvitations.ts', {
    '@tanstack/react-query': { useQueryClient: () => ({ invalidateQueries() {} }), useMutation: options => options },
    '@/hooks/use-toast': { useToast: () => ({ toast: notification => notifications.push(notification) }) },
  }, { fetch: (...args) => calls.push(args) });
  const error = 'Email delivery could not be confirmed. Check the recipient inbox before retrying.';
  for (const [name, recipient] of [
    ['useInviteMember', 'recipient@example.test'],
    ['useResendInvitation', { email: 'recipient@example.test' }],
  ]) {
    hooks[name]('workspace').onSuccess({ emailSent: false, emailDetails: { error } }, recipient);
    const notification = notifications.at(-1);
    assert.match(notification.title, /email unconfirmed/);
    assert.ok(notification.description.includes(error));
    assert.doesNotMatch(notification.description, /couldn't send|email not sent/);
    assert.equal(calls.length, 0);
  }
});
