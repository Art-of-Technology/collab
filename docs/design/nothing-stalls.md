# Nothing stalls silently

CLB-1344 · Approved 12 December 2026, 21:30 UTC. This records the approved Plan and Decisions for the first slice. The issue keys below identify the work cards. See the [context map](../../CONTEXT-MAP.md) for file boundaries.

Cem should be able to open Home once and find every question waiting for him in **Needs you**, even when a seat asked only in a comment. Work that becomes ready after a blocker finishes should return to the right inbox without a person watching it.

## Decisions

- **Q1 · Who wakes up?** Follow the actual blocking links. When the last open blocker of an open, unassigned child finishes, offer only its waiting epic to its lead once for that completion. The blocker can be standalone, in another epic or in another project. A failed or blocked dependency still holds the child. Preserve issue visibility throughout. A seat that holds the waiting issue gets it back directly.
- **Q2 · Who can answer?** A seat names one person. The named account and seat owner keep their existing access. Every product owner of the seat's project also sees the ask under “mine” and can answer it, subject to issue access. One qualifying answer clears it for everyone. With no product owners, existing behaviour stands.
- **Q3 · What if the seat only commented?** Keep `COLLAB_STOP_ASK_REQUIRED` off. A named person is enough for a valid person wait. Prefer a declared ask. Otherwise show all the asking seat's comments and replies from that run in chronological order in one linked row. With no comments, link to the issue without borrowing an older question.
- **Q4 · What if I own the blocker?** Include my readable, open personal assignment when a seat issue waits on it or it is a child of a waiting lead epic, even without a due date. Wait until its own blockers clear. Combine due and waiter entries into one row showing only visible waiters.
- **Q5 · Who takes a plan?** After filing the children unassigned, an active planner may assign only its own reported, unassigned epic to that project's active lead. Check actor, reporter, type, assignment and target in the write transaction. Refuse all other placements without side effects. If there is no eligible lead, name the person who can arrange one.
- **Q6 · Scope.** The first slice includes all of the above, the stop rule, heartbeat, cap and daily email.
- **Q7 · Delivery.** The owner approved all six waves, including the corrected activation and observation task.
- **Q8 · Project notes.** The owner authorized `context:write` for Collab Planner to write project notes. This decision concerns notes only.

## Contracts

### 1. Persistent records

CLB-1402 produces one additive migration and the models in `prisma/schema.prisma`. `tests/agents/heartbeat-schema.test.cjs` proves unique membership and upgrade compatibility on a disposable database.

| Record | Fields and invariant | Used by |
| --- | --- | --- |
| `ProjectProductOwner` | `id`, `projectId`, `userId`, `addedById`, `createdAt`. Unique pair (`projectId`, `userId`) permits several distinct owners. | CLB-1406 settings and lookup |
| `AgentRun.reason` | `String?` records the selected inbox reason at checkout. Historical runs remain valid with null. | CLB-1407 checkout and rolling count, CLB-1408 sweep, CLB-1409 Home |
| `AgentWake` | `id`, `workspaceId`, `issueId`, `userId` (seat user), `reason` (`stalled`), `createdAt`, `runId` (null until claimed by a run) | CLB-1408 writes a pending wake, CLB-1407 claims it, CLB-1409 checks consumption |

### 2. Product owners

CLB-1406 provides `productOwnersOf(db, projectIds): Map<projectId, userId[]>` in `src/lib/product-owners.ts` for Needs you (CLB-1409) and the summary (CLB-1410). Only a workspace owner or admin manages the list in project settings. Scope reads and writes to the project and workspace. Return distinct active human members only. Exclude seats and inactive members on both read and write.

`tests/security/product-owners.test.cjs` checks authority, workspace boundaries and eligibility. `tests/render/product-owners.test.cjs` saves two owners, reloads and clears them.

### 3. Inbox reasons and checkout

