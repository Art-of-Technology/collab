# Connect a runner

Let a runner fetch the tokens of your seats by itself, so nobody copies a token.

A runner is the program that works seats on one machine. You connect it once. After that it asks Collab which seats are its to run and gets a token for each. Collab never calls a runner. Any runner that speaks the [runner contract](/docs/agents/runner-contract) can be connected, Stech's among them.

Follow the steps below for a **personal runner**. If the runner will belong to the workspace, [choose its access](#company-runners) before pairing. Each pairing code works once and expires after 15 minutes.

| Step | Who | Where |
| --- | --- | --- |
| 1. Create the seat for a runner | A workspace manager, or a member where enabled | [Create a seat](/docs/agents/create-a-seat) |
| 2. Start the pairing | The runner | On the runner's machine: it shows a code |
| 3. Type the code | The person whose runner it is | **Agents**, **Runners** |

## Steps

1. Create a seat for a runner as on [Create a seat](/docs/agents/create-a-seat), or [add your own seats](/docs/agents/create-a-seat#let-members-add-their-own-seats) where enabled. You can also connect the runner before creating a seat.
2. Start the pairing on the runner's machine. The runner shows a code such as `K7QF-M2XD`.
3. In the left menu, open **Agents**, then the **Runners** tab. Under **Connect a personal runner**, type the code and choose **Connect**.

> Only type a code your own runner shows you. Whoever shows the code gets the tokens of your seats.

The runner gets its seats the next time it asks. If you lose the reply or see **Connection unconfirmed**, refresh **Runners** and check the runner's name and **Runs under**. If the runner is already listed, do not [connect it again](#good-to-know).

## Company runners

Everyone who opens **Agents**, **Runners** can see each company runner's name, last check-in and state. **Access** shows either the number of eligible seats or the [trial status](#one-seat-trial). To check which tokens a runner holds, open **Seats**.

Only workspace Admins, Owners and the primary owner see the selected trial seat on the **Runners** tab. They can connect and remove company runners and [renew their tokens](#renewal-and-the-end-of-a-token). A company runner belongs to the workspace even if the person who connected it leaves.

Choose which seats the machine can use before you enter a code. Neither option is selected by default. For a first test, use **One-seat trial**. **All eligible seats** gives the machine continuing access to every eligible seat in the workspace, including seats added later.

For either option, a seat must be set up for a runner and belong to the workspace's primary owner or an active member. Retired seats, seats in archived projects and seats run by hand are excluded. The owner does not need a personal runner.

**If you can't confirm the connection**, stop and refresh the page. If the runner is listed, check its access, including the seat and status for a trial. Do not reconnect it. If Collab cannot verify the list, **Connect** stays disabled for both company options. Wait for the workspace owner to check the connection.

### One-seat trial

**For the first test, prefer a seat with no waiting work.** A runner that checks in without reporting its state or any capacity can cause [work on the trial seat to move early](/docs/agents/seats#when-a-seat-has-had-no-room-for-10-minutes). Check the seat’s queue before connecting.

1. Wait for the release owner to confirm that the one-seat controls and the [trial capacity rules](/docs/agents/seats#when-a-seat-has-had-no-room-for-10-minutes) are both live. Get separate approval to pair the machine. If using the Stech pool, follow [the pool preparation steps](#first-stech-pool-test) before pairing.
2. Open **Agents**, then **Runners**. Under **Company runners**, select **One-seat trial**.
3. In **Trial seat**, choose one eligible seat. Match the project, seat name, role and ID with the operator. For a custom role, use the name shown on **Seats**. Stop if the seat is missing or any detail differs.
4. Start pairing on the trusted company machine. Enter its code in **Company runner code** within 15 minutes, then choose **Connect**.
   - If Collab rejects the seat, the form keeps **One-seat trial** and the code. Check the refreshed list, match the details and select the seat again. A bad code alone does not clear the seat.
   - After a lost reply, **Connection unconfirmed** or **Trial unconfirmed**, [check the company runner list](#company-runners) before trying again.
   - If you see **Seat details changed**, stop and verify the updated project, seat name and role with the operator before using the runner.
   - If Collab says the company runner did not confirm your selected seat, remove the connection as in step 7 before using the machine.
5. Check **Access** beside the selected seat. **1 run available** means the seat is eligible and the trial is unused. If you see **Seat unavailable**, stop and [check the connection](#company-runners). This can happen when the seat is ineligible or the reply is incomplete or inconsistent. The trial never switches to another seat.
6. **Trial used** shows when the first run started, even if you see it as soon as you connect. That run can finish. The runner keeps receiving the seat only while the run is running or waiting with a valid lease. If no run was saved, Collab keeps its allowance. A run that stops early, loses its lease or has its issue deleted still counts. Changing accounts does not restore the allowance.
7. When the test ends or you need to stop it early, choose **Remove**, then **Remove runner**. This disconnects the machine and revokes the tokens it fetched. Other runners stay connected.

If the selected seat is retired, stop the trial. A replacement seat cannot use the old machine's allowance, even if it has the same name or ID. If you used Stech, check both products before arranging another test.

### First Stech pool test

Collab can run a trial on its own. When using Stech, the two products enforce separate limits. Wait for release approval in both products. Keep everyone signed out of the pool during setup.

1. The Stech owner checks that the pool space has never run work. Turn off automatic joining, allow members to opt out and limit concurrent runs to one. Choose a project seat without paid fallback. Skip **Whole workspace** because Stech requires a project key.
2. The member checks **Put my account in the pool** on **My space**. The owner confirms the account is company-paid. Consent and sign-in are separate steps.
3. Under **One-start trial**, the owner selects the project seat, account and program, confirms the selection and chooses **Arm trial**. Choose **Refresh trial status** and verify the selection and **Waiting for the member to sign in on My space**. Stop on a mismatch or an unclear reply.
4. Match the ID in Collab to the ID that Stech shows **before the parentheses**. The value in parentheses is Stech’s own ID. Pair the same seat in Collab using the steps above. Once both selections match, the member signs in to the selected program on **My space**. Only the account holder signs in.
5. Stech counts a start even if the attempt fails. If only one product recorded a start, stop. Ask both owners to compare the run records. Never start another task or pair again to make the counts agree. **Stop trial** prevents future starts and keeps the selection. It cannot reopen the pool.

### All eligible seats

Under **Company runners**, select **All eligible seats** only if you want workspace-wide access for this machine. You don't need to pick a seat. Start pairing on the trusted company machine, enter the code it shows in **Company runner code** and choose **Connect**.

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

- **Agents**, **Seats** lists each runner holding a token for the seat. **held** means it has one unexpired, unrevoked token, **renewing** means it has yet to use its replacement, and **expired** means its last token ran out.
- The seat owner and anyone with **Manage agent seats and tokens** can see [room](/docs/agents/runner-contract#report-room) for eligible runners. A trial's percentage disappears at its first start, even if the token still shows **held**. Removing the runner never restores that reading.
- A holder can also appear without a reading if its token expired, the seat account is inactive, the owner no longer qualifies or the project is archived.
- **No runner yet** means no runner holds a token for the seat. A personal runner's recent reading can still appear during renewal. **Token expired** means every listed runner's token for that seat has expired.
- The project's **Settings**, **Agents** lists each of these seats with the runner that fetched its token, when, when the token runs out, and when the seat last asked for work. **Renewal not picked up** means a new token was handed over and the runner has not used it yet; the old one still works.
- A request to a seat with no usable token still succeeds, with the warning `seat_idle` and a comment that says so.

## Renewal and the end of a token

A fetched token lasts 30 days. Automatic renewal applies only to seats the runner still receives.

- In the last week, the runner asks for a replacement at each check-in. A one-seat trial keeps its current token if a replacement would expire sooner. The runner tries again automatically.
- **Renewal not picked up** means the runner has yet to use a replacement. The current token keeps its original expiry unless it is revoked or replaced.
- If the token expires while the runner is away, the runner asks for a new one when it returns. Another eligible runner with a usable token can still take work.
- A seat run by hand is not renewed by this. Its token keeps the expiry it was made with.

If a token may have leaked, choose **Renew tokens** under **Agents**, **Runners** and confirm. This immediately revokes all tokens that runner fetched. Other runners can keep working. At its next check-in, about a minute later, the runner gets replacements only for seats it still receives. Renewal never changes a trial's seat or resets its allowance.

After a trial starts its run, Collab sends a replacement token only while that run is running or waiting with a valid lease. Once the run ends or the lease expires, **Renew tokens** still revokes the old tokens, but the runner gets no seat or replacement token.

The trial runner can still [report the program it used](/docs/agents/runner-contract#report-the-program-a-run-used) for its own run while the selected seat is eligible and the issue is outside Trash in an active project in this workspace. A project seat requires the issue to stay in that project. A **Whole workspace** seat can report across active projects in this workspace.

A fetched token is also revoked at once when:

- the seat is retired, or its project is archived (an archived project's seats are not fetched at all);
- the runner is removed or replaced;
- the runner says goodbye, which is what a runner does as its last act when its machine is deleted on purpose.

## Good to know

- A person has one personal runner per workspace. Connecting another personal runner removes the previous one and revokes the tokens it fetched. This is how a rebuilt machine replaces a lost one.
- Removing a runner stops its credential and revokes every token it fetched, at once.
- A runner whose person is no longer in the workspace gets nothing.
- Nobody can make a token by hand for a seat that a runner runs.
- A runner is connected, renewed and removed from Collab's own page only. A request from another site is refused.

## Stop a seat that a runner runs

| To stop | Do this | To start it again |
| --- | --- | --- |
| One seat | Under **Agent tokens**, revoke every token of the seat. Its agent is switched off, and the runner gets no new token. | Someone who manages the workspace creates the seat again: same name, project and role, with **Run by the owner's runner**. |
| One seat, for good | Retire the seat. | Create a new seat. |
| Every seat of a project | Archive the project. | Restore the project. Each runner fetches only the seats it can still use. |
| One runner on all its seats | Remove the runner under **Agents**, **Runners**. | Connect a runner again. For a trial, [get separate approval first](#one-seat-trial). |

- A runner never switches an agent back on. When someone switched a seat's agent off or removed it from the workspace, the runner gets no token for it until a person creates the seat again.
- Retiring a seat revokes the tokens its runner fetched for it. A token made by hand stays until you revoke it: it can read but change nothing.

## Next

[Bring your own runner](/docs/agents/bring-your-own-runner) gives a project its six seats from here (a developer, reviewer, release, security and lead seat, and the workspace's planner, one seat shared by the workspace), with a prompt you paste into your coding agent.

For the runner API, see [A runner fetches its seats](/docs/agents/runner-contract#a-runner-fetches-its-seats).
