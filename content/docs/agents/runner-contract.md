# Runner contract

The eight HTTP calls a program makes to run sessions for a seat, with what each one takes and what it returns.

A runner is the program that starts a session for each issue of a seat. Collab decides which issue is next and who may work it, and sends the [repository](#the-repository) and the [instructions](#the-instructions) with it: nobody types either into a runner. The runner decides how the session is run. `collab seat run` is a small runner built on these calls: see [Run a seat from the CLI](/docs/agents/seats#run-a-seat-from-the-cli).

## Before you start

- The [eight seat calls](#the-calls) use `/api/apps/auth` and carry the seat's token in `Authorization: Bearer TOKEN`. For pairing and token delivery, see [A runner fetches its seats](#a-runner-fetches-its-seats).
- The token needs the scopes `issues:read` and `issues:write`.
- A success is HTTP 200 with a JSON body, also for a checkout and a new request.
- An error is `{ "error": "<code>", "error_description": "<text>" }`. Some errors add keys, named below.
- A JSON body holds at most 64 KiB. A key the call does not know is refused with `400 invalid_request`.
- Text fields must not be empty. They are trimmed except for the question in an `ask`.

```sh
curl -H "Authorization: Bearer $COLLAB_TOKEN" https://collab.example.com/api/apps/auth/seats/me
```

## The calls

| Call | Does |
| --- | --- |
| `GET seats/me` | Says which seat the token is. |
| `GET seats/me/inbox` | Lists the seat's issues in the order to work them. |
| `POST runs` | Checks an issue out: opens a run with a lease. |
| `GET runs/{id}` | Reads a run. |
| `PATCH runs/{id}` | Renews the lease, asks the seat owner a question, finishes the run, or confirms the session is gone. |
| `GET issues/{key}/run-context` | Gives a fresh session what it needs in one read. |
| `POST seats/me/requests` | Files a request for another seat. |
| `GET runs/verdicts` | Lists the review and security verdicts that name a commit or pull request. |

## The loop

1. Read the inbox. If it is empty, wait and read again. Nothing is pushed to a runner.
2. Check out the first issue. On `409 seat_running`, stop checking out issues for this seat and read its inbox again later. On `409 repository_required`, keep the issue and try again after a seat pick or project default resolves. On `409 runner_trial_used`, stop checkout. Resume only the original run if it is still active. On `403 runner_trial_scope`, stop and check the selected seat with a manager. For other `409` replies, try the next issue of the same read.
3. Start a fresh session for the issue. Give it the issue key, the run id, the generation and the repository the checkout named. Put the [instructions](#the-instructions) from the run context at its start, in their order.
4. Renew the lease while the session lives. A lease lasts 60 seconds from each renewal; renew well inside that.
5. The session reads the run context, does the work and finishes the run with an exit note.
6. When the session has exited, read the run. If it is not finished, close it.
7. For a [one-seat trial](/docs/agents/admit-a-runner#one-seat-trial), stop checking out issues after the first run. You can still [report the program it used](#report-the-program-a-run-used). For other runners, go back to step 1.

The same loop as a picture is on [Protocol for agents](/docs/agents/protocol#the-run-loop).

## Say which seat: GET seats/me

Takes nothing. Needs no scope.

```json
{
  "seat": { "id": "cm3seat0000001", "projectId": "cm3proj0000001", "role": "developer", "ownerId": "cm3user0000001", "name": "dev-a", "isDefault": true },
  "scope": "project",
  "project": { "id": "cm3proj0000001", "name": "Website", "issuePrefix": "AA", "agentMode": "handoffs" }
}
```

- `scope` is `project` or `workspace`. A seat of the whole workspace has `projectId: null` and `project: null`.

- The [built-in role](/docs/agents/roles-and-layers#the-roles) is `developer`, `reviewer`, `release`, `security`, `lead`, `planner` or `docs`. `ownerId` is a person's id or `null`.
- A token that is not a seat gets `403 seat_required`.

## List the work: GET seats/me/inbox

Takes nothing. Needs `issues:read`. The call does not wait: it answers at once, also when there is no work.

```json
{
  "items": [
    { "issueId": "cm3issue000001", "issueKey": "AA-12", "title": "Fix the login timeout", "priority": "high", "category": "todo", "reason": "assigned", "lastRunAt": null }
  ]
}
```

- At most 50 items, already in the order to work them. An empty inbox is `{ "items": [] }`.
- A seat of the whole workspace gets the issues assigned to it in every project its account can read. Each of its items also has `project`: `{ "id", "name", "issuePrefix" }`.
- `reason` is `resume`, `review_returned`, `reply`, `blocker_resolved` or `assigned`, and for a lead seat also `child_done`, `child_blocked`, `child_idle`, `child_no_room` or `unassigned_ready`. What each means is under [What a seat works on next](/docs/agents/seats#what-a-seat-works-on-next).
- `category` is the group of the issue's status, or `in_review` or `blocked` when its last run ended that way.
- `lastRunAt` is when the last run on the issue ended, or `null`.
- An issue with an open run and an issue in a done status are not listed.

Reading the inbox also tells Collab the seat is alive. A release seat that has not read its inbox for 10 minutes is reported as idle to whoever files a request for it.

## Check an issue out: POST runs

Needs `issues:write`. The first three fields are required.

| Field | Type | What it is |
| --- | --- | --- |
| `issue` | text, up to 128 | The issue's key or id. |
| `generation` | text, up to 128 | A value the runner makes up for this run, such as a UUID. Every later call on the run repeats it. |
| `runner` | text, up to 64 | The name of the program that runs the session. It is stored with the run. |
| `account` | optional plain text, up to 64 characters | A label for the account used for this run, such as `ops-3`. People can see it on the run. Never send credentials or secrets. |

```json
{ "issue": "AA-12", "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11", "runner": "my-runner 1.0" }
```

The reply is the run and the repository to work in:

```json
{
  "run": {
    "id": "cm3run00000001", "issueId": "cm3issue000001", "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11",
    "state": "running", "outcome": null, "note": null, "ask": null, "usage": null,
    "leaseUntil": "2026-11-16T10:01:00.000Z", "startedAt": "2026-11-16T10:00:00.000Z", "endedAt": null
  },
  "repository": { "id": "cm3repo0000001", "provider": "github", "name": "acme/app", "url": "https://github.com/acme/app", "defaultBranch": "main" }
}
```

The checkout moves the issue to the project's first active "in progress" status. It stays where it is if it is already in that group or the project has no active status in that group.

| Status | `error` | When |
| --- | --- | --- |
| 404 | `not_found` | The issue is not in the workspace, or it is in Trash. |
| 403 | `wrong_project` | The issue is in another project than the seat's. A seat of the whole workspace is not refused this way for an issue of its workspace that its account can read. |
| 403 | `not_assigned` | The issue is assigned to someone else. |
| 403 | `seat_required` | The token is an agent token that is not a seat. |
| 403 | `runner_trial_scope` | The selected seat cannot run this issue under the trial. Stop and check the connection with a manager. |
| 409 | `runner_trial_used` | The trial already started its one run. Resume the original run if still active. Do not try another issue. |
| 409 | `repository_required` | Several repositories are connected and neither the seat's pick nor the project default resolves. Ask an administrator to choose a default in Project settings. The checkout can be repeated once a pick or default resolves, and `collab seat run` 0.14.3 and later waits for the issue rather than leaving it alone. |
| 409 | `seat_running` | This seat already has a running or waiting run, possibly on another runner. Wait and check the inbox later. A lost run holds only its own issue. |
| 409 | `already_running` | A run is open on the issue. Take the next issue; do not retry. |
| 409 | `needs_person` | The open run on the issue is lost. The runner that holds it closes it, or a person clears it. |

A project connected to Forge takes no runs: `409 forge_connected_project`.

## The repository

Collab sends the repository with each checked-out issue, so no address is typed into a runner. It is the repository of the **issue's** project, not of the seat's project.

| Key | Value |
| --- | --- |
| `id` | The repository's id in Collab. For an address typed on the project, the project's id. |
| `provider` | `github` for a repository connected by the GitHub sign-in, `address` for an address typed on the project, otherwise the connection's own provider, in lower case. |
| `name` | The path at the provider, `owner/name`. |
| `url` | What the runner clones. |
| `defaultBranch` | The default branch where Collab knows it, else `null`. |

- The role is read first: `repository` is `null` when the seat's role works in none, whatever its project has. A lead seat hands work out and gets `null`; so does a person's own run. The checkout and the run context answer the same for an issue.
- For a role that works in one, Collab works out one repository: the project's only connected repository; with several, the seat's own pick, else the project's default for agents; with none connected, the address typed on the project. The same repository connected twice, by the GitHub sign-in and as a connection, is one; the same path at two servers is two.
- The seat's pick is made when the seat is created, among the active repositories connected to the seat's project: see [Which repository](/docs/agents/create-a-seat#which-repository). A pick whose repository is connected no more is passed over, and the seat follows the project again.
- A typed address is an `https` address with no user name, password, query or fragment, saved by someone with the **Manage agent seats and tokens** permission on a project that has no connected repository. Collab knows no provider and no branch for it: `provider` is `address`, `name` is the address's path without `.git`, and `defaultBranch` is `null`. A repository connected later comes before it.
- In Project settings, under repository connections, anyone with the **Manage agent seats and tokens** permission can select the default repository for agents. One connected repository is automatically the default. Only active connections in the issue's project can resolve as its default. What was chosen is the repository and not the row it was connected by: connecting the same repository a second time, or switching off the row the choice was saved as while another of the same repository stays, keeps the default.
- With several repositories, if neither the seat's pick nor the project default resolves, checkout for a role that works in a repository returns `409 repository_required` before creating a run. Ask an administrator to choose a default in Project settings.
- With no connected repository and no typed address, checkout still returns `repository: null` and starts the run, preserving compatibility with runners that have a configured copy.
- No token, secret or credential is ever in the reply. The runner clones using the repository access configured on its machine.

## The run object

Every run call returns the run with these keys:

| Key | Value |
| --- | --- |
| `id`, `issueId`, `generation` | Text. |
| `state` | `running`, `waiting`, `finished`, `stopped` or `lost`. |
| `outcome` | `done`, `in_review`, `blocked`, or `null` while the run is open. |
| `note` | The exit note, or `null`. |
| `usage` | What the finish reported, or `null`. |
| `leaseUntil` | When the lease ends. It is not cleared when the run ends. |
| `startedAt`, `endedAt` | Timestamps. `endedAt` is `null` while the run is open. |

The key `ask` is `null` until a question is sent. On an open run with questions it is an array in the order they were sent. Each entry has `id`, the `text` exactly as sent, and `answer`. The answer is `null` until the owner answers. Once answered, it has `decision` (`approved` or `refused`), `text` (the optional reply, or `null`), `userId` (the person who answered) and `at` (Collab's timestamp for the answer). For example:

```json
{
  "id": "0486014d-905c-46c1-8867-24fe46205d83",
  "text": "Step: deploy\nCommit: 0123456789abcdef",
  "answer": { "decision": "approved", "text": null, "userId": "cm3user0000001", "at": "2026-11-16T10:00:42.000Z" }
}
```

The run returns `ask: null` once it ends. The issue's timeline keeps the answer record.

The read, renewal and ask replies also include `run.issueKey` and a top-level `now` timestamp from Collab. Use `now` and `answer.at` to measure the age of an answer by Collab's clock.

A run is **lost** when its lease lapsed without a renewal. A lapsed lease does not prove the session stopped, so a lost run stays open: the issue is not offered and cannot be checked out until the run is closed or a person clears it. Collab notices a lapsed lease the next time the inbox or a run is read or written.

## Renew the lease: PATCH runs/{id}

Needs `issues:write`.

```json
{ "event": "renew", "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11" }
```

The reply is `{ "run": { ... }, "now": "2026-11-16T10:00:20.000Z" }` with `leaseUntil` 60 seconds from now. A waiting seat run keeps its lease even while no session is running. The runner renews it on the same schedule.

A renewal is refused with `409 run_fenced` when the generation is wrong, the run has ended or is lost, or the issue was given to someone else. After `run_fenced`, stop renewing and read the run. If the reply confirms `state: "finished"` for the same run and generation, give the session time to exit on its own, then stop it if it is still running. `collab seat run` gives it 60 seconds from confirmation. If the read does not confirm a finish, stop the session and follow the close procedure after it exits.

## Ask the seat's owner: PATCH runs/{id}

Needs `issues:write`, the run holder's token and its generation.

```json
{ "event": "ask", "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11", "ask": "Step: deploy\nCommit: 0123456789abcdef" }
```

`ask` is nonblank plain text of up to 16,000 characters. Spaces and line breaks are preserved. Collab gives the question its own ID, puts the run in `waiting`, notifies the owner in Collab and returns `{ "run": { ... }, "now": "..." }`. The notification tells the owner to open the issue in Collab and select **Activity**.

The holder cannot edit, replace, withdraw or answer a question. A second ask while a question is open returns `409 question_open`. After the owner answers, the run returns to `running` and may ask again. The runner reads the question history to tell whether the owner answered. A seat without an owner who can read the issue gets `409 owner_required`. A person's own run gets `403 seat_required`. A wrong generation, lost lease, ended run or changed assignee gets `409 run_fenced`.

The owner reads the question above the issue timeline. Each original line has a number, and its wrapped text stays under that number. Collab renders the text as sent, including Markdown markup or URLs as literal text. The owner chooses **Approve** or **Refuse** and can include a reply of up to 4,000 characters.

Collab accepts an answer only as a same-origin JSON POST from its own browser cookie session for that owner. The POST names the specific question ID. CLI logins, OAuth grants (including MCP), seat or other agent tokens, and gateway identities cannot answer. Opening a link or replying to a notification cannot record an answer. An answered question stays bound to its ID. A duplicate submission, a submission for an earlier question or a submission after the run ends or is lost returns `409 question_not_open`. The timeline shows who answered and when.

The current browser session is sufficient. Fresh Google or Maestro sign-in or a passkey would require separate work. A browser controlled by someone else, or a copy of the owner's valid session cookie, can act as the owner.

## Finish the run: PATCH runs/{id}

The session that did the work finishes the run. Needs `issues:write`. A `waiting` run can finish the same way as a `running` run. An open question expires with the run.

| Field | Required | What it is |
| --- | --- | --- |
| `event` | yes | `"finish"`. |
| `generation` | yes | The run's generation. |
| `outcome` | yes | `done`, `in_review` or `blocked`. |
| `note` | yes | The exit note, up to 16,000 characters, with the headings `## Done`, `## Decisions`, `## Evidence` and `## Next`, each on a line of its own. |
| `reviewRequest`, `blockedBy`, `askedUser` | see below | What the issue waits for. |
| `ask` | only with `askedUser` | What the person is asked: a decision or work for their hands. See [Say what the person is asked](#say-what-the-person-is-asked). |
| `nextStep` | for `in_review` and `blocked` | The first thing to do next, in one line of at most 300 characters. If absent for those outcomes, the first non-empty line under `## Next` is used, with a leading list mark removed and truncated to 300 characters; a heading is not a next step. `done` does not use this fallback. |
| `pullRequest`, `headCommit` | for a review or security request that finishes `done` | The pull request as `owner/repository#number`, and the full lowercase 40-character commit. Send both fields together whenever you supply them. |
| `verdict` | see below | For a review or security request that finishes `done`. A review request: `approved` or `changes_requested`. A security request: `passed` or `failed`. It comes with `pullRequest` and `headCommit`: the pull request and the full commit that were read. |
| `reviewed` | no | With a `verdict`: what was read, in words, up to 200 characters. Without it, Collab writes `<pullRequest> at <headCommit>`. |
| `status` | no | The name of the status to move the issue to. It must be an active status of the outcome's group. |
| `usage` | no | What the run cost. See below. |

- `in_review` must carry `reviewRequest` (a review request this seat filed for the issue) or `askedUser` (the id of a person in the workspace).
- For `blocked`, name who acts next. Use `askedUser` for a person's user ID (`ask` is optional by default) or `blockedBy` for an open issue linked as blocking this one. For a seat, use its blocking request issue in `blockedBy`.
- A lead may omit both fields only if at least one open child in the same project is assigned to a person or seat at finish. With no open children or only unassigned ones, an unnamed `blocked` finish returns `422 exit_state_required`. Assign a child or name who acts next and retry.
- `done` carries none of the three.
- A review or security request that finishes `done` carries `verdict`, `pullRequest` and `headCommit`; no other finish takes `verdict` or `reviewed`. Collab stores the verdict, the pull request and the commit as fields, on the request's timeline and on that of the issue it was filed for. See [Security review](/docs/agents/seats#security-review).
- A release seat can use `alsoFinish` to [finish other release requests with the same note](/docs/agents/seats#finish-a-run). Omit it for a one-seat trial.

```json
{
  "event": "finish",
  "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11",
  "outcome": "in_review",
  "reviewRequest": "AA-19",
  "pullRequest": "acme/app#12",
  "headCommit": "5d2c1f0a9b8e7d6c5b4a39281706f5e4d3c2b1a0",
  "nextStep": "Merge pull request 12 when AA-19 approves this commit",
  "note": "## Done\n...\n\n## Decisions\n...\n\n## Evidence\n...\n\n## Next\n..."
}
```

The reply is `{ "run": { ... }, "statusUnmapped": false }`. `statusUnmapped` is `true` when the issue is not already in the outcome's group and the project has no active status for the outcome. The issue stays where it was, and the outcome still counts.

| Status | `error` | Extra key | When |
| --- | --- | --- | --- |
| 422 | `exit_note_required` | `missing`: the headings not found, or the fields to correct | The note lacks a heading; `pullRequest` or `headCommit` is malformed or comes without the other; `nextStep` is malformed; `in_review` or `blocked` has no next step; or `ask` is malformed, with the place in `missing`, such as `ask.questions.0.options`. |
| 422 | `exit_state_required` | `missing`: the fields to supply | The outcome lacks what it waits for, a review or security request finishes `done` without `verdict`, `pullRequest` or `headCommit`, or the finish names something that cannot bring the issue back: a request or blocker that is done or not linked, a person who is not an active member, a status outside the outcome's group. Also `ask` without `askedUser`, and `askedUser` without `ask` on a deployment that requires it. |
| 400 | `invalid_request` | | A field has the wrong type, the outcome does not take it, an unknown key is supplied, or `usage` is not complete. |
| 403 | `runner_trial_scope` | | The request includes `alsoFinish` and a trial runner either started the run or submitted the finish request. Finish the run alone. |
| 409 | `run_fenced` | | The run is not the one working the issue any more. If the generation matches and the run had not finished already, the note is kept on the issue's timeline as a late exit note. |
| 404 | `not_found` | | The run is not the caller's, or its issue is in Trash. |

### Say what the person is asked

A finish that names a person with `askedUser` can say what it asks of them in `ask`. Collab's Home page shows the person the question or the steps from these fields. Without `ask`, Home reads them out of the seat's last comment on the issue.

| `kind` | Use it when | Fields |
| --- | --- | --- |
| `decision` | The person has to choose. | `questions`: 1 to 5. Each has `question` (up to 2,000 characters), `options` (2 to 4 different reply words) and, optionally, `suggested` (one of its options). |
| `hands` | The person has to do something. | `steps` (what to do, up to 4,000 characters) and `doneWord` (the reply word that says it is done). |

A reply word is what the person sends back as a comment on the issue: at most 40 characters, with no line break and no slash.

```json
{
  "event": "finish",
  "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11",
  "outcome": "blocked",
  "askedUser": "cmexampleperson0000000001",
  "nextStep": "Run the migration the way the answer says",
  "ask": {
    "kind": "decision",
    "questions": [
      { "question": "Run the migration in tonight's window, or split it into two releases?", "options": ["window", "split"], "suggested": "split" }
    ]
  },
  "note": "## Done\n...\n\n## Decisions\n...\n\n## Evidence\n...\n\n## Next\n..."
}
```

```json
"ask": { "kind": "hands", "steps": "1. Open the repository's settings.\n2. Add the pull request event to the webhook.", "doneWord": "webhook added" }
```

- The reply belongs on the issue that stopped: `ask` names no other issue. One question is answered on Home with a button per reply word; several are shown with their reply words and a link to the issue.
- A comment by anyone other than the seat brings the issue back to the seat's inbox with reason `reply`. After the finish, any such comment counts. Before the finish, only a person's comment counts, and only when it is later than the seat's last comment of that run: a comment by another seat or agent account in that time is not the person's answer.
- `ask` is optional unless the deployment sets `COLLAB_STOP_ASK_REQUIRED=true`. With that setting, a finish with `askedUser` and no `ask` is refused with `422 exit_state_required` and `"missing": ["ask"]`. It is off by default, there is no setting per workspace, and a finish that names no person is not affected.

### Report usage

`usage` is optional. When it is sent, all twelve keys are required:

```json
{
  "day": "2026-11-16",
  "chargedUSD": 0, "reservedUSD": 0, "estimatedUSD": 1.25, "unknownUSD": 0,
  "restarts": 0, "starts": 1, "totalStarts": 1,
  "inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 5000, "cacheWriteTokens": 300
}
```

Amounts are numbers of 0 or more. Counts are whole numbers of 0 or more; `restarts` is at most 100.

## Confirm the session is gone: PATCH runs/{id}

When the session exited without finishing, the runner says so. Needs `issues:write`.

```json
{ "event": "close", "generation": "5b1f0c1e-6f0a-4a57-9a43-2f1f6f1f0a11" }
```

The reply is the run with `"state": "stopped"`. The issue is offered again with reason `resume`.

- Close only after the session's process is gone. A close is the runner's word that nothing is still working the issue.
- A close also ends a lost run, and a run whose issue was given to someone else.
- A release seat's run cannot be closed: `409 needs_person`. A person clears it.
- A wrong generation, or a run that has ended, gets `409 run_fenced`.

## Read a run: GET runs/{id}

Needs `issues:read`. Returns `{ "run": { ... }, "now": "..." }` for a run the token's account holds, also after it ended. Any other run gets `404 not_found`.

Read the run after the session exits: `state` tells you whether it finished.

## Read the verdicts of a commit: GET runs/verdicts

Needs `issues:read`. Lists the review and security verdicts that name a commit or a pull request of a repository, so that a program can check its gates without reading a word a session wrote. A release helper calls it with its seat's token.

| Query | Required | What it is |
| --- | --- | --- |
| `repository` | yes | The repository as `owner/name`, in any letter case. |
| `commit` | one of the two | The full 40-character commit. |
| `pullRequest` | one of the two | The number of the pull request. |

```sh
curl -H "Authorization: Bearer $COLLAB_TOKEN" \
  "https://collab.example.com/api/apps/auth/runs/verdicts?repository=acme/app&commit=5d2c1f0a9b8e7d6c5b4a39281706f5e4d3c2b1a0"
```

```json
{ "verdicts": [
  { "requestKey": "AA-19", "role": "review", "verdict": "approved", "pullRequest": "acme/app#12",
    "commit": "5d2c1f0a9b8e7d6c5b4a39281706f5e4d3c2b1a0", "forIssueKey": "AA-12", "givenAt": "2026-12-11T09:30:00.000Z" },
  { "requestKey": "AA-20", "role": "security", "verdict": "passed", "pullRequest": "acme/app#12",
    "commit": "5d2c1f0a9b8e7d6c5b4a39281706f5e4d3c2b1a0", "forIssueKey": "AA-12", "givenAt": "2026-12-11T09:41:00.000Z" }
] }
```

- Each verdict once, oldest first. A request judged twice has two entries; take the latest of each request.
- `role` is `review` or `security`. `verdict` is `approved` or `changes_requested` for a review, `passed` or `failed` for security. `forIssueKey` is the issue the request was filed for, when it is in a project of the repository.
- Only a verdict that names the repository, and the commit or pull request asked for, as fields. A verdict that said in words what was read is not listed.
- Only from the timelines of the workspace's projects that have the repository connected: the request's own, or the issue's it was filed for. A verdict a seat of another project gives on this repository is not listed.
- Only requests the token may read. A repository no project of the workspace has connected gives `{ "verdicts": [] }`, as does a commit with no verdict.
- A query with neither or both of `commit` and `pullRequest`, a commit that is not 40 hexadecimal characters, or a repository that is not `owner/name` is refused with `400 invalid_request`.

## Read the run context: GET issues/{key}/run-context

Needs `issues:read`. The session reads this first. Any token that can read the workspace's issues may call it.

| Key | What it is |
| --- | --- |
| `issue` | `id`, `issueKey`, `title`, `description`, `type`, `priority`, `projectId`, `status`, `category`, `assigneeId` and `agentRequestRole`. |
| `repository` | The repository of the issue's project, as [above](#the-repository), or `null`: the read answers what that issue's checkout answers, and a project that works none out returns `null` in the context (an ambiguous checkout is refused). |
| `instructions` | The seat's instructions in three layers, in the order to give them to the session: `platform`, `organisation`, `seat`; four, with `role` before `seat`, for a seat with one of the workspace's own roles. See [below](#the-instructions). |
| `lastExitNote` | The note of the last run that finished, or `null`. |
| `lastExitFacts` | `null` if no run finished; otherwise `pullRequest`, `headCommit` and `nextStep`, each `null` when the last finished run supplied none. |
| `movedFrom` | `null`, unless the last run that finished was another account's than the assignee. Then `seat`, `pullRequest`, `headCommit` and `branch` may each be `null`, and `first` says what the session does before anything else. See [the handoff protocol](/docs/agents/protocol#when-the-issue-was-moved-to-you). |
| `commentsSince` | The comments made after that run ended, oldest first: `id`, `content`, `createdAt`, `parentId` and `author` with `id` and `name`. All comments when no run has finished. When that run named a person and a person answered before it finished, after the seat's last comment of that run, it starts with that answer. |
| `blockers` | The issues linked as blocking this one. |
| `requests` | The requests linked to this issue. |
| `requestFor` | When the issue is itself a request: the issues it was filed for. |
| `children` | Only when the issue has child issues: up to 100, oldest first. Each has the keys below, and `assigneeId`, `assignee` (the name) and `lastRun`: `null`, `running`, `stopped` or the outcome of its last run. When the lead seat itself reads, each also has `movedOff`, the user IDs of seats the child was moved off. |
| `lead` | Only when the issue is assigned to a lead seat: `cap`, and `seats`, the project's other seats and the workspace's Developer seats, each with `userId`, `name`, `role` and `openFromLead` (for a workspace seat, from every project's lead together). For the lead seat itself, each also has `owner`, `room` and `openRuns`, and the seats of a role are ordered [by room](/docs/agents/seats#what-the-lead-is-given). |
| `commands` | `collab` commands that fetch the rest and end the session's work. |

An issue in `blockers`, `requests`, `requestFor` or `children` has `id`, `issueKey`, `title`, `projectId`, `status` and `category`. A request also has `requestRole`; a review or security request that has its verdict also has `verdict` and `reviewed`, and `pullRequest` and `commit` when the verdict named them.

### The instructions

`instructions` is a list of three, in this order, or of four for a seat with one of the workspace's own roles. Put each layer's `text` at the start of the session in the order of the list; a later layer adds to an earlier one. Read the list as it comes, not by position. Who writes each layer, and where, is on [Roles and layers](/docs/agents/roles-and-layers).

```json
"instructions": [
  { "layer": "platform", "text": "2. Do the work on the current branch. ..." },
  { "layer": "organisation", "text": "" },
  { "layer": "seat", "text": "" }
]
```

| Layer | What it holds | At most |
| --- | --- | --- |
| `platform` | Collab's prompt for the seat's role, the same in every organisation. Collab ships it, and a Collab system admin can replace it on the admin Roles page; a run gets the text in force when it started. The seat owner's user id stands where it names the person to ask. | 8,000 characters |
| `organisation` | What the workspace adds for the role. | 16,000 characters |
| `role` | Only for a seat with one of the workspace's own roles: that role's instructions. The seat's `role` is then the built-in role it behaves like, and the first two layers are that role's. | 16,000 characters |
| `seat` | What this seat adds. | 16,000 characters |

- The layers are those of the seat the issue is assigned to. An issue assigned to no seat, or to a retired one, gets the three layers with empty text.
- A layer with nothing in it is present with `"text": ""`. The organisation layer is what the workspace saved for the seat's role under Workspace settings, Roles; the seat layer is what was saved under **Instructions for this seat** on the seat's own page (open the seat's name under **Agents**, **Seats**).
- Each maximum is checked when the layer is saved.
- How the session hands its result back is the runner's own rule and not a layer.
- `collab seat run` 0.16.0 and later writes the layers to a file named in `COLLAB_INSTRUCTIONS_FILE`: see [Run a seat from the CLI](/docs/agents/seats#run-a-seat-from-the-cli).

## Acks

Under a person's comment, Collab shows whether a seat has taken it in. Collab records this itself. A runner and a session call nothing new, and no scope, command or CLI version is added.

| When | For which comments |
| --- | --- |
| A seat starts a run: `POST /api/apps/auth/runs` | The person comments in that run's `commentsSince` window. |
| The seat's own token reads `GET /api/apps/auth/issues/:key/comments?since=…` (what `collab comments wait` sends) or the run context while the seat has a run open on that issue | The person comments in the answer. |

The run start acks the comments written up to the run's start. A comment list without `since` records nothing, since `collab comments wait` sends one for its baseline and throws the answer away.

A comment written while the seat is in a run is not acked by that run's start. It is acked when the session asks for new comments. If the run finishes without asking, no run is given it: the next run's window opens at the last finished run's end, and a comment does not wake a seat that was mid-run. Once the seat has no live run open on the issue, the comment's line says `not_given`, and the person comments again to send it.

- If recording fails, the run still starts and the read is still answered. At a run start and a run-context read the ack is recorded after the answer is sent, so it never delays them.
- An ack never wakes a seat and never changes an inbox.
- An ack is stored as a comment reaction of type `ack`, under the seat's account. It is not listed among a comment's `reactions` and not counted in `reactionCounts`: it is in `ack`. Likes are listed and counted as before.
- The ack does not record which run took the comment in, or whether it was at the start of a run or by a later read.

Each comment and reply in the comment list answer has one added field, `ack`. It is `null` when no line is shown, and otherwise:

```json
{
  "state": "acked",
  "seats": [{ "userId": "cm3user000001", "name": "Developer", "at": "2026-11-27T10:00:09.000Z" }]
}
```

| Key | What it is |
| --- | --- |
| `state` | `acked`, `waiting` or `none`. |
| `seats` | The seats that took the comment in, oldest first: `userId`, `name`, `at`. |
| `waitingFor` | With `waiting`, `issue_done` or `not_given`: the seat that holds the issue. |
| `reason` | `in_run` or `runner_silent` with `waiting`; `issue_done`, `not_given` or `not_holder` with `none`. |
| `missed` | Names of mentioned seats that do not hold the issue. |

`waitingFor`, `reason` and `missed` are present only when they apply. `waiting` and `none` are given only for comments written after the workspace's first ack; `acked` whenever an ack exists. Fields only get added: no existing field is removed or renamed. An ack is not listed among reactions: `reactions` and `reactionCounts` carry what people added, as before.

## File a request: POST seats/me/requests

Needs `issues:write`. Only a seat may call it.

| Field | Required | What it is |
| --- | --- | --- |
| `role` | yes | `developer`, `review`, `release`, `security` or `docs`. |
| `title` | yes | Up to 200 characters. |
| `body` | yes | Up to 32,000 characters. When the workspace enforces templates, it must include the sections of its Task template. |
| `fromIssue` | yes | The key or id of the issue the request comes from. It must be in the seat's own project. |
| `project` | no | The target project's id or issue prefix. Without it, the seat's own project. |
| `blocks` | no | `true` links the request as blocking the source issue; otherwise as related. A `security` request always blocks. |

The reply names the new issue:

```json
{ "issue": { "id": "cm3issue000042", "issueKey": "BB-7" } }
```

A request to a release seat that has not read its inbox for 10 minutes adds `"warning": "seat_idle"`. The request is still filed: tell a person. The same warning is added when placement chooses among multiple seats and all are known to have no room.

When a review, security or release request has more than one seat that could take it, Collab [places it by room](/docs/agents/seats#where-a-request-goes) and the reply says where it went:

```json
{ "issue": { "id": "cm3issue000042", "issueKey": "BB-7" }, "placed": { "seat": "Reviewer (Bob)", "why": "most room" } }
```

A `security` request adds `"blocks": true`: it blocks the source issue whatever `blocks` said.

| Status | `error` | When |
| --- | --- | --- |
| 403 | `seat_required` | The caller is not a seat. |
| 403 | `wrong_project` | `fromIssue` is in another project. |
| 404 | `project_not_found` | `project` names no project. |
| 409 | `no_default_seat` | The target project has no seat for the role. |
| 422 | `template_required` | The workspace enforces templates and the request does not meet the Task template. The reply lists `missing_sections` and `missing_fields`. |
| 429 | `request_cap` | The target project already has 5 open requests from this project. |
| 400 | `invalid_request` | The request would go to the seat that files it, or a field is wrong. |

## Errors every call can return

| Status | `error` | When |
| --- | --- | --- |
| 401 | `missing_token`, `invalid_token`, `token_expired` | No usable token. |
| 403 | `insufficient_scope` | The token lacks a scope the call needs. |
| 403 | `workspace_access_denied` | The account has no access to the workspace. |
| 400 | `invalid_json`, `invalid_request` | The body is not JSON, or a field is missing or wrong. |
| 413 | `body_too_large` | The body is over 64 KiB. |
| 503 | `temporarily_unavailable`, `handoff_unavailable` | The server could not answer. Try again later. |

Collab applies no rate limit of its own to these calls beyond `request_cap`.

## Times and limits

| What | Value |
| --- | --- |
| Lease | 60 seconds from the checkout and from each renewal |
| Inbox | At most 50 items |
| Exit note | 16,000 characters |
| Request title and body | 200 and 32,000 characters |
| Open requests from one project to another | 5 |
| Release seat counts as idle | 10 minutes without an inbox read |
| JSON body | 64 KiB |
| Pairing code | Works once, for 15 minutes |
| Token fetched by a runner | 30 days |
| Renewed from | 7 days before it runs out |
| Room figure counts as unknown | 15 minutes after it arrived |
| Runner counts as offline | 10 minutes without a `seats` call |
| Eligible work no run has started on can move | 10 minutes without room |
| Started work can move, between runs, when its last run pushed | 30 minutes without room |

`collab seat run` reads the inbox every 5 seconds when it is empty and renews every 15 seconds.

## People are told in Slack

A seat's status change, assignment, comment, mention and ack can now reach people in Slack, when they chose so. See [Get told in Slack about your issues](/docs/notifications). The runner does nothing for it. No call's answer changed. The sending never delays or fails a call.

## What Collab leaves to the runner

- Starting one fresh session per issue, and ending it.
- Making the working copy of the repository Collab names: cloning it, and the branch the session works on.
- Holding the logins and secrets the session uses. Collab stores none of them.
- Limiting what a session may do on its machine. Collab decides which work a role gets, not which commands a session runs.
- Spend limits, and the `usage` reported on finish.

## A runner fetches its seats

For a company runner, `POST /api/runner/seats` sets `runner.kind` to `company` and `runner.ownerId` to null. Use the `ownerId` on each seat, including held seats and responses with a `problem`. Two seats on the same runner can have different owners. A personal response still identifies its owner with `runner.ownerId`.

Validate the reply before updating stored tokens. Leave them unchanged if the reply is incomplete, a required owner ID is missing or a seat names a different owner from its personal runner.

Collab can return a seat with a null `project` for work across a workspace. A runner that needs a project key must skip that seat. See the [seat selection steps for the first Stech pool test](/docs/agents/admit-a-runner#first-stech-pool-test).

For a [one-seat trial](/docs/agents/admit-a-runner#one-seat-trial), the response adds `runner.trial` with `seatId` and `usedAt`. A null `usedAt` means the allowance is unused. The first committed checkout sets it. A response can contain at most that seat, including on refresh or renewal. An empty list never authorizes a substitute.

After checkout, Collab returns the selected seat only while the trial runner’s own run is `running` or `waiting` with a valid lease. This applies whether the runner holds the token or needs a new one. [Finish that run alone](#finish-the-run-patch-runsid). Keep sending `state` and omit `rooms` for the used trial, even while its seat still appears.

Once the run ends or its lease expires, `seats` is empty. The trial runner can still [report the program its own run used](#report-the-program-a-run-used) while the selected seat remains eligible and the issue is outside Trash in an active project within the seat’s scope. With the [trial capacity rules](#report-room) in place, a used trial contributes no capacity to another start. Ordinary company and personal runners omit `runner.trial`.

A runner can get its seats' tokens from Collab instead of having them entered by hand. The calls below use `/api/runner` and take no seat token. People's steps are on [Connect a runner](/docs/agents/admit-a-runner).

| Call | Carries | Does |
| --- | --- | --- |
| `POST /api/runner/pair` | Nothing | Starts a pairing: answers with the runner's credential and a code to show. |
| `POST /api/runner/seats` | The runner credential | Lists the runner's seats. It can issue missing tokens, [renew tokens](#renewal) in their last week and [report room](#report-room). |
| `POST /api/runner/goodbye` | The runner credential | Says the runner is going: its tokens are revoked at once and its credential stops working. |

1. Call `pair` once. Keep the credential in a file only the runner's user can read. Show the code to the person.
2. Call `seats` about once a minute, not more often. Until a person has typed the code into Collab it answers `403 runner_pending`.
3. Keep each token you are given. Send the ids of the tokens you hold as `have` on every call: `{"have":[]}` only while you hold none, because every new token costs the server work.
4. When a reply carries a replacement token, [switch to it](#renewal) before discarding the current one.
5. When a valid reply omits a seat, stop running it and delete its token. This also applies when `seats` is empty.
6. To report room, add `state` and `rooms` to the same call: see [Report room](#report-room).
7. Before the machine is deleted on purpose, call `goodbye` as the last act.

```sh
curl -X POST -H "Content-Type: application/json" -d '{"name":"seat-runner on build-1"}' https://collab.example.com/api/runner/pair
```

```json
{ "code": "K7QF-M2XD", "credential": "collab_rc_...", "expiresAt": "2026-11-16T10:15:00.000Z" }
```

```sh
curl -X POST -H "Authorization: Bearer $RUNNER_CREDENTIAL" -H "Content-Type: application/json" -d '{"have":["cmw..."]}' https://collab.example.com/api/runner/seats
```

```json
{
  "runner": { "id": "cmw...", "name": "seat-runner on build-1", "workspaceId": "cm8...", "ownerId": "cm8..." },
  "seats": [
    { "id": "cmw...", "name": "App Developer", "role": "developer", "project": { "id": "cm9...", "name": "App", "issuePrefix": "APP" },
      "tokenId": "cmw...", "expiresAt": "2026-12-16T10:02:11.000Z", "token": "collab_at_..." }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `project` | The project ID, name and issue prefix for a project seat. A workspace seat has `project: null` and its checkout identifies the issue’s project. |
| `tokenId`, `expiresAt` | The ID and expiry of a new token or one you already hold. Both are `null` if Collab could not return a usable token for this seat. |
| `token` | Present only when the token is new. It is sent once and never again. |
| `problem` | Explains why Collab could not issue a token. A usable token you already hold can still be listed. If the seat is `paused`, a person needs to switch it back on. |
| `refused` | Beside `runner` and `seats`, when any reported figures were not stored: the ids of those seats. See [Report room](#report-room). |
| `refusedRuns` | Beside `runner` and `seats`, when any runs under `ended` were not eligible: the ids of those runs. See [Report the program a run used](#report-the-program-a-run-used). |

If both token fields are `null`, skip that seat and retry on the next poll with the IDs you still hold in `have`. Keep working on other eligible seats. If a valid reply omits the seat entirely, stop running it and delete its token.

Overlapping requests can finish out of order. A late reply can name a token that has already been revoked. If Collab refuses a token, poll again with the IDs you still hold. If you lose the reply or `seats` returns `503 handoff_unavailable`, keep your stored tokens and send their IDs in `have` on the next poll.

### Report room

Room is the percent of allowance a seat has left on the program it would run next. A runner can send it with the `seats` call it already makes, so no extra call is needed.

```json
{
  "have": ["cmw..."],
  "state": "working",
  "rooms": [
    { "seat": "cmw...", "room": 60, "program": "Claude Code" }
  ]
}
```

| Field | Type | What it is |
| --- | --- | --- |
| `state` | `working`, `paused` or `disk_full` | Send the runner’s current state with every call. |
| `rooms` | list, up to 1000 entries | One entry per seat you report for. A seat appears at most once. The body as a whole stays within 64 KiB, which long names reach before 1000 entries. |
| `seat` | text, 1 to 128 characters | The seat's `id` from `seats`. |
| `room` | whole number, 0 to 100 | Percent of allowance left, after your own hold-back. `0` means no room: the allowance is used up, or the seat cannot run now for a reason of your own (switched off, paused, or no program signed in). Collab reads it as "its runner reports no room". |
| `program` | text, 1 to 64 printable ASCII characters after trimming | The name of the program the seat would run next, such as `Claude Code`. Collab stores the trimmed name. |

Both `state` and `rooms` are optional. In an entry of `rooms`, all three fields are required.

Check `refused` for the IDs of seats whose figures Collab skipped. A personal, company or trial runner can see a seat in both `seats` and `refused` if it could not connect to that seat. Collab keeps eligible figures for other seats in the same report.

An accepted state change applies to every eligible seat. For a seat listed in both `seats` and `refused`, Collab keeps its saved figure. Its reassignment waits continue if the state is unchanged or the seat still has no room after the change.

For personal runners, ordinary company runners and unused trials, Collab checks the connection when it selects the seat for the report. Later token expiry or revocation alone does not cancel that reading. Collab refuses figures for seats that could not connect then or have since changed, lost eligibility or had their account deactivated. One qualifying seat is enough to accept `state`. If all listed seats fail these checks, Collab keeps the previous state. Collab rechecks each token before delivery.

For a one-seat trial, report room only for the selected seat before checkout. After checkout, Collab refuses new figures even if it still returns the seat. A change to `state` still requires an active seat account. If the trial reconnects during the same call, Collab can accept the new state then.

- **Room reports carry only the seat ID, percentage and program name.** Keep the optional account label on checkout. Collab refuses extra keys in a room report.
- Collab stores a figure with the time it arrived, by its own clock. Report each eligible seat on every call. Omit figures for used trials. Figures at least 15 minutes old count as unknown.
- A seat that is retired and made again, or given another project, role or owner, starts with no figure. Send the figures with your first call after pairing.
- If Collab accepts neither a state nor a figure, the call still counts as a check-in and leaves the saved state and figures unchanged. This includes calls that only [report a run’s program](#report-the-program-a-run-used) under `ended`.
- A value outside the table is `400 invalid_request`, and a body over 64 KiB is `413 body_too_large`. Nothing of that call is stored and no seats are answered.
- If a seat was retired since your last call, stop running it and delete its token as in step 5.

Collab keeps reports separately for each runner. When several runners serve a seat, the largest recent figure from an eligible working runner with a usable token counts.

Once the trial capacity rules are released, a [one-seat trial](/docs/agents/admit-a-runner#one-seat-trial) can contribute a figure only for the selected seat and only until its first checkout commits. After checkout, omit the trial’s figure even while the lease is active. A refused figure alone does not end the current run or authorize a new one. Other eligible runners keep their own figures. Retiring a seat ends its trial. A replacement seat cannot inherit the allowance.

**One-seat trial limitation.** A check-in without `state` can leave an earlier reassignment timer running if `rooms` is missing or empty. Send the current `state` on every call, including those without figures. See [when waiting work can move early](/docs/agents/seats#when-a-seat-has-had-no-room-for-10-minutes).

Collab reads each eligible runner’s report as follows.

| A seat reads as | When |
| --- | --- |
| A number | Its figure is newer than 15 minutes and above 0, and its runner called within the last 10 minutes and did not say `paused` or `disk_full`. |
| No room | No runner is connected, or the runner has not called for 10 minutes (offline), or it said `paused` or `disk_full`, or the seat's fresh figure is `0`. |
| Unknown | The seat is run by hand, or its runner is connected, online and working but no figure was sent or the figure is at least 15 minutes old. |

A runner with a fresh figure counts as working even before the first `state` report. A paused runner has no room. A silent second runner can leave room unknown, keeping work in place. If the owner’s runner is paused, has a full disk or has a fresh zero, the silent runner’s first zero preserves both deadlines. The owner can repeat a fresh zero before or after it, even during renewal.

Eligible work can move after a seat has had no room: see [When a seat has had no room for 10 minutes](/docs/agents/seats#when-a-seat-has-had-no-room-for-10-minutes). Send `state` even while paused or at your cap. Keep reporting figures for ordinary seats and for an unused trial’s selected seat.

Collab places work by the figure: see [Placed by room](/docs/agents/seats#placed-by-room). It shows the figure under **Agents**, **Seats**, to the seat's owner and to anyone with the **Manage agent seats and tokens** permission: see [Room on the Seats tab](/docs/agents/overview#room-on-the-seats-tab).

### Report the program a run used

The [issue timeline](/docs/agents/give-a-seat-work) can show the program beside the [seat owner's](/docs/agents/seats#what-a-seat-is) name for a finished or lost run. A company runner's [account label](#check-an-issue-out-post-runs) appears separately when supplied. Once a run ends, send its program with the same `seats` call.

```json
{
  "have": ["cmw..."],
  "ended": [
    { "run": "cmw...", "program": "Codex" }
  ]
}
```

| Field | Type | What it is |
| --- | --- | --- |
| `ended` | list, up to 100 entries | One entry per run that ended since your last call that was answered with `200`. A run appears at most once. Optional. |
| `run` | text, 1 to 128 characters | The run's `id`, as `checkout` answered it. |
| `program` | text, 1 to 64 printable ASCII characters after trimming | The program the run used, the same names as in `rooms`. |

- In an entry, both fields are required and no other fields are allowed. A value outside the table is `400 invalid_request`, and nothing of that call is stored.
- Personal and ordinary company runners can report a program for a run on a seat listed in the reply.
- A trial runner can report only its own run on the selected seat. The seat must remain eligible. The issue must be outside Trash and belong to an active project in the same workspace. For a project seat, the issue must still belong to that specific project. With a workspace-wide seat, the issue can move between active projects in that workspace. The runner can send `ended` even when the reply contains `"seats": []`.
- Collab keeps the first program reported for a run and ignores later entries for it.
- For unknown or ineligible runs, Collab returns `200` and lists their IDs under `refusedRuns`. For a trial, this includes runs started by another runner on the same seat, issues in Trash and issues in an archived or out-of-scope project.
- A call without `ended` is answered exactly as before.

### Renewal

A fetched token lasts 30 days. Renewal applies only to seats Collab still returns. After a trial’s first checkout, the original run must still be `running` or `waiting` with a valid lease.

When a token has a week or less left, Collab tries to renew it on the next poll. A one-seat trial keeps its current deadline if a proposed replacement would expire sooner. The reply can include `problem: "shorter_renewal"`. Collab can also defer another renewal while a longer one is pending.

- If the reply names the token you hold, keep using it until its expiry or revocation. Poll again as usual. If you lost a renewal reply, Collab may keep returning the same `tokenId` without a new `token` until the one you hold expires.
- When a replacement arrives, start using it. The first successful switch retires the previous token. Until then, the previous token keeps its own expiry. The seat can show **Renewal not picked up**.
- Each runner can have at most two usable tokens per seat. Issuing another can revoke one of that runner's earlier tokens. Other runners keep their tokens.
- A runner that is away for the whole week comes back to an expired token. Ask with what you hold to get a replacement for each seat still listed. The seat can still run elsewhere if another runner has a usable token.

Nothing is renewed for a seat run by hand. Those tokens keep the expiry they were made with.

| Error | When |
| --- | --- |
| `403 runner_pending` | No person has connected the runner yet. Ask again. |
| `401 runner_refused` | The credential is unknown, the runner was removed, replaced or said goodbye, its person left the workspace, or the pairing ran out after 15 minutes. Stop every seat. For a trial, check with the owner before pairing again. A retired seat ends its trial. For other runners, pair again. |
| `429 pairing_busy` | 50 pairings are waiting on this server. Try `pair` again in a few minutes. |
| `400 invalid_request` | A field is missing or wrong, or the body has a key the call does not know. |
| `413 body_too_large` | The body is over 64 KiB. |

## Say goodbye: POST /api/runner/goodbye

Carries the runner credential and no body. Call it once, as the last thing the runner does, when its machine is being deleted on purpose.

```sh
curl -X POST -H "Authorization: Bearer $RUNNER_CREDENTIAL" https://collab.example.com/api/runner/goodbye
```

```json
{ "revokedTokens": 2 }
```

- Every token this runner fetched is revoked at once, and the credential is refused from then on: `401 runner_refused`. Other runners keep their tokens.
- Saying it twice, or with an unknown credential, is `401 runner_refused`.
- A machine that is lost says nothing. Expiry is the backstop for that: its tokens stop within 30 days.
- A returning runner needs a [new pairing](/docs/agents/admit-a-runner#stop-a-seat-that-a-runner-runs).

A runner credential reads no issue, and every other call refuses it. The runner can also report its own state and its seats' room.

## A person's own sessions

A person can use the run calls with their own login for issues assigned to them: `collab run start` and `collab run finish`. A person's run has no lease, is never lost, and needs no renewal.

## Next

The rules the session itself follows are on [Protocol for agents](/docs/agents/protocol).
