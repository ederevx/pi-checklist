import { ToolGateEscapes } from "../src/tool-gate-escapes.ts";
import { assertEq, test } from "./harness.ts";

function admits(tools: unknown, name: string): boolean {
	return ToolGateEscapes.admits({ getAllTools: () => tools } as never, name);
}

function declaration(admits: unknown[], version = 1): Record<string, unknown> {
	return { name: "pre_consult", annotations: { piGateEscape: { version, admits } } };
}

test("an own declaration admits the tool it names", () => {
	assertEq(admits([declaration(["pre_consult"])], "pre_consult"), true);
	assertEq(admits([declaration(["pre_consult"])], "bash"), false);
});

test("an unknown version admits nothing", () => {
	assertEq(admits([declaration(["pre_consult"], 2)], "pre_consult"), false);
});

test("an inherited declaration or field admits nothing", () => {
	const key = {
		name: "pre_consult",
		annotations: Object.create({ piGateEscape: { version: 1, admits: ["x"] } }),
	};
	assertEq(admits([key], "x"), false);
	const both = declaration(["x"]);
	(both.annotations as Record<string, unknown>).piGateEscape = Object.create(
		(both.annotations as Record<string, unknown>).piGateEscape as object,
	);
	assertEq(admits([both], "x"), false);
	const field = {
		name: "pre_consult",
		annotations: { piGateEscape: Object.assign(Object.create({ version: 1 }), { admits: ["x"] }) },
	};
	assertEq(admits([field], "x"), false);
});

test("a malformed declaration admits nothing", () => {
	for (const bad of [[], "x", [1], null]) {
		assertEq(admits([declaration(bad as unknown[])], "x"), false);
	}
	const array = { name: "pre_consult", annotations: { piGateEscape: [] } };
	assertEq(admits([array], "x"), false);
});

test("an unreadable registry admits nothing", () => {
	const pi = {
		getAllTools: () => {
			throw new Error("down");
		},
	};
	assertEq(ToolGateEscapes.admits(pi as never, "pre_consult"), false);
	assertEq(admits("not an array", "pre_consult"), false);
});

test("an empty name is never admitted", () => {
	assertEq(admits([declaration(["", "pre_consult"])], ""), false);
});
