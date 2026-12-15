/**
 * pi-checklist — the declared escape a prerequisite gate admits.
 *
 * A registration declares `annotations.piGateEscape = { version, admits }`,
 * naming the tools that stay reachable while its extension's own prerequisite
 * is unmet. The work gate reads the union of the live declarations. Only own
 * properties count; an unknown version, a malformed declaration, and an
 * unreadable registry admit nothing.
 */

import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

export class ToolGateEscapes {
	/** The annotation key, fixed by the shared declaration protocol. */
	static readonly KEY = "piGateEscape";
	/** The declaration version this reader understands, fixed by the same protocol. */
	static readonly VERSION = 1;

	/** Whether a live registration admits this tool; any failure reads as no declaration. */
	static admits(pi: Pick<ExtensionAPI, "getAllTools">, name: string): boolean {
		if (!name) return false;
		let tools: ToolInfo[];
		try {
			tools = pi.getAllTools();
		} catch {
			return false;
		}
		if (!Array.isArray(tools)) return false;
		return tools.some((tool) => ToolGateEscapes.declares(tool, name));
	}

	/** Whether one registration's own declaration names this tool. */
	private static declares(tool: ToolInfo | undefined, name: string): boolean {
		const annotations = tool?.annotations as Record<string, unknown> | undefined;
		if (!annotations || !Object.hasOwn(annotations, ToolGateEscapes.KEY)) return false;
		const declaration = annotations[ToolGateEscapes.KEY];
		if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) return false;
		const record = declaration as Record<string, unknown>;
		if (!Object.hasOwn(record, "version") || record.version !== ToolGateEscapes.VERSION) return false;
		if (!Object.hasOwn(record, "admits") || !Array.isArray(record.admits)) return false;
		return record.admits.some((item) => typeof item === "string" && item === name);
	}
}