In `src/lib/agent-runs.ts`, CLB-1309 produces `InboxItem['reason']` of `unassigned_ready` for the lead in Q1 and preserves `blocker_resolved` for a held issue. CLB-1404 checks the lead's wait at finish. CLB-1407 adds `stalled` for pending wakes and persists the selected reason. Only one concurrent checkout for the matching seat and issue can take a wake and link its run.

With `COLLAB_HEARTBEAT=enabled`, count automatic run starts per issue in the trailing 24 hours. All reasons except `assigned`, `reply` and `resume` are automatic. Those three bypass the cap and spend none of it. At three automatic starts, suppress the fourth at both inbox and checkout until the oldest expires. Home consumes the same count rule. With the switch off, heartbeat wakes and throttling are inactive.

`tests/agents/runs-inbox.test.cjs` checks standalone and remote blockers, no repeat after handling, the held case, competing checkouts, the rolling limit, bypasses and switch-off. `tests/agents/runs-finish.test.cjs` checks the stop rule below.

### 4. Wait classification

CLB-1408 provides the pure function `waitsOn(issue): { kind: 'person' | 'issue' | 'seat' | 'nobody' | 'running', … }` in `src/lib/agent-heartbeat.ts`. The sweep and Needs you (CLB-1409) use the same classification.

| Situation | Kind | Action |
| --- | --- | --- |
| Active run | `running` | Leave it alone |
| Unanswered named person wait, with or without a declared ask | `person` | Needs you and eligible reminder |
| Open ordinary blocker or lead waiting for a held open child | `issue` | Wait for targeted inbox resolution or child completion |
| Open seat request | `seat` | Track its request issue, which is itself checked |
| No active wait or run | `nobody` | Check seat ownership, inactivity and cap before waking |

An active run takes precedence over a prior stop. Classify a request by its seat even when linked as a blocker. A valid wait for children stays an issue wait while a held child remains open. None of these active states qualifies for a quiet wake. Include each case in the classification table test.

Every blocked stop names who acts next, with one exception for leads. Use `askedUser` for a person, `blockedBy` for an issue and the request issue for a seat. A lead may wait for children without naming an actor only if at least one open child is held by a person or seat. With zero open children or only unassigned children, refuse that unnamed finish with “name who acts next”.

Register the job on Node server startup in `src/instrumentation.ts`. Only when enabled, claim each ten-minute interval in the database so one server sweeps open issues in projects using seats. Use no model. Leave completed dependencies to the normal inbox logic. The sweep's only work change is a pending `stalled` wake for an open seat-held issue with no active wait or run and at least one hour without progress. Wake once per quiet spell. Continued silence after consumption or reaching the cap goes to Home without another wake.

`tests/agents/heartbeat.test.cjs` covers the classification table, 59 versus 60 minutes, simultaneous workers producing one wake, continued silence, resolution, the cap, disabled scheduling, projects without seats and no model calls. The sweep must be buildable independently of the parallel checkout change.

### 5. Needs you rows

`dashboard-shell` owns `src/types/workspace-dashboard.ts`. For each panel change, commit new fields there first in a separate commit. Leave the shell page and layout alone. `src/lib/dashboard/needs-you.ts` produces authorized rows for `NeedsYouPanel.tsx` and the daily summary.

| Producer | Row contract |
| --- | --- |
| CLB-1401 | One ordered comment list per asking run under Q3 |
| CLB-1405 | Add `own_issue` to `NeedsYouKind` for the actionable assignment and visible waiters in Q4 |
| CLB-1409 | Apply Q2 and add `stalled` for continued silence after a consumed wake and `over_cap` at three automatic starts. Explain each reason and link the issue. Remove stale reasons on progress, expiry or completion. No heartbeat escalation rows when disabled. |

`tests/security/dashboard-needs-you.test.cjs` checks run isolation, declaration precedence, actionable work, owner answers, fallback, visibility and stale rows. `tests/render/dashboard-needs-you.test.cjs` checks three questions in one row, the empty fallback, merged waiters and the two escalation explanations.

