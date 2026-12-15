/**
 * pi-checklist — the tools that cannot modify their environment.
 *
 * The work gate admits a tool while no task is in progress when the live
 * registration that owns its name is one of pi's own read-only built-ins, or
 * declares `annotations.readOnlyHint === true`. Only that registration counts,
 * never another tool's; only own properties count; a built-in name another
 * extension has overridden is judged by the override's own hint; an unreadable
 * registry admits nothing. A hint is the declaring extension's claim and is
 * trusted as such.
 */

import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

import { ToolRegistry } from "./tool-registry.ts";

export class ReadOnlyTools {
	/**
	 * pi's own read-only tools: the set its `createReadOnlyTools` builds (read,
	 * grep, find, ls). These are pi's protocol tool names, a fact of the host and
	 * not a setting; bash, powershell, edit, and write are deliberately absent.
	 */
	static readonly BUILT_IN: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);
	/** pi's source path prefix for a built-in registration (`builtin:read`), fixed by its SourceInfo protocol. */
	static readonly BUILT_IN_PREFIX = "builtin:";
	/** The ToolAnnotations field pi defines as "the tool does not modify its environment". */
	static readonly HINT = "readOnlyHint";

	/** Whether the registration owning this name cannot modify its environment. */
	static admits(pi: Pick<ExtensionAPI, "getAllTools">, name: string): boolean {
		if (!name) return false;
		const owner = ToolRegistry.tools(pi).find(
			(tool) => tool != null && Object.hasOwn(tool, "name") && tool.name === name,
		);
		if (!owner) return false;
		return ReadOnlyTools.builtIn(owner, name) || ReadOnlyTools.hinted(owner);
	}

	/** A pi built-in in the read-only set, still registered as the built-in. */
	private static builtIn(tool: ToolInfo, name: string): boolean {
		if (!ReadOnlyTools.BUILT_IN.has(name)) return false;
		if (!Object.hasOwn(tool, "sourceInfo")) return false;
		const source = tool.sourceInfo as { path?: unknown } | undefined;
		if (!source || !Object.hasOwn(source, "path")) return false;
		return typeof source.path === "string" && source.path === `${ReadOnlyTools.BUILT_IN_PREFIX}${name}`;
	}

	/** The registration's own `readOnlyHint` is exactly true. */
	private static hinted(tool: ToolInfo): boolean {
		if (!Object.hasOwn(tool, "annotations")) return false;
		const annotations = tool.annotations as Record<string, unknown> | undefined;
		if (!annotations || !Object.hasOwn(annotations, ReadOnlyTools.HINT)) return false;
		return annotations[ReadOnlyTools.HINT] === true;
	}
}
