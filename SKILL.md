---
name: systematize
description: Turn a repeated process, a repeated correction or a recurring failure into a skill, instruction, memory, automation or fix, and mine recent sessions for candidates. Use when the user agrees to systematize work or fix a skill they corrected, asks to stop repeating something by hand, or a run asks to mine sessions.
---

# Systematize

Turns work the user keeps repeating into something that runs without being explained again.

Every always-on instruction and every skill description is read in every session, so each one has to save more than it costs. Prefer changing an artifact that exists to adding a new one, and prefer no artifact to a weak one.

Three workflows:

- **Capture** (below): turn one known pattern into an artifact, with the user's approval.
- **Fix a skill** (below): change a skill after the user corrected how it did something.
- **Mine**: find patterns across recent sessions and propose them. Follow [mine.md](mine.md).

## Capture

1. **State the pattern in one sentence**: what triggers it and what done looks like. If that sentence won't come out, the pattern isn't ready to systematize; say so instead of building something vague.
2. **Check what exists**: `~/.copilot/skills`, the repo's `.github/skills`, the user instructions (`~/.copilot/copilot-instructions.md` and the files in `~/.copilot/instructions`), and the memories shown in your context. If something already covers most of it, propose editing that.
3. **Pick the smallest artifact that works.**

   | Pattern | Artifact |
   |---|---|
   | A preference or correction that holds everywhere | Memory (`store_memory`). A memory lapses after 90 days unless it gets reinforced, and the agent applies it at its own judgment. Use a line in the user instructions when it has to hold in every session. |
   | A procedure the user asks for by name | User skill at `~/.copilot/skills/<name>/SKILL.md` |
   | A procedure tied to one repo that the team would use | Repo skill under `.github/skills`. This is a code change: do it in a coding session for that repo and open a PR. |
   | Work that should start on a schedule or an event | Automation, through the `automation-creator` skill |
   | The same commands every time | A script in the skill folder that the skill runs |
   | Something that keeps failing | Fix the cause: a setting, an automation's prompt, or the stale line in a skill or instruction. Nothing new to build. |

4. **Show the user the proposal before writing anything**: the artifact type, where it goes, its name, and the description or instruction text. Wait for a yes.
5. **Write it**, then re-read it as an agent with no memory of this session and fix what that reader would get wrong.
6. **Record the outcome** when the pattern came from the ledger:

   ```
   node ~/.copilot/skills/systematize/ledger.mjs set <id> built                      (macOS, Linux)
   node "$env:USERPROFILE\.copilot\skills\systematize\ledger.mjs" set <id> built     (Windows PowerShell)
   ```

   Use `declined` instead of `built` when the user says no; a declined pattern is never raised again. A built one stays tracked: the miner raises it again if the user has to repeat themselves after the fix.

## Fixing a skill

When the user corrected how a skill did something:

1. Find the sentence in the skill that led to the mistake, or the gap where one was missing.
2. Change that sentence, or add one where the gap is. Don't append rules at the end or rewrite the file: a rewrite loses detail that earlier fixes put there.
3. State the fix as a rule with its reason, not as the one incident. Scope it to the situation the user corrected, so it doesn't undo what the skill says for other cases.
4. Show the user the before and after, and wait for a yes.
5. Edit a user skill in place. A repo skill is a code change: do it in a coding session and open a pull request.
6. If the correction was a ledger pattern coming back, meaning the user had to repeat what that pattern's label describes (`ledger.mjs show` lists the labels), record the outcome again as in step 6 of Capture. That moves the fix date, so the miner judges the new fix and not the old one. Otherwise leave the ledger alone.

## Writing a skill that holds up

- **Description**: what the skill does and the specific situation that should trigger it, in one or two sentences. A broad trigger ("use when working with config") fires on unrelated work. A narrow one ("use when adding a feature flag to the rollout config") doesn't.
- **Body**: what an agent could not work out alone: exact paths and commands, the order that matters, known failure modes, and what done looks like. Leave out what a capable agent does anyway. Give the reason behind any rule that isn't obvious, so it can be applied to cases the skill didn't foresee.
- **Details that change** (target frameworks, file layouts, config a repo owns): point at the source of truth instead of copying it. Copies go stale without anyone noticing, like a deploy script that keeps publishing an old framework version long after the project has moved on.
- **Length**: keep `SKILL.md` short. Put reference material or a second workflow in a sibling file and link to it.
