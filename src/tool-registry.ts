/**
 * pi-checklist — the live tool registrations, read defensively.
 *
 * The one reader of `pi.getAllTools()`. A registry that throws or returns
 * something other than an array reads as empty, so every caller fails closed.
 */

import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

export class ToolRegistry {
	/** The live registrations; any failure reads as none. */
	static tools(pi: Pick<ExtensionAPI, "getAllTools">): readonly ToolInfo[] {
		let tools: ToolInfo[];
		try {
			tools = pi.getAllTools();
		} catch {
			return [];
		}
		return Array.isArray(tools) ? tools : [];
	}
}
