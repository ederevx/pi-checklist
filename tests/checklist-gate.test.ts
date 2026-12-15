import { ChecklistContract } from "../src/checklist-contract.ts";
import { ChecklistGate } from "../src/checklist-gate.ts";
import { ReceiptLedger } from "../src/receipt-ledger.ts";
import {
	FakeContext,
	FakePi,
	FakeSession,
	assertEq,
	assertIncludes,
	makeState,
	preEntry,
	stateEvent,
	test,
	userEntry,
} from "./harness.ts";

type Tool = Record<string, unknown> & { name: string };

/** A pi built-in registration, the shape `ReadOnlyTools` judges. */
function builtIn(name: string): Tool {
	return { name, sourceInfo: { path: `builtin:${name}`, source: "builtin" } };
}

function decide(
	session: FakeSession,
	toolName: string,
	input: Record<string, unknown>,
	toolCallId = "call-1",
	tools: Tool[] = [],
): unknown {
	const pi = new FakePi(session);
	for (const tool of tools) pi.registerTool(tool);
	const gate = new ChecklistGate(new ReceiptLedger(pi as never), new ChecklistContract());
	gate.register(pi as never);
	return gate.decide(
		{ type: "tool_call", toolName, toolCallId, input } as never,
		new FakeContext(session) as never,
	);
}

function progressing(revision = 2): ReturnType<typeof makeState> {
	return makeState({
		revision,
		tasks: [
			{ taskId: "task-1", title: "first", status: "in_progress", note: null, sourceAnchorId: null },
			{ taskId: "task-2", title: "second", status: "pending", note: null, sourceAnchorId: null },
		],
	});
}

function inProgress(session: FakeSession): void {
	session.add(
		userEntry("u1"),
		preEntry("pre-1"),
		stateEvent("e1", "create", null, makeState()),
		stateEvent("e2", "update", makeState(), progressing()),
	);
}

test("modifying tools are blocked without a list", () => {
	const session = new FakeSession();
	for (const name of ["bash", "edit", "write"]) {
		const result = decide(session, name, { path: "x" }, "call-1", [builtIn(name)]) as {
			block?: boolean;
			reason?: string;
		};
		assertEq(result.block, true, `${name} must be blocked`);
		assertIncludes(String(result.reason), "pre_checklist", `${name}'s denial names the next call`);
	}
});

test("read-only tools pass without a list", () => {
	const session = new FakeSession();
	for (const name of ["read", "grep", "find", "ls"]) {
		assertEq(decide(session, name, { path: "x" }, "call-1", [builtIn(name)]), undefined, name);
	}
	const hinted: Tool = { name: "web_search", annotations: { readOnlyHint: true } };
	assertEq(decide(session, "web_search", {}, "call-1", [hinted]), undefined);
	const unhinted: Tool = { name: "fetch_content" };
	assertEq((decide(session, "fetch_content", {}, "call-1", [unhinted]) as { block?: boolean }).block, true);
});

test("work passes while an open list has a task in progress", () => {
	const session = new FakeSession();
	inProgress(session);
	assertEq(decide(session, "bash", { command: "true" }), undefined);
	assertEq(decide(session, "read", { path: "x" }), undefined);
});

test("read-only tools pass on a pending list while modifying tools do not", () => {
	const session = new FakeSession();
	session.add(userEntry("u1"), preEntry("pre-1"), stateEvent("e1", "create", null, makeState()));
	assertEq(decide(session, "read", { path: "x" }, "call-1", [builtIn("read")]), undefined);
	assertEq((decide(session, "bash", { command: "true" }) as { block?: boolean }).block, true);
});

test("read-only tools pass on a held list while modifying tools do not", () => {
	const session = new FakeSession();
	inProgress(session);
	session.add(
		stateEvent("e3", "hold", progressing(), { ...progressing(3), phase: "held", holdReason: "user" }, { reason: "user" }),
	);
	assertEq(decide(session, "read", { path: "x" }, "call-1", [builtIn("read")]), undefined);
	assertEq((decide(session, "bash", { command: "true" }) as { block?: boolean }).block, true);
});

test("an overridden built-in name is judged by its own registration", () => {
	const session = new FakeSession();
	const override: Tool = { name: "read", sourceInfo: { path: "/ext/x.ts", source: "x" } };
	assertEq((decide(session, "read", { path: "x" }, "call-1", [override]) as { block?: boolean }).block, true);
	const hinted: Tool = { ...override, annotations: { readOnlyHint: true } };
	assertEq(decide(session, "read", { path: "x" }, "call-1", [hinted]), undefined);
});

