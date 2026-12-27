# Mine sessions for repeatable work and friction

Finds processes the user keeps running by hand, things they keep having to tell the agent, and failures that keep getting in their way. Proposes at most three.

This workflow only proposes. It does not create or edit skills, instructions, memories or automations. The user decides, and Capture in [SKILL.md](SKILL.md) does the building.

`ledger.mjs` owns the bookkeeping: what has been read, the counts, the windows and the thresholds. It keeps its state in `ledger.json` beside it. Your part is the judgment about which messages and failures are an instance of which pattern.

The script sits beside this file. The steps below write `ledger` for:

```
node ~/.copilot/skills/systematize/ledger.mjs                      (macOS, Linux)
node "$env:USERPROFILE\.copilot\skills\systematize\ledger.mjs"     (Windows PowerShell)
```

Run its commands one at a time. They read and rewrite the same file. If a command fails, or you are not allowed to run it, report the error text and stop.

## 1. Know what already exists

Read the descriptions of the skills in `~/.copilot/skills`, and for each repository the sessions worked in, its `.github/skills` and its own instruction files such as `.github/copilot-instructions.md`. Read the user instructions, which are `~/.copilot/copilot-instructions.md` and the files in `~/.copilot/instructions` (either may be missing), and any memories shown in your context. A pattern one of these already covers is solved, not a candidate.

## 2. Collect

```
ledger collect
```

Prints the date of the previous run, the patterns already tracked, then the user's unread messages grouped by session. A session that worked in a repository shows its folder in the header, which is where to look for that repository's skills. Each line is `date #turn text`, cut short. Very short messages such as "yes" or "do it" are left out, and so are scheduled runs and prompts a schedule sent. Sessions run for days, so one session usually holds several unrelated tasks.

A normal run is one small batch. A first run, or one after time away, covers the whole window in several batches.

## 3. Classify

Look for two things:

- **Procedure**: the user asks for a multi-step piece of work with a shape they would ask for again, such as tailoring a document to a new target and then exporting and checking it. The subject changes between instances; the steps don't.
- **Correction**: something the user has to tell the agent that it should already know. It can come after a mistake ("build from the worktree, not the main checkout") or up front as a standing instruction ("don't post anything without my permission"). The same instruction about how to do the work, given across different subjects, counts even when each subject is a one-off.

What counts as an instance:

- A separate piece of work. A follow-up on the same piece of work is not a new instance, on the same day or a later one.
- Once per session per day. The ledger counts a pattern that way, so record it once however often it came up that day.
- A correction the user gives while running a tracked procedure is part of that instance. It goes under the procedure's id, adds no session-day of its own, and is evidence for what that procedure's skill should say. Give it its own id only when the user gives the same instruction outside that procedure too.
- Record a first instance when it has a shape likely to recur. One record proposes nothing, and the ledger can only count what it has been given.
- If a later batch makes an earlier message recognisable as an instance, record it then. `apply` accepts any date in the window.

Reuse a tracked pattern's id whenever the message is the same process, however it is worded. The count depends on this: one process split across three ids never reaches the threshold. Create a new id only for a process that isn't tracked yet under any status, including `proposed`, `built` and `declined`.

A `built` pattern shows the date of its fix, and from then on it is tracked to see whether the fix held. After that date, record an instance only when the fix didn't do its job: the user gives the instruction again, or has to explain or correct a procedure its skill should have carried. The user asking for a built procedure again is the skill in use, not an instance. One such record is enough for `apply` to raise the pattern again.

Skip these:

- Questions, one-off investigations, and follow-ups inside a task ("why did that fail", "ok make the change").
- Work that an existing skill, instruction or memory covers, including instances from before it existed. Record a correction only when the user's messages show it was there and didn't do the job ("use the deploy skill for this").
- Messages the user didn't type: relays and reports from other sessions ("The user asked, verbatim:", "Forwarded user message:", "Session … finished processing"), form answers, canvas comments, and any scheduled prompt the script let through. The original request is the instance and these are duplicates of it.
- Requests to build or edit a skill, instruction or automation. That is systematizing already under way.

Don't stretch a message to fit a pattern. A wrong match inflates a count and leads to a skill nobody needed.

When a truncated line isn't enough to judge, print that session's messages for one day at more length, with the time of each. Add a turn number or a time of day to see only the few messages around it:

```
ledger session <id> <YYYY-MM-DD> [turn | HH:MM]
```

## 4. Record

Write the observations to a JSON file in your session's `files` folder (any scratch location works), then apply it:

