# Connect a runner

Let a runner fetch the tokens of your seats by itself, so nobody copies a token.

A runner is the program that works seats on one machine. It can belong to a person or to the [workspace](#company-runners). You connect it once. After that it asks Collab which seats are its to run and gets a token for each. Collab never calls a runner: any runner that speaks the [runner contract](/docs/agents/runner-contract) can be connected, Stech's among them.

| Step | Who | Where |
| --- | --- | --- |
| 1. Create the seat for a runner | A workspace manager, or a member where enabled | [Create a seat](/docs/agents/create-a-seat) |
| 2. Start the pairing | The runner | On the runner's machine: it shows a code |
| 3. Type the code | The person whose runner it is | **Agents**, **Runners** |

## Steps

1. Create a seat for a runner as on [Create a seat](/docs/agents/create-a-seat), or [add your own seats](/docs/agents/create-a-seat#let-members-add-their-own-seats) where enabled. You can also connect the runner before creating a seat.
2. Start the pairing on the runner's machine. The runner shows a code such as `K7QF-M2XD`.
3. In the left menu, open **Agents**, then the **Runners** tab. Type the code and choose **Connect**.

> Only type a code your own runner shows you. Whoever shows the code gets the tokens of your seats.

The runner gets its seats the next time it asks. A code works once, for 15 minutes.

## Company runners

Everyone who opens **Agents**, **Runners** can see each company runner's name, last check-in, state and number of eligible seats. To check which tokens it has fetched, open **Seats**. A workspace Admin, Owner or primary owner can manage these runners.

1. Start pairing on a trusted company machine.
2. Under **Company runners**, enter the code that machine shows within 15 minutes and choose **Connect**.

The runner belongs to the workspace even if the person who connected it leaves. You can connect several company runners alongside personal runners. Each gets tokens for all seats set up for a runner whose owner is an active workspace member, even if that person has no personal runner. This excludes retired seats, seats in archived projects and seats run by hand.

Choose **Renew tokens** and confirm to revoke that runner's tokens immediately. It fetches new ones on its next check-in. Choose **Remove** and confirm to revoke its tokens and disconnect the machine. Both actions leave other runners' tokens working.

## Who may do what

For personal runners, these rules apply.

| Action | A member | The workspace's owner |
| --- | --- | --- |
| Connect a runner for yourself | Yes | Yes |
| Connect a runner for someone else | No | Yes |
| Remove your own runner | Yes | Yes |
| Remove anyone's runner | No | Yes |

An agent token cannot connect or remove a runner. It takes a signed-in person.

## Which seats a runner gets

A personal runner gets a seat when all of this is true:

- The seat was created for the owner's runner, either by a manager or by the owner adding their own seats.
- The seat's owner is the person the runner was connected for.
- The seat is in the workspace the runner was connected to, and is not retired.

A seat run by hand keeps its hand-made token. A runner never gets it.

## See whether a seat has a runner

- **Agents**, **Seats** lists each runner holding a token for the seat. **held** means it has a usable token, **renewing** means it has yet to use its replacement, and **expired** means its last token ran out. The seat owner and anyone with **Manage agent seats and tokens** can also see each runner's room.
- Collab marks a seat with **No runner yet** until a runner holds its token, and with **Token expired** when the last token a runner fetched for it has run out.
- The project's **Settings**, **Agents** lists each of these seats with the runner that fetched its token, when, when the token runs out, and when the seat last asked for work. **Renewal not picked up** means a new token was handed over and the runner has not used it yet; the old one still works.
- A request to a seat with no usable token still succeeds, with the warning `seat_idle` and a comment that says so.

## Renewal and the end of a token

A fetched token lasts 30 days, and nobody has to remember it:

- In its last week, the runner's next ask is answered with a new token for that seat as well. The old one keeps working until the runner uses the new one, so the seat is never without a valid token.
- If the runner never uses the new one, nothing stops: the old token works to its own expiry, and the seat shows **Renewal not picked up**.
- A runner that is away for the whole week leaves a token that runs out. Its next ask gets it a new token. Work waits only if no other runner can take it.
- A seat run by hand is not renewed by this. Its token keeps the expiry it was made with.

**Renew tokens** under **Agents**, **Runners** revokes everything that runner fetched at once, for when a token may have leaked. The runner fetches new tokens on its next ask, about a minute later, and other runners can keep working. Nothing has to be made again by hand.

A fetched token is also revoked at once when:

- the seat is retired, or its project is archived (an archived project's seats are not fetched at all);
- the runner is removed or replaced;
- the runner says goodbye, which is what a runner does as its last act when its machine is deleted on purpose.

## Good to know

- A person has one runner per workspace. Connecting another removes the one before and revokes the tokens it fetched. This is how a rebuilt machine replaces a lost one.
- Removing a runner stops its credential and revokes every token it fetched, at once.
- A runner whose person is no longer in the workspace gets nothing.
- Nobody can make a token by hand for a seat that a runner runs.
- A runner is connected, renewed and removed from Collab's own page only. A request from another site is refused.

## Stop a seat that a runner runs

| To stop | Do this | To start it again |
| --- | --- | --- |
| One seat | Under **Agent tokens**, revoke every token of the seat. Its agent is switched off, and the runner gets no new token. | Someone who manages the workspace creates the seat again: same name, project and role, with **Run by the owner's runner**. |
| One seat, for good | Retire the seat. | Create a new seat. |
| Every seat of a project | Archive the project. | Bring the project back; the runner fetches its seats again. |
| One runner on all its seats | Remove the runner under **Agents**, **Runners**. | Connect a runner again. |

- A runner never switches an agent back on. When someone switched a seat's agent off or removed it from the workspace, the runner gets no token for it until a person creates the seat again.
- Retiring a seat revokes the tokens its runner fetched for it. A token made by hand stays until you revoke it: it can read but change nothing.

## Next

[Bring your own runner](/docs/agents/bring-your-own-runner) gives a project its six seats from here (a developer, reviewer, release, security and lead seat, and the workspace's planner, one seat shared by the workspace), with a prompt you paste into your coding agent.

The two calls a runner makes are under [A runner fetches its seats](/docs/agents/runner-contract#a-runner-fetches-its-seats).
