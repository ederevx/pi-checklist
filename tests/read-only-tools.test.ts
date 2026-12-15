import { ReadOnlyTools } from "../src/read-only-tools.ts";
import { assertEq, test } from "./harness.ts";

function admits(tools: unknown, name: string): boolean {
	return ReadOnlyTools.admits({ getAllTools: () => tools } as never, name);
}

function builtIn(name: string): Record<string, unknown> {
	return { name, sourceInfo: { path: `builtin:${name}`, source: "builtin" } };
}

test("pi's read-only built-ins are admitted", () => {
	for (const name of ["read", "grep", "find", "ls"]) assertEq(admits([builtIn(name)], name), true, name);
});

test("mutating built-ins and unknown names are not", () => {
	for (const name of ["bash", "powershell", "edit", "write", "glob"]) {
		assertEq(admits([builtIn(name)], name), false, name);
	}
	assertEq(admits([], "read"), false, "no live registration");
});

test("an overridden built-in name is judged by its own hint", () => {
	assertEq(admits([{ name: "read", sourceInfo: { path: "/ext/x.ts", source: "x" } }], "read"), false);
	assertEq(
		admits([{ name: "read", sourceInfo: { path: "/ext/x.ts" }, annotations: { readOnlyHint: true } }], "read"),
		true,
	);
});

test("an own readOnlyHint of exactly true admits its own tool only", () => {
	const hinted = { name: "web_search", annotations: { readOnlyHint: true } };
	assertEq(admits([hinted], "web_search"), true);
	assertEq(admits([hinted], "bash"), false, "a hint never admits another name");
	for (const value of [false, "true", 1, undefined]) {
		assertEq(admits([{ name: "t", annotations: { readOnlyHint: value } }], "t"), false, String(value));
	}
	assertEq(admits([{ name: "t", annotations: Object.create({ readOnlyHint: true }) }], "t"), false, "inherited");
});

test("an unreadable registry and an empty name admit nothing", () => {
	const pi = { getAllTools: () => { throw new Error("down"); } };
	assertEq(ReadOnlyTools.admits(pi as never, "read"), false);
	assertEq(admits("not an array", "read"), false);
	assertEq(admits([{ name: "", annotations: { readOnlyHint: true } }], ""), false);
});

test("inherited registration metadata admits nothing", () => {
	const inheritedName = Object.assign(Object.create({ name: "edit" }), {
		annotations: { readOnlyHint: true },
	});
	assertEq(admits([inheritedName], "edit"), false, "inherited name, own annotations");
	const inheritedHint = Object.assign(Object.create({ annotations: { readOnlyHint: true } }), {
		name: "edit",
	});
	assertEq(admits([inheritedHint], "edit"), false, "own name, inherited annotations");
	const inheritedSource = Object.assign(Object.create({ sourceInfo: { path: "builtin:read" } }), {
		name: "read",
	});
	assertEq(admits([inheritedSource], "read"), false, "own name, inherited sourceInfo");
	assertEq(
		admits([{ name: "read", sourceInfo: Object.create({ path: "builtin:read" }) }], "read"),
		false,
		"an inherited sourceInfo path",
	);
	assertEq(
		admits([{ name: "read", sourceInfo: { path: "builtin:read" } }], "read"),
		true,
		"the own form still admits",
	);
});
