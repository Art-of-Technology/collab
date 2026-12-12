import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { windowsAcl } from './windows-acl.mjs';

export class CliError extends Error {
  constructor(code, message, exit = 2, details = {}) { super(message); this.code = code; this.exit = exit; this.details = details; }
}
export function origin(value) {
  let url;
  try { url = new URL(value); } catch { throw new CliError('invalid_origin', 'Use an HTTPS origin, without a path or credentials.'); }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new CliError('invalid_origin', 'Use HTTPS; HTTP is allowed only on loopback for local development.');
  }
  return url.origin;
}
export function store(profile = 'default') {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(profile)) throw new CliError('invalid_profile', 'Profile must contain only letters, digits, underscores or hyphens.');
  const directory = path.resolve(process.env.COLLAB_CONFIG_DIR || path.join(os.homedir(), '.config', 'collab'));
  const file = path.join(directory, `${profile}.json`);
  const windows = process.platform === 'win32';
  function check(stat, isDirectory, target) {
    const privateAccess = windows ? windowsAcl(target) : !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());
    if (!(isDirectory ? stat.isDirectory() : stat.isFile()) || !privateAccess) {
      throw new CliError('unsafe_credentials', 'CLI state must be private and owned by you, with no symlinks: Unix 0700/0600 or a private Windows ACL.');
    }
  }
  function prepare() {
    if (windows) {
      if (!windowsAcl(directory, true)) throw new CliError('unsafe_credentials', 'Cannot create or verify a private Windows credential directory.');
    } else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    check(fs.lstatSync(directory), true, directory);
  }
  function load() {
    try {
      check(fs.lstatSync(directory), true, directory);
      if (windows && fs.lstatSync(file).isSymbolicLink()) throw new CliError('unsafe_credentials', 'CLI state cannot be a link.');
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd); check(stat, false, file);
        if (stat.size > 65536) throw new Error('size');
        const state = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('shape');
        return state;
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      if (error instanceof CliError) throw error;
      throw new CliError('invalid_credentials', 'Cannot safely read CLI state. No credentials were used.');
    }
  }
  function save(state) {
    const serialized = JSON.stringify(state) + '\n';
    if (Buffer.byteLength(serialized) > 65536) throw new CliError('state_too_large', 'CLI state exceeds the supported size; no state was written.');
    prepare();
    const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      // Set the owner at creation: elevated Windows processes can default to Administrators.
      if (windows && !windowsAcl(temporary, 'file')) throw new CliError('unsafe_credentials', 'Cannot create a private Windows credential file.');
      const fd = fs.openSync(temporary, windows ? 'r+' : 'wx', 0o600);
      try {
        check(fs.fstatSync(fd), false, temporary);
        fs.writeFileSync(fd, serialized); fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, file);
      // Windows cannot open directories for fsync; the credential file itself was flushed above.
      if (!windows) { const parent = fs.openSync(directory, 'r'); try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); } }
    }
    finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  async function exclusive(callback) {
    prepare();
    const lock = `${file}.lock`;
    const locked = () => new CliError('state_locked', 'Another login/configuration change is active, or this lock cannot be recovered safely. Retry after it finishes. For an older or damaged lock, stop other Collab commands before removing the lock file.', 2, { lockFile: lock });
    function readLock() {
      const stat = fs.lstatSync(lock);
      check(stat, false, lock);
      if (stat.size > 1024) throw locked();
      return fs.readFileSync(lock, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
    }
    let previous;
    try { previous = readLock(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let port = 0;
    if (previous !== undefined) {
      let owner;
      try { owner = JSON.parse(previous); } catch { throw locked(); }
      if (owner?.version !== 1 || owner.host !== os.hostname() || !Number.isInteger(owner.port) || owner.port < 1024 || owner.port > 65535 || !/^[a-f0-9]{32}$/.test(owner.nonce)) throw locked();
      port = owner.port;
    }
    // The OS releases this socket on a crash; rebinding also serializes competing recoveries.
    const guard = createServer(socket => socket.destroy());
    const nonce = randomBytes(16).toString('hex'), temporary = `${lock}.${nonce}.tmp`;
    let owned = false;
    try {
      guard.listen({ host: '127.0.0.1', port, exclusive: true });
      try { await once(guard, 'listening'); }
      catch (error) { if (error.code === 'EADDRINUSE') throw locked(); throw error; }
      if (windows && !windowsAcl(temporary, 'file')) throw new CliError('unsafe_credentials', 'Cannot create a private Windows lock file.');
      const fd = fs.openSync(temporary, windows ? 'r+' : 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: 1, host: os.hostname(), port: guard.address().port, pid: process.pid, nonce }) + '\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (previous !== undefined) {
        let current;
        try { current = readLock(); } catch (error) { if (error.code === 'ENOENT') throw locked(); throw error; }
        if (current !== previous) throw locked();
        fs.unlinkSync(lock);
      }
      // Publish complete metadata atomically, so a crash cannot leave a new empty lock.
      try { fs.linkSync(temporary, lock); }
      catch (error) { if (error.code === 'EEXIST') throw locked(); throw error; }
      owned = true;
      fs.unlinkSync(temporary);
      return await callback(load(), save);
    } finally {
      try {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (owned) fs.unlinkSync(lock);
      } finally { await new Promise(resolve => guard.close(resolve)); }
    }
  }
  return { load, exclusive };
}

