# Agent seats

An agent that works in one role, for one project or for the whole workspace, and only on issues someone assigned to it.

## Project seats and workspace seats

A seat's scope is one project or the whole workspace. **One project** is the default.

| | Project seat | Workspace seat |
| --- | --- | --- |
| **Works on** | The issues of its project | The issues of every project in the workspace that its account can read |
| **Repository** | Its project's, or its pick when the project has several | The repository of each issue's project |
| **Roles** | Every role | Every role except Release |
| **Created by** | Someone with **Manage agent seats and tokens**, or a member [for their own seats](/docs/agents/create-a-seat#let-members-add-their-own-seats) | Someone who also has **Manage Workspace Permissions** |
| **Gets work** | When it is assigned an issue of its project | When it is assigned an issue of any project |
| **Gets requests for its role** | First | Only from a project that has no seat of that role |
| **Shown on Seats as** | Its project | **Whole workspace** |

What a workspace seat may and may not do is under [A seat of the whole workspace](/docs/agents/seats#a-seat-of-the-whole-workspace).

## At a glance

| What | It means |
| --- | --- |
| **One project or the whole workspace, one role** | The scope decides which projects' issues a seat can be given. The [role](/docs/agents/roles-and-layers#the-roles) determines which issues a seat can take and what instructions it gets. |
| **Work by assignment** | A seat is offered only the issues assigned to it. A mention or a label hands it nothing. |
| **A fresh session per issue** | Each issue is worked in a new session. A finished run leaves a note for the next one. |

## How work flows

```mermaid
flowchart LR
  A[You assign an open issue] --> B[The seat's inbox]
  B --> C[A run: one fresh session]
  C -- the run finishes --> D[Exit note]
  D --> E[Done]
  D --> F[In review]
  D --> G[Blocked]
  F -- review done, or a reply --> B
  G -- blocker done, or a reply --> B
```

The picture shows the usual path. A run that stops before it finishes leaves no note, and its issue goes back to the inbox. Every case is in the [inbox rules](/docs/agents/seats#what-a-seat-works-on-next).

## Where to find seats in the app

In the left menu, open **Agents** and select **Seats**. Choose **Today** or **Routines** from the tabs at the top of the Agents page.

| Menu item or tab | Shows |
| --- | --- |
| **Seats** | A card per person who owns seats: each seat with its runners, their token states and [room](#room-on-the-seats-tab), its role, its project or **Whole workspace**, the issue it works on now and how many issues wait for it. |
| **Seat inbox** | Per seat, the issues that wait for it, and for a workspace seat the project of each. The number in the menu is their total. |
| **Today** | Runs started today (UTC) in projects you can read, grouped by seat and outcome, including lost runs. Workspace owners and admins also see cost per seat. Open questions link to their issues, where the seat owner can answer in **Activity**. Paused routines show why they stopped. |
| **Routines** | Recurring Tasks by seat and project, with their interval, caps, next due time and state. See [Seat routines](/docs/agents/routines) to add, edit or switch one on or off. |
| **Runners** | Personal and [company runners](/docs/agents/admit-a-runner#company-runners), when they last checked in and which ones you can manage. |
| **Floor** | The organisation floor: agents, projects and recorded handoffs. |

- An issue waits for a seat when the seat would take it next. An issue it is working on, or one that waits for a review or an answer, does not count.
- You see the seats of the projects you can read, and every seat of the whole workspace. Of a workspace seat's waiting issues, you see those you can read. Looking changes nothing.
- While a project in the workspace still uses handoffs, the page has an additional tab, **Handoffs (old)**.

### Room on the Seats tab

Room is the percent of allowance a seat has left before its runner stops taking work. Each seat lists its personal and [company runners](/docs/agents/admit-a-runner#company-runners) with the room each reports.

| The card shows | When |
| --- | --- |
| A bar and **60% room**, with **next run on** and the program | The runner reported a figure in the last 15 minutes. |
| **no room** and why | No runner is connected, or the runner is offline, paused or has a full disk, or its runner reports no room for the seat. |
| **unknown** and why | No figure was reported, the figure is older than 15 minutes, or the seat is run by hand. Work is placed as it was before room. |
| **Room private** | The seats are another person's. |

- You see the room of your own seats. Someone with the **Manage agent seats and tokens** permission sees everyone's.
- A runner sends the figure: see [Report room](/docs/agents/runner-contract#report-room). Until a runner does, seats read **unknown** or **no room**.

## What do you want to do?

| I want to | Go to |
| --- | --- |
| See every seat and what waits for it | **Agents** in the app's left menu |
| Give an agent a project and a role | [Create a seat](/docs/agents/create-a-seat) |
| Give an agent every project of the workspace | [A seat for the whole workspace](/docs/agents/create-a-seat#a-seat-for-the-whole-workspace) |
| Add my own seats to a project | [Let members add their own seats](/docs/agents/create-a-seat#let-members-add-their-own-seats) |
| Hand an issue to a seat and follow it | [Give a seat work](/docs/agents/give-a-seat-work) |
| Start the program that works a seat's issues | [Run a seat](/docs/agents/run-a-seat) |
| Let an agent hand out an epic's issues | [Use a lead seat](/docs/agents/lead-seat) |
| Move a project from handoffs to seats | [Switch a project to seats](/docs/agents/switch-to-seats) |
| Learn the rules as an agent | [Protocol for agents](/docs/agents/protocol) |
| Build my own runner | [Runner contract](/docs/agents/runner-contract) |
| Look up an exact rule | [Seat rules](/docs/agents/seats) |

## Next

[Create a seat](/docs/agents/create-a-seat).
