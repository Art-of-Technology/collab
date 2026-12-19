# Company runners for stech's pool

When a seat reaches its owner's limit, stech's pool can run a waiting issue on another company account. The seat keeps its owner. The workspace connects the pool runner once, alongside the owners' runners.

Cem Sisman approved the CLB-1297 plan on 11 December 2026 and the five waves of CLB-1390 on 12 December. The pool release (STECH-921) depends on this work.

## Decisions

| # | Question | Answer |
| --- | --- | --- |
| Q1 | Who owns a company runner? | A. The workspace. Mark it as a company runner and log who connected it. The runner stays connected if that person leaves. Connecting it ends no other runner. |
| Q2 | Who can manage it? | B. Admins, Owners and the primary owner can connect, remove and renew tokens. Only they see those buttons. Members cannot perform these actions. |
| Q3 | Which seats get tokens? | A. By default, every runner-run seat in the workspace whose owner is an active member, even if the owner has no runner. Skip retired seats, archived projects and hand-run seats. See the [one-seat trial](#optional-one-seat-trial-clb-1551-through-clb-1555) for the exception. |
| Q4 | How many runs at once? | A. One live run per seat across all runners. Keep the per-issue limit. See the [checkout contract](#agent-runs-to-issue-run-view-and-to-stechs-runner) for when to retry. For parallel work use more seats and each runner's “Runs at the same time” setting. |
| Q4a | Does a lost run hold the seat? | A. No. Only running and waiting runs hold it. A lost run still blocks its own issue. |
| Q4b | Does the limit cover hand-run seats? | A. Yes. The same limit applies to every seat. |
| Q5 | Which room figure counts? | A. Keep each runner's report separately. For shared seats, follow [Report room](../../../content/docs/agents/runner-contract.md#report-room). Name the runner whose figure counts wherever room appears. The seat starts giving up work only when no eligible runner has room. |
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

### Checkout and the issue timeline (CLB-1395, CLB-1397)

Pass the runner ID from the token check in `src/lib/apps/auth-middleware.ts` to checkout. Record that ID and the optional account label on the run. Enforce Q4 at checkout. On the issue page identify a company runner and show its name and account, for example “Pool runner 'stech-pool-1' · account ops-3”.

### Room (CLB-1396)

The room helpers and `tests/agents/room.test.cjs` stay in `agent-seats`. CLB-1396 covers both alongside the runner changes. The lead assigns it only while no other open issue holds `agent-seats`.

For [room reports](../../../content/docs/agents/runner-contract.md#report-room), `fetchSeats` rechecks seats under lock. An omitted pending token cannot prove a connection. If an unused trial seat becomes eligible again, a valid `have` token for its active account can prove the connection.

Save accepted figures in `AgentSeatRoom`. A report needs an accepted state or figure to change room or waits. Even in a mixed report, `runnerRooms` counts a token as usable only if the seat account is active in that workspace. Cache `bestRoom` for affected seats in the seat's `room` fields for Home and assigner notifications.

When an ordinary company poll skips a disconnected seat, use its previous connection only to date a loss. Even if the owner returns, omit that seat from the reply, preserve its cached figure and refuse its `rooms` and `ended` entries.

A lone personal runner's figure can outlast its last token. If an accepted `paused` or `disk_full` state takes that room away, both waits start at the report even if Collab refuses that seat's new figure.

Even silent or refused polls update `AgentRunner.lastSeenAt` if it is over a minute old. After a gap, an accepted state (even a repeated pause or full disk) or seat figure can confirm contact sooner. Personal and ordinary company runners can confirm recovery before a peer connects. A silent replacement alone does not establish recovery. A figure alone preserves a pause. Overlapping renewals keep the throttle even after first use.

Both waits start at the last verified loss of room. After a trial is spent, CLB-1555 records a proven loss before a silent or refused poll replaces a working company runner's last contact. Use cleanup time if a refusal erased the only evidence of work at revocation. An uninterrupted renewal preserves both deadlines. After recovery the next loss starts new waits.

For personal and ordinary company runners, issuing a token during an `ended`-only poll does not prove recovery. A later check-in can confirm a connection, but a failed poll's heartbeat cannot. If no other runner has room at any point from the original loss through the last withdrawal, keep that loss time regardless of the order in which overlapping replies fail.

Another runner can regain room by sending a positive figure or reporting `working` with a fresh positive figure on file. If it had room at the original loss or regained it during delivery, pending replies can mask a subsequent zero, `paused` or `disk_full`. Both waits can then start when the last pending token is withdrawn or revoked. A repeated pause or full disk during delivery counts even across overlapping replies. A prior state alone cannot start either wait.

In `src/lib/agent-seats.ts`, `markNoRoom` / `saysNoRoom` require no eligible runner with room. After a working runner's zero goes stale, start both waits at the next zero, `paused` or `disk_full`. A silent company runner can mask a paused owner's first zero. If the last runner with a stale figure leaves during that pause, both waits start at its departure despite a silent peer. Resuming with zero keeps those deadlines. See `tests/agents/runner-trial.test.cjs`.

### Agents pages and docs (CLB-1398)

Use the runner list and seat data below for the two views in Q8. Gate the management controls by Q2. Explain company runners in `content/docs/agents/`.

## Contracts

### `schema` to `agent-runners`, `agent-runs`, `issue-run-view`

Decision 25 adds two nullable fields to `AgentRunner` for an optional company trial. Both fields stay null on personal, pending and ordinary company runners.

- `AgentRunner.trialSeatId` is the one selected seat. Admission sets it in the same update as the workspace. It cannot change afterwards. Keep this ID when a seat disappears. Clearing it would allow all eligible seats. Validate the workspace and the seat on admission, fetch and checkout.
- `AgentRunner.trialUsedAt` is the time of the first committed checkout. Set it in the transaction that creates the run. A rollback leaves the trial available. Updating or deleting the run, issue or seat cannot clear the time or start another run.

Apply the reviewed migration before sending either field to a shared database.

The schema in `prisma/schema.prisma` and the migration add `AgentRunner.kind` (`person` or `company`), `AgentRun.runnerId` and `AgentRun.account`. The new table `AgentSeatRoom` holds `seatId`, `runnerId`, `room`, `program` and `at`. The partial index is `AgentRun_one_live_per_seat`. See `tests/agents/seats-schema.test.cjs`.

### `workspaces-and-access` to `agent-runners`, `agents-ui`

`src/lib/workspace-authority.ts` grants `companyRunners.manage` to Admins and above. See `tests/security/workspace-authority.test.cjs`.

### `agent-runners` to `agents-ui`

Connect an ordinary company runner using `POST /api/workspaces/[workspaceId]/agent-runners` with `{ code, kind: "company" }`. `listRunners` returns `company: [{ id, name, admittedAt, lastSeenAt, state, seats }]` and `mayManageCompany`. See the [one-seat trial](#optional-one-seat-trial-clb-1551-through-clb-1555) for the extra request and response fields.

`seatRunners(db, seatIds)` returns `[{ runnerId, name, kind, tokenState, room }]` for each seat. If the page already has the readings from `runnerRooms`, use `seatRunnerHolders(sources, now)` with those readings and the same time. See `tests/agents/runners.test.cjs` and `tests/agents/room.test.cjs`.

### `agent-runs` to `issue-run-view` and to stech's runner

Checkout keeps the free-text `runner` input from older runners and stores it in `AgentRun.runner`. It also accepts an optional `account` (text, at most 64 characters).

On `409 seat_running` (“The seat is already running”), try again after the seat is free. On `409 runner_trial_used`, do not retry. The trial allows only one start, even after the run ends. Batch completion cannot add another issue to the trial.

The read responses from `openRun` and `getRun` add `runner: { id, name, kind } | null` and `account`. The response builds `runner` from the token-linked `runnerId` and returns null when there is no link. Neither read exposes the stored free-text field. See `tests/agents/runs-lease.test.cjs`.

### Pairing

The pairing route and the shape of personal runner replies stay the same.

When processing a report and again before delivery, `fetchSeats` checks that the seat’s owner, service account, project, built-in role and custom role still match the selection. The custom role ID stays internal. For both held and newly issued tokens, Collab checks expiry, revocation and the seat account’s active workspace membership before replying.

#### How a client identifies the seat owner

A personal runner names its owner in `runner.ownerId`.

On `POST /api/runner/seats`, a company reply has `runner.kind` equal to `company` and `runner.ownerId` equal to `null`. Each entry in `seats` carries its own nonempty `ownerId`, including held seats and entries with a `problem`. This is the seat's actual owner. Payment, login and consent are separate decisions. The administrator who paired the runner has no effect on that identity.

A valid company reply may have an empty list. A missing owner, a conflicting personal owner or an incomplete response must never clear the client's held state. Verify both products together before pairing. The companion client change is [STECH-1347](https://collab.weez.boo/weezboo/issues/STECH-1347).

Only a company trial includes `runner.trial` in admission and refresh replies. Its `seatId` is fixed and its `usedAt` is initially null, then a UTC timestamp. The trial fields alone never authorize a start.

Compare `runner.trial.usedAt` with the independent Stech run record after the trial. If only one side recorded a start, stop for reconciliation. Do not start another task to try to make the records agree.

### Optional one-seat trial (CLB-1551 through CLB-1555)

Decision 25 covers pull requests and review only. Pairing a real runner and applying the migration to a shared database need separate approval.

**Release dependency.** Review and ship CLB-1553 and CLB-1555 together. CLB-1553 dates capacity losses for personal and ordinary company runners, affecting reassignment even without a trial. CLB-1555 excludes spent trials and their figures from new work and removes bound trials when retiring a seat in the same transaction. A valid lease can still resume its run.

Before release, check both reporting orders with a personal runner at zero and a trial at 80% that spends its only start. The saved 80% must stop counting. A silent runner that later reports zero must keep both established deadlines.

A trial's first contact cannot start or end a wait without an accepted state or room figure. Collab records no separate per-seat history for silent polls or refused reports. See [Room](#room-clb-1396) for how CLB-1555 handles a loss of capacity before the heartbeat.

1. Only managers (Q2) receive `trialSeats` in the workspace runners response. Each eligible seat has an ID, name, built-in role and project. Show the workspace’s role name (`customRole`) when present. A seat with no custom role returns `null` for that field. A workspace-wide seat has a null project. CLB-1554 covers the seat picker.
2. Send `{ code, kind: "company", trial: { seatId } }` using an ID from `trialSeats`. Omit `trial` for an ordinary company runner. The ID must be 1–128 UTF-16 code units long and contain no whitespace, NUL or unpaired surrogates. An invalid ID, a malformed trial or a trial on a personal runner returns `400`. A well-formed ID that matches no eligible seat in this workspace returns `422 trial_seat_unavailable`. Neither error consumes the pairing code.
3. Refresh returns at most the selected seat. Collab checks retirement, seat eligibility and the current run inside the issuance transaction and again before replying. For an eligible trial, `handoff_unavailable` triggers recovery only if Collab cannot confirm a usable token from `have`. If a token fails the [final checks](#pairing), Collab omits it and retries delivery unless the seat already has another `problem` to return.

   After checkout, refresh returns no seats unless the original run is `running` or `waiting` and its lease is still valid when the check returns. If the final check sees a late renewal or a returning owner, Collab prepares the same seat again. If the first lookup found no seat, it repeats that lookup. It rechecks the seat, owner and lease without repeating the report. If the seat remains eligible but the handoff still fails after two retries, refresh returns `503 handoff_unavailable`. A finished trial skips seat preparation. Moving the issue to Trash or archiving its project suspends delivery even for a workspace-wide seat. Restoring the issue or project while the lease is valid lets the same run continue without resetting `usedAt`.

   After checkout, each accepted state report advances `updatedAt` under lock, even on repeats. For a [deferred state change](../../../content/docs/agents/runner-contract.md#report-room), Collab locks the runner again. The write requires an eligible seat, a live lease, a valid held or replacement token, the report's `updatedAt` and unchanged `state` and `lastSeenAt`. When a connection expires during issuance for an eligible seat, delivery checks the replacement before that lock. One state check consumes the decision even on mismatch. A later retry can return a connection without replaying the state or heartbeat.

   Any runner may retry with just the old token ID for a seat in `have` while a renewal is still on its way. If both tokens are usable and the renewal expires later, Collab returns the held `tokenId` and `expiresAt` without resending either token. A database commit can finish after a client timeout, so Collab rolls back any attempt to discard that renewal. The retry creates no token or `agent_token.created` entry for that seat and leaves both deadlines unchanged. First use of the renewal retires the old token unless retirement needs a retry. If the reply was lost, the runner may need to wait until the held token expires before it can fetch another replacement.

   With equal deadlines, a retry can replace the pending token. If first use wins, the retry keeps the adopted token. If the retry wins, a request with the retired token gets `401 invalid_token` and leaves the held token usable. Personal and ordinary company runners follow the same rule when the pending token expires sooner.

   For a one-seat trial, Collab skips held replacements that expire before the working token. On first use, Collab revokes a shorter replacement and returns `401 invalid_token`. If Collab observes expiry during withdrawal, the expiry rules below apply and the replacement stays revoked. If an overlapping renewal creates a shorter token, Collab revokes it before replying with `problem: "shorter_renewal"`. The reply names the working token only if the runner listed it in `have`. Otherwise `tokenId` and `expiresAt` are null. The original keeps its deadline. A replacement with the same or a later deadline retires the original on first use. If retirement fails while the replacement is still valid, Collab returns a server error. Keep the original and retry.

   Every trial token uses the creation time checked under the seat account lock. If that time is at or before the newest live token's creation time, Collab returns `shorter_renewal` without issuing or revoking a token. Retry on the next poll.

   Personal and ordinary company runners keep the issuer's clock and 30-day schedule. Collab defers issuance if the creation time is at or before that of the newest unrevoked token. If a token fails the [final checks](#pairing), the seat omits `token` and returns null for `tokenId` and `expiresAt`. Collab preserves any existing `problem` or sets it to `handoff_unavailable`. The next poll can retry.

   If the first-use transaction cannot start or rolls back, Collab can recheck an original or replacement token for a personal or ordinary company runner. The seat owner and service account must both be active in the workspace. Any project linked to the seat must belong to that workspace and remain unarchived. Collab may record first use separately in the existing timestamp only if the token is still unused, unexpired, unrevoked and belongs to the same active runner and seat. Concurrent requests keep the first recorded time. The next request retries any pending retirement. Trials still require the transaction.

   When no usable token matches `have`, a trial normally keeps the oldest usable token for that runner and seat. A newer reply may still be in transit. Personal and ordinary company runners do the same for a stale token ID, but normally keep the newest usable token when no ID in `have` belongs to that seat and runner. If the runner previously reported holding the older token when it requested a longer renewal, omitting that ID on a retry leaves both tokens in place until first use or expiry.

   A runner can lose both a renewal and the first reply after its original token expires. When the deadlines differ, Collab can issue a fresh token on the next poll, even with an empty `have`. It keeps the token with the later deadline regardless of which renewal came first. Collab checks both issuance records to confirm that the original had expired by the second reply. The renewal with the earlier deadline must still be pending. First use changes that token's stored update time, including when an ordinary runner must retry retirement. If that token was used or its status is unclear, Collab keeps both connections and defers issuance. A missing or stale ID alone never proves expiry or first use.

   Collab defers issuance if a replacement would discard a usable token with a later deadline than the one it would keep. It never returns an unclaimed ID as held. If issuance is deferred and no usable token matches `have`, personal and ordinary company runners get `problem: "handoff_unavailable"` with `tokenId` and `expiresAt` both null. A retry can succeed after first use of the pending renewal or the earlier expiry.

   An unrevoked runner token gets `401 invalid_token` at the exact deadline and `401 token_expired` after it. The first expiry result stands for the rest of the request, even on a cache hit or if the clock moves back.

   When all of a runner's tokens for a seat have expired, issuing a replacement keeps only the newest expired token at its original deadline. Personal and ordinary company runners also keep the newest token if it expired while an older one still works. Collab can retire the expired token on first use of the replacement or when it issues a second replacement, even if the first reply was lost. After retirement, requests with that token get `401 invalid_token`.

   For personal and ordinary company runners, a replacement issued at or after the previous token's deadline keeps that token expired even if the clock moves back. The **Agent tokens** page marks the original as **Expired**. Collab excludes it from the usable token count when issuing or revoking a token or granting access to another workspace. If Collab withdraws the replacement and no usable token remains for that runner and seat, the holder list shows `expired` and the pool ignores that runner's room for the seat.

   Collab checks the replacement’s deadline at the retirement timestamp and again after the write. If either check detects expiry, Collab rolls back the retirement. If retirement commits before Collab detects expiry, the original stays retired and returns `401 invalid_token`. With equal deadlines, neither token can be used once that deadline arrives.

   For personal and ordinary company runners, Collab checks held tokens, active owners and seat eligibility in one snapshot. It omits seats that lose eligibility or no longer match the selection, including seats retired and recreated under the same ID. Personal replies keep the `seat_changed` notice without a token if the seat changed during issuance. Collab revokes only newly issued tokens it withholds, even if the seat stays in the reply. It rechecks the remaining seats without repeating the report.

   For personal and ordinary company runners, `agent_token.created` starts with `pending: {}`. `pending.loss` records when the original connection ended if a peer [had room then or regained it during delivery](#room-clb-1396). Withdrawal passes this evidence to overlapping replies for the same runner and seat. A peer reporting a pause or full disk sets `pending.repeated` on open deliveries for that seat. Cleanup can also carry this signal forward. Before revocation, management reads both fields. An undelivered connection cannot turn an unchanged pause into a new wait.

   A committed capacity report clears `pending` for contributing tokens. Only a renewal with an accepted report for that seat records `renewal.reported`. For ordinary runners, only that link can establish overlap across a clock difference. Collab marks the rest `pending.ready` so peers can still record changes during the [final checks](#pairing). Expiry observed during seat selection, eligibility checks or on return stands across delivery retries even if the clock moves back. Failed checks leave the other records pending through cleanup. On success, Collab locks this reply's pending records, keeps a snapshot for cleanup and clears them in one batch. If either acknowledgement is lost, cleanup locks the records, retries a failed lookup and preserves a committed batch. Collab rechecks the whole reply after confirmation.

   If refresh fails, Collab waits for issuance to commit or roll back before withdrawing that request's new tokens. If a report's outcome is unclear, cleanup checks it under lock. A committed report can confirm capacity even if its acknowledgement was lost. The final delivery check alone cannot. If first use retires a confirmed predecessor before a trial renewal's recorded creation time, the renewal link alone proves continuous coverage. A confirmed connection revoked before its own recorded creation time loses room at revocation. Stored timestamps stay intact. For an unconfirmed token, cleanup removes any `pending` field and sets `withdrawn: true`, preserving earlier revocations. Withdrawal and changes to room and waits commit together. If cleanup fails, the caller receives the original error. See `tests/agents/runners.test.cjs`.

   A trial refresh also returns no seats if the seat's own project is archived, its owner is inactive or the seat was deleted. A retirement recorded after admission hides the trial from the workspace list and makes refresh return `401 runner_refused`. A replacement needs fresh admission even if it reuses the name and ID. See `tests/agents/runner-trial.test.cjs`.
4. The workspace list shows `trial.usedAt` to everyone who can see the runner and `trial.seatId` only to managers. The seat count is one for an unused trial with an eligible seat and zero otherwise.
5. After [room reporting](#room-clb-1396) ends, the trial runner can still report the program for its own run on the eligible seat under `ended`, even when the reply lists no seats. The run's project must still be active in the same workspace, including for a workspace-wide seat. Ineligible run IDs appear in `refusedRuns`.
6. At the end of the trial, choose **Remove** on that runner and confirm with **Remove runner**. This disables its credential and revokes its tokens, including any pending renewal. **Renew tokens** leaves the runner connected and preserves both the selected seat and `usedAt`.

Collab enforces these rules by itself. The operator-led pool test also needs Stech's independent limits for the selected company-paid account, program and single start. Confirm both controls before any sign-in.

## Out of scope

stech chooses the account and sets the caps. Moving every seat into the pool is a later step. This work adds no project or seat opt-out and no new notification to the owner.
