# Company runners for stech's pool

When a seat reaches its owner's limit, stech's pool can run a waiting issue on another company account. The seat keeps its owner. The workspace connects the pool runner once, alongside the owners' runners.

Cem Sisman approved the CLB-1297 plan on 11 December 2026 and the five waves of CLB-1390 on 12 December. The pool release (STECH-921) depends on this work.

## Decisions

| # | Question | Answer |
| --- | --- | --- |
| Q1 | Who owns a company runner? | A. The workspace. Mark it as a company runner and log who connected it. It keeps working until removed, regardless of who connected it. Connecting it ends no other runner. |
| Q2 | Who can manage it? | B. Admins, Owners and the primary owner can connect, remove and renew tokens. Only they see those buttons. Members cannot perform these actions. |
| Q3 | Which seats get tokens? | A. Every runner-run seat in the workspace whose owner is an active member, even if the owner has no runner. Skip retired seats, archived projects and hand-run seats. |
| Q4 | How many runs at once? | A. One live run per seat across all runners. Refuse a second start with “the seat is already running”. The runner tries again later. Keep the per-issue limit. For parallel work use more seats and each runner's “Runs at the same time” setting. |
| Q4a | Does a lost run hold the seat? | A. No. Only running and waiting runs hold it. A lost run still blocks its own issue. |
| Q4b | Does the limit cover hand-run seats? | A. Yes. The same limit applies to every seat. |
| Q5 | Which room figure counts? | A. Keep each runner's report separately. Use the largest recent figure from a working runner with a live token for the seat. Name that runner wherever room appears. The seat starts giving up work only when no eligible runner has room. |
| Q6 | How many company runners can connect? | A. Any number, each with its own name. Connecting one leaves the others running. |
| Q7 | How does a run identify its runner and account? | A. Link the run to the runner whose token started it. The runner may send a short plain-text account label for the stech login, never a secret. Show both on the run page. Keep the free-text `runner` field for older runners. |
| Q8 | Where do runners appear? | A. Everyone who can see the runners page sees “Company runners” with name, last seen, state and seat count. Each seat row lists all runners holding its token with each one's token state and room. |
| Q9 | Does the owner get a message? | A. No new message. The owner sees pool runs on the run and seat pages. Existing Slack status messages continue unchanged. |

## What changes

### Schema and authority (CLB-1391, CLB-1392)

One migration adds runner kind, the run's runner and account, room per seat and runner, and a partial unique index on `seatId` where `endedAt` is null and state is `running` or `waiting`. A company runner has no `ownerId`. Keep `AgentRun_one_open` for issues. If a seat already has two live runs the migration stops. CLB-1391 supplies the query to find them.

Add the Admin-level company runner action alongside the existing Owner-level `runners.manage`.

### Pairing and tokens (CLB-1394)

An Admin or above selects the company option when entering the pairing code in Collab. Audit the management actions. For company runners, `fetchSeats` checks each seat's owner in place of checking the person behind the runner. Keep token renewal and adoption scoped by runner in `fetchSeats` and `adoptRunnerToken`. Pairing leaves the owner's token working. Removal and renewal revoke only the selected runner's tokens.

Defer company room reports until CLB-1396 so they cannot overwrite the owner's figure.

### Checkout and the issue timeline (CLB-1395, CLB-1397)

Pass the runner ID from the token check in `src/lib/apps/auth-middleware.ts` to checkout. Record that ID and the optional account label on the run. Enforce Q4 at checkout. On the issue page identify a company runner and show its name and account, for example “Pool runner 'stech-pool-1' · account ops-3”.

### Room (CLB-1396)

The room helpers and `tests/agents/room.test.cjs` stay in `agent-seats`. CLB-1396 covers both alongside the runner changes. The lead assigns it only while no other open issue holds `agent-seats`.

Store each report in `AgentSeatRoom`. Keep the seat's own `room` fields at the best recent value from Q5 so existing readers, including Home and assigner notifications, keep working. In `src/lib/agent-seats.ts`, open the no-room spell (`markNoRoom` / `saysNoRoom`) only when no eligible runner has room.

### Agents pages and docs (CLB-1398)

Use the runner list and seat data below for the two views in Q8. Gate the management controls by Q2. Explain company runners in `content/docs/agents/`.

## Contracts

### `schema` to `agent-runners`, `agent-runs`, `issue-run-view`

The schema in `prisma/schema.prisma` and the migration add `AgentRunner.kind` (`person` or `company`), `AgentRun.runnerId` and `AgentRun.account`. The new table `AgentSeatRoom` holds `seatId`, `runnerId`, `room`, `program` and `at`. The partial index is `AgentRun_one_live_per_seat`. See `tests/agents/seats-schema.test.cjs`.

### `workspaces-and-access` to `agent-runners`, `agents-ui`

`src/lib/workspace-authority.ts` grants `companyRunners.manage` to Admins and above. See `tests/security/workspace-authority.test.cjs`.

### `agent-runners` to `agents-ui`

Connect a company runner using `POST /api/workspaces/[workspaceId]/agent-runners` with `{ code, kind: "company" }`. `listRunners` also returns `company: [{ id, name, admittedAt, lastSeenAt, state, seats }]` and `mayManageCompany`. `seatRunners(db, seatIds)` returns `[{ runnerId, name, kind, tokenState, room }]` for each seat. See `tests/agents/runners.test.cjs` and `tests/agents/room.test.cjs`.

### `agent-runs` to `issue-run-view` and to stech's runner

Checkout keeps the free-text `runner` input from older runners and stores it in `AgentRun.runner`. It also accepts an optional `account` (text, at most 64 characters). A refused second run answers `409 seat_running`.

The read responses from `openRun` and `getRun` add `runner: { id, name, kind } | null` and `account`. The response builds `runner` from the token-linked `runnerId` and returns null when there is no link. Neither read exposes the stored free-text field. See `tests/agents/runs-lease.test.cjs`.

### Pairing

The runner's side (`/api/runner/pair`, `/api/runner/seats`) does not change, so stech needs no new pairing task.

## Out of scope

stech chooses the account and sets the caps. Moving every seat into the pool is a later step. This work adds no project or seat opt-out and no new notification to the owner.