```json
{
  "observations": [
    {
      "pattern": "tailor-and-export",
      "type": "procedure",
      "label": "Tailor a document to a new target, then export it and check the layout",
      "session": "1a2b3c4d",
      "date": "2026-12-10"
    }
  ]
}
```

```
ledger apply <file>
```

- `pattern`: kebab-case id. `type` and `label` are needed only for a new id.
- `label`: the process in general terms. The ledger outlives the sessions it came from, so leave out ids, URLs, people's names and pasted values. Give `label` on an existing id only to replace one that no longer fits.
- `session` and `date`: as printed by `collect`.

Run `apply` even when there are no observations (`ledger apply` with no file). It moves the read position forward and expires entries that have left the window.

If `collect` said more messages remain, repeat steps 2 to 4 until it doesn't.

## 5. Read the failures

```
ledger friction
```

Prints what went wrong since the last run, taken from the event log the app keeps for each session: tool calls that failed, runs that ended in an error, and runs the user stopped. Failures are grouped by tool and error text, the most widespread first. Each group has an id such as `F1` and lists the sessions and days it touched, and how many of those were scheduled runs. A failure seen on only one session-day is counted but not listed, unless it ended a run. The output ends with how each scheduled run since the last run summed itself up.

Most failures are not friction. An agent trying something, failing and trying again is normal work.

- **Record** a lasting obstacle: an unattended run that needed an approval nobody was there to give. A tool that fails the same way in session after session. The same wrong path or command across sessions, which means a skill, an instruction or an automation's prompt is out of date. An error that ends a run, such as a model that is no longer offered. A scheduled run whose own summary says it was blocked, or that it finished without doing its job (nothing delivered, a sign-in that has expired), even though no call failed; record that one with the `session` and `date` printed beside the summary.
- **Skip** what the agent recovered from by itself in the same session (a wrong path and then the right one, a patch that didn't match and then did), outages and timeouts that came and went, and several groups that are one cause seen through different tools (record the cause once, under the group that shows it best).
- **Stopped by the user** is not a failure in itself. Each stop is listed with its time. Read what they said next with `ledger session <id> <date> <HH:MM>`, and record the correction it shows, if there is one, the way step 3 describes.

Record a group by its id in place of `session` and `date`. The ledger adds every session-day in the group. When only some of a group's days belong to the pattern, list those by `session` and `date` instead:

```json
{ "pattern": "unattended-run-blocked", "type": "friction", "label": "Scheduled runs stop at an approval nobody is there to give", "group": "F1" }
```

Then run `ledger apply <file>`, or `ledger apply` with no file when no group is worth recording. Group ids are only valid until that `apply`.

## 6. Check the automations

Call the `list_workflows` tool. For each automation whose latest run failed, give its name, when it ran and the error, in one line of your reply. Leave out a failure older than the previous run that `collect` printed, because it was reported then. If the tool isn't available in this session, say so in one line and carry on.

## 7. Propose

The last `apply` lists two kinds of pattern:

- **Due**: a watched pattern that reached the threshold for its type, printed with the rule it met.
- **Came back after a fix**: a built pattern recorded again since its fix. The fix didn't hold.

If it prints `nothing due` and step 6 found no failed run, reply with one line saying so and stop.

Propose at most three. Take the ones that came back first, then the ones that would save the user the most, weighing how often each recurs against how much work an instance is. A five-step procedure outranks a one-line reminder with a higher count, and a pattern seen in several sessions outranks one seen twice inside a single session. A friction pattern that looks fixed already doesn't take one of the three: give it one line and ask the user to confirm. For each proposal, write:

- **What repeats**, in a sentence, with the dates. For friction, give the first and last date. It looks fixed already when the same kind of run or session has gone through cleanly since the last one; if the user confirms, marking it built makes the ledger watch for it coming back.
- **Recommended artifact**, chosen with the table in `SKILL.md`, and why that one. Extending something that exists is often the right answer. For friction this is the cause to fix, not something new to build.
- **What it would contain**, in two or three lines.
- **Why it might not be worth it**, when there is a real reason, such as the steps varying too much each time.

For a pattern that came back, read the fix first. Say what it was, why it didn't hold as far as the messages show, and what to change: a memory the agent didn't apply may need to become an always-on instruction, and a skill may need one sentence changed.

Mark each one you proposed so it isn't raised again on the next run:

```
ledger set <id> proposed
```

Close with one line naming any other due patterns. They stay due for the next run.

The user replies in the session to build or decline. Follow Capture in `SKILL.md` for either.