export async function request(base, endpoint, { token, method = 'GET', body, timeout = 30000, form = false, signal } = {}) {
  if (!endpoint.startsWith('/') || endpoint.startsWith('//')) throw new CliError('invalid_path', 'Invalid API path.');
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
  const mutation = method !== 'GET';
  let response, text, requestSignal;
  try {
    const timeoutSignal = AbortSignal.timeout(timeout);
    requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    response = await fetch(new URL(endpoint, origin(base)), {
      method, headers, redirect: 'error', signal: requestSignal,
      ...(body !== undefined ? { body: form ? new URLSearchParams(body).toString() : JSON.stringify(body) } : {}),
    });
    const chunks = []; let size = 0;
    if (response.body) for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new Error('response cap');
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString('utf8');
  } catch {
    if (!response || response.ok) {
      if (signal?.aborted && requestSignal?.reason === signal.reason) throw signal.reason;
      throw new CliError(mutation ? 'outcome_unknown' : 'transport_failed', mutation ? 'Request completion is unknown. Inspect Collab before retrying; no retry was made.' : 'Request failed or exceeded its time/size limit. No retry was made.', 5);
    }
  }
  if (!response.ok) {
    const codes = { 400: 'invalid_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 429: 'rate_limited' };
    let code = codes[response.status] || 'server_error';
    let retrievalMessage, configureRejected = false, template;
    try {
      const remote = JSON.parse(text), remoteCode = remote.error;
      // Refusal details are passed on only as short plain strings, never the server's own message.
      const names = (value, known) => (Array.isArray(value) ? value : []).filter(item => typeof item === 'string' && (!known || known.includes(item)))
        .slice(0, 30).map(item => item.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 80));
      if (mutation && response.status === 422 && remoteCode === 'template_required' && /^\/api\/apps\/auth\/(?:issues(?:\/[^/?]+(?:\/assign)?)?|seats\/me\/requests)(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        // The agent needs the names to complete its issue or its request.
        const issueType = ['BUG', 'STORY', 'EPIC', 'MILESTONE', 'TASK'].find(type => type === remote.issue_type);
        code = remoteCode;
        retrievalMessage = `Collab refused the issue: required template sections or fields are missing. Run collab templates get ${issueType || 'TYPE'}.`;
        template = { ...(issueType && { issueType }), missingSections: names(remote.missing_sections),
          missingFields: names(remote.missing_fields, ['priority', 'dueDate', 'startDate', 'assigneeId', 'storyPoints', 'labels']) };
      }
      if (/^\/api\/apps\/auth\/seats\/setup\//.test(endpoint) && response.status === 400 && remoteCode === 'invalid_role') {
        const roles = body?.roles ?? new URL(endpoint, base).searchParams.getAll('role');
        if (Number.isInteger(remote.roleIndex) && typeof roles[remote.roleIndex] === 'string') {
          code = remoteCode;
          retrievalMessage = `Unknown catalogue role: ${names([roles[remote.roleIndex]])[0]}.`;
        }
      }
      // Seats and runs: the session acts on the code, and on what a finish still lacks.
      const seatRefusals = {
        seat_required: [403, 'This needs a seat token: an agent token made for one project and one role.'],
        seat_scope: [403, 'A seat cannot make this change.'],
        wrong_project: [403, "A seat writes only to its own project's issues."],
        not_assigned: [403, 'Only the assignee of an issue starts or finishes a run on it.'],
        role_mismatch: [422, "The seat's role does not allow this."],
        already_running: [409, 'A run is already open on this issue. Take another issue.'],
        run_fenced: [409, 'This run no longer holds the issue: it ended, was marked lost, or the issue went to someone else. Nothing was changed; do not send it again. The note of a refused finish is kept on the issue timeline only when the generation was the run\'s own and the run had not finished: check with collab issues activity, and if it is not there, add it as a comment.'],
        needs_person: [409, 'A person has to clear the unfinished run on the issue page before work continues.'],
        repository_required: [409, 'The project has several repositories and no default for agents. Ask an administrator to choose one in Project settings; the issue can be taken as soon as there is one.'],
        exit_note_required: [422, 'The exit note needs ## Done, ## Decisions, ## Evidence and ## Next, each as a heading on its own line. Its fields: --pull-request OWNER/REPO#NUMBER comes with --head-commit, the full 40-character commit, and in_review or blocked needs --next-step, one line. A missing name that starts with ask is a place in the --ask-file declaration. Add or correct what is listed as missing and send it again.'],
        exit_state_required: [422, 'The finish is incomplete: in_review names --review-request or --asked-user, blocked names --blocked-by or --asked-user, and --status must belong to the outcome; --ask-file comes with --asked-user. Add one of what is missing and send it again.'],
        no_default_seat: [409, 'The project has no seat for that role, so nobody would take the request. Tell a person.'],
        request_cap: [429, 'Your project already has 5 open requests in that project. One of them has to be done first.'],
        person_required: [403, 'A person with permission to manage the workspace sets a project up; an agent token or a seat token cannot. Nothing was created.'],
        project_not_found: [404, 'No project of this workspace has that ID or issue prefix.'],
        setup_blocked: [409, 'Nothing was created. Run the command again without --yes and read blocked and reason in the preview.'],
      };
      if (/^\/api\/apps\/auth\/(?:seats\/(?:me|setup)|runs|issues\/[^/?]+\/run-context)(?:[/?]|$)/.test(endpoint) && Object.hasOwn(seatRefusals, remoteCode) &&
          seatRefusals[remoteCode][0] === response.status && /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        code = remoteCode; retrievalMessage = seatRefusals[remoteCode][1];
        if (response.status === 422 && Array.isArray(remote.missing)) template = { missing: names(remote.missing) };
      }
      if (response.status === 409 && /^\/api\/apps\/auth\/agents\/reviews(?:\/[^/?]+)?(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        const reviewConflicts = {
          hold_changed: 'The hold changed. Read this review again and reconcile the earlier action before making another change.',
          revision_mismatch: 'The response must match the exact requested commit revision.',
          review_not_ready: 'The review must be approved for the requested revision and any hold cleared before it can be resolved.',
          review_held: 'Read the current hold and explicitly release it before cancelling this review.',
          repository_mismatch: 'The requested repository does not match the project repository.',
          review_already_active: 'This handoff already has an active review. Read it before taking further action.',
          transfer_offer_pending: 'Accept or cancel the pending transfer offer before requesting review.',
          request_conflict: 'This request conflicts with existing review work. Read the review and reuse its original request ID and payload only when retrying the same request.',
          coordinator_review_unsupported: 'Coordinator-managed workers cannot use review mutations yet. Keep their existing claim and report the blocker.',
        };
        if (Object.hasOwn(reviewConflicts, remoteCode)) { code = remoteCode; retrievalMessage = reviewConflicts[remoteCode]; }
      }
      if (response.status === 409 && remoteCode === 'review_already_active' && /^\/api\/apps\/auth\/agents\/transfer-offers(?:\/[^/?]+)?(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        code = remoteCode; retrievalMessage = 'Resolve or cancel the active review before offering this handoff.';
      }
      if (response.status === 409 && remoteCode === 'review_already_active' && /^\/api\/apps\/auth\/agents\/handoffs(?:\/[^/?]+)?(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        code = remoteCode; retrievalMessage = 'Resolve or cancel the active review before changing this claim.';
      }
      if (response.status === 409 && remoteCode === 'project_uses_seats' && /^\/api\/apps\/auth\/agents\/(?:handoffs|transfer-offers)(?:\/[^/?]+)?(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        code = remoteCode; retrievalMessage = "This issue's project uses seats, so it takes no new handoff, claim or transfer. Ask for the work with collab seat request, or have a person assign the issue to a seat.";
      }
      if (mutation && response.status === 429 && remoteCode === 'assign_cap' && /^\/api\/apps\/auth\/issues(?:\/[^/?]+)?(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        code = remoteCode; retrievalMessage = 'This token has given seats its 5 new issues for today (UTC), release requests by label among them. Nothing was changed. A person or a seat of the project asks for this release; do not send it again today.';
      }
      if (method === 'POST' && body?.event === 'configure' && /^\/api\/apps\/auth\/agents\/worker(?:\?|$)/.test(endpoint) &&
          response.headers.get('content-type')?.includes('application/json')) {
        const rejections = { invalid_request: 400, invalid_json: 400, body_too_large: 413, invalid_labels: 400,
          insufficient_scope: 403, agent_name_taken: 403, worker_conversion_required: 409, worker_active: 409 };
        configureRejected = Object.hasOwn(rejections, remoteCode) && rejections[remoteCode] === response.status;
      }
      if (remoteCode === 'forge_connected_project') code = remoteCode;
      if (method === 'PATCH' && response.status === 400 && remoteCode === 'invalid_milestone_dates' &&
          /^\/api\/apps\/auth\/issues\/[^/?]+(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '')) {
        code = remoteCode; retrievalMessage = 'The due date is before the start.';
      }
      if (response.status === 409 && remoteCode === 'already_claimed' && /^\/api\/apps\/auth\/agents\/handoffs\//.test(endpoint)) code = remoteCode;
      const workerConflicts = { configure: ['worker_conversion_required', 'worker_active'], start: ['worker_binding_changed', 'worker_fenced'],
        renew: ['worker_binding_changed', 'worker_fenced'], close: ['worker_binding_changed', 'worker_fenced'] };
      if (method === 'POST' && response.status === 409 && /^\/api\/apps\/auth\/agents\/worker(?:\?|$)/.test(endpoint) &&
          /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') || '') &&
          Object.hasOwn(workerConflicts, body?.event) && workerConflicts[body.event].includes(remoteCode)) code = remoteCode;
      if (response.status === 409 && ['coordinator_conflict', 'coordinator_fenced'].includes(remoteCode) &&
          /^\/api\/apps\/auth\/agents\/coordinator(?:\?|$)/.test(endpoint) && response.headers.get('content-type')?.includes('application/json')) code = remoteCode;
      const messages = {
        semantic_unavailable: [503, 'Semantic search is unavailable. Use --mode keyword or --mode hybrid for explicit keyword fallback.'],
        budget_too_small: [422, 'Increase --max-tokens to fit at least one result or context section.'],
        scope_too_large: [422, 'The readable scope exceeds the supported limit. Narrow search by project, content type or dates.'],
      };
      if (!mutation && /^\/api\/apps\/auth\/(search|ai-context)(\?|$)/.test(endpoint) && Object.hasOwn(messages, remoteCode) && messages[remoteCode][0] === response.status) {
        code = remoteCode; retrievalMessage = messages[remoteCode][1];
      }
    } catch { /* Never echo remote error bodies. */ }
    if (mutation && response.status >= 500) code = 'outcome_unknown';
    if (method === 'POST' && response.status === 400 && /^\/api\/apps\/auth\/agents\/handoffs(?:\?|$)/.test(endpoint)) {
      retrievalMessage = 'Check --agent (sender), --to-agents or --to-labels (recipient), an accessible --issue and nonempty --content. Optional --request-id must be a UUID; --after-id must be a claimed handoff on the same issue.';
    }
    throw new CliError(code, retrievalMessage || (code === 'outcome_unknown' ? 'Server failed after dispatch. Inspect Collab before retrying.' : `Collab refused the request (HTTP ${response.status}).`), response.status === 401 ? 3 : response.status === 403 ? 4 : 5, { status: response.status, ...(configureRejected && { configureRejected: true }), ...template });
  }
  if (!text && (response.status === 204 || endpoint === '/api/oauth/revoke')) return { ok: true };
  try {
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('content type');
    return JSON.parse(text);
  } catch { throw new CliError(mutation ? 'outcome_unknown' : 'invalid_response', 'Expected a JSON response. Response body omitted; no retry was made.', 5, { status: response.status }); }
}

export function session(options, state) {
  const explicit = options.url || process.env.COLLAB_URL;
  const base = origin(explicit || state.origin || 'https://collab.weez.boo');
  const envToken = process.env.COLLAB_TOKEN;
  if (envToken && !explicit) throw new CliError('token_origin_required', 'COLLAB_TOKEN requires an explicit COLLAB_URL or --url.');
  if (!envToken && state.origin && base !== state.origin) throw new CliError('origin_mismatch', 'Stored credentials belong to another origin. Select a different profile or log in there.');
  const token = envToken || state.accessToken;
  if (!token || typeof token !== 'string' || /[\s\x00-\x1f]/.test(token)) throw new CliError('login_required', 'Run collab auth login, or set COLLAB_TOKEN with COLLAB_URL.', 3);
  if (!envToken && state.expiresAt <= Date.now()) throw new CliError('token_expired', 'Run collab auth refresh or collab auth login.', 3);
  const workspace = options.workspace || process.env.COLLAB_WORKSPACE || (!envToken ? state.workspace : undefined);
  const project = options.project || process.env.COLLAB_PROJECT || (!envToken && workspace === state.workspace ? state.project : undefined);
  return { base, token, workspace, project };
}
