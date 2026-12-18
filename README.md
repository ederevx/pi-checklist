# pi-checklist

Branch-persistent task checklists for the [pi](https://pi.dev) coding agent. A
user request that needs a tool is kept on one list whose size the checklist
tool enforces; the agent
acknowledges the refreshed list at every task or turn end, and a list left
open at the end of a turn is reported as unresolved and stays open for a later
turn. Settlement is never forced: the agent decides when to continue. The user
holds, releases, or dismisses a list; the model may dismiss or replace one when
a later user prompt, system message, or extension message changes priorities.
Ordinary additions
must cite the latest user prompt, system message, or extension message, so the list cannot grow
arbitrarily; the model may append a
task within the initiating prompt's scope or directly related to it with
`amend`.

Every tool that can modify its environment is blocked until an open list has a
task in progress; read-only tools stay available; a hidden reminder after each
tool turn names that task, and a completed list's closing summary is shown at
every settle.

The state lives in the session branch, so compaction, reload, resume, and
`/tree` navigation preserve the remaining tasks.

## Install

```bash
pi install git:github.com/ederevx/pi-checklist
```

Unpinned, it follows the default branch on `pi update --extensions`; append
`@<tag>` to pin a release tag, and install another tag to move the pin.

The package has no runtime dependencies; it uses the host-provided
`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox`.

## Basic workflow

1. `pre_checklist` once at the start of each new checklist. It returns the
   contract and records the session acknowledgement.
2. `checklist` with action `create` — the `anchorId` of the latest user prompt,
   system message, or extension message, a title, and one to as many task titles as the tool
   accepts. That
   message must follow the
   latest checklist revision, and every task must be necessary to complete it:
   batch the whole initial set in this one call. Later, `amend` appends one
   pending task within that request's scope or directly related to fulfilling
   it, citing an unfinished task and a reason, without another user prompt.
3. Set a task `in_progress` with `update`, in a call of its own, before any
   tool that can modify: such tools are blocked until an open list has one.
   Mark it `done` with a completion note naming the evidence, then move to the
   next task.
4. After reviewing the results, call `checklist` with action `ack` as the only
   tool call in its assistant message. Work performed after an acknowledgement
   invalidates it.
5. When every task is done or dismissed and the acknowledgement is current,
   the run completes the list and settles. The final acknowledgement's summary
   becomes the closing summary.

When another tool requires a prerequisite call, make it before `pre_checklist`;
keep the last task `in_progress` through any closing review or verification,
and acknowledge after its result so the acknowledgement covers that work.

## Tools

| Tool | Purpose |
|---|---|
| `pre_checklist` | Acknowledge the contract for the session and return the catalogue; refuses nested calls. |
| `checklist create` | Start a list with 1–10 tasks, citing the latest user prompt, system message, or extension message as `anchorId`. Refused while another list is open or held; use `replace`. |
| `checklist add` | Append one task, citing a new user prompt, system message, or extension message that follows the latest revision. Ten task records are the hard maximum, including done and dismissed tasks; `remove` frees a place. |
| `checklist amend` | Append one pending task within the originating request's scope or directly related to fulfilling it. Supply `checklistId`, `revision`, an unfinished `taskId`, `title` and `reason`; the task inherits its source and no fresh prompt is required. |
| `checklist update` | Set a task's status and note. `done` requires a note. |
| `checklist remove` | Drop a completed task's record to make room for another; an unfinished task is refused, and a list keeps at least one task. |
| `checklist dismiss` | Dismiss one task (`taskId`) or the whole list, citing a reason and the `anchorId` of the user prompt, system message, or extension message that changed priorities. |
| `checklist replace` | Replace an open or held list with a new one atomically, citing the latest user prompt, system message, or extension message; consumes a fresh `pre_checklist` receipt. |
| `checklist ack` | Acknowledge the current revision after reviewing the latest results. Sole tool call in its message. |
| `checklist list` | Read the branch's current list. |

Mutations of an existing checklist carry `checklistId` and the expected
`revision`; a stale revision is refused and must be re-read with `list`. A field
an action does not carry is refused by name. Dismissed tasks cannot be
changed by the model, and no model action can force a list complete.

`create`, `add`, and `replace` require an `anchorId` naming the latest user
prompt, system message, or extension message on the branch, and that message must follow the most
recent checklist
transition — including the last event of a completed or dismissed list. Each
new task records that message as its immutable `sourceAnchorId`, which a later
snapshot cannot rewrite. Because every mutation consumes the opportunity, a
second addition under the same prompt is refused (`NEW_USER_PROMPT_REQUIRED`),
as is a stale or non-message anchor (`ANCHOR_STALE`, `ANCHOR_INVALID`) and a branch
with no user prompt, system message, or extension message at all (`USER_PROMPT_REQUIRED`).
An extension message is a `custom_message` another extension delivers into context,
such as a `pi.sendMessage()` delivery; pi-checklist's own notices are never anchors.

`amend` adds one task without a fresh prompt. It requires an unfinished related
`taskId` and a `reason`, derives the source from that task, and requires the
source message to remain the latest anchor on the branch and the related
task to be pending or in progress. It records `relatedTaskId` and the inherited
`anchorId` on the amendment event and appends a pending task with the same
`sourceAnchorId`. Provenance cannot judge whether arbitrary task text is
semantically related to the prompt; a task outside the request remains a
contract violation, and the model must ask the user when the relationship is
uncertain.

## User controls

| Command | Behavior |
|---|---|
| `/checklist` | Show the active list, revision, and acknowledgement state. |
| `/checklist-hold <reason>` | Hold the list; settlement enforcement stops and tools that can modify are blocked until released. |
| `/checklist-release` | Release a hold; a fresh acknowledgement is required. |
| `/checklist-dismiss <taskId\|all> <reason>` | Dismiss one task or the whole list. |

Reasons are required. Commands never start a model turn, and natural-language
requests are not parsed into authority.

## Model dismissals and replacements

A model dismissal or replacement must cite a user prompt, system message, or extension message on
the current
branch that follows the latest checklist revision, as `anchorId`, and a reason
that explains how that instruction changes priorities. A replacement obeys the
addition policy as well: its anchor must be the latest user prompt, system message, or extension message, and every
task it introduces is sourced from it. The event records the model actor and
cited message, and a visible notice reports the change. This
ordering rule prevents same-turn abandonment and is consumed by any later list
change; it does not verify the meaning of the user instruction.

A held list may be dismissed or replaced under the same rule, which is how a
later instruction supersedes a hold. Task dismissal leaves the hold in place;
a replacement starts unheld and keeps the displaced list's identity, revision,
and hold reason in its event. Holds and releases remain user-only.

## Work gate and reminders

Every tool call that can modify its environment is blocked unless the branch's
latest list is open and has at least one task `in_progress`. pi's read-only
built-ins (`read`, `grep`, `find`, `ls`) and any tool whose own registration
declares `annotations.readOnlyHint: true` stay reachable; `bash`, `edit`,
`write`, and every undeclared tool count as modifying. A built-in name another
extension overrides is judged by that override's own hint. The hint is the
declaring extension's claim and is trusted as such. A request that changes
anything starts with `pre_checklist`, `create`, and an `update` setting the
first task `in_progress` in a call of its own. Parallel calls in one assistant
message cannot rely on each other: a sibling executed before that `update` is
blocked and recovers on the next turn.

A held list blocks modifying tools until `/checklist-release`; so do a
completed or dismissed list and a branch with no list. The denial names the
exact call that unblocks the agent. A state fault does not block, because every
transition is already refused on a faulted branch. Plain-text replies are never
gated.

A tool another extension declares as its own prerequisite's escape stays
reachable: `annotations.piGateEscape = { version: 1, admits: [...] }`, read from
the live registrations. pi-consult declares `pre_consult` that way, so a
session owing both prerequisites can acknowledge each one. An extension whose
gate blocks `checklist` must declare its unblock tool the same way.

After every turn that ran a tool, a hidden notice names the task in progress
and repeats the rule: stay within that task's bounds, mark it done with
evidence and move on, and record a needed intermediate step on the task with
`update` and a note, or use `amend` for a distinct task within the originating
request's scope or directly related to fulfilling it. Deviation is not detected
semantically; the bounds text is the reminder's constant part. When nothing is
in progress, the notice names the call that unblocks work instead.

When only one unfinished task remains and it is `in_progress`, the successful
`update` result that made it so and every later hidden reminder carry the
closing warning: finish all work, verification, and any closing review
before marking it done, because once the checklist closes it accepts no more
tasks and modifying tools are blocked until a new user prompt, system message, or extension message.

## Acknowledgement and settlement

A valid acknowledgement matches the current list and revision, comes from an
assistant message containing only that `checklist ack` call, follows the latest
user message, and follows every non-checklist tool result and list change. A
delivered result from another tool or extension counts as later work; a
delivered extension message also becomes the latest anchor. Acknowledge after
it.

At `agent_before_settle`, an open list with unfinished tasks or a missing
acknowledgement appends a visible notice naming what is left. Settlement is
never forced: the run ends, and the list stays open for a later turn. Continue
in a turn whenever the remaining work is yours to do, and end the turn when the
rest needs a user decision. Aborts and errors pass through untouched, and a
hold or dismissal waives the report immediately.

A completed list appends a visible closing summary - its title, the final
acknowledgement's summary, and each task's status - at every completed settle
until a new list starts. A boundary another extension continues is not a
settle, so it adds none.

## Persistence

Canonical state transitions are custom session entries; the catalogue
acknowledgement and the model's acknowledgements are tool receipts. The view is
rebuilt from the active branch on every call, never from a compaction summary.
A transition written before the addition policy carries no policy version and
its tasks no source; they render `[source: legacy]`, stay editable and
completable, and keep that absent source through later snapshots, but they can
never authorize a new task. Policies are monotonic: 1 is historical, 2 adds
sourced tasks, 3 adds validated amendments, 4 adds system-message anchors, and 5 adds extension-message anchors; a
lower policy after a higher one is a state fault, and so is a current snapshot
whose task omits its source.
Compaction re-injects the current list into model context, and `/tree` restores
the selected branch's tasks and holds.

A malformed or unsupported canonical record is surfaced as a state fault rather
than silently treated as an empty list.

## Non-interactive modes

The tools and settlement hook work in every mode. Holding and releasing are
commands, so a non-interactive session leaves an unresolved list open until it
is resumed interactively; nothing infers a hold from inactivity. A held list
also blocks every tool that can modify until it is released. A
dismissal needs either the command or a later user prompt, system message, or extension message
that the model can cite.

## Development

```bash
npm test
```

The suite runs a static OOP/format lint, then the ledger, tool, gate,
acknowledgement, settlement, reminder, command, lifecycle, and integration
tests. The tested API baseline is pi 1.3.0.

## Settings

pi-checklist has no user-configurable settings. The checklist tool's schema
fixes the maximum number of tasks.

## License

MIT
