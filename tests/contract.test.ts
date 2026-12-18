import { ChecklistContract, CONTRACT_VERSION, MAX_TASKS, SOURCE_MESSAGE, type TaskStatus } from "../src/checklist-contract.ts";
import { assert, assertEq, assertIncludes, assertNotIncludes, makeState, test } from "./harness.ts";

const contract = new ChecklistContract();

test("contract catalogue names the tools, limits, and user authority", () => {
	const text = contract.catalogue(null);
	assertIncludes(text, "pre_checklist");
	assertIncludes(text, `at most ${MAX_TASKS} task records`);
	assertIncludes(text, "action ack");
	assertIncludes(text, "/checklist-hold");
	assertIncludes(text, "dismiss or");
	assertIncludes(text, "anchorId");
	assertIncludes(text, "compaction");
	assertNotIncludes(text, "Current list");
	assertNotIncludes(text, "Only the user can hold or dismiss");
});

test("contract catalogue sources additions and scopes amendments", () => {
	const text = contract.catalogue(null);
	assertIncludes(text, "Create, add, and replace require anchorId");
	assertIncludes(text, "ordinary additions require another user prompt");
	assertIncludes(text, "Use amend to append one pending task within the scope of the originating");
	assertIncludes(text, "needs no fresh prompt");
	assertIncludes(text, "Ask the user");
	assertIncludes(text, "relationship to the originating request is uncertain");
	assertIncludes(text, "never add self-appointed scope");
	assertIncludes(text, "Removal does not");
	assertIncludes(text, "stay available");
	assertIncludes(text, "bash always counts as modifying");
});

test("contract guidelines carry the anchor rule for model dismissals", () => {
	const text = contract.guidelines().join("\n");
	assertIncludes(text, "dismiss or replace");
	assertIncludes(text, "anchorId");
	assertIncludes(text, "Ask the user when the relationship to the originating request is uncertain.");
});

test("describe labels a dismissed list's reason", () => {
	const text = contract.describe(makeState({ phase: "dismissed", holdReason: "superseded" }), false);
	assertIncludes(text, "Dismissed: superseded");
	assertNotIncludes(text, "Hold: superseded");
});

test("contract catalogue includes an open list", () => {
	const text = contract.catalogue(makeState());
	assertIncludes(text, "Current list");
	assertIncludes(text, "task-1");
});

test("contract guidelines are model-facing and bounded", () => {
	const guidelines = contract.guidelines();
	assert(guidelines.length >= 3, "expected several guidelines");
	for (const line of guidelines) assert(line.length > 20, "guideline is too short");
});

test("describe renders statuses, notes, holds, and acknowledgement freshness", () => {
	const state = makeState({
		phase: "held",
		holdReason: "waiting on user",
		tasks: [{ taskId: "t", title: "one", status: "done", note: "verified" }],
	});
	const text = contract.describe(state, true);
	assertIncludes(text, "[done] #t one [source: legacy] — verified");
	assertIncludes(text, "Hold: waiting on user");
	assertIncludes(text, "Acknowledgement: current.");
});

test("unresolved notice names the missing condition", () => {
	const state = makeState();
	assertIncludes(contract.unresolvedNotice(state, "missing_ack", false), "settled with this list still open");
	assertIncludes(contract.unresolvedNotice(state, "missing_ack", false), "missing acknowledgement");
	assertIncludes(contract.unresolvedNotice(state, "unfinished", true), "remaining tasks");
});

test("catalogue gates work on a task in progress", () => {
	const text = contract.catalogue(null);
	for (const line of [
		"blocked until an open list",
		"in its own call",
		"intermediate step",
		"closing summary",
		"keep the last task",
	]) assertIncludes(text, line);
});

test("workDenial names the unblocking call per state", () => {
	assertIncludes(contract.workDenial(null, false), "pre_checklist (acknowledge: true)");
	assertIncludes(contract.workDenial(null, false), "read-only tools stay available");
	assertIncludes(contract.workDenial(makeState(), false), "status in_progress");
	assertIncludes(contract.workDenial(makeState(), false), "task-1");
	assertIncludes(contract.workDenial(makeState(), false), "read-only tools stay available");
	assertIncludes(contract.workDenial(makeState(), false), "before any tool that can modify");
	assertIncludes(contract.workDenial(makeState({ phase: "held", holdReason: "user" }), false), "/checklist-release");
	assertIncludes(
		contract.workDenial(makeState({ phase: "held", holdReason: "user" }), false),
		"read-only tools stay available",
	);
	const finished = makeState({
		tasks: [{ taskId: "t", title: "one", status: "done", note: "ok", sourceAnchorId: null }],
	});
	assertIncludes(contract.workDenial(finished, false), "checklist ack");
	assertIncludes(contract.workDenial(finished, true), "end the turn");
});

test("the last-task warning replaces the ordinary move-on line", () => {
	const state = makeState({
		tasks: [{ taskId: "task-1", title: "first", status: "in_progress", note: null, sourceAnchorId: null }],
	});
	const text = contract.reminder(state, false);
	assertIncludes(text, "in progress - #task-1 first");
	assertIncludes(text, "This is the last unfinished task");
	assertIncludes(text, "cannot perform more tasks on it");
	assertIncludes(text, "within the bounds");
	assertIncludes(text, "intermediate step");
	assertIncludes(text, "never do unlisted work");
	assertNotIncludes(text, "move on to the next task");
});

