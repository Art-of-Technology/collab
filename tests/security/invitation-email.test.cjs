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

// Every run of four letters or digits in a text, whatever its case.
function piecesOf(text) {
  return Array.from(text.matchAll(/[\p{L}\p{N}]{4,}/giu), ([run]) => run.toLowerCase())
    .flatMap(run => Array.from({ length: run.length - 3 }, (_, at) => run.slice(at, at + 4)));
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

test("a refused send logs Resend's error name and message and nothing of the request", async () => {
  // The body Resend answers when the sender's domain is not verified.
  const refusal = { statusCode: 403, name: 'validation_error', message: 'The weezboo.com domain is not verified. Please verify the domain by adding the DNS records to your domain.' };
  const f = fixture({ response: new Response(JSON.stringify(refusal), { status: 403 }) });
  const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Private subject', html: '<p>Private body</p>', text: 'Private text' });
  assert.equal(result.success, false);
  assert.equal(result.error, 'The email service did not accept the message. Please retry from workspace invitations.');
  assert.equal(f.calls.length, 1);
  // One line, with the status and Resend's own two fields: no other field of the body and nothing of the request.
  assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
    'Resend email request failed', { status: 403, name: 'validation_error', message: refusal.message },
  ]]);
  assert.doesNotMatch(JSON.stringify(f.logs), /recipient@example\.test|Private subject|Private body|Private text|test-resend-key/);
});

test('a refusal that repeats what was sent is logged with that removed', async () => {
  // Resend may answer with the key, the recipient, the subject or a body it refused. Each is cut out of the message;
  // the rest stays. A name that is not an error name is left out.
  // "Rejected" goes as well: it shares four letters in a row, "eject", with the subject, and nothing tells an ordinary
  // word that shares a piece with the email from a fragment inside a longer word.
  const f = fixture({ response: new Response(JSON.stringify({
    statusCode: 422, name: 'validation_error for test-resend-key',
    message: 'Rejected recipient@example.test, "Private subject", <p>Private body</p> and Private text',
  }), { status: 422 }) });
  const result = await f.sendEmail({ to: 'recipient@example.test', subject: 'Private subject', html: '<p>Private body</p>', text: 'Private text' });
  assert.equal(result.success, false);
  assert.equal(result.error, 'The email service did not accept the message. Please retry from workspace invitations.');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
    'Resend email request failed', { status: 422, name: '[removed]', message: '[removed] [removed], "[removed]", [removed] and [removed]' },
  ]]);
});

test('a refusal that repeats a fragment of what was sent is logged with that removed', async () => {
  // Resend may repeat part of what it was sent, such as the token of an invitation link that is in both bodies, without
  // repeating a body in full. The word that holds such a piece is cut out, whatever its case and whatever is glued to it.
  // Nothing tells a fragment inside a longer word from an ordinary word that shares four letters in a row with the email,
  // so "Validation" goes too when the subject is "Notification".
  const url = 'https://collab.example.test/workspace-invitation/7f3c9a51e2d84b06a5c7';
  const email = { to: 'recipient@example.test', subject: 'Notification', html: `<p>Accept: ${url}</p>`, text: `Accept: ${url}` };
  for (const [message, logged] of [
    ['The token 7f3c9a51e2d is not allowed.', 'The token [removed] is not allowed.'],
    ['The token 7F3C9A51E2D is not allowed.', 'The token [removed] is not allowed.'],
    // Quotes and a full stop glued to the piece go with it.
    ['Invalid "token": "7f3c9a51e2d8".', 'Invalid "token": [removed]'],
    ['Validation is rejected.', '[removed] is rejected.'],
  ]) {
    const f = fixture({ response: new Response(JSON.stringify({
      statusCode: 422, name: 'validation_error', message: `${message} Key test-resend-KEY too.`,
    }), { status: 422 }) });
    const result = await f.sendEmail(email);
    assert.equal(result.success, false);
    assert.equal(result.error, 'The email service did not accept the message. Please retry from workspace invitations.');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
      'Resend email request failed', { status: 422, name: 'validation_error', message: `${logged} Key [removed] too.` },
    ]]);
    assert.doesNotMatch(JSON.stringify(f.logs), /7f3c9a51e2d|resend-key/i);
  }
});

