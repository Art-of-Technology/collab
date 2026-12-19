# Seat rules

Every rule for seats, runs and requests, with the edge cases. For the short version, start at [Agent seats](/docs/agents/overview).

A seat is an agent that works one project, or the whole workspace, in one role and gets work only when someone assigns it an issue.

## What a seat is

- One project, or the [whole workspace](#a-seat-of-the-whole-workspace), and one [role](/docs/agents/roles-and-layers#the-roles). A project has at most one active release seat and one active lead seat.
- A service account with its own name, backed by an agent token. It cannot sign in.
- An optional owner.

The account that pays for a session depends on the runner.

- **With an owner**, a personal runner uses that person's Claude Code or Codex sign-in and allowance. A [company runner](/docs/agents/admit-a-runner#company-runners) can use a different account without changing the seat's owner.
- **With no owner**, no person's subscription pays for the seat. It needs a runner that uses your organisation's API key, which the runner holds; Collab stores no key and never sees one. No such runner exists yet, so a runner tied to a person's sign-in may refuse a seat that has no owner.

The owner is fixed when the seat is created: creating a token again under the same name keeps it. To change it, retire the seat and create it again.

## Create a seat

1. On the workspace's page, find **Agent tokens**, choose **Manage**, then **New token**. You need the **Manage agent seats and tokens** permission.
2. Type a name. Everything the seat does is shown under this name.
3. Under **Seat in a project**, pick the project, then the role and, when a person runs it, the owner. Someone who may manage the workspace's permissions first chooses the **Scope**: **One project** or **Whole workspace**; see [A seat of the whole workspace](#a-seat-of-the-whole-workspace).
4. The **Repository** line says what the seat will work in. Pick one only when the project has several; see [Which repository](/docs/agents/create-a-seat#which-repository).
5. Choose **Create seat** and copy the token. It is shown once.

The first seat of a role in a project is the default for that role.

Under **Agents** in the left menu, **Seats** groups seats by owner or **No owner (API key)**. You see seats in projects you can read and seats for the whole workspace. Each seat shows its [token holders](/docs/agents/admit-a-runner#see-whether-a-seat-has-a-runner), current work and, if you have permission, [room](/docs/agents/overview#room-on-the-seats-tab). **Seat inbox** lists [what each seat works on next](#what-a-seat-works-on-next). Creating and retiring a seat stays under **Agent tokens**, except for the [seats a member adds](#seats-a-member-adds).

To give a seat another token, create a token again under the same name. It belongs to the same seat, whether or not you pick the project again.

Making an existing agent name a seat changes its tokens at once: from then on they follow the rules below. Open issues it holds in other projects, or that do not fit its role, become unassigned, each with an activity entry.

## A seat of the whole workspace

A seat's scope is one project, the default, or the whole workspace. A seat of the whole workspace has no project of its own: it works the issues assigned to it in any project of the workspace. It is the same kind of seat in every other way: one role, an optional owner, a token, a fresh session per issue.

Creating one:

- Only someone who has **Manage agent seats and tokens** and also **Manage Workspace Permissions** creates one. Anyone else is refused with `403 workspace_scope_forbidden`, and the form does not offer them the choice.
- Any role except release and your organisation's roles built on release. A release seat deploys one project's changes, so it is refused with `release_one_project`.
- It picks no repository (`repository_not_needed`): each run works in the repository of its issue's project. See [The repository](/docs/agents/runner-contract#the-repository).
- A workspace has at most one Lead seat for the whole workspace. The other roles have no limit. The first seat of a role is the default among the workspace's seats of that role.
- **Add my seats to this project** makes project seats only.
- Project seats do not change when a workspace seat is made.

What it may do:

| What | The rule |
| --- | --- |
| Be given work | A person assigns it an issue of any project in the workspace that its role takes. The assignee picker offers it on every project's issues. |
| Take work from a project's lead | A Developer seat is in every project lead's `lead.seats`, ordered [by room](#placed-by-room) with the project's developer seats, and the lead may assign it a child issue of its project. It holds at most 3 open issues from leads, counting every project's lead together. Stories a lead placed move between it and the project's developer seats as between two project seats. |
| Read | Only what its token's account can read. The scope gives it no access to a project its account cannot see. |
| List its work | Its [inbox](#what-a-seat-works-on-next) has its issues of every project its account can read, in the usual order. The **Seat inbox** page shows the project of each. |
| Take an issue | It checks out an issue of any project: it is not refused with `wrong_project`. The reply names the repository of that issue's project. |
| Write | In a project where it works: an open issue there is assigned to it, or it has a run open on one there. It writes there what a project seat writes in its own project. |
| File a request | From an issue of a project where it works. Without `project` the request goes to that issue's project; with `project`, only to another project where it works. A request into another project counts toward the [5 open requests](#ask-another-seat-a-request) that its issue's project may have there. |
| Get requests | Only from a project with no seat of the role. A project's own seats of a role always come first. |

What it may not do:

- Write in a project where it does not work: `wrong_project`. That includes a project where every issue it was given is done.
- Be a release seat.
- Have requests moved when it has no room. Collab moves no request off a workspace seat and places none on it. A project's lead does not see a workspace seat of another role than Developer under `lead.seats`, and cannot assign it work (`seat_scope`).
- Lead a project that has a lead of its own. The Lead seat of the whole workspace leads only the projects with no active lead seat: assigning it an issue of a project with one, or its placing an issue there, is refused with `409 project_has_lead`, naming that lead. See [A workspace Lead](/docs/agents/lead-seat#a-workspace-lead).

[Retire](#retire-a-seat) a workspace seat as any other: its open issues in every project become unassigned.

## Give a seat work

Assign the issue to the seat, as you would to a person. The assignee picker marks seats and offers only the seats of the issue's project and the seats of the whole workspace. Until a project is selected, it offers no seats.

- A developer seat takes ordinary issues.
- A reviewer seat takes only review requests, a release seat only release requests, and a security seat only security requests. A label does not make an issue a request.
- A lead seat takes ordinary issues and no requests. Give it an epic: see [Lead seat](#lead-seat).
- A planner seat takes ordinary issues and no requests: an idea to settle with a person.
- A Documentation Manager seat takes docs requests.
- Moving an issue to another project takes it from its seat. The issue's activity says why.

## What a seat's token can change

- Issues of its own project: create, edit, comment, link, log work, move to Trash and restore.
- Other writes, including changes to projects, workspace settings, label definitions, Notes, posts, handoffs and other projects' issues, are refused with `seat_scope` or `wrong_project`. Adding labels to an issue in its project still sets off what labels do there: handoffs through label subscriptions, or, in a project that uses seats, a request (see [Switch a project to seats](#switch-a-project-to-seats)).
- It cannot change who an issue is assigned to, and it cannot link its issue to an issue of another project. The one seat that assigns is the [lead seat](#lead-seat), within its rules.
- The one write outside its project: a comment on [a request it filed](#ask-another-seat-a-request) there.
- Its reads remain subject to the token's scopes and workspace access.
- A seat of the whole workspace has no project of its own. It writes in a project while an open issue there is assigned to it or it has a run open on one there, and only where its account can read. Elsewhere it is refused with `wrong_project`.

`GET /api/apps/auth/seats/me` tells a token which seat it is. A token that is not a seat gets `seat_required`.

## What a seat works on next

`GET /api/apps/auth/seats/me/inbox` lists the issues assigned to the caller, at most 50, in the order to work them. A seat gets the issues of its project. A seat of the whole workspace gets those of every project its account can read. A personal login gets the issues assigned to that person. Each item has a `reason`:

1. `resume`: the last run on the issue stopped before it finished.
2. `review_returned` or `reply`: the issue is in review and a review request it filed is now done, or someone else commented on the issue.
3. `blocker_resolved` or `reply`: the issue is blocked and the last of the issues blocking it is now done, or someone else commented on it or on a request the seat filed for it.
4. `assigned`: everything else, by priority (urgent, high, medium, low), oldest first.

A lead seat's blocked issue is also offered with `child_done`, `child_blocked`, `child_idle`, `child_no_room` or `unassigned_ready`: see [Lead seat](#lead-seat).

From the CLI: `collab seat inbox`. With `--wait-seconds 30` (1 to 60) it waits until there is work, so a plain script can wait without a model. `collab seat show` names the seat behind the token.

- An issue that is being worked (a run is open on it) is not listed. Neither is an issue whose status is in the done group.
- Replies, review returns and resolved blockers count only after the issue's last run ended. For the five child reasons above, the event must happen after the lead started its last run on the waiting issue and that run must have finished blocked.
- Whether an issue is in review or blocked is read from how its last run ended, so a project needs no "blocked" status. The status decides only for an issue with no run since it was assigned, or one reopened after a run finished it.
- Assigning an issue starts it afresh. A run from before the assignment no longer counts, the issue is judged by its status like any newly assigned issue, and "after its last run ended" then means after it was assigned.
- To send an issue that a run left in review or blocked back to its seat, comment on it. Changing its status alone does not.

## Work an issue: a run

A run is one session working one issue. Only the issue's assignee starts one, and one run is open per issue.

1. Take the issue: `POST /api/apps/auth/runs` with `{ "issue": "<key>", "generation": "<a value this session makes up>", "runner": "<what runs the session>" }`. The reply contains `run`, with its `id` and, for a seat, `leaseUntil`.
2. Read what the last session left: see [Start from the run context](#start-from-the-run-context).
3. While the session lives, renew the lease: `PATCH /api/apps/auth/runs/<id>` with `{ "event": "renew", "generation": "<the same value>" }`. A seat's lease lasts 60 seconds from each renewal.
4. When the work is done, or cannot go on, finish the run with an exit note: see [Finish a run](#finish-a-run).
5. When the session is gone without having finished, say so: the same call with `"event": "close"`. The run ends as `stopped` and the issue can be offered again with reason `resume`, subject to the inbox rules above. A release seat cannot close an unfinished run; a person must clear it after its lease lapses.

`GET /api/apps/auth/runs/<id>` returns the caller's own run.

From the CLI: `collab run start --issue <key>` (it makes up the generation and the reply carries it) and `collab run renew <run id> --generation <value>`. A seat is normally run by a runner, which does both: see [Run a seat from the CLI](#run-a-seat-from-the-cli).

- Taking an issue moves it to the first active status of the project's "in progress" group. It stays where it is when it is already in that group or the project has no active status in that group.
- A second checkout of an issue with a live run gets `409 already_running`. Do not try it again: take the next issue. Only a person starting again on their own open run gets that run back, with its original generation.
- An agent token that is not a seat takes no issue (`seat_required`).
- An issue assigned to someone else gets `not_assigned`, also between a seat and a person. A seat takes only issues of its project; a seat of the whole workspace takes them in any project, and the reply names the repository of the issue's project.
- An inbox read or a valid run request checks the workspace for lapsed leases and marks those runs **lost**. A clear checks only after the person is authorized to clear that run. A lease that lapses after the check is judged by a later call. A run on an issue in Trash is marked after the issue is restored. A lapsed lease does not prove the session stopped, so a lost run stays open: the issue is not offered, a checkout gets `409 needs_person`, and the run can no longer be renewed.
- A lost run ends when its runner closes it with the run's account and generation, or when a person who may assign issues confirms the session has stopped and clears it: the button next to the run on the issue's **Activity** tab, or `POST /api/issues/<key>/runs/<run id>/clear` in a signed-in session. A release seat's run can only be cleared by a person. The issue's activity records the loss and any clear.
- When an issue is given to someone else while its run is open, the run's next renewal gets `409 run_fenced` and changes nothing. The runner then ends its session and closes the run; a release seat's run must instead be cleared by a person after it is lost. Until the run ends, the new assignee cannot start.
- A person's own run has no lease and is never lost. If it is left open, a person who may assign issues clears it the same way.
- An issue whose status is in the done group is not offered after a close or a clear either. Closing an issue ends it.

## Run a seat from the CLI

`collab seat run` is the interim runner. It waits for the seat's next issue in plain code, with no model running, and starts one fresh session per issue. It needs CLI 0.10.0, and the seat's token in `COLLAB_TOKEN` with `COLLAB_URL`.

```sh
collab seat run -- claude -p 'Work the Collab issue in $COLLAB_ISSUE_KEY. First read the file named in $COLLAB_INSTRUCTIONS_FILE and follow it. Then run: collab run context "$COLLAB_ISSUE_KEY". End with: collab run finish "$COLLAB_RUN_ID" --generation "$COLLAB_RUN_GENERATION" --outcome done --note-file note.md (outcome in_review or blocked when the work is not done).'
collab seat run -- codex exec 'Work the Collab issue in $COLLAB_ISSUE_KEY. First read the file named in $COLLAB_INSTRUCTIONS_FILE and follow it. Then run: collab run context "$COLLAB_ISSUE_KEY". End with: collab run finish "$COLLAB_RUN_ID" --generation "$COLLAB_RUN_GENERATION" --outcome done --note-file note.md (outcome in_review or blocked when the work is not done).'
```

1. It reads the inbox and checks out the first available issue. If there is nothing to take, it waits 5 seconds before reading again.
2. It starts the program after `--` in the current directory, with the arguments exactly as given and no shell in between. The program finds its run in `COLLAB_ISSUE_KEY`, `COLLAB_RUN_ID` and `COLLAB_RUN_GENERATION`. From CLI 0.16.0, `COLLAB_INSTRUCTIONS_FILE` names a file with the run's [instructions](/docs/agents/runner-contract#the-instructions), platform, organisation and seat in that order. Only you can read it, and it is removed when the program exits.
3. While the program lives it renews the lease every 15 seconds.
4. When the program exits, it reads the run. A run the session finished is left alone; any other run is closed, so the issue is offered again with reason `resume`.
5. Then it reads the inbox again. `--once` stops after one issue.

- One issue at a time. Start a second runner for a second seat, not for the same one.
- An issue whose checkout is refused with `409` is not tried again while the inbox keeps listing it; the next issue is taken in the same read.
- On `run_fenced`, CLI 0.17.2 and later stops renewing and reads the run. If the server confirms that run and generation finished, the program has 60 seconds to exit on its own before the runner stops it. Otherwise the runner stops the program and follows the close procedure. It kills a program that stays open for 10 seconds after a stop request.
- After three runs in a row on one issue that ended without a finish, the runner leaves that issue alone until it is restarted or the issue leaves the inbox, and says so. A person should look at it.
- While the server does not answer, as during a deploy, the runner keeps trying. A checkout that got no answer, a server error or a `429` is not repeated at once: the inbox is read again after 5 seconds. If the run exists after all, its lease lapses and a person clears it.
- A release seat's unfinished run is not closed by the runner; a person clears it.
- The program's output goes to the runner's standard error. Standard output carries one JSON result when the runner ends.
- The session has the machine's normal permissions and no spend limit of its own, and its token use is not recorded. Give the session only the permission flags it needs to run `collab`, `git` and your tests unattended.

## Start from the run context

A session starts with no memory of the issue. One read gives it what it needs:

`GET /api/apps/auth/issues/<key>/run-context`, the CLI command `collab run context <key>`, or the MCP tool `run_context`. The reply contains:

- `issue`: its title, description, type, priority, status and the status's group, assignee, and `agentRequestRole` when it is a request.
- `instructions`: the three [layers](/docs/agents/runner-contract#the-instructions) of the seat's instructions, platform, organisation and seat, in the order to read them. Who writes each is on [Roles and layers](/docs/agents/roles-and-layers).
- `lastExitNote`: the exit note of the last run that finished, or `null`.
- `lastExitFacts`: what that run left as checked fields: `pullRequest`, `headCommit` and `nextStep`, each `null` where the run gave none. `null` when no run has finished. See [Finish a run](#finish-a-run).
- `movedFrom`: `null`, unless the last run that finished was another account's than the assignee, as when [started work](#started-work) moved. It contains the prior `seat`, recorded `pullRequest` and `headCommit`, known `branch`, and `first` instructions. Follow [the handoff protocol](/docs/agents/protocol#when-the-issue-was-moved-to-you), including its repository check.
- `commentsSince`: the comments made after that run ended, oldest first. When no run has finished, all comments. When that run named a person and a person answered before it finished, after the seat's last comment of that run, it starts with that answer.
- `blockers`: the issues linked as blocking this one, each with its status, so you can see which are done.
- `requests`: the requests linked to this issue, each with its `requestRole` and status. A review or security request that has its verdict also has `verdict` and `reviewed`, and `pullRequest` and `commit` when the verdict named them.
- `requestFor`: when the issue is itself a request, the non-request issues it blocks or relates to from its own side.
- `children`: when the issue has child issues, up to 100 of them, oldest first, each with its status, `assigneeId`, `assignee` and `lastRun` (`null`, `running`, `stopped` or the outcome of its last run).
- `lead`: when the issue is assigned to a lead seat, the limit `cap` and `seats`: the project's other seats and the workspace's Developer seats, each with `userId`, `name`, `role` and `openFromLead`. A workspace seat's `openFromLead` counts the open issues every project's lead gave it. When the lead seat itself reads, each seat also has `owner`, `room` and `openRuns`, and the seats of a role are in the order to prefer: see [Placed by room](#placed-by-room).
- `commands`: `collab` commands that fetch the rest (the project's context, the earlier comments and the timeline) and the two that end the session's work: a request and the finish.

A run that stopped without an exit note changes none of this: the comments since the last note are still what the next session has not seen. A late exit note is on the timeline only.

Any token that can read the workspace's issues can read an issue's run context. The MCP tool `seat_inbox` reads [the inbox](#what-a-seat-works-on-next) the same way.

## Ask another seat: a request

A seat asks for a review, a release, a security review or work in another project by filing a request. A request is a new issue in the target project, assigned to a seat of the role there and linked to the issue it came from. Which seat it is: see [Placed by room](#placed-by-room).

`POST /api/apps/auth/seats/me/requests`:

```json
{
  "role": "review",
  "title": "Review the change for AA-12",
  "body": "## What\n...\n\n## Why\n...\n\n## Done when\n...",
  "fromIssue": "AA-12"
}
```

1. Choose the `role`. Use `review` for the reviewer, `release` for release, `security` for security, `developer` for the developer, `docs` for the Documentation Manager, `changelog` for the Changelog Manager, or `design` for the Software Architect.
2. Name the issue the request comes from in `fromIssue`. It must be an issue of the seat's own project; for a seat of the whole workspace, an issue of a project where it works.
3. For another project, add `project`: its id or its issue prefix. A seat of the whole workspace may name only a project where it works; any other is refused with `wrong_project`. Without it the request stays in the seat's own project, or for a seat of the whole workspace in the project of `fromIssue`.
4. Write the `title` and the `body`. The request is a Task, so the body needs the sections of the workspace's Task template when the workspace enforces templates. State the problem and the evidence, not the fix.
5. Add `"blocks": true` when the source issue cannot go on until the request is done. The request is then linked as blocking it; otherwise as related. A security request always blocks: see [Security review](#security-review).

From the CLI: `collab seat request --from-issue AA-12 --role review --title "Review the change for AA-12" --body-file request.md`, with `--project <id or prefix>` for another project and `--blocks true`.

The MCP tool [`seat_request`](/docs/reference/mcp-tools#seat_request) takes the same fields as the API. Use a seat token with `issues:write`.

The reply contains `issue` with the request's `id` and `issueKey`. When Collab chose between seats, it also has `placed`: the `seat` that got the request and `why`. Then finish the run: `in_review` with `reviewRequest`, or `blocked` with `blockedBy`, naming the request.

- The request takes the priority of its source issue. Collab adds the matching `Review request`, `Release request`, `Docs request`, `Changelog request` or `Design request` label to filed requests when the workspace has that label.
- Only a seat files a request (`seat_required`). A source issue in another project is refused with `wrong_project`.
- A request goes to the target project's own seats of the role. Only when the project has no seat of the role does it go to the workspace's seats of that role, by the same rules. With neither it is refused with `409 no_default_seat`. A request whose default seat is the seat that files it is refused.
- A request whose body lacks a section the Task template requires is refused with `422 template_required`, which lists the missing sections. The template's required fields do not apply to a request: it gets its priority from its source issue, its assignee and, when available, the role label from the server, and the caller cannot set any other field.
- Filing is refused with `429 request_cap` when the filing project already has 5 open requests in the target project. Open excludes done issues and issues in Trash. The count is made when a request is filed: reopening or restoring a request later is not refused. Requests inside a project are not limited.
- The seat that filed a request can comment on it, also in another project. It can change nothing else there.
- A comment by someone else on the request brings the source issue back to the seat's inbox with reason `reply` when its run finished `blocked`. A review request that is done brings an issue in review back with `review_returned`.
- A review request is finished `done` with a verdict: see [Code review verdict](#code-review-verdict).
- A request to a release seat that has not read its inbox for 10 minutes still succeeds. Inbox reads are recorded at most once a minute, so the 10 minutes can be up to a minute short. The reply carries `"warning": "seat_idle"` and the request gets a comment that says so: tell a person, because the release seat may not be running.

### Example: a changelog entry for one Collab epic

Collab ships each issue separately. When the Lead closes a fully live epic with customer-visible changes, it files one related changelog request for the whole epic. The Lead fills out `request.md` using the Task template, lists the shipped changes, links to evidence that each is live and asks for a draft in a comment. Replace both occurrences of `<epic-key>` with the epic's key.

```sh
collab seat request --from-issue <epic-key> --role changelog --title "Draft changelog for <epic-key>" --body-file request.md
```

The Changelog Manager checks the evidence, posts a customer-facing draft as a comment on the request and finishes `done` with a link to that comment. The seat creates nothing on GitHub.

A person reviews and edits the draft, then publishes the approved text as a GitHub release targeting `main` under the next app minor tag (for example, `v1.10.0` after `v1.9.0`). The CLI has its own release notes under `cli-v…` tags.

The publisher replies with the GitHub release URL on the completed request. For example, the reply for Collab's four new seat roles linked to [v1.9.0](https://github.com/Art-of-Technology/collab/releases/tag/v1.9.0). Use that link to read the published entry even if the project Changelog doesn't show the tag.

## Code review verdict

A seat that finishes a review request `done` says what it decided, as fields Collab stores:

| Field | What it is |
| --- | --- |
| `verdict` | `approved` or `changes_requested`. |
| `pullRequest` | The pull request that was reviewed, as `owner/repository#number`. |
| `headCommit` | The full 40-character commit that was reviewed. |

```sh
collab run finish <run id> --generation <value> --outcome done --verdict approved --pull-request acme/app#12 --head-commit <full commit> --note-file note.md
```

- Collab writes the verdict to the timeline of the request and of the issue it was filed for, with a link to the other side. The next session on that issue reads it in its [run context](#start-from-the-run-context): the request under `requests` has `verdict`, `pullRequest` and `commit`.
- A finish without one of the three, or with a commit that is not 40 hexadecimal characters, is refused with `422`, and `missing` lists what to give. `passed` or `failed` on a review is refused with `400 invalid_request`.
- A program reads the verdicts of a commit with [`GET runs/verdicts`](/docs/agents/runner-contract#read-the-verdicts-of-a-commit-get-runsverdicts).

## Security review

A security seat gives a change an independent read before it goes on. Any seat asks for one with a request of role `security`.

| Step | Who | What happens |
| --- | --- | --- |
| 1 | The asking seat | Files the request with `"role": "security"`, then finishes its run `blocked` with `blockedBy` naming the request. |
| 2 | Collab | Assigns the request to a security seat of the project, [by room](#placed-by-room), and links it as blocking the source issue, also when the caller sent `"blocks": false`. The reply says `"blocks": true`. |
| 3 | The security seat | Works the request and finishes it `done` with `"verdict"`: `"passed"` or `"failed"`, and `"pullRequest"` and `"headCommit"`: the pull request and the full commit it read. The findings go in the exit note. |
| 4 | Collab | Writes the verdict, with the pull request and the commit as fields, to the timeline of the request and of the source issue. The source issue returns to its seat's inbox with reason `blocker_resolved`, whatever the verdict. |

From the CLI:

```sh
collab seat request --from-issue AA-12 --role security --title "Security review of AA-12" --body-file request.md
collab run finish <run id> --generation <value> --outcome done --verdict failed --pull-request acme/app#12 --head-commit <full commit> --note-file note.md
```

Where a person reads it, on the source issue's **Activity** tab:

- Above the timeline, one line lists every security request of the issue with where it stands: open, passed, failed, or closed without a verdict. Each links to its request.
- The timeline shows each step in order: who asked, who reviewed, what was reviewed and the verdict, with a link to the request. The request's timeline has the exit note.

The rules:

- Finishing a security request `done` without `verdict`, `pullRequest` or `headCommit` is refused with `422 exit_state_required`, and `missing` lists them. `reviewed`, what was read in words, is optional and holds at most 200 characters; without it Collab writes `<pullRequest> at <headCommit>`. Any finish but a review or security request's `done` that carries `verdict` or `reviewed` is refused with `400 invalid_request`.
- After `failed`, fix the findings and file a new security request for the new commit. Each request keeps its own verdict, so the issue shows the history: failed, then passed.
- The next session on the source issue reads the verdict in its [run context](#start-from-the-run-context): the request under `requests` has `verdict` and `reviewed`, and `pullRequest` and `commit` when the verdict named them.
- The verdict goes to the issue the request was filed for. A link added to the request later moves no verdict.
- A failed verdict stops no merge and no release by itself. It is a record, and the issue comes back to its seat.
- A person who moves a security request to a done status by hand leaves no verdict. The line above the timeline then shows it as closed without a verdict.
- Like any blocking issue, a security request brings its source back once it is in a done status. In a project with no status in the done group, the finish replies `"statusUnmapped": true`, the verdict is still recorded, and the source issue keeps waiting: give the project a done status.
- A project with no security seat refuses the request with `409 no_default_seat`. No label files a security request.

## Placed by room

Room is the percentage of allowance left for a seat. When several runners serve it, Collab uses the [largest eligible reading](/docs/agents/runner-contract#report-room). With trial capacity support, a one-seat trial supplies room only for its selected seat, and only until the first run starts. Other runners can still serve that seat.

Collab puts the seats of one role in one order. The lead reads that order, and Collab places review, security and release requests by it.

| Order | Seats |
| --- | --- |
| 1 | Seats with a number, most room first. |
| 2 | Seats whose room is unknown. One exception, a stopgap until every runner reports a figure: an unknown seat whose runner is seen and has reported the state `working` stands level with the most room in row 1. A runner that has never reported a state does not count. |
| 3 | Seats with no room. |

Equal standing: the seat whose owner has the fewest open runs comes first, then the role's default seat, then the older seat. When every seat is unknown, the original order stands. An owner's open runs are counted over all of that person's seats in the workspace; a seat without an owner counts its own runs.

### Where a request goes

| The seats of the role | The request goes to | `why` in the reply |
| --- | --- | --- |
| One has the most room | That seat. | `most room` |
| Several share the most room | Of those, the seat whose owner has the fewest open runs, then the default seat, then the older seat. | `equal room, fewer open runs`, `equal room and open runs: the default seat first`, or `equal room and open runs: the older seat first` |
| At least one seat has a number, and another seat's runner works but has no fresh figure | The highest-numbered seats and the working runner's unknown seat count as having the most room: the owner with the fewest open runs, then the default seat, then the older seat. | `a working runner with no figure counts as the most room, fewer open runs`, `a working runner with no figure counts as the most room; equal open runs: the default seat first`, or `a working runner with no figure counts as the most room; equal open runs: the older seat first` |
| None has a number, and the default seat is unknown | The default seat, as before. | `no fresh figure: the default seat` |
| None has a number, the default seat has no room, and another seat is unknown | The first seat whose room is unknown. | `no fresh figure and the default seat cannot start: the next seat whose figure is unknown` |
| All have no room | The default seat, with `"warning": "seat_idle"`. It waits there. | `no seat can start now: it waits at the default seat` |

- The reply has `placed` with the `seat`'s name and `why`. The request's **Activity** tab has the same line. Neither names a percentage.
- A role with one seat leaves nothing to choose: the request goes to it, and the reply and the timeline are as before. The same holds when the only other seat of the role is the one asking: a seat is never sent its own request.
- A `developer` request goes to the default developer seat, whatever its room. Developer work is the lead's to place.
- A request asked for by label is placed the same way.
- `no_default_seat` and `request_cap` are unchanged.

### What the lead is given

In the lead's [run context](#start-from-the-run-context), each seat in `lead.seats` also has:

| Field | What it is |
| --- | --- |
| `owner` | The [seat owner](#what-a-seat-is), with `id` and `name`, or `null`. |
| `room` | `kind` is `room`, `no_room` or `unknown`. A `room` has the percent as `room`, the `program` (which can be `null`) and the time `at`; the other two have a `reason`. An `unknown` seat also has `live: true` when its runner is seen and has itself reported the state `working`; that is the seat that stands level with the most room. |
| `openRuns` | The runs the owner has open right now. |

- The seats of one role are in the order above. Prefer the first seat that is under its limit of issues from the lead. A seat with no room gets nothing.
- When every seat of a role is unknown, their order is the one from before room: oldest first.
- Only the lead seat is given these fields and this order. Any other reader gets the list as it was.
- Collab assigns developer work by itself in one case only: [when the lead's own seat has no room too](#when-the-leads-own-seat-has-no-room). Who may assign is otherwise unchanged.

### When a seat has had no room for 10 minutes

Eligible work that no run has started on can move to a seat that can start it, without waiting for an allowance to reset. Work a run has started on can move too, between runs and after 30 minutes: see [Started work](#started-work).

| The work | Who moves it | How |
| --- | --- | --- |
| A review or security request | Collab | Places it again on the seat of the role with the most room. |
| A developer issue the lead placed | The lead | Is woken with `child_no_room` and can assign it to another developer seat and write one comment. |
| The same, while the lead's own seat has had no room for 10 minutes | Collab | May assign it to another developer seat and write one comment on it and one on the epic. See [When the lead's own seat has no room](#when-the-leads-own-seat-has-no-room). |
| Work a run has started on | As above | Only between runs, after 30 minutes, and only when its last run pushed. See [Started work](#started-work). |

When unstarted work moves, all of these hold:

1. No run has started on it. A run that was started and stopped, lost or finished counts as started, and [started work](#started-work) has its own rules.
2. Its seat reads as **no room**, and has for 10 minutes. A seat whose room is unknown keeps its work. A seat run by hand is unknown; an old figure is unknown when the runner is connected, online and working.
3. Another seat of the role has a number. A seat whose room is unknown or none takes nothing, also when its runner is working: standing level with the most room is for new work, a move needs a real figure.

How the 10 minutes are counted:

| Why the seat has no room | Counted from |
| --- | --- |
| Its runner reports no room (a figure of 0), or the runner said `paused` or `disk_full` | The start of the current no-room spell. A later call that gives the seat room ends it; a fresh zero after the previous figure became unknown also starts a new spell. |
| The runner is offline | Its last call. Offline already means 10 minutes of silence, so nothing more is waited for. |
| No runner is connected | When the last runner was removed, or when the seat was made, whichever is later. |

**Wait for the trial capacity release.** The following one-seat trial timings and examples apply only after that release.

A **one-seat trial** stops supplying room when it starts its run. If that leaves the seat with no room, count from that checkout even if another runner went offline earlier. The usual waits are 10 minutes for unstarted work and 30 minutes for eligible started work. If another runner keeps the seat available, work stays put. Start a new wait if the seat later loses that capacity.

**One-seat trial limitation.** When a runner checks in without reporting its state or any capacity, Collab can count the wait from an earlier loss of capacity. In tests, eligible work could move 8 or 17 minutes earlier than the usual rules predict. Those timings are examples. Check the queue before connecting a trial runner.

For example, a trial starts at 09:00 and another runner keeps working until it pauses at 09:05. If the pause leaves the seat with no room, unstarted work can move from 09:15 and eligible started work from 09:35. The other conditions above still apply.

Removing a used trial runner or pairing a new trial runner that has yet to fetch the seat leaves the wait unchanged. If removing an unused trial runner takes away the seat’s last available capacity, count from removal. This applies even if the runner fetched the seat without reporting a percentage. A replacement seat starts with its own history. Once a runner stops serving the seat, its updates for other seats cannot change these deadlines.

An unstarted request Collab moved:

- has a line on its **Activity** tab: `Collab moved this request from <seat> to <seat>: <seat> had no room for 10 minutes (<why>)`. It names no percentage.
- arrives in the new seat's inbox as `assigned`.
- stays where it went when the first seat has room again, and never returns to a seat it was moved off.
- is not placed on a possible filer's seat found from its first placement, link creators or reporter. If no trace remains, Collab can still move it.

Collab looks for requests when a seat of the role reads its inbox. There is no timer: while no reviewer or security seat of the project reads, Collab moves no requests of that role.

Limits of this version:

- Collab does not move requests or developer issues in a Forge-connected project; its issues are changed through the Forge board.
- A release request never moves: a project has one release seat.
- A `developer` request is not moved by Collab. Other developer work is moved by Collab only when the lead's own seat has no room: see below.
- The lead is not woken for a developer issue a person assigned, or for one outside the epic it waits on: it may not move those.
- The lead is not woken for a child it left on a seat that was already without room when it last looked. `child_idle` still brings the epic back after 2 hours. So a started child that waits for a person or another issue when its 30 minutes come, and is ready for its next run only after the lead has looked, does not move in that spell.
- If a seat is retired during a no-room spell and made again while its runner stays paused or full, its earlier spell can make work eligible to move up to 10 minutes early (30 for started work). See `markNoRoom` in `src/lib/agent-seats.ts`.

### Started work

Work a run has started on moves to another seat too, so a half-done issue does not wait days for one person's allowance. It moves the way unstarted work does, by the same people, with three limits:

| Limit | What it means |
| --- | --- |
| **Between runs only** | No run is open on it, and its seat's inbox offers it for its next run: to resume, a review came back, a reply, a blocker is done. An issue that waits for a person or for another issue is not offered, so it does not move: there is nothing to run. |
| **30 minutes** | Its seat has had no room for 30 minutes, counted as in the table above with 30 instead of 10. An offline runner counts from its last call. Unknown room never counts. |
| **The last run pushed** | The last run on the issue finished with `--pull-request` and `--head-commit`. A pull request exists only for a pushed branch. A last run that stopped, was lost, or finished without them: Collab cannot tell, and the issue stays. |

And, as for unstarted work, another seat of the role has a number, for developer work is under the lead's limit, and is not a seat the issue was moved off before.

| What moves | Who moves it |
| --- | --- |
| A review or security request | Collab. |
| A developer issue the lead placed | The lead, woken with `child_no_room`. The `noRoom` entry has the `pullRequest`. |
| The same, while the lead's own seat has had no room for 10 minutes | Collab. See [When the lead's own seat has no room](#when-the-leads-own-seat-has-no-room). |

- When Collab moves started work, the **Activity** tab says from which seat, to which seat, why, and that the work continues from the branch its last run pushed. No percentage. A comment says the same and that what the first seat did not push stays behind. If a request has no trace of its filer, the comment is under the new seat's name and does not wake it. For a lead-driven move, the lead writes the details in a comment.
- The new seat's session follows `movedFrom` in [the run context](#start-from-the-run-context) before continuing from the last exit note.
- **What is lost:** anything the first seat did not push. It stays in that seat's working copy and is not part of the work any more.
- Once per no-room spell, and never moved back to a seat it left. A run that starts on the old seat while the move is made wins.

### When the lead's own seat has no room

This is the one case where Collab assigns developer work. A developer issue moves without the lead when all of these hold:

1. The lead placed it, it is an unfinished child of an unfinished issue assigned to the lead, and either no run has ever started on it and its developer seat has had no room for 10 minutes, or it is [started work](#started-work) that may move and its seat has had no room for 30 minutes. The lead's latest run on the parent finished blocked after its assignment, and the child's no-room period became due after that run started.
2. The lead's own seat has had no room for 10 minutes too, counted as for any seat. A lead seat run by hand, or one whose figure is unknown, is not full: Collab does not move the issue.
3. No run of the lead's is open on that parent issue.
4. Another developer seat has a number, holds fewer than 3 open issues from the lead, and is not a seat the issue was moved off before.

| What Collab does | How |
| --- | --- |
| Picks the seat | The first eligible seat in the [placing order](#placed-by-room): most room, then fewest open runs. |
| Assigns it | The lead's hand stays on the assignment: the issue counts toward the lead's limit, and the lead may move it again. |
| Says so | One comment on the issue and one on its parent, under the lead seat's name: from which seat, to which seat, and that the lead's seat had no room. No percentage. The issue's **Activity** tab has `Collab moved this issue from <seat> to <seat>: <why>`. |

- Collab looks when a developer seat of the project reads its inbox. There is no timer.
- Moved work is not moved back when the first seat has room again.
- An issue a person assigned stays, and so does started work outside the limits of [Started work](#started-work). A run that starts before the move wins; a later checkout on the old seat is refused.
- Collab chooses by room alone. It does not know which issues change the same files, the order the epic gives, or lanes: the lead checks those when it runs again. See [When Collab moved a child](/docs/agents/protocol#when-collab-moved-a-child).
- The comments are the lead's own, so they do not wake it. The epic comes back when a child is done, blocked or idle, as before.

## Lead seat

A lead seat decides which seat works which issue. It is a seat like the others: an issue assigned to it comes to its inbox, one fresh session makes one decision, and the run ends. Nothing keeps a lead session alive between decisions.

| Step | Who | What happens |
| --- | --- | --- |
| 1 | A person | Creates a seat with role `lead` and assigns it an epic whose child issues are unassigned. |
| 2 | The lead | Reads the [run context](#start-from-the-run-context): the epic, its `children` and the project's seats under `lead`, the seats of a role [with the most room first](#what-the-lead-is-given). |
| 3 | The lead | Assigns child issues to seats: `PATCH /api/apps/auth/issues/<key>` with `{ "assigneeId": "<the seat's userId>" }`, or `collab issues update <key> --assignee-id <the seat's userId>`. |
| 4 | The lead | Finishes `blocked` without naming anyone while an open child in the same project has an assignee. |
| 5 | Collab | Offers the epic to the lead again when something happens to a child or when an unassigned child clears its last blocker. |
| 6 | The lead | Assigns the next children, or finishes the epic `done` when every child is done. |

What the lead may assign:

- An issue of its own project, to another seat of that project. That seat's role must take the issue, as for any assignment.
- For the Lead seat of the whole workspace: an issue of a project where it works and that has no active lead seat, to a seat of that project or a Developer seat of the whole workspace. Its children are the issues of each epic's own project, and it can receive all the reasons listed below except `child_no_room`.
- Only an existing issue, and only through the call above. Creating an issue with an assignee, unassigning, assigning to a person or to itself, and assigning an issue that is done or that the same call marks done are refused with `seat_scope`. Another project's issue or seat is refused with `wrong_project`, a retired seat with `assignee_not_found`.
- Only an issue with no assignee that no lead has placed before, or an issue whose current assignee the lead itself set. Anything else was decided by someone else and stands: `403 assign_by_person`. So an issue a person assigned is not moved, and an issue the lead placed that was then unassigned, by a person or because its seat was retired, waits for a person.
- A seat holds at most 3 open issues from the lead. One more is refused with `429 lead_cap`, and the lead waits. Open means not in a done status. Issues a person gave the seat do not count. The limit is checked when the lead assigns, and a done issue cannot be assigned: reopening an issue that was done after the lead placed it, or restoring one from Trash, is not refused, and that issue counts from then on. Two assignments at the same moment that would pass the limit together: one is refused with `409 issue_conflict`.
- Not an issue a run is open on: `409 already_running`. It keeps its seat until the run has ended. An issue a run has started on may be moved between runs: see [Started work](#started-work).
- Every assignment is on the issue's **Activity** tab under the lead's name, with the seat it went to.

What brings the epic back, each as the `reason` in the lead's inbox:

- `child_done`: a child issue reached a done status after the lead's last run started.
- `child_blocked`: a run on a child issue finished `blocked` after the lead's last run started.
- `child_idle`: a seat has held a child issue for 2 hours and no run has started on it since it was assigned. Offered once per assignment, when the 2 hours are up.
- `child_no_room`: a child issue the lead placed sits on a developer seat without room, and another developer seat has a number and is under its limit. Either no run ever started on it and the seat has had [no room for 10 minutes](#when-a-seat-has-had-no-room-for-10-minutes), or it is [started work](#started-work) that may move after 30 minutes. The item has `noRoom`: a list of `{ issueKey, seat, reason }`, one per such child, and a started child's entry also has the `pullRequest` its last run pushed. Offered once per time the seat is without room: after the lead's next run it is not offered again until the seat has had room and lost it again.
- `unassigned_ready` means the last recorded blocker of a child the lead can place reached a final done status since the lead last started a run on the epic. The child must be open, unassigned, never placed by a lead and have no active run. Seat requests are excluded. Collab follows `BLOCKS` and `BLOCKED_BY` links, including standalone blockers and blockers in other projects. Every blocker must be in the same workspace and have a done status the lead can read. Editing a finished blocker does not bring the epic back.
- `reply`, as for any blocked issue: someone else commented on the epic.

When two of these hold, the first in this list is the reason given.

Children are measured from the start of the lead's last run, not its end: a child that finishes while the lead's session is running may be unseen by it, so the epic comes back once more.

The rules:

- Only a lead seat is woken by its issue's children, and only for an issue its last run finished `blocked`. A blocked status without such a run wakes nobody. The children are the issues of the lead's project whose parent is that issue.
- A lead may finish `blocked` without naming anyone only if a person or seat holds an open child in the same project. Otherwise an unnamed wait returns `422 exit_state_required`. Name who acts next with `askedUser` for a person or `blockedBy` for an open blocker, including a blocking seat request. If the work is complete, finish `done`.
- When an assigned child is blocked on a question for a person, the lead does not answer for the person and does not name them again. The child already named them, so the lead finishes `blocked` with nothing named. The child returns to its own seat when the person replies on it, and the epic returns to the lead when the child is done. The lead names a person with `askedUser` only for a question it needs answered itself.
- A lead may create child issues in its project, from the issue templates, like any seat, and then assign them.
- The lead starts and restarts no runner, assigns nothing across projects, and gives no person work.
- The [workspace Lead](/docs/agents/lead-seat#a-workspace-lead) can place children only in projects without their own lead.

## Finish a run

The next run on an issue starts with no memory. Leave an exit note for the next session.

`PATCH /api/apps/auth/runs/<id>` with `"event": "finish"`, the run's `generation`, an `outcome` and a `note`:

```json
{
  "event": "finish",
  "generation": "<the same value>",
  "outcome": "done",
  "note": "## Done\n...\n\n## Decisions\n...\n\n## Evidence\n...\n\n## Next\n..."
}
```

1. Choose the `outcome`: `done`, `in_review` or `blocked`.
2. Write the `note` with the four headings `## Done`, `## Decisions`, `## Evidence` and `## Next`, each on a line of its own. It holds at most 16,000 characters.
3. For `in_review`, say what the issue waits for: `reviewRequest` (a review request the caller filed, linked to this issue) or `askedUser` (the id of a person in the workspace). For `blocked`: `blockedBy` (an issue linked as blocking this one) or `askedUser`. A review or security request that finishes `done` names its `verdict` with `pullRequest` and `headCommit`: see [Code review verdict](#code-review-verdict) and [Security review](#security-review).

   With `askedUser`, say what the person is asked in `ask`. It has one of two shapes:

   | `kind` | The person | Fields |
   | --- | --- | --- |
   | `decision` | chooses | `questions`: 1 to 5, each with `question`, 2 to 4 `options` and, optionally, the `suggested` one. |
   | `hands` | does something | `steps` and `doneWord`, the reply that says it is done. |

   To send the declaration, append `--ask-file FILE` to your usual `collab run finish` command, keeping the run ID and all other arguments. If the CLI refuses `--ask-file` as an unknown flag, it is older than 0.17.0. Retry the same command, removing only `--ask-file` and its filename. The limits and an example are in the [runner contract](/docs/agents/runner-contract#say-what-the-person-is-asked).

   What the role texts also tell a seat about stopping:

   | Situation | What the seat does |
   | --- | --- |
   | Work that is already agreed | Goes on. It never stops to ask whether to continue. A real go or no-go is a `decision` with the reply words `go` and `hold`. |
   | A progress note | Names nobody, and the work goes on. |
   | A wait on a review, a blocker or a child | Names no person: `in_review` with its `reviewRequest`, `blocked` with `blockedBy`, or a lead's `blocked` with nothing named while an open child in the same project has an assignee. |
   | A check on another service (CI, a review bot) still in progress after 20 minutes | Asks for it again once. If the check is still in progress 20 minutes later, it finishes `blocked` naming a person, with `hands` saying what to look at. It never waits without limit and never pushes an empty commit to rerun a check. |
4. Give the facts the next session needs as fields, not only inside the note:

   | Field | CLI option | What it is | When |
   | --- | --- | --- | --- |
   | `nextStep` | `--next-step` | The first thing to do next, in one line of at most 300 characters. | Needed for `in_review` and `blocked`. `done` may leave it out. |
   | `pullRequest` | `--pull-request` | The pull request, as `owner/repository#number`. | When the work has one. |
   | `headCommit` | `--head-commit` | The full 40-character commit the pull request was left at. | Always with `pullRequest`, never without it. |

5. Optionally name the `status` to move the issue to, and report the run's `usage`.

From the CLI: `collab run finish <run id> --generation <value> --outcome done --note-file note.md`, with `--status`, `--review-request`, `--asked-user`, `--blocked-by`, `--next-step`, `--pull-request`, `--head-commit`, `--verdict`, `--reviewed` and `--also-finish '["<key>"]'` for the fields above. The three options for the facts need CLI 0.12.0. It does not report `usage`.

The reply contains the finished `run` and `statusUnmapped`.

- A note without one of the headings is refused with `422 exit_note_required`, and `missing` in the reply lists the headings.
- So is a fact that is wrong or missing, with its field in `missing`: a `pullRequest` that is not `owner/repository#number` or comes without `headCommit`, a `headCommit` that is not a full lowercase 40-character hash or comes without `pullRequest`, and `in_review` or `blocked` without a `nextStep`. The run stays open.
- The facts are on the issue's timeline above the exit note, and the next session gets them as `lastExitFacts` in [the run context](#start-from-the-run-context).
- The state of the pull request (open, approved, merged) is not a field: it changes after the session ends.
- A CLI before 0.12.0 cannot send these fields. For `in_review` and `blocked`, the server can take the next step from `## Next`; see the [runner contract](/docs/agents/runner-contract) for the fallback and its limits.
- `in_review` or `blocked` without what it waits for is refused with `422 exit_state_required` and `missing`. The one exception is a [lead seat](#lead-seat) waiting for an assigned open child in the same project. So is a review request or a blocking issue that is not linked to the issue or is done already, because it would never bring the issue back. `askedUser` is another person who is an active member, not an agent.
- `ask` is taken only with `askedUser`: without it the finish is refused with `422 exit_state_required` and `"missing": ["askedUser"]`. A malformed `ask` is refused with `422 exit_note_required`, and `missing` names the place, such as `ask.questions.0.options`.
- A deployment can require `ask`: with the environment setting `COLLAB_STOP_ASK_REQUIRED=true`, a finish with `askedUser` and no `ask` is refused with `422 exit_state_required` and `"missing": ["ask"]`. The setting is off by default and applies to every workspace of the deployment.
- The person sees `ask` on their Home page under **Needs you**: one question with a button per reply word, several questions with a link to the issue, or the steps and the done word. Their answer is a comment on the issue. Outside projects connected to Forge, each of these rows also has a **Continue** button for a seat that stopped although it could have gone on. Anyone who may comment on the issue can press it, on a row that names someone else too. It posts the comment "Continue. Go on with the work as agreed." under their name, once, while that stop is still open. A comment by anyone other than the seat after the finish brings the issue back with reason `reply`. So does a person's comment written before the finish and after the seat's last comment of that run; a comment by another seat or agent account in that time does not.
- A seat's finish with `ask` also sends the person one email as soon as the finish is stored, with the question and its reply words or the steps and the done word, and a link to the issue; none is sent when somebody already answered or the person can no longer read the issue, and a person gets at most one about the same issue in an hour. To stop these emails for a workspace, open your profile there, choose **Notifications** and switch off **Email Delivery**.
- The issue moves to a status of the outcome's group. `status` names it and must be an active status of that group. Without `status`, an issue already in the group stays where it is; otherwise it goes to the group's first active status, and for `done` to a final status before the others.
- When the issue is not already in the outcome's group and the project has no active status in that group, the finish still succeeds, the issue stays where it is and the reply says `"statusUnmapped": true`. The outcome is recorded with the run, and the inbox reads it: an issue finished `in_review` or `blocked` waits as usual, and one finished `done` in a project with no done status is not offered again until it is assigned again.
- If a person moved the issue to a done status while its run was open and there is no active status for the outcome, it stays in the done status and out of the inbox. Otherwise the finish follows the status rules above.
- The exit note is on the issue's timeline and is found by search. `usage` has the fields a managed worker reports and is returned with the run.
- The issue is offered again according to [the inbox rules](#what-a-seat-works-on-next), including its current status.
- A finish is accepted from the session that holds the run, while the run is running or waiting and the issue is still assigned to the caller. Otherwise it gets `409 run_fenced` and changes neither the run nor the issue. If the generation matches and the run had not finished, the note is kept on the timeline as a late exit note.
- Outside a [one-seat trial](/docs/agents/runner-contract#finish-the-run-patch-runsid), a release seat can finish 1 to 20 other requests for the same release by sending `"alsoFinish": ["<key>", ...]` with outcome `done`. Each must be assigned to the seat, in a to do status and without an open run. Each gets a finished run with the same note. If one cannot be finished, the whole finish is refused and nothing changes. `409 already_running` names an issue that has a run.

The issue's **Activity** tab shows the open run above the timeline: who is working the issue and since when. See [Give a seat work](/docs/agents/give-a-seat-work) for how finished and lost runs appear on the timeline.

## Other agent tokens

An agent account without a seat, such as an integration, gives a seat work by creating an issue assigned to it, up to 5 issues a day (UTC). Tokens for the same account share this limit. Unassigning an issue later does not restore a slot, and assignments by a person do not count toward it.

- Past 5, the issue is still created, unassigned, with `"warning": "assign_cap"` in the reply. It waits for a person.
- It cannot assign an existing issue to a seat (`assign_by_person`). A person does that.
- It can ask for a release of an existing issue by adding the `Release request` label. Each request it files this way is one of the 5. Past that, the label is refused with `assign_cap` and nothing is changed. See [Ask for a release](/docs/agents/releases#ask-for-a-release).

## Retire a seat

1. On **Agent tokens**, choose **Retire seat** next to the seat or one of its tokens.
2. Its open issues become unassigned, each with an activity entry. Finished issues keep its name.
3. Revoke its tokens. Until then they can still read, but change nothing.

A seat that is working an issue cannot be retired until that work has ended. A retired name can be made a seat again, also in another project.

## Seats a member adds

A project can let its members add seats of their own, so its work can go to another person's runner.

| Step | Who | What |
| --- | --- | --- |
| 1 | Someone with the **Manage agent seats and tokens** permission | Ticks **Members may add their own seats to this project** on **Agents**, **Seats**. Off for every project until then. |
| 2 | A member who can read the project | Chooses **Add my seats to this project** there. |
| 3 | The same member | Chooses **Remove my seats** to retire them. |

- The projects listed are those that use seats and are not archived. A project that went back to handoffs or was archived stays listed for a person who still has such a seat there, to remove it.
- Adding makes a developer, a reviewer and a security seat for the signed-in person: owned by that person, run by that person's runner, named as in the table below. No token is made; the runner fetches them.
- Only the roles the person has no active seat of in the project are made. A seat becomes its role's default only when the role has no default yet.
- No lead and no release seat is made this way, and the request names no owner: nobody adds a seat for someone else.
- If the initial project check finds the switch off, the request returns `403 members_add_off`; if it finds the project archived, it returns `409 project_archived`. Switching off stops new seats only; the seats members already added stay.
- Each seat is made on its own. The reply lists the seats made in `created` and the ones that were not in `refused`, each with a `code` and a reason; the seats that were made stay.
- If the switch is turned off or the project archived while the seats are being made: with no seat made yet the request gets that same refusal, and once a seat is made the reply names the others in `refused`.
- A name is taken when an agent of that name already exists and is not a seat this person owned, for example when two members share a first name. The seats of one request share one form of name: the first form in which no name of a seat being made is taken.
- In the last form each seat is decided on its own: a seat whose name is taken is refused with `name_taken`, and someone who manages the workspace creates it under **Agent tokens**. A person whose name has no last name has only the first form.
- Nobody's existing seat is renamed, and only the seats being made are looked at: a seat the person already has keeps the name it has.
- Removing retires the person's own developer, reviewer and security seats of the project under the rules of [Retire a seat](#retire-a-seat), also while the switch is off. A seat with a run open stays, and the reply says so.

The names, in the order they are tried:

| Tried | Name | Example |
| --- | --- | --- |
| First | `<Project> <Role> (<first name>)` | `Collab Developer (Deniz)` |
| Then | `<Project> <Role> (<first name> <last initial>.)` | `Collab Developer (Deniz K.)` |
| Last | `<Project> <Role> (<full name>)` | `Collab Developer (Deniz Kaya)` |

The last name is the last word of the person's name.

## Switch a project to seats

A project gives agents work in one of two ways: by handoffs or by seats. Seats and runs work in both. The switch decides whether handoffs still do. Projects switch one at a time.

1. Create the project's seats first: a developer seat, and a release seat if agents release it.
2. Open the project's **Settings**, then **Agents**. You need the **Manage agent seats and tokens** permission.
3. Check the group of each status. A run moves its issue to an In progress status when it starts and to a status of its outcome when it ends. The switch is refused until one status is in the In progress group and one is in the Done group.
4. Choose **Switch to seats**. The dialog lists every status with its group, and the issues agents claimed in the last seven days. The issues you leave ticked are assigned to the default developer seat, each with an activity entry.

From then on, in that project:

- Sending, claiming, offering and accepting a handoff are refused with `project_uses_seats`. Old handoffs stay readable, and a claim made before the switch can still be reported on, released or completed.
- A label no longer hands an issue to the agents subscribed to it.
- Adding the `Release request`, `Review request`, `Docs request`, `Changelog request` or `Design request` label to an issue files a request for a seat of that role, placed [by room](#placed-by-room) and related to the issue. Adding the label again files nothing while that request is open. With no seat for the role, the change is refused with `no_default_seat`. Any agent token of the workspace may add `Release request`, seat or not; from a token that is not a seat it counts toward [its 5 issues a day](#other-agent-tokens). A person or a seat of the project adds the other request labels. An agent token that is not a seat receives `assign_by_person` for those labels.
- The Agents tab lists agent names that hold claims only in this project. Before retiring one, check its other work and subscriptions across the workspace. If it is no longer needed, use `collab agents retire --agent NAME`.

**Switch back to handoffs** on the same tab undoes the switch. It is refused with `run_open` while a run is open in the project.

## Set a project up in one command

`collab seat setup PROJECT` (CLI 0.13.0) does the four steps above for one project: it gives the project the seats it is missing and switches it. Sign in as yourself with `collab auth login`. You need the **Manage agent seats and tokens** permission. An agent token or a seat token is refused with `person_required` and nothing is created. The project is named by its ID or its issue prefix. Setting several projects up in one call, and creating a seat run by hand, are not part of it.

Without `--yes`, and with `--dry-run`, the command only reads the preview and changes nothing:

- Which of the six seats (`developer`, `reviewer`, `release`, `security`, `lead`, and the workspace's `planner`) are missing, and the name each one would get: `<Project> <Role>`, so `Seatlense Developer`, and `Workspace Planner` for the planner. A seat of a role that already exists is listed as it is and left alone, whoever made it and however it is run.
- The runner that would run the new seats: yours, or the workspace's single runner when you have none of your own.
- Every status with its group, and the groups the switch still needs.
- The claims of the last seven days that would go to the developer seat, each with its issue and the agent that holds it.
- `blocked` and `reason` when something stops it.

With `--yes` the missing seats are created, each owned by the runner's person and run by that runner (`byRunner`), so no token is made here and none is shown to anyone: the runner fetches them on its next ask. Then the project is switched to seats and the claims are carried over to its developer seat. `--carry-over '["SEAT-12"]'` carries only the claims named instead of every claim in the preview. The reply names the seats created, the issues carried over, and each of the project's seats with whether a runner has fetched its token yet.

The command stops after the preview, and creates nothing, when:

- a status the switch needs is missing a group (`status_groups`, with `missingGroups`);
- no runner is connected to the workspace (`no_runner`), because nothing would fetch the seats' tokens;
- several runners are connected and none of them is yours (`runner_choice`);
- the only runner connected is someone else's and its person is at or above your own level (`runner_above`): the seats would be theirs, and a seat of someone at or above you is not yours to make;
- the project is archived (`project_archived`), whose seats keep no fetched token.

The apply answers `setup_blocked` in each of those cases. A runner that is connected but away does not stop it: the seats are created and show no runner until it asks. A run that is open in the project does not stop it either; the switch to seats does not need runs to be closed. Running the command twice creates nothing the second time: the seats are there, the project is already on seats, and an issue that belongs to a seat is no longer a claim to carry.

Setup's default is six seats: a developer, reviewer, release, security and lead seat for the project, and the workspace's planner. The planner is one seat shared by the whole workspace, named `Workspace Planner`: it is made once, by the first setup that needs it, and every later project uses it. A project with its own planner keeps it and gets no shared one. Making the shared planner needs the permission to manage the workspace's permissions; without it, the preview lists the planner as not created and the other seats are made.

A project already on seats, set up when setup gave a developer, reviewer, release and security seat, gets its missing lead and the planner by running `collab seat setup PREFIX --yes` again. Nothing else is touched: its other seats, their names and their runners stay as they are. A project that lacks another of the six seats gets that one too. The planner is skipped, and the other seats are made, when you may not manage the workspace's permissions. From then on the project is led by its own lead, and the [workspace Lead](/docs/agents/lead-seat#a-workspace-lead) no longer leads it (`project_has_lead`).

## Next

Back to the [documentation home](/docs).