test("a reminder with another unfinished task directs moving on", () => {
	const state = makeState({
		tasks: [
			{ taskId: "task-1", title: "first", status: "in_progress", note: null, sourceAnchorId: null },
			{ taskId: "task-2", title: "second", status: "pending", note: null, sourceAnchorId: null },
		],
	});
	const text = contract.reminder(state, false);
	assertIncludes(text, "move on to the next task");
	assertNotIncludes(text, "This is the last unfinished task");
});

test("lastTaskReminder fires only for the sole unfinished task in progress", () => {
	const task = (status: TaskStatus) => ({ taskId: "t", title: "one", status, note: null, sourceAnchorId: null });
	const cases: Array<[string, TaskStatus[], boolean]> = [
		["one in progress", ["in_progress"], true],
		["in progress plus done", ["in_progress", "done"], true],
		["dismissed, in progress, done", ["dismissed", "in_progress", "done"], true],
		["pending plus in progress", ["pending", "in_progress"], false],
		["two in progress", ["in_progress", "in_progress"], false],
		["done plus pending", ["done", "pending"], false],
		["all terminal", ["done", "dismissed"], false],
	];
	for (const [label, statuses, expected] of cases) {
		const state = makeState({ tasks: statuses.map((status, index) => ({ ...task(status), taskId: `t${index}` })) });
		assertEq(contract.lastTaskReminder(state) !== null, expected, label);
	}
	assertEq(contract.lastTaskReminder(makeState({ phase: "held", tasks: [task("in_progress")] })), null);
});

test("closingSummary is short and names the tasks", () => {
	const state = makeState({
		phase: "completed",
		tasks: [{ taskId: "t", title: "one", status: "done", note: "ok", sourceAnchorId: null }],
	});
	const text = contract.closingSummary(state, "reviewed");
	assertIncludes(text, "Checklist completed: Work");
	assertIncludes(text, "reviewed");
	assertIncludes(text, "[done] one");
	assertIncludes(contract.closingSummary(state, null), "No closing summary");
});

test("a title ending in a period renders with one", () => {
	const state = makeState({
		tasks: [{ taskId: "task-1", title: "Confirm the release.", status: "in_progress", note: null, sourceAnchorId: null }],
	});
	const text = contract.reminder(state, false);
	assertIncludes(text, "in progress - #task-1 Confirm the release. Keep");
	assertNotIncludes(text, "release..");
	const oneLine = contract.brief(state);
	assertIncludes(oneLine, "#task-1 Confirm the release");
	assertNotIncludes(oneLine, "release..");
	const done = makeState({
		phase: "completed",
		tasks: [{ taskId: "t", title: "one.", status: "done", note: "ok", sourceAnchorId: null }],
	});
	const summary = contract.closingSummary(done, "reviewed");
	assertIncludes(summary, "[done] one.");
	assertNotIncludes(summary, "one..");
});

test("model-facing text names no other extension", () => {
	const state = makeState({
		tasks: [{ taskId: "task-1", title: "first", status: "in_progress", note: null, sourceAnchorId: null }],
	});
	const texts = [
		contract.catalogue(null),
		contract.catalogue(makeState()),
		contract.guidelines().join(" "),
		String(contract.lastTaskReminder(state)),
		contract.reminder(state, false),
		contract.reminder(null, false),
		contract.workDenial(null, false),
		contract.workDenial(makeState(), false),
		contract.unresolvedNotice(makeState(), "unfinished", false),
	];
	for (const text of texts) {
		for (const term of ["consult", "pi-consult", "pre_consult", "pi-checklist"]) {
			assertNotIncludes(text, term);
		}
	}
	assertIncludes(contract.catalogue(null), "make it before pre_checklist");
	assertIncludes(String(contract.lastTaskReminder(state)), "in progress until all work, verification");
});

test("contract names extension messages and excludes the checklist's own notices", () => {
	const state = makeState({
		tasks: [{ taskId: "task-1", title: "first", status: "in_progress", note: null, sourceAnchorId: null }],
	});
	const catalogue = contract.catalogue(null);
	assertIncludes(catalogue, `Checklist contract v${CONTRACT_VERSION}.`);
	assertIncludes(catalogue, SOURCE_MESSAGE);
	assertIncludes(catalogue, "this checklist's own notices never count");
	assertIncludes(contract.guidelines().join(" "), SOURCE_MESSAGE);
	const texts = [
		contract.catalogue(null),
		contract.catalogue(makeState()),
		contract.guidelines().join(" "),
		String(contract.lastTaskReminder(state)),
		contract.reminder(state, false),
		contract.reminder(null, false),
		contract.workDenial(null, false),
		contract.workDenial(makeState(), false),
		contract.unresolvedNotice(makeState(), "unfinished", false),
	];
	for (const text of texts) {
		assertNotIncludes(text, "user prompt or system message");
		assertNotIncludes(text, "other delivered result");
	}
});