test("a list without a task in progress blocks work", () => {
	const session = new FakeSession();
	session.add(userEntry("u1"), preEntry("pre-1"), stateEvent("e1", "create", null, makeState()));
	const result = decide(session, "bash", { command: "true" }) as { block?: boolean; reason?: string };
	assertEq(result.block, true);
	assertIncludes(String(result.reason), "status in_progress");
});

test("closed, held, and dismissed lists block work", () => {
	const rows: Array<[string, () => FakeSession]> = [
		[
			"a held list",
			() => {
				const session = new FakeSession();
				inProgress(session);
				session.add(
					stateEvent(
						"e3",
						"hold",
						progressing(),
						{ ...progressing(3), phase: "held", holdReason: "user" },
						{ reason: "user" },
					),
				);
				return session;
			},
		],
		[
			"a completed list",
			() => {
				const session = new FakeSession();
				const one = makeState({
					tasks: [{ taskId: "task-1", title: "first", status: "pending", note: null, sourceAnchorId: null }],
				});
				const done = {
					...one,
					tasks: [{ taskId: "task-1", title: "first", status: "done", note: "ok", sourceAnchorId: null }],
				};
				session.add(
					userEntry("u1"),
					preEntry("pre-1"),
					stateEvent("e1", "create", null, one),
					stateEvent("e2", "update", one, { ...done, revision: 2 }),
					stateEvent("e3", "complete", { ...done, revision: 2 }, { ...done, revision: 3, phase: "completed" }),
				);
				return session;
			},
		],
		[
			"a dismissed list",
			() => {
				const session = new FakeSession();
				const open = makeState();
				session.add(
					userEntry("u1"),
					preEntry("pre-1"),
					stateEvent("e1", "create", null, open),
					stateEvent(
						"e2",
						"dismiss_list",
						open,
						{ ...open, revision: 2, phase: "dismissed", holdReason: "superseded" },
						{ reason: "superseded" },
					),
				);
				return session;
			},
		],
	];
	for (const [label, build] of rows) {
		const result = decide(build(), "bash", { command: "true" }) as { block?: boolean };
		assertEq(result?.block, true, label);
	}
});

test("a state fault does not block work", () => {
	const session = new FakeSession();
	session.add({ type: "custom", id: "bad", customType: "pi-checklist-state", data: { schema: 99 } });
	assertEq(decide(session, "bash", { command: "true" }), undefined);
});

test("a declared escape passes and a malformed one does not", () => {
	const session = new FakeSession();
	const escaped: Tool = {
		name: "pre_consult",
		annotations: { piGateEscape: { version: 1, admits: ["pre_consult"] } },
	};
	assertEq(decide(session, "pre_consult", {}, "call-1", [escaped]), undefined);
	const stale: Tool = {
		name: "pre_consult",
		annotations: { piGateEscape: { version: 2, admits: ["pre_consult"] } },
	};
	const result = decide(session, "pre_consult", {}, "call-2", [stale]) as { block?: boolean };
	assertEq(result.block, true);
});

test("pre_checklist and checklist list pass before acknowledgement", () => {
	const session = new FakeSession();
	assertEq(decide(session, "pre_checklist", { acknowledge: true }), undefined);
	assertEq(decide(session, "checklist", { action: "list" }), undefined);
});

test("checklist mutations are blocked before acknowledgement", () => {
	const session = new FakeSession();
	const result = decide(session, "checklist", { action: "create" }) as { block: boolean };
	assertEq(result.block, true);
	const ack = decide(session, "checklist", { action: "ack" }) as { block: boolean };
	assertEq(ack.block, true);
});

test("checklist mutations pass after a pre receipt", () => {
	const session = new FakeSession();
	session.add(preEntry("pre-1"));
	assertEq(decide(session, "checklist", { action: "create" }), undefined);
});

test("nested calls are blocked for both tools", () => {
	const session = new FakeSession();
	session.add(preEntry("pre-1"));
	for (const name of ["checklist", "pre_checklist"]) {
		const result = decide(session, name, { action: "list" }, "parent/nested") as { block: boolean };
		assertEq(result.block, true);
	}
});
