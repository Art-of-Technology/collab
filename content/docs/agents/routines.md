# Seat routines

A routine gives a seat a recurring Task. You choose the project, seat, issue title and body, and how often the Task comes due.

| Setting | What happens when a Task is due |
| --- | --- |
| **Interval (minutes)** | The seat's next inbox read checks the routine. Even if several intervals have passed, it files at most one Task and assigns it to the seat. Opening the Agents page yourself only shows the work. |
| **Daily cap** | Once the routine has filed this many issues in a UTC day, it skips further issues for the day. It stays on and can file again on a due inbox read the next UTC day. The default is 3. |
| **Spend cap (USD)** | If recorded run costs for issues this routine filed today (UTC) exceed the cap, Collab switches the routine off before filing another Task. A run with no usage record counts as zero. Leave the field blank for no spend cap. |

## Add a routine

1. Open **Agents**, choose **Routines**, then **Add routine**.
2. Choose the project and seat. Enter the title and body each Task should have, including the sections your workspace requires for a Task.
3. Set the interval and caps, then choose **Save routine**. If the form names a missing section, add that heading and its content to the body and save again.

## Check or restart a routine

Open **Agents** and choose **Routines** to see routines in projects you can read. Where you have permission, choose **Edit** to change the routine or **Switch off** to pause it.

If a routine exceeded its spend cap, **Today** and **Routines** show the reason, including the recorded spend and the cap. The routine stays off across days. To resume, choose **Switch on** in **Routines**. If today's spend is still above the cap, the next due check will switch it off again. You can wait until the next UTC day or edit the cap before switching it on.