test('a refusal that repeats a fragment of what was sent inside a longer word is logged with that removed', async () => {
  // Found in review: a word of Resend's reply that holds a piece of what was sent inside it is not itself in the request,
  // and stayed on the line. The whole word goes now, in the name as in the message.
  const url = 'https://collab.example.test/workspace-invitation/7f3c9a51e2d84b06a5c7';
  const email = { to: 'recipient@example.test', subject: 'Notification', html: `<p>Accept: ${url}</p>`, text: `Accept: ${url}` };
  for (const [name, loggedName, message, loggedMessage] of [
    ['validation_error', 'validation_error', 'The token xx7f3c9a51e2dyy is not allowed.', 'The token [removed] is not allowed.'],
    ['xx7f3c9a51e2dyy', '[removed]', 'Not allowed.', 'Not allowed.'],
    // The key, the recipient, the subject and a body, each inside a longer word and in another case. What is glued to
    // the word goes with it. The key, the recipient and the subject are whole values, which are cut out whatever their
    // case, so the letters glued to their ends stay, as they did before in the same case.
    ['validation_error', 'validation_error', 'Key XTEST-RESEND-KEYX, to xRECIPIENT@EXAMPLE.TESTx, about NOTIFICATIONS, from ACCEPTED.',
      'Key X[removed]X, to x[removed]x, about [removed]S, from [removed]'],
  ]) {
    const f = fixture({ response: new Response(JSON.stringify({ statusCode: 422, name, message }), { status: 422 }) });
    const result = await f.sendEmail(email);
    assert.equal(result.success, false);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
      'Resend email request failed', { status: 422, name: loggedName, message: loggedMessage },
    ]], message);
  }
});

test('no piece of four letters or digits of what was sent stays on the line, wherever Resend puts it', async () => {
  // Whatever Resend repeats of what was sent: whole or in part, in another case, inside a longer word, in the name or in
  // the message. Checked on the line that is written, not against one expected wording.
  const url = 'https://collab.example.test/workspace-invitation/7f3c9a51e2d84b06a5c7';
  const email = { to: 'recipient@example.test', subject: 'Notification', html: `<p>Accept: ${url} Grüezi</p>`, text: `Accept: ${url} Grüezi` };
  const sent = ['test-resend-key', email.to, email.subject, email.text, email.html].map(part => part.toLowerCase());
  const sender = DEFAULT_SENDER.toLowerCase();
  // The pieces on the line that what was sent holds and the sender address does not.
  const leaked = fields => [...new Set(piecesOf(JSON.stringify(fields)))]
    .filter(piece => !sender.includes(piece) && sent.some(part => part.includes(piece)));
  const refusals = [];
  for (const source of ['7f3c9a51e2d84b06a5c7', email.to, email.subject, 'test-resend-key', 'Accept', 'Grüezi']) {
    for (const start of [0, 3]) for (const length of [4, 7, 12]) for (const wrap of ['', 'xx', '7q']) for (const upper of [false, true]) {
      const raw = source.slice(start, start + length);
      if (raw.length < length) continue;
      const piece = upper ? raw.toUpperCase() : raw;
      refusals.push({ statusCode: 422, name: `${wrap}${piece}${wrap}`, message: `Value ${wrap}${piece}${wrap} refused.` });
    }
  }
  // 25 pieces of the six sources, each bare, inside letters and inside letters and a digit, as sent and in capitals.
  const total = refusals.length;
  assert.equal(total, 150);
  const f = fixture({ response: () => new Response(JSON.stringify(refusals.shift()), { status: 422 }) });
  for (const refusal of [...refusals]) {
    assert.equal((await f.sendEmail(email)).success, false);
    const [line, fields] = f.logs.at(-1);
    // How a refused piece is cut out may differ: a whole value leaves what is glued to it, as in "xx[removed]xx".
    assert.deepEqual([line, fields.status, fields.name], ['Resend email request failed', 422, '[removed]'], JSON.stringify(refusal));
    assert.deepEqual(leaked(fields), [], JSON.stringify(refusal));
  }
  assert.equal(f.calls.length, total);
});

