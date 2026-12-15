import { ChecklistContract, type ChecklistState } from "../src/checklist-contract.ts";
import { ReceiptLedger } from "../src/receipt-ledger.ts";
import { SettleGate } from "../src/settle-gate.ts";
import {
	FakeContext,
	FakePi,
	FakeSession,
	ackPair,
	assert,
	assertEq,
	assertIncludes,
	boundary,
	preEntry,
	settleEntry,
	stateEvent,
	test,
	userEntry,
} from "./harness.ts";

function state(overrides: Partial<ChecklistState> = {}): ChecklistState {
	return {
		checklistId: "list-1",
		revision: 1,
		title: "Work",
		phase: "open",
		tasks: [{ taskId: "t1", title: "one", status: "pending", note: null }],
		holdReason: null,
		...overrides,
	};
}

function setup(): { session: FakeSession; gate: SettleGate; ctx: FakeContext; ledger: ReceiptLedger } {
	const session = new FakeSession();
	const pi = new FakePi(session);
	const ledger = new ReceiptLedger(pi as never);
	return {
		session,
		ledger,
		gate: new SettleGate(ledger, new ChecklistContract()),
		ctx: new FakeContext(session),
	};
}

function open(session: FakeSession, overrides: Partial<ChecklistState> = {}): void {
	session.add(userEntry("u1"), preEntry("pre-1"), stateEvent("e1", "create", null, state(overrides)));
}

function completed(session: FakeSession): void {
	const done = state({
		tasks: [{ taskId: "t1", title: "one", status: "done", note: "ok" }],
	});
	open(session);
	session.add(stateEvent("e2", "update", state(), { ...done, revision: 2 }));
	ackPair(session.entries, "list-1", 2, 1);
	session.add(stateEvent("e3", "complete", { ...done, revision: 2 }, { ...done, revision: 3, phase: "completed" }));
}

test("a boundary that cannot report is left alone", () => {
	const rows: Array<[string, () => unknown]> = [
		[
			"an aborted boundary",
			() => {
				const { gate, ctx } = setup();
				return gate.decide(boundary("aborted") as never, ctx as never);
			},
		],
		[
			"an error boundary",
			() => {
				const { gate, ctx } = setup();
				return gate.decide(boundary("error") as never, ctx as never);
			},
		],
		[
			"no list",
			() => {
				const { gate, ctx } = setup();
				return gate.decide(boundary() as never, ctx as never);
			},
		],
		[
			"a held list",
			() => {
				const { session, gate, ctx } = setup();
				open(session);
				session.add(stateEvent("e2", "hold", state(), state({ revision: 2, phase: "held", holdReason: "user" }), { reason: "user" }));
				return gate.decide(boundary() as never, ctx as never);
			},
		],
		[
			"another extension's continuation",
			() => {
				const { session, gate, ctx } = setup();
				open(session);
				return gate.decide(boundary("completed", { continue: true }) as never, ctx as never);
			},
		],
		[
			"a completed list under another extension's continuation",
			() => {
				const { session, gate, ctx } = setup();
				completed(session);
				return gate.decide(boundary("completed", { continue: true }) as never, ctx as never);
			},
		],
	];
	for (const [label, run] of rows) assertEq(run(), undefined, label);
});

test("an unfinished list settles with a visible notice and no continuation", () => {
	const { session, gate, ctx } = setup();
	open(session);
	const result = gate.decide(boundary() as never, ctx as never) as {
		continue?: boolean;
		entries: Array<{ type?: string; customType?: string; display?: boolean; content?: string }>;
	};
	assertEq(result.continue, undefined);
	assertEq(result.entries.length, 2, "a settle audit entry and one notice");
	assertEq(result.entries[0].customType, "pi-checklist-settle", "the audit entry is recorded first");
	assertEq(result.entries[1].customType, "pi-checklist-notice", "the notice follows it");
	assertEq(result.entries[1].type, "custom_message", "the notice is a custom message");
	assertEq(result.entries[1].display, true, "the notice is visible");
	assertIncludes(String(result.entries[1].content), "still open", "the notice names the open list");
	assertIncludes(String(result.entries[1].content), "#t1 one", "the notice names the task");
});

test("finished tasks without an acknowledgement report the missing acknowledgement", () => {
	const { session, gate, ctx } = setup();
	open(session);
	session.add(stateEvent("e2", "update", state(), state({ revision: 2, tasks: [{ taskId: "t1", title: "one", status: "done", note: "ok" }] })));
	const result = gate.decide(boundary() as never, ctx as never) as { continue?: boolean; entries: Array<{ content?: string }> };
	assertEq(result.continue, undefined);
	assert(String(result.entries[1].content).includes("missing acknowledgement"));
});

test("a finished and acknowledged list completes without continuing", () => {
	const { session, gate, ctx } = setup();
	open(session);
	session.add(stateEvent("e2", "update", state(), state({ revision: 2, tasks: [{ taskId: "t1", title: "one", status: "done", note: "ok" }] })));
	ackPair(session.entries, "list-1", 2, 1);
	const result = gate.decide(boundary() as never, ctx as never) as {
		continue?: boolean;
		entries: Array<{
			type: string;
			customType?: string;
			data?: { operation: string; state: ChecklistState };
			display?: boolean;
			content?: string;
			details?: { reason?: string };
		}>;
	};
	assertEq(result.continue, undefined);
	assertEq(result.entries.length, 2, "the completion and its closing summary");
	assertEq(result.entries[0].customType, "pi-checklist-state");
	assertEq(result.entries[0].data?.operation, "complete");
	assertEq(result.entries[0].data?.state.phase, "completed");
	assertEq(result.entries[0].data?.state.revision, 3);
	const summary = result.entries[1];
	assertEq(summary.details?.reason, "summary");
	assertEq(summary.display, true);
	assertIncludes(String(summary.content), "reviewed");
});

