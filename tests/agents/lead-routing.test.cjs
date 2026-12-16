const { test } = require('node:test');
const assert = require('node:assert/strict');
const { contract, defaults, cases } = require('./lead-routing.v1.json');

for (const [group, name] of Object.entries({
  race: 'protect eligible turns',
  fallback: 'refuse unsafe fallback',
  recovery: 'bound recovery across restart',
})) {
  test(name, () => {
    assert.equal(contract, 'RouteObservation@1');
    const vectors = cases.filter(c => c.group === group);
    assert.ok(vectors.length);
    for (const { id, input, expected, observations, ledger } of vectors) {
      const result = replay(id, structuredClone({ ...defaults, ...input }));
      assert.deepEqual(result.rows.map(event => {
        const { at, lead, route, claim, cause, owner, nextCheck, attempts, starts, effectCount } = event;
        return { at, lead, route, claim, cause, owner, nextCheck, attempts, starts, effectCount };
      }), expected, id);
      if (ledger) assert.deepEqual(result.ledger, ledger, id);
      assert.deepEqual(result.rows, observations, id);
    }
  });
}

// Test-only adapter. Patches describe differences from the validated baseline.
function eligibleFallback({ route, fallback }, at) {
  if (fallback === null) return null;
  const candidate = { ...defaults.fallback, ...fallback };
  const receipt = candidate.receipt && { ...defaults.fallback.receipt, ...candidate.receipt };
  return candidate.approved && !candidate.held && candidate.freshUntil > at &&
    receipt?.status === 'validated' && receipt.expires > at &&
    Object.keys(route).every(key => candidate[key] === route[key] && receipt[key] === route[key]) &&
    Number.isFinite(candidate.capacity)
    ? candidate.cost : null;
}

// Times in the input are seconds from the case clock. Strings require an
// external event, never a timer. An outage blocks only the affected route.
function failure(step, attempts) {
  const { at, result: cause } = step;
  if (cause === 'uncertain') return { cause, next: 'receipt' };
  if (cause === 'task') return { cause, next: 'task revision' };
  if (cause === 'configuration') return { cause, next: 'revalidate' };
  if (attempts === 3) return { cause: 'exhausted', next: 'incident' };
  if (cause === 'outage') return { cause, next: at + 900 };
  assert.equal(cause, 'transport');
  const delay = attempts === 1 ? 30 : 120;
  const jitter = Math.max(0, Math.min(5, step.jitter ?? 0));
  return { cause, next: Math.max(at + delay + jitter, step.retryAt ?? 0) };
}