test("Resend's documented error names are logged although the email shares letters with them", async () => {
  // Every Collab email says "invitation" or "notifications", which share four letters in a row with "validation". A name
  // Resend documents is a constant of its own and not correspondence, so it stays. Any other name follows the rule for
  // pieces of what was sent.
  const email = { to: 'recipient@example.test', subject: 'Validation error',
    html: '<p>A validation error: the rate limit was exceeded by the api key.</p>', text: 'A validation error: the rate limit was exceeded by the api key.' };
  for (const [name, logged] of [
    ['validation_error', 'validation_error'], ['restricted_api_key', 'restricted_api_key'], ['rate_limit_exceeded', 'rate_limit_exceeded'],
    ['validation_failure', '[removed]'], ['exceeded_limit', '[removed]'], ['unlisted_name', 'unlisted_name'],
  ]) {
    const f = fixture({ response: new Response(JSON.stringify({ statusCode: 422, name, message: 'Not allowed.' }), { status: 422 }) });
    await f.sendEmail(email);
    assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
      'Resend email request failed', { status: 422, name: logged, message: 'Not allowed.' },
    ]], name);
  }
});

test('the error name is logged only when it is an error name', async () => {
  // Lowercase letters, digits and underscores, and no piece of what was sent, also inside a longer word. Anything else
  // is left out.
  const url = 'https://collab.example.test/workspace-invitation/7f3c9a51e2d84b06a5c7';
  for (const [name, logged] of [
    ['validation_error', 'validation_error'], ['internal_server_error', 'internal_server_error'], ['missing_api_key', 'missing_api_key'],
    ['Validation Error', '[removed]'], ['validation error', '[removed]'], ['validation-error', '[removed]'],
    ['7f3c9a51e2d', '[removed]'], ['xx7f3c9a51e2dyy', '[removed]'], ['invitation', '[removed]'], ['', '[removed]'],
  ]) {
    const f = fixture({ response: new Response(JSON.stringify({ statusCode: 422, name, message: 'Not allowed.' }), { status: 422 }) });
    await f.sendEmail({ to: 'recipient@example.test', subject: 'Notification', html: `<p>Accept: ${url}</p>`, text: `Accept: ${url}` });
    assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
      'Resend email request failed', { status: 422, name: logged, message: 'Not allowed.' },
    ]], name);
  }
});

test('a refusal that names the sender domain keeps it', async () => {
  // The sender address is configuration, so the domain Resend names stays on the line, although the email's own links
  // to collab.weez.boo share four letters with it.
  const url = 'https://collab.weez.boo/weezboo/issues/CLB-1575';
  for (const message of [
    'The weezboo.com domain is not verified. Please verify the domain by adding the DNS records to your domain.',
    // The wording Resend documents for a sender whose domain is not verified, with the domain between backticks.
    'The `weezboo.com` domain is not verified. Please, add and verify your domain.',
  ]) {
    const f = fixture({ response: new Response(JSON.stringify({ statusCode: 403, name: 'validation_error', message }), { status: 403 }) });
    await f.sendEmail({ to: 'recipient@example.test', subject: '1 issue in Collab is waiting for you',
      html: `<p>Open the issue below to see what it needs from you.</p><ul><li><a href="${url}">CLB-1575: A title</a></li></ul>`, text: `CLB-1575: A title\n${url}` });
    assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
      'Resend email request failed', { status: 403, name: 'validation_error', message },
    ]]);
  }
});