test("a completed list reports its closing summary at every settle", () => {
	const { session, gate, ctx } = setup();
	completed(session);
	for (const attempt of [1, 2]) {
		const result = gate.decide(boundary() as never, ctx as never) as {
			entries: Array<{ customType?: string; display?: boolean; content?: string; details?: { reason?: string } }>;
		};
		assertEq(result.entries.length, 1, `settle ${attempt} reports the summary alone`);
		assertEq(result.entries[0].customType, "pi-checklist-notice");
		assertEq(result.entries[0].display, true);
		assertEq(result.entries[0].details?.reason, "summary");
		assertIncludes(String(result.entries[0].content), "Checklist completed: Work");
		assertIncludes(String(result.entries[0].content), "reviewed");
		assertIncludes(String(result.entries[0].content), "[done] one");
	}
});

test("a repeated settle reports the notice again without a second audit entry", () => {
	const { session, gate, ctx } = setup();
	open(session);
	const first = gate.decide(boundary() as never, ctx as never) as { entries: Array<{ details?: { reason: string } }> };
	const notice = first.entries[1] as {
		type: string;
		customType: string;
		content: string;
		display: boolean;
		details: Record<string, unknown>;
	};
	assertEq(notice.details.anchorId, "u1");
	session.add({
		type: "custom_message",
		id: "notice-1",
		customType: notice.customType,
		content: notice.content,
		display: notice.display,
		details: notice.details,
	});
	const second = gate.decide(boundary() as never, ctx as never) as {
		entries: Array<{ customType?: string; display?: boolean }>;
	};
	assertEq(second.entries.length, 1, "only the notice repeats");
	assertEq(second.entries[0].customType, "pi-checklist-notice");
	assertEq(second.entries[0].display, true);
});

test("a repeated fault settle repeats its visible notice alone", () => {
	const { session, gate, ctx } = setup();
	session.add(userEntry("u1"));
	session.add({ type: "custom", id: "bad", customType: "pi-checklist-state", data: { schema: 99 } });
	const first = gate.decide(boundary() as never, ctx as never) as { entries: Array<{ content: string; customType: string; display: boolean; details: unknown }> };
	session.add({ type: "custom_message", id: "fault-notice", customType: first.entries[0].customType, content: first.entries[0].content, display: first.entries[0].display, details: first.entries[0].details });
	const second = gate.decide(boundary() as never, ctx as never) as { entries: Array<{ customType?: string }> };
	assertEq(second.entries.length, 1);
});

test("a state fault is unresolved and visible", () => {
	const { session, gate, ctx } = setup();
	session.add({ type: "custom", id: "bad", customType: "pi-checklist-state", data: { schema: 99 } });
	const result = gate.decide(boundary() as never, ctx as never) as {
		continue?: boolean;
		entries: Array<{ display?: boolean; content?: string }>;
	};
	assertEq(result.continue, undefined);
	assertEq(result.entries[0].display, true);
	assertIncludes(String(result.entries[0].content), "unresolved");
});

test("earlier boundary drafts are preserved", () => {
	const { session, gate, ctx } = setup();
	open(session);
	const draft = { type: "custom", customType: "other", data: { keep: true } };
	const result = gate.decide(boundary("completed", { entries: [draft] }) as never, ctx as never) as {
		entries: Array<{ customType?: string }>;
	};
	assertEq(result.entries[0].customType, "other");
	assertEq(result.entries.length, 3);
});

test("recorded continuations from an older ledger are read, not replayed", () => {
	const { session, gate, ctx } = setup();
	open(session);
	for (let index = 1; index <= 3; index += 1) {
		session.add(settleEntry(`s${index}`, "u1", "list-1", 1, "continue"));
	}
	const result = gate.decide(boundary() as never, ctx as never) as { continue?: boolean; entries: unknown[] };
	assertEq(result.continue, undefined);
	assertEq(result.entries.length, 2);
});

test("a second user anchor receives its own unresolved notice", () => {
	const { session, gate, ctx } = setup();
	open(session);
	const first = gate.decide(boundary() as never, ctx as never) as { entries: unknown[] };
	const notice = first.entries[1] as { content: string; customType: string; display: boolean; details: unknown };
	session.add({
		type: "custom_message",
		id: "notice-1",
		customType: notice.customType,
		content: notice.content,
		display: notice.display,
		details: notice.details,
	});
	session.add(userEntry("u2"));
	session.add(stateEvent("e2", "update", state(), state({ revision: 2, tasks: [{ taskId: "t1", title: "one", status: "in_progress", note: null }] })));
	const second = gate.decide(boundary() as never, ctx as never) as { entries: Array<{ display?: boolean; content?: string }> } | undefined;
	assert(second !== undefined, "a new anchor should report again");
	assertEq(second.entries[1].display, true);
	assert(String(second.entries[1].content).includes("still open"));
});

test("a null-state fault carries the anchor it reports under", () => {
	const { session, gate, ctx } = setup();
	session.add(userEntry("u1"));
	session.add({ type: "custom", id: "bad", customType: "pi-checklist-state", data: { schema: 99 } });
	const first = gate.decide(boundary() as never, ctx as never) as { entries: Array<{ display?: boolean; details?: { anchorId?: string } }> };
	assertEq(first.entries[0].display, true);
	assertEq(first.entries[0].details?.anchorId, "u1");
});

