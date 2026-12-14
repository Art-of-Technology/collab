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

Decision 25 adds two nullable fields to `AgentRunner` for an optional company trial. Both fields stay null on personal, pending and ordinary company runners.

- `AgentRunner.trialSeatId` is the one selected seat. Admission sets it in the same update as the workspace. It cannot change afterwards. Keep this ID when a seat disappears. Clearing it would allow all eligible seats. Validate the workspace and the seat on admission, fetch and checkout. Retiring and reusing a seat name must never pass a trial to the replacement.
- `AgentRunner.trialUsedAt` is the time of the first committed checkout. Set it in the transaction that creates the run. A rollback leaves the trial available. Updating or deleting the run, issue or seat cannot clear the time or start another run.

Apply the reviewed migration before sending either field to a shared database. Decision 25 covers pull requests and review only.

The schema in `prisma/schema.prisma` and the migration add `AgentRunner.kind` (`person` or `company`), `AgentRun.runnerId` and `AgentRun.account`. The new table `AgentSeatRoom` holds `seatId`, `runnerId`, `room`, `program` and `at`. The partial index is `AgentRun_one_live_per_seat`. See `tests/agents/seats-schema.test.cjs`.

### `workspaces-and-access` to `agent-runners`, `agents-ui`

`src/lib/workspace-authority.ts` grants `companyRunners.manage` to Admins and above. See `tests/security/workspace-authority.test.cjs`.

### `agent-runners` to `agents-ui`

Connect a company runner using `POST /api/workspaces/[workspaceId]/agent-runners` with `{ code, kind: "company" }`. `listRunners` also returns `company: [{ id, name, admittedAt, lastSeenAt, state, seats }]` and `mayManageCompany`. `seatRunners(db, seatIds)` returns `[{ runnerId, name, kind, tokenState, room }]` for each seat. See `tests/agents/runners.test.cjs` and `tests/agents/room.test.cjs`.

The agents page (CLB-1554) uses one batch from `runnerRooms` and the same timestamp for `seatRunnerHolders` and `bestRoom`. This keeps the list of token holders and the capacity reading in sync.

### `agent-runs` to `issue-run-view` and to stech's runner

Checkout keeps the free-text `runner` input from older runners and stores it in `AgentRun.runner`. It also accepts an optional `account` (text, at most 64 characters). A refused second run answers `409 seat_running`.

The read responses from `openRun` and `getRun` add `runner: { id, name, kind } | null` and `account`. The response builds `runner` from the token-linked `runnerId` and returns null when there is no link. Neither read exposes the stored free-text field. See `tests/agents/runs-lease.test.cjs`.

### Pairing

### How a client identifies the seat owner

The pairing route and personal runner replies stay the same. A personal runner names its owner in `runner.ownerId`.

On `POST /api/runner/seats`, a company reply has `runner.kind` equal to `company` and `runner.ownerId` equal to `null`. Each entry in `seats` carries its own nonempty `ownerId`, including held seats and entries with a `problem`. This is the seat's actual owner. Payment, login and consent are separate decisions. The administrator who paired the runner has no effect on that identity.

A valid company reply may have an empty list. A missing owner, a conflicting personal owner or an incomplete response must never clear the client's held state. Verify both products together before pairing. The companion client change is [STECH-1347](https://collab.weez.boo/weezboo/issues/STECH-1347).

Only a scoped company runner includes `runner.trial`. Its `seatId` is fixed and its `usedAt` is initially null, then a UTC timestamp. A reply can contain at most the matching seat. After checkout, the original run can still renew and finish. The trial fields alone never authorize a start.

Compare the Collab first-use time with the independent Stech run record after the trial. If only one side recorded a start, stop for reconciliation. Do not start another task to try to make the records agree.

### Optional one-seat trial (CLB-1551 through CLB-1555)

Decision 25 covers review of this feature. Pairing a real runner and applying the migration to a shared database need separate approval.

**Release dependency.** CLB-1553 must ship with or after CLB-1555. A seat created under a retired name can reuse its ID. CLB-1555 criterion 5 removes every trial bound to that seat in the retirement transaction. The replacement needs fresh admission even when its ID is unchanged.

When a poll carries no state, room figures or ended runs, it updates the runner heartbeat (`AgentRunner.lastSeenAt`) on the usual cadence. It leaves saved figures and no-room spells unchanged. CLB-1555 uses the last eligible contact, including a heartbeat without a figure, to time a later loss of capacity. It owns the eligibility and history calculations.

1. A workspace Owner or Admin opens Runners. The workspace runners response includes `trialSeats` for managers, with the ID, name, role and project of each eligible seat. A workspace-wide seat has a null project.
2. The manager selects one seat for a new company runner. The page posts `{ code, kind: "company", trial: { seatId } }`. Only omitting `trial` requests ordinary company admission. An invalid trial, a personal runner or an unavailable selection fails before the pairing code is consumed.
3. The runner keeps its original seat ID. A refresh, a held token, a capacity report and a renewal all use that same selection. An archived project, an inactive owner, a retired seat or a deleted seat yields no replacement. The runner may report the program for its own run only.
4. The first committed checkout sets `trialUsedAt`. A failed transaction leaves the trial available. A used runner has no capacity for another start. Only its own running or waiting run on the selected seat can keep or renew the token, and only while the lease is valid. Batch completion cannot add another issue. A lost run, removal of the issue or a later renewal leaves the trial spent.
5. The runner response includes `runner.trial` with `seatId` and `usedAt` for a trial. The workspace list shows zero or one available seat and the first-use time. Only managers receive the selected ID in that list. After the run ends, refresh returns no seats. Remove the runner at the end of the test to revoke previously issued tokens.

Collab enforces these rules by itself. The operator-led pool test also needs Stech's independent limits for the selected company-paid account, program and single start. Confirm both controls before any sign-in.

## Out of scope

stech chooses the account and sets the caps. Moving every seat into the pool is a later step. This work adds no project or seat opt-out and no new notification to the owner.
