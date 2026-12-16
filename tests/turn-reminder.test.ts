import { ChecklistContract } from "../src/checklist-contract.ts";
import { ReceiptLedger } from "../src/receipt-ledger.ts";
import { TurnReminder } from "../src/turn-reminder.ts";
import {
	FakeContext,
	FakePi,
	FakeSession,
	ackPair,
	assert,
	assertEq,
	assertIncludes,
	makeState,
	preEntry,
	stateEvent,
	test,
	turnEnd,
	userEntry,
} from "./harness.ts";

function setup(session: FakeSession): { gate: TurnReminder; ctx: FakeContext; ledger: ReceiptLedger } {
	const pi = new FakePi(session);
	const ledger = new ReceiptLedger(pi as never);
	const gate = new TurnReminder(ledger, new ChecklistContract());
	gate.register(pi as never);
	return { gate, ledger, ctx: new FakeContext(session) };
}

function decide(session: FakeSession, event = turnEnd()): unknown {
	const { gate, ctx } = setup(session);
	return gate.decide(event as never, ctx as never);
}

function start(session: FakeSession, state = makeState()): void {
	session.add(userEntry("u1"), preEntry("pre-1"), stateEvent("e1", "create", null, state));
}

function progress(session: FakeSession, revision: number): void {
	session.add(
		stateEvent(
			`e${revision}`,
			"update",
			makeState({ revision: revision - 1 }),
			makeState({
				revision,
				tasks: [
					{ taskId: "task-1", title: "first", status: "in_progress", note: null, sourceAnchorId: null },
					{ taskId: "task-2", title: "second", status: "pending", note: null, sourceAnchorId: null },
				],
			}),
		),
	);
}

function notice(result: unknown): { display?: boolean; content?: string; details?: { reason?: string } } {
	const entries = (result as { entries: unknown[] }).entries;
	return entries[entries.length - 1] as { display?: boolean; content?: string; details?: { reason?: string } };
}

test("a boundary that cannot report is left alone", () => {
	assertEq(decide(new FakeSession(), turnEnd("aborted")), undefined);
	assertEq(decide(new FakeSession(), turnEnd("error")), undefined);
	assertEq(decide(new FakeSession(), turnEnd("completed", { toolResults: [] })), undefined);
});

test("a faulted branch gets no reminder", () => {
	const session = new FakeSession();
	session.add({ type: "custom", id: "bad", customType: "pi-checklist-state", data: { schema: 99 } });
	assertEq(decide(session), undefined);
});

test("the reminder names the task in progress and its bounds", () => {
	const session = new FakeSession();
	start(session);
	progress(session, 2);
	const result = decide(session);
	const hidden = notice(result);
	assertEq(hidden.display, false, "the reminder is hidden from the user");
	assertEq(hidden.details?.reason, "reminder");
	const text = String(hidden.content);
	assertIncludes(text, "in progress - #task-1 first");
	assertIncludes(text, "within the bounds");
	assertIncludes(text, "move on to the next task");
	assertIncludes(text, "intermediate step");
	assertIncludes(text, "never do unlisted work");
});

test("the reminder names the call that unblocks work", () => {
	const noList = new FakeSession();
	assertIncludes(String(notice(decide(noList)).content), "pre_checklist (acknowledge: true)");
	assertIncludes(String(notice(decide(noList)).content), "read-only tools stay available");

	const pending = new FakeSession();
	start(pending);
	const pendingText = String(notice(decide(pending)).content);
	assertIncludes(pendingText, "status in_progress");
	assertIncludes(pendingText, "task-1");

	const held = new FakeSession();
	start(held);
	held.add(
		stateEvent("e2", "hold", makeState(), makeState({ revision: 2, phase: "held", holdReason: "user" }), {
			reason: "user",
		}),
	);
	assertIncludes(String(notice(decide(held)).content), "/checklist-release");
});

test("earlier boundary drafts are preserved and come first", () => {
	const session = new FakeSession();
	start(session);
	progress(session, 2);
	const draft = { type: "custom", customType: "other", data: { keep: true } };
	const result = decide(session, turnEnd("completed", { entries: [draft] })) as { entries: Array<{ customType?: string }> };
	assertEq(result.entries[0].customType, "other");
	assertEq(result.entries.length, 2);
});

test("the reminder does not invalidate a current acknowledgement", () => {
	const session = new FakeSession();
	start(session, makeState({ tasks: [{ taskId: "task-1", title: "first", status: "pending", note: null, sourceAnchorId: null }] }));
	ackPair(session.entries, "list-1", 1, 1);
	const { gate, ledger, ctx } = setup(session);
	assert(ledger.fromContext(ctx as never).ackValid, "the acknowledgement starts valid");
	const result = gate.decide(turnEnd() as never, ctx as never) as { entries: unknown[] };
	const hidden = notice(result);
	session.add({
		type: "custom_message",
		id: "reminder-1",
		customType: "pi-checklist-notice",
		content: hidden.content,
		display: hidden.display,
		details: hidden.details,
	});
	assert(ledger.fromContext(ctx as never).ackValid, "the hidden reminder is not later work");
});

test("the reminder warns when the last unfinished task is in progress", () => {
	const session = new FakeSession();
	const pending = {
		taskId: "task-1",
		title: "first",
		status: "pending" as const,
		note: null,
		sourceAnchorId: null,
	};
	start(session, makeState({ tasks: [pending] }));
	session.add(
		stateEvent("e2", "update", makeState({ tasks: [pending] }), makeState({
			revision: 2,
			tasks: [{ ...pending, status: "in_progress" as const }],
		})),
	);
	const text = String(notice(decide(session)).content);
	assertIncludes(text, "in progress - #task-1 first");
	assertIncludes(text, "This is the last unfinished task");
	assertIncludes(text, "cannot perform more tasks on it");
	assertIncludes(text, "never do unlisted work");
	assert(!text.includes("move on to the next task"), "the last task is not followed by another");
});