// Each case is a batch of independent turns or a single logical operation
// across steps. Settlement pairs are [reservation sequence, actual cost].
// Ledger snapshots are [spent, outstanding] after the entire batch.
function replay(id, input) {
  const { claim, cap, candidates, waitingSince, cost } = input;
  const utc = seconds => new Date(Date.parse(input.clock) + seconds * 1000).toISOString();
  const rows = [], ledger = [];
  let state = { spent: 0, holds: { initial: input.holds }, attempts: 0, cooldown: {} };
  const outstanding = () => Object.values(state.holds).reduce((sum, amount) => sum + amount, 0);
  const available = () => cap - state.spent - outstanding();

  function settle(sequence, actual) {
    if (!Object.hasOwn(state.holds, sequence)) return; // duplicate receipt
    assert.ok(actual >= 0 && actual <= state.holds[sequence]);
    state.spent += actual;
    delete state.holds[sequence];
  }

  // Check and debit both limits together. A rejected route and an
  // unfunded route require different next checks.
  function reserve(step, remaining, key) {
    const { at } = step;
    const fallback = step.use === 'fallback' || (input.fallback !== null &&
      Number.isFinite(remaining.primary) && (remaining.primary < cost || available() < cost));
    const route = fallback ? 'fallback' : 'primary';
    if (at < state.cooldown[route]) return { cause: 'outage', next: state.cooldown[route] };
    const bound = fallback ? eligibleFallback(input, at) : cost;
    if (!Number.isSafeInteger(bound) || bound <= 0) return { cause: 'no-route', next: 'revalidate' };
    if (!Number.isFinite(remaining[route]) || remaining[route] < bound || available() < bound) {
      return { cause: 'quota', next: step.reset ?? input.reset ?? 'capacity update' };
    }
    remaining[route] -= bound;
    state.holds[key] = bound;
    assert.ok(available() >= 0);
    return { route, bound };
  }

  function admissionBlock(step) {
    const { at, runner = claim.runner, generation = claim.generation } = step;
    if (step.held) return { cause: 'held', next: 'release' };
    if (generation !== claim.generation || runner !== claim.runner || at >= claim.expires) {
      return { cause: 'claim', next: 'checkout' };
    }
  }

  function decide(step, lead, remaining, protectedTurns) {
    const { at } = step;
    if (state.complete) return {};
    if (state.wait?.cause === 'uncertain') {
      if (step.receipt === 'applied') {
        settle(state.pending, state.holds[state.pending]);
        state.complete = true;
        return { effectCount: 1 };
      }
      if (step.receipt !== 'absent') return state.wait;
      settle(state.pending, 0);
      state.wait = null;
    }
    if (state.wait &&
        (typeof state.wait.next !== 'number' || at < state.wait.next)) return state.wait;
    if (state.attempts >= 3) return { cause: 'exhausted', next: 'incident' };
    const blocked = admissionBlock(step);
    if (blocked) return blocked;

    if (state.quota) {
      if (typeof state.quota.next === 'number' && at < state.quota.next) return state.quota;
      if (!Number.isFinite(step.capacity)) return { cause: 'quota', next: 'capacity update' };
      state.quota = null;
    }
    const turn = protectedTurns.get(lead) ?? reserve(step, remaining, rows.length + 1);
    if (turn.cause) {
      if (turn.cause === 'quota' && candidates.length === 1) state.quota = turn;
      return turn;
    }
    const { route, bound } = turn;
    const sequence = rows.length + 1;
    if (protectedTurns.has(lead)) {
      // Transfer the Lead's reservation to its receipt without charging twice.
      state.holds[sequence] = state.holds[lead];
      delete state.holds[lead];
    }
    state.attempts++;
    if (waitingSince) {
      if (Object.hasOwn(waitingSince, lead)) waitingSince[lead] = at;
    } else if (step.result === 'uncertain') state.pending = sequence;
    else settle(sequence, bound);
    state.wait = step.result ? failure(step, state.attempts) : null;
    if (state.wait?.cause === 'outage') {
      state.cooldown[route] = state.wait.next;
      state.wait = null;
      return { starts: 1, route, cause: 'outage', next: state.cooldown[route] };
    }
    state.complete = candidates.length === 1 && !state.wait;
    return { starts: 1, route, effectCount: state.wait ? 0 : 1, ...state.wait };
  }

  for (const step of input.steps) {
    if (step.restart) state = JSON.parse(JSON.stringify(state));
    for (const [sequence, actual] of step.settle ?? []) settle(sequence, actual);
    // Capacity is a fresh snapshot per batch. A queued Lead can arrive
    // later, so protect its turn before any developer can draw funds.
    const { capacity = input.primaryCapacity ?? cap } = step;
    const remaining = { primary: capacity, fallback: (input.fallback ?? {}).capacity ?? defaults.fallback.capacity };
    const age = lead => waitingSince?.[lead] ?? Infinity;
    const oldestFirst = (a, b) => age(a) - age(b);
    const protectedTurns = new Map();
    const queued = candidates.filter(name => Object.hasOwn(waitingSince ?? {}, name));
    for (const lead of queued.sort(oldestFirst)) {
      // Reprice an outstanding turn against the current route snapshot.
      delete state.holds[lead];
      if (!admissionBlock(step)) protectedTurns.set(lead, reserve(step, remaining, lead));
    }
    for (const lead of [...(step.arrivals ?? candidates)].sort(oldestFirst)) {
      if (candidates.length > 1) state.attempts = 0;
      const decision = decide(step, lead, remaining, protectedTurns);
      const { cause = null, next = null, starts = 0, effectCount = 0 } = decision;
      const sequence = rows.length + 1;
      const eventId = id + '-' + sequence;
      const sourceProject = lead.startsWith('Developer') ? 'Collab' : lead;
      const issueId = sourceProject + '-' + id;
      const runId = candidates.length > 1 ? eventId : id;
      const owner = ['task', 'uncertain'].includes(cause) ? sourceProject + ' Lead' : 'Stech Lead';
      rows.push({
        version: 1, eventId, sourceProject, issueId, runId, generation: claim.generation,
        sequence, observedUtc: utc(step.at), evidenceRef: 'fixture:' + eventId,
        at: step.at, lead, route: starts ? decision.route : null, claim: claim.runner + '/' + claim.generation,
        cause, causeId: cause && [issueId, lead, cause].join('/'), failureClass: cause,
        eligibility: starts ? 'admitted' : cause ? 'waiting' : 'reconciled',
        owner: cause && owner, nextCheck: typeof next === 'number' ? utc(next) : next,
        attempts: state.attempts, starts, effectCount,
      });
    }
    ledger.push([state.spent, outstanding()]);
  }
  return { rows, ledger };
}