test("a refusal that repeats a whole value in another case is logged with that removed, even when it is made of the sender's words", async () => {
  // Found in review: the subject "weezboo.com" was cut out only while Resend repeated it exactly. In capitals it stayed
  // on the line, since each of its words is a word of the sender address and a piece the sender holds is kept. A whole
  // value is now cut out whatever its case, before the rule for pieces applies, in the name as in the message.
  for (const [env, email, name, message, logged] of [
    // The review's case: the subject, in capitals.
    [{}, { to: 'recipient@example.test', subject: 'weezboo.com', html: '<p>Private body</p>', text: 'Private text' },
      'validation_error', 'Subject WEEZBOO.COM is not allowed.', { name: 'validation_error', message: 'Subject [removed] is not allowed.' }],
    // The recipient, when it is the sender's own address.
    [{}, { to: 'collab@updates.weezboo.com', subject: 'Notification', html: '<p>Private body</p>', text: 'Private text' },
      'validation_error', 'To COLLAB@UPDATES.WEEZBOO.COM refused.', { name: 'validation_error', message: 'To [removed] refused.' }],
    // The key.
    [{ RESEND_API_KEY: 'collab_updates_weezboo' }, { to: 'recipient@example.test', subject: 'Notification', html: '<p>Private body</p>', text: 'Private text' },
      'validation_error', 'Key COLLAB_UPDATES_WEEZBOO refused.', { name: 'validation_error', message: 'Key [removed] refused.' }],
    // Both bodies, and the subject as the name.
    [{}, { to: 'recipient@example.test', subject: 'Weezboo', html: '<p>Collab updates</p>', text: 'Updates for Collab' },
      'weezboo', 'Text UPDATES FOR COLLAB and body <P>COLLAB UPDATES</P> refused.', { name: '[removed]', message: 'Text [removed] and body [removed] refused.' }],
  ]) {
    const f = fixture({ env, response: new Response(JSON.stringify({ statusCode: 422, name, message }), { status: 422 }) });
    const result = await f.sendEmail(email);
    assert.equal(result.success, false);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.logs.map(([line, fields]) => [line, { ...fields }]), [[
      'Resend email request failed', { status: 422, ...logged },
    ]], message);
  }
});

test('no whole value of what was sent stays on the line, whatever its case', async () => {
  // Each whole value sent, built only of words of the sender address so that the rule for pieces alone would keep it.
  // Resend repeats it as it was sent, in capitals, in small letters and with the case of every letter swapped, alone,
  // with text glued to it and as the name. Checked on the line that is written, not against one expected wording.
  const email = { to: 'collab@updates.weezboo.com', subject: 'Collab updates weezboo.com', html: '<p>Collab updates</p>', text: 'Updates for weezboo.com' };
  const swap = value => value.replace(/\p{L}/gu, letter => (letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()));
  const refusals = [];
  for (const value of ['collab_updates_weezboo', email.to, email.subject, email.html, email.text]) {
    for (const repeated of [value, value.toUpperCase(), value.toLowerCase(), swap(value)]) {
      refusals.push({ value, name: 'validation_error', message: `Refused ${repeated}.` });
      refusals.push({ value, name: 'validation_error', message: `Refused xx${repeated}xx.` });
      refusals.push({ value, name: repeated.toLowerCase(), message: 'Refused.' });
    }
  }
  assert.equal(refusals.length, 60);
  const f = fixture({ env: { RESEND_API_KEY: 'collab_updates_weezboo' }, response: () => new Response(JSON.stringify(refusals.shift()), { status: 422 }) });
  for (const { value, message } of [...refusals]) {
    assert.equal((await f.sendEmail(email)).success, false);
    const [line, fields] = f.logs.at(-1);
    assert.deepEqual([line, fields.status], ['Resend email request failed', 422], message);
    assert.doesNotMatch(JSON.stringify(fields), new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), message);
  }
  assert.equal(f.calls.length, 60);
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