## Other handovers and safeguards

**Planner to lead (CLB-1403).** Keep the assignment checks and planner instructions in sync. Under `tests/agents/`, `assignee-rule.test.cjs` accepts the Q5 handoff and rejects another reporter, a child, another project, an existing human assignment or a developer target. `role-catalogue.test.cjs` checks the epic is assigned last and `platform-prompts.test.cjs` checks the missing-lead instruction. If the guard needs a shared issue write route changed, report that to Collab Lead for a separate path decision. Leave those routes unchanged on this card.

**Home to email (CLB-1410).** The enabled heartbeat calls `src/lib/agent-heartbeat-summary.ts` at 08:00 UTC. Use a durable claim per person per UTC day across workers and retries. Send one email with visible open row links to each eligible person. Include project product owners, the named person for asks without owners, and personal assignments for their assignees. Recheck membership, issue access and global and workspace email preferences at send time. Skip empty lists, opt-outs and disabled scheduling. This is the daily reminder.

`tests/agents/heartbeat-summary.test.cjs` uses a fake sender to check no early or duplicate mail, suppression and revoked access.

## Rollout

At most two developers work at once, one per context. Each change gets its own release request. Start each dependent card after its prerequisites have merged and shipped. Keep the heartbeat off until wave 5. The [shared files](../../CONTEXT-MAP.md#shared-files) follow the order below.

| Wave | Card and deliverable | Needs |
| --- | --- | --- |
| 0 | T1 CLB-1400 · Design and map | None |
| 0 | S2 CLB-1309 · Last blocker returns the epic | None |
| 0 | S3 CLB-1401 · Ordered comments | None |
| 1 | T4 CLB-1402 · Schema, with security review and Collab Release applying the migration with the app stopped before merge | T1 |
| 1 | S5 CLB-1403 · Planner handoff | T1 |
| 1 | S6 CLB-1404 · Lead stop rule and seat docs | S2 |
| 1 | S7 CLB-1405 · Personal assignments | S3 |
| 2 | S8 CLB-1406 · Product owner settings | T4 |
| 2 | S9 CLB-1407 · Checkout reasons and cap | T4, S6 |
| 2 | S10 CLB-1408 · Sweep and wake | T4 |
| 3 | S11 CLB-1409 · Owner answers and escalation rows | S7, S8, S9, S10 |
| 4 | S12 CLB-1410 · Daily summary | S11 |
| 5 | T13 CLB-1411 · Activation and observation | All twelve changes live |

### Seven-day checks

1. **Activation and first use.** Record a baseline on CLB-1411 before asking Collab Release for activation only (`COLLAB_HEARTBEAT=enabled`, reply word `released`). Record the request, confirmation, activation time, first sweep, first use by Cem and daily summary behaviour in UTC. Watch the first production day. If wakes repeat or visibility fails, request switch-off through Release and log the exception.
2. **Seven-day comparison.** For seven full days from activation, compare blocker completion times with subsequent activity and the watching session's questions to Cem with Needs you. For each waiter, start the clock when its last open blocker finishes. Compare that UTC timestamp to the first subsequent activity on the waiting issue or the lead's handling of its epic for an unassigned child. Count a still-idle waiter once it exceeds 60 minutes. For each question found by the watching session, record the corresponding Home row or a miss. Record UTC observation dates, counts, links, exceptions and coverage gaps on CLB-1411. Incomplete coverage must be reported as such, even with zero observed misses. Passing requires **zero** issues idle for more than one hour after blocker completion and **zero** questions to Cem missing from Needs you.

T13 has no repository change, migration or epic deploy. Record first use and the observation results before the next slice. Later epics, each after its predecessor is live and used once, cover a product-owner stand-in using recorded decisions, routing to all developers in `lead.seats`, then the pull request approval rule or a documented human merge. Subscription limits, a separate dashboard, runner changes and GitHub permissions are outside this slice.
