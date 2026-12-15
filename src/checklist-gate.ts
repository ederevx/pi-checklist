/**
 * pi-checklist — the tool-call gate.
 *
 * One `tool_call` handler. `pre_checklist` and `checklist` stay available, and
 * the mutating checklist actions wait for `pre_checklist`. Every tool that can
 * modify its environment waits for an open list with a task in progress; pi's
 * read-only built-ins and tools declaring `readOnlyHint` stay reachable, as do
 * the tools another extension declares as its prerequisite's escape, so a
 * closed prerequisite gate elsewhere never deadlocks against this one.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

import type { ChecklistContract } from "./checklist-contract.ts";
import type { ReceiptLedger } from "./receipt-ledger.ts";
import { ReadOnlyTools } from "./read-only-tools.ts";
import { ToolGateEscapes } from "./tool-gate-escapes.ts";

export class ChecklistGate {
	private readonly ledger: ReceiptLedger;
	private readonly contract: ChecklistContract;
	private pi!: ExtensionAPI;

	constructor(ledger: ReceiptLedger, contract: ChecklistContract) {
		this.ledger = ledger;
		this.contract = contract;
	}

	register(pi: ExtensionAPI): void {
		this.pi = pi;
		pi.on("tool_call", (event: ToolCallEvent, ctx: ExtensionContext) =>
			this.decide(event, ctx),
		);
	}

	decide(event: ToolCallEvent, ctx: ExtensionContext): ToolCallEventResult | undefined {
		if (event.toolName !== "checklist" && event.toolName !== "pre_checklist") {
			return this.work(event.toolName, ctx);
		}
		if (event.toolCallId.includes("/")) {
			return { block: true, reason: `${event.toolName} must be called directly, not through another tool.` };
		}
		if (event.toolName === "pre_checklist") return undefined;
		const action = String((event.input as Record<string, unknown>).action ?? "");
		if (action === "list") return undefined;
		const view = this.ledger.fromContext(ctx);
		if (view.acknowledged) return undefined;
		return { block: true, reason: this.contract.ackDenial() };
	}

	/** Tools that can modify wait for an open list with a task in progress. */
	private work(name: string, ctx: ExtensionContext): ToolCallEventResult | undefined {
		if (ToolGateEscapes.admits(this.pi, name) || ReadOnlyTools.admits(this.pi, name)) return undefined;
		const view = this.ledger.fromContext(ctx);
		// A fault refuses every transition, so blocking here would strand the branch.
		if (view.fault) return undefined;
		if (this.contract.active(view.state).length > 0) return undefined;
		return { block: true, reason: this.contract.workDenial(view.state, view.ackValid) };
	}
}
