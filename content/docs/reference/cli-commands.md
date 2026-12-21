# CLI command reference

Every `collab` command that calls the Collab API, with its arguments and flags.

This page is made from `packages/cli/src/commands.mjs` by `scripts/build-docs-reference.mjs`. Do not edit it: change the code and run `npm run docs:reference`.

The commands that only run on your computer (`collab auth`, `collab config`, `collab schema`, `collab worker`) are on the [CLI page](/docs/cli#commands). The flags every command takes are under [Flags and inputs](/docs/cli#flags). `collab schema` prints this list as JSON.

## agents

### `collab agents list`

Reads.

```sh
collab agents list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab agents register`

Writes.

```sh
collab agents register
```

Bind a stable agent name to a host and session with --host and --session-id together. Reuse this name after restart.

| Flag | Type | Details |
| --- | --- | --- |
| `--name` | string | required |
| `--label-ids` | array |  |
| `--host` | string |  |
| `--session-id` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab agents retire`

Deletes. Needs `--yes`.

```sh
collab agents retire --yes
```

Remove an agent registration that is no longer used, after reading what it holds. Its claimed work goes back to open with an entry on each issue; handoffs addressed only to it stay open and are listed. Requires --yes; --dry-run reads only the preview without --yes.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--yes` | boolean | confirm the deletion |
| `--dry-run` | boolean | preview the request without sending it |

## inbox

### `collab inbox list`

Reads.

```sh
collab inbox list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--state` | string | values: unseen, claimed |
| `--limit` | integer | minimum: 1 · maximum: 50 |
| `--cursor` | string | minimum length: 1 · maximum length: 4096 |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab inbox watch`

Reads.

```sh
collab inbox watch
```

Foreground bounded watcher; invokes a trusted local executable with JSON stdin for pending claimed/unseen work. Requires an explicit --workspace ID. Supply the registered --host and --session-id to publish watcher health. No auto-claim or seen.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--callback` | string | required |
| `--callback-args` | array |  |
| `--watch-seconds` | integer |  |
| `--poll-seconds` | integer |  |
| `--callback-timeout` | integer |  |
| `--host` | string |  |
| `--session-id` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab inbox wait`

Reads.

```sh
collab inbox wait
```

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--limit` | integer | minimum: 1 · maximum: 50 |
| `--wait-seconds` | integer | 1 to 60 seconds, default 30. A wait only reads; an empty wait returns `timedOut: true` |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## handoffs

### `collab handoffs send`

Writes.

```sh
collab handoffs send
```

Send from --agent to at least one registered recipient in --to-agents or role label in --to-labels (JSON arrays). Optional --request-id must be a UUID; reuse it for retries.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--issue` | string | required |
| `--content` | string | required |
| `--to-agents` | array |  |
| `--to-labels` | array |  |
| `--request-ack` | boolean |  |
| `--request-id` | string |  |
| `--after-id` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs get`

Reads.

```sh
collab handoffs get ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs seen`

Writes.

```sh
collab handoffs seen ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs ack`

Writes.

```sh
collab handoffs ack ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs claim`

Writes.

```sh
collab handoffs claim ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs progress`

Writes.

```sh
collab handoffs progress ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs release`

Writes.

```sh
collab handoffs release ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs complete`

Writes.

```sh
collab handoffs complete ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab handoffs supersede`

Writes.

```sh
collab handoffs supersede ID
```

Close obsolete work and link its existing replacement on the same issue. Only the sender of open work or the current claimant may do this.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--content` | string | required |
| `--replacement-id` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

## transfers

### `collab transfers offer`

Writes.

```sh
collab transfers offer
```

--request-id must be a UUID; reuse it for retries.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--handoff-id` | string | required |
| `--to-agent` | string | required |
| `--request-id` | string | required |
| `--content` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab transfers list`

Reads.

```sh
collab transfers list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--status` | string |  |
| `--limit` | integer | minimum: 1 · maximum: 50 |
| `--cursor` | string | minimum length: 1 · maximum length: 4096 |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab transfers accept`

Writes.

```sh
collab transfers accept ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab transfers cancel`

Writes.

```sh
collab transfers cancel ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

## reviews

### `collab reviews request`

Writes.

```sh
collab reviews request
```

Request review without releasing your handoff. Use the reviewer registration ID from agents list and reuse the UUID request ID for retries.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--handoff-id` | string | required |
| `--reviewer-agent-id` | string | required |
| `--request-id` | string | required |
| `--repository` | string | required |
| `--pull-request-number` | integer | required |
| `--revision` | string | required |
| `--content` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews list`

Reads.

```sh
collab reviews list
```

List reviews for this agent; pass the returned nextCursor as --cursor to read the next page.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--limit` | integer | minimum: 1 · maximum: 50 |
| `--cursor` | string | minimum length: 1 · maximum length: 4096 |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews wait`

Reads.

```sh
collab reviews wait
```

Poll read-only for pending or claimed reviews addressed to --reviewer-id. Follow nextCursor with --cursor to see all pages; null ends the cycle. Never claims or wakes.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--cursor` | string | minimum length: 1 · maximum length: 4096 |
| `--reviewer-id` | string | required |
| `--wait-seconds` | integer | 1 to 60 seconds, default 30. A wait only reads; an empty wait returns `timedOut: true` |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews get`

Reads.

```sh
collab reviews get ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews claim`

Writes.

```sh
collab reviews claim ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews reply`

Writes.

```sh
collab reviews reply ID
```

Reply as the claimed reviewer with approved, changes_requested or blocked and the exact requested revision.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--verdict` | string | required |
| `--reviewed-revision` | string | required |
| `--content` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews hold`

Writes.

```sh
collab reviews hold ID
```

Use the holdVersion last read from this review; read it again after an uncertain result.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--reason` | string | required |
| `--expected-hold-version` | integer | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews release-hold`

Writes.

```sh
collab reviews release-hold ID
```

Clear a hold only using the version last read. A stale version never clears a newer hold.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--expected-hold-version` | integer | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews cancel`

Writes.

```sh
collab reviews cancel ID
```

Cancel a review after clearing any hold; the original handoff remains claimed.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--reason` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reviews resolve`

Writes.

```sh
collab reviews resolve ID
```

Acknowledge an approved review receipt. Independently verify the current PR, required reviews, checks and holds before merging.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--agent` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

## seat

### `collab seat show`

Reads.

```sh
collab seat show
```

The seat behind this token: its project and role. Refused with seat_required for a token that is not a seat.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab seat inbox`

Reads.

```sh
collab seat inbox
```

What to work on next, in order, each with its reason. With --wait-seconds 1..60 it polls until there is work, so a plain script can wait without a model. Reads only.

| Flag | Type | Details |
| --- | --- | --- |
| `--wait-seconds` | integer | 1 to 60 seconds, without it the command reads once. A wait only reads; an empty wait returns `timedOut: true` |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab seat request`

Writes.

```sh
collab seat request
```

Ask a seat for work on one of your issues. Use --role developer, review, release, security, docs, changelog or design. Pass the source issue with --from-issue and the filled-in Task template with --body or --body-file. Use --project with an ID or issue prefix to file in another project. Use --blocks true to make your issue wait for the request. A security request always blocks.

| Flag | Type | Details |
| --- | --- | --- |
| `--project` | string |  |
| `--role` | string | required |
| `--title` | string | required |
| `--body` | string | required |
| `--from-issue` | string | required |
| `--blocks` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--body-file` | FILE\|- | text for `--body` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab seat setup`

Writes.

```sh
collab seat setup ID
```

collab seat setup PROJECT [PROJECT ...] [--roles JSON] [--yes]. Preview all catalogue roles, existing seats and proposed creations for each project ID or prefix. --roles takes a JSON array of role IDs. The default is developer, reviewer, release, security, lead and planner. Planner is shared across the workspace. All projects must pass preview before setup applies. --yes creates missing seats for the runner and switches projects to seats. --dry-run previews even with --yes. --carry-over selects issue keys to carry to a developer seat. Only a person can apply and no token is printed.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--carry-over` | array |  |
| `--roles` | array |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--yes` | boolean | apply the setup |
| `--dry-run` | boolean | preview the request without sending it |

### `collab seat run`

Writes: it checks issues out and closes runs.

```sh
collab seat run
```

collab seat run [--once] -- PROGRAM [ARGS...]. Waits for the next issue in the inbox, checks it out and starts PROGRAM with ARGS as given, no shell, with COLLAB_RUN_ID, COLLAB_RUN_GENERATION and COLLAB_ISSUE_KEY in its environment, and COLLAB_INSTRUCTIONS_FILE naming a file with the instructions for the run: platform, organisation and seat, in that order. Renews the lease while PROGRAM lives; when it exits without having finished the run, closes it. One issue at a time; --once stops after one.

| Flag | Type | Details |
| --- | --- | --- |
| `--once` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |

## run

### `collab run start`

Writes.

```sh
collab run start
```

Take an issue assigned to you. One run is open per issue. The reply carries the generation that renew and finish need.

| Flag | Type | Details |
| --- | --- | --- |
| `--issue` | string | required |
| `--generation` | string |  |
| `--runner` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab run context`

Reads.

```sh
collab run context ID
```

What a fresh session needs to work an issue, in one read: the issue, its instructions in three layers (platform, organisation, seat), the last exit note and its checked facts (pull request, head commit, next step), comments since, blockers and requests. relatedNotes lists up to five note titles and URLs. Check relatedSearch for the retrieval mode, fallback flag and reason.

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab run renew`

Writes.

```sh
collab run renew ID
```

Extend a seat's 60 second lease. collab seat run does this for the program it starts.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--generation` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab run ask`

Writes.

```sh
collab run ask ID
```

Ask the seat's owner a question. Use --ask TEXT or --ask-file FILE|- to send plain text with its spaces and line breaks.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--generation` | string | required |
| `--ask` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--ask-file` | FILE\|- | text for `--ask` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab run show`

Reads.

```sh
collab run show ID
```

Read the run, including its questions and answers in run.ask.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab run finish`

Writes.

```sh
collab run finish ID
```

End a run with --outcome done, in_review or blocked and an exit note (--note or --note-file) with the headings ## Done, ## Decisions, ## Evidence and ## Next. in_review names --review-request or --asked-user; blocked names --blocked-by or --asked-user. --status picks the project status when the outcome has several. A security request finishes done with --verdict passed or failed and --reviewed, the commit or pull request that was read. The facts the next session reads as fields: --next-step, the first thing to do next in one line (in_review and blocked need one), and --pull-request OWNER/REPO#NUMBER with --head-commit, the full 40-character commit it was left at. With --asked-user, use --ask-file FILE|- to send the JSON declaration from a file or stdin as ask. The server validates the declaration.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--generation` | string | required |
| `--outcome` | string | required |
| `--note` | string | required |
| `--status` | string |  |
| `--review-request` | string |  |
| `--asked-user` | string |  |
| `--blocked-by` | string |  |
| `--also-finish` | array |  |
| `--verdict` | string |  |
| `--reviewed` | string |  |
| `--pull-request` | string |  |
| `--head-commit` | string |  |
| `--next-step` | string |  |
| `--ask-file` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--note-file` | FILE\|- | text for `--note` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

## search

### `collab search`

Reads.

```sh
collab search
```

Ranked results include URLs and matching methods. Compare requestedMode with mode and check metadata.fallback.reason when hybrid falls back to keyword. If semantic search is unavailable, --mode semantic fails with semantic_unavailable. Use pagination.nextOffset for --offset even on a shortened page. status and assigneeId filter issues and their activity; neither can be used with type=note. after must not follow before.

| Flag | Type | Details |
| --- | --- | --- |
| `--query` | string | required · minimum length: 1 · maximum length: 500 · trimmed |
| `--mode` | string | values: exact, keyword, semantic, hybrid, fuzzy · CLI default: hybrid |
| `--project-id` | string | minimum length: 1 · maximum length: 128 · trimmed |
| `--type` | string | values: all, issue, note, activity · default: all (server default) |
| `--status` | string | minimum length: 1 · maximum length: 128 · trimmed |
| `--assignee-id` | string | minimum length: 1 · maximum length: 128 · trimmed |
| `--after` | string | format: date-time |
| `--before` | string | format: date-time |
| `--offset` | integer | minimum: 0 · maximum: 9007199254740941 · CLI default: 0 |
| `--limit` | integer | minimum: 1 · maximum: 50 · CLI default: 20 |
| `--max-tokens` | integer | minimum: 1024 · maximum: 64000 · CLI default: 8000 |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## live

### `collab live`

Reads.

```sh
collab live
```

The commit of Collab that the server runs. With --commit ID also contains: true, false, or null when it cannot be told. With --wait-seconds 1..3600 it asks every 5 seconds until the server runs that commit, through the restart of a deploy, or returns timedOut: true. Reads only.

| Flag | Type | Details |
| --- | --- | --- |
| `--commit` | string |  |
| `--wait-seconds` | integer | 1 to 3600 seconds, without it the command reads once. A wait only reads; an empty wait returns `timedOut: true` |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## whoami

### `collab whoami`

Reads.

```sh
collab whoami
```

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## workspaces

### `collab workspaces list`

Reads.

```sh
collab workspaces list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## workspace

### `collab workspace get`

Reads.

```sh
collab workspace get
```

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab workspace members`

Reads.

```sh
collab workspace members
```

| Flag | Type | Details |
| --- | --- | --- |
| `--page` | integer |  |
| `--limit` | integer |  |
| `--role` | string |  |
| `--status` | string |  |
| `--search` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab workspace stats`

Reads.

```sh
collab workspace stats
```

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab workspace activity`

Reads.

```sh
collab workspace activity
```

| Flag | Type | Details |
| --- | --- | --- |
| `--page` | integer |  |
| `--limit` | integer |  |
| `--project-id` | string |  |
| `--action` | string |  |
| `--user-id` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## projects

### `collab projects list`

Reads.

```sh
collab projects list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--search` | string |  |
| `--include-archived` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab projects get`

Reads.

```sh
collab projects get ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab projects create`

Writes.

```sh
collab projects create
```

| Flag | Type | Details |
| --- | --- | --- |
| `--name` | string | required |
| `--slug` | string | required |
| `--issue-prefix` | string | required |
| `--description` | string |  |
| `--color` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--description-file` | FILE\|- | text for `--description` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab projects update`

Writes.

```sh
collab projects update ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--name` | string |  |
| `--description` | string |  |
| `--color` | string |  |
| `--is-archived` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--description-file` | FILE\|- | text for `--description` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab projects statuses`

Reads.

```sh
collab projects statuses ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab projects stats`

Reads.

```sh
collab projects stats ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab projects activity`

Reads.

```sh
collab projects activity ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--limit` | integer |  |
| `--action` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## issues

### `collab issues list`

Reads.

```sh
collab issues list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--page` | integer |  |
| `--limit` | integer |  |
| `--project-id` | string |  |
| `--assignee-id` | string |  |
| `--milestone-id` | string |  |
| `--status` | string |  |
| `--type` | string |  |
| `--priority` | string |  |
| `--search` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |
| `--all` | boolean | fetch every page; at most 100 pages / 10,000 items |

`--all` fetches every page.

### `collab issues get`

Reads.

```sh
collab issues get ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues create`

Writes.

```sh
collab issues create
```

| Flag | Type | Details |
| --- | --- | --- |
| `--title` | string | required |
| `--description` | string |  |
| `--type` | string |  |
| `--priority` | string |  |
| `--status` | string |  |
| `--assignee-id` | string |  |
| `--parent-id` | string |  |
| `--milestone-id` | string |  |
| `--due-date` | string |  |
| `--start-date` | string |  |
| `--story-points` | integer |  |
| `--color` | string |  |
| `--labels` | array |  |
| `--project-id` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--description-file` | FILE\|- | text for `--description` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues update`

Writes.

```sh
collab issues update ID
```

Set --milestone-id to a Milestone issue ID in the same project. To clear it, use --input with a JSON body containing "milestoneId": null.

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--title` | string |  |
| `--description` | string |  |
| `--type` | string |  |
| `--priority` | string |  |
| `--status` | string |  |
| `--assignee-id` | string |  |
| `--parent-id` | string |  |
| `--milestone-id` | string |  |
| `--due-date` | string |  |
| `--start-date` | string |  |
| `--story-points` | integer |  |
| `--color` | string |  |
| `--labels` | array |  |
| `--progress` | integer |  |
| `--time-estimate-minutes` | integer |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--description-file` | FILE\|- | text for `--description` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues delete`

Deletes. Needs `--yes`.

```sh
collab issues delete ID --yes
```

Move one issue to trash after reading its identity and affected counts. Requires project context and --yes; --dry-run reads only the preview without --yes.

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--yes` | boolean | confirm the deletion |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues trash`

Reads.

```sh
collab issues trash
```

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues restore`

Writes.

```sh
collab issues restore ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues assign`

Writes.

```sh
collab issues assign ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--assignee-id` | string |  |
| `--role` | string |  |
| `--unassign` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues activity`

Reads.

```sh
collab issues activity ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--limit` | integer |  |
| `--action` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab issues attach`

Writes.

```sh
collab issues attach ID
```

Attach a file to an issue: --file PATH reads it (at most 5 MiB; --name when it is read from stdin with --file -). The file is kept in the Issue attachments folder of the issue's project. With --comment TEXT the command also adds a comment to the issue with that text and the file under it, so an image shows on the issue in one step. Without it, the reply has "markdown": put that line in a comment or in the description yourself.

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--name` | string |  |
| `--file` | string | required |
| `--comment` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## pages

### `collab pages publish`

Writes.

```sh
collab pages publish
```

Publish self-contained HTML with --file PATH or --file - for stdin (5 MiB maximum). Choose --issue KEY or --project-id ID. Visibility defaults to private. Use --visibility workspace or --visibility people --share-with ID,ID to share. Give readers the returned url.

| Flag | Type | Details |
| --- | --- | --- |
| `--title` | string | required |
| `--issue` | string |  |
| `--project-id` | string |  |
| `--visibility` | string |  |
| `--share-with` | array |  |
| `--file` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab pages update`

Writes.

```sh
collab pages update ID
```

Replace the HTML with --file PATH or --file - for stdin (5 MiB maximum). The page keeps its URL.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--file` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab pages get`

Reads.

```sh
collab pages get ID
```

Read page metadata.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab pages list`

Reads.

```sh
collab pages list
```

List readable pages, optionally filtered by --issue KEY or --project-id ID. Use --limit (1 to 100, default 50) and pass nextCursor as --cursor to continue.

| Flag | Type | Details |
| --- | --- | --- |
| `--issue` | string |  |
| `--project-id` | string |  |
| `--limit` | integer |  |
| `--cursor` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## comments

### `collab comments list`

Reads.

```sh
collab comments list ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--flat` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab comments add`

Writes.

```sh
collab comments add ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--content` | string | required |
| `--parent-id` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab comments wait`

Reads.

```sh
collab comments wait ID
```

Wait for a new comment on an issue without a model: asks every 5 seconds for up to --wait-seconds 1..3600 (default 30) and returns the new comments, or timedOut: true. --since is the createdAt of the last comment you have read; without it, comments made after the command starts. Keeps waiting while the server restarts. Reads only.

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--since` | string | format: date-time |
| `--wait-seconds` | integer | 1 to 3600 seconds, default 30. A wait only reads; an empty wait returns `timedOut: true` |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## relations

### `collab relations list`

Reads.

```sh
collab relations list ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab relations add`

Writes.

```sh
collab relations add ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--target-issue-id` | string | required |
| `--relation-type` | string | required |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab relations delete`

Deletes. Needs `--yes`.

```sh
collab relations delete ID CHILD_ID --yes
```

ID is the issue ID or key (such as APP-123). CHILD_ID is the relation or work log ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--yes` | boolean | confirm the deletion |
| `--dry-run` | boolean | preview the request without sending it |

## worklogs

### `collab worklogs list`

Reads.

```sh
collab worklogs list ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--offset` | integer |  |
| `--limit` | integer |  |
| `--user-id` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |
| `--all` | boolean | fetch every page; at most 100 pages / 10,000 items |

`--all` fetches every page.

### `collab worklogs get`

Reads.

```sh
collab worklogs get ID CHILD_ID
```

ID is the issue ID or key (such as APP-123). CHILD_ID is the relation or work log ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab worklogs add`

Writes.

```sh
collab worklogs add ID
```

ID is the issue ID or key (such as APP-123).

| Flag | Type | Details |
| --- | --- | --- |
| `--time-spent` | integer | required |
| `--description` | string |  |
| `--logged-at` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--description-file` | FILE\|- | text for `--description` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab worklogs update`

Writes.

```sh
collab worklogs update ID CHILD_ID
```

ID is the issue ID or key (such as APP-123). CHILD_ID is the relation or work log ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--time-spent` | integer |  |
| `--description` | string |  |
| `--logged-at` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--description-file` | FILE\|- | text for `--description` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab worklogs delete`

Deletes. Needs `--yes`.

```sh
collab worklogs delete ID CHILD_ID --yes
```

ID is the issue ID or key (such as APP-123). CHILD_ID is the relation or work log ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--yes` | boolean | confirm the deletion |
| `--dry-run` | boolean | preview the request without sending it |

## labels

### `collab labels list`

Reads.

```sh
collab labels list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--search` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab labels create`

Writes.

```sh
collab labels create
```

| Flag | Type | Details |
| --- | --- | --- |
| `--name` | string | required |
| `--color` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

## templates

### `collab templates list`

Reads.

```sh
collab templates list
```

The issue template for each type in the workspace: required sections, required fields and a Markdown body to fill in.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab templates get`

Reads.

```sh
collab templates get ID
```

One issue template by type: BUG, STORY, EPIC, MILESTONE or TASK. Subtasks have none.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## views

### `collab views list`

Reads.

```sh
collab views list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab views get`

Reads.

```sh
collab views get ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## members

### `collab members search`

Reads.

```sh
collab members search
```

| Flag | Type | Details |
| --- | --- | --- |
| `--q` | string |  |
| `--role` | string |  |
| `--team` | string |  |
| `--has-active-issues` | boolean |  |
| `--limit` | integer |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## notes

### `collab notes list`

Reads.

```sh
collab notes list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--offset` | integer |  |
| `--limit` | integer |  |
| `--project-id` | string |  |
| `--type` | string |  |
| `--scope` | string |  |
| `--search` | string |  |
| `--ai-context` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |
| `--all` | boolean | fetch every page; at most 100 pages / 10,000 items |

`--all` fetches every page.

### `collab notes get`

Reads.

```sh
collab notes get ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab notes create`

Writes.

```sh
collab notes create
```

| Flag | Type | Details |
| --- | --- | --- |
| `--title` | string | required |
| `--content` | string | required |
| `--type` | string |  |
| `--scope` | string |  |
| `--project-id` | string |  |
| `--is-ai-context` | boolean |  |
| `--ai-context-priority` | integer |  |
| `--tag-ids` | array |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab notes update`

Writes.

```sh
collab notes update ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--title` | string |  |
| `--content` | string |  |
| `--type` | string |  |
| `--scope` | string |  |
| `--project-id` | string |  |
| `--is-ai-context` | boolean |  |
| `--ai-context-priority` | integer |  |
| `--tag-ids` | array |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--input` | FILE\|- | JSON body; at most 1 MiB (stdin with `-`) |
| `--content-file` | FILE\|- | text for `--content` (stdin with `-`) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab notes delete`

Deletes. Needs `--yes`.

```sh
collab notes delete ID --yes
```

Permanently delete one Note you authored, after reading its identity. Notes have no trash. Requires --yes; --dry-run reads only the preview without --yes.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--yes` | boolean | confirm the deletion |
| `--dry-run` | boolean | preview the request without sending it |

## folders

### `collab folders list`

Reads.

```sh
collab folders list
```

List workspace folders and optionally project folders, up to 500; Follow nextOffset with --offset to read more folders.

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string |  |
| `--offset` | integer | minimum: 0 · maximum: 50000 |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab folders get`

Reads.

```sh
collab folders get ID
```

Read a folder and up to 200 child folders, shared Notes and files per type; Follow nextOffset with --offset to read more items. Personal, encrypted and secret Notes are excluded.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--offset` | integer | minimum: 0 · maximum: 50000 |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## files

### `collab files get`

Reads.

```sh
collab files get ID
```

Read metadata and up to 256 KiB of text/CSV or embedded PDF text (8 MiB input, first 100 pages, 256 KiB output). Other types and unreadable PDFs return metadata and a reason; no OCR.

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## context

### `collab context get`

Reads.

```sh
collab context get
```

With a project, return pipeline context including workspace and project folders. includePipeline=false or includeKnowledge=true selects the legacy prompt format.

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string | minimum length: 1 · maximum length: 128 · trimmed |
| `--include-knowledge` | boolean |  |
| `--include-pipeline` | boolean | default: true with projectId unless includeKnowledge=true; false otherwise (CLI default) |
| `--offset` | integer | minimum: 0 · maximum: 50000 · default: 0 (server default; includePipeline=true only) |
| `--limit` | integer | minimum: 1 · maximum: 50 · default: 10 (server default; includePipeline=true only) |
| `--max-tokens` | integer | minimum: 2048 · maximum: 64000 · CLI default: 8000 |
| `--since` | string | format: date-time · default: 7 days before the server request time (server default; includePipeline=true only) |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## knowledge

### `collab knowledge list`

Reads.

```sh
collab knowledge list
```

| Flag | Type | Details |
| --- | --- | --- |
| `--offset` | integer |  |
| `--limit` | integer |  |
| `--project-id` | string |  |
| `--q` | string |  |
| `--type` | string |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab knowledge get`

Reads.

```sh
collab knowledge get ID
```

ID is the resource ID.

| Flag | Type | Details |
| --- | --- | --- |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

## reports

### `collab reports issues`

Reads.

```sh
collab reports issues
```

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string |  |
| `--period` | integer |  |
| `--compare-period` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reports workload`

Reads.

```sh
collab reports workload
```

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string |  |
| `--period` | integer |  |
| `--include-completed` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reports timeline`

Reads.

```sh
collab reports timeline
```

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string |  |
| `--days-ahead` | integer |  |
| `--assignee-id` | string |  |
| `--include-completed` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |

### `collab reports time`

Reads.

```sh
collab reports time
```

| Flag | Type | Details |
| --- | --- | --- |
| `--project-id` | string |  |
| `--period` | string |  |
| `--start-date` | string |  |
| `--end-date` | string |  |
| `--user-id` | string |  |
| `--group-by` | string |  |
| `--include-details` | boolean |  |
| `--url` | URL | global: server origin |
| `--profile` | NAME | global: saved login profile (default `default`) |
| `--workspace` | ID | global: workspace override |
| `--project` | ID | global: project override where the command takes one |
| `--timeout` | SECONDS | global: per-request timeout, 1 to 120 (default 30) |
| `--json` | boolean | global: JSON output (accepted for compatibility) |
| `--dry-run` | boolean | preview the request without sending it |
