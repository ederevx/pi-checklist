/**
 * pi-checklist — the per-turn reminder.
 *
 * One `turn_end` handler appends a hidden notice after every turn that ran a
 * tool: the task in progress with its bounds, or the call that unblocks work.
 * It never requests a continuation; a turn without tool results ends the run,
 * where the settle gate reports instead.
 */

import type {
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

import type { ChecklistContract } from "./checklist-contract.ts";
import type { ReceiptLedger } from "./receipt-ledger.ts";

export class TurnReminder {
	private readonly ledger: ReceiptLedger;
	private readonly contract: ChecklistContract;

	constructor(ledger: ReceiptLedger, contract: ChecklistContract) {
		this.ledger = ledger;
		this.contract = contract;
	}

	register(pi: ExtensionAPI): void {
		pi.on("turn_end", (event: TurnEndEvent, ctx: ExtensionContext) =>
			this.decide(event, ctx),
		);
	}

	decide(event: TurnEndEvent, ctx: ExtensionContext): BoundaryResult | undefined {
		if (event.outcome !== "completed" || event.toolResults.length === 0) return undefined;
		const view = this.ledger.view(
			ctx.sessionManager.getEntries() as never,
			ctx.sessionManager.getBranch() as never,
			event.entries,
		);
		if (view.fault) return undefined;
		const text = this.contract.reminder(view.state, view.ackValid);
		const notice = this.contract.notice(text, false, view.anchorId, view.state, "reminder");
		return { entries: [...event.entries, notice] };
	}
}
