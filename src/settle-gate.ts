/**
 * pi-checklist — settlement enforcement.
 *
 * One `agent_before_settle` handler owns the report of an open list and the
 * closing summary of a completed one. It never forces a continuation: the
 * model decides when a run continues, and a list left open settles with a
 * visible notice for a later turn. Aborts and errors pass through untouched.
 */

import { randomUUID } from "node:crypto";

import type {
	AgentBeforeSettleEvent,
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";

import {
	ChecklistContract,
	SCHEMA,
	type ChecklistState,
	type ChecklistView,
	type SettleEvent,
	type SettleReason,
} from "./checklist-contract.ts";
import type { ReceiptLedger } from "./receipt-ledger.ts";

export class SettleGate {
	private readonly ledger: ReceiptLedger;
	private readonly contract: ChecklistContract;

	constructor(ledger: ReceiptLedger, contract: ChecklistContract) {
		this.ledger = ledger;
		this.contract = contract;
	}

	register(pi: ExtensionAPI): void {
		pi.on("agent_before_settle", (event: AgentBeforeSettleEvent, ctx: ExtensionContext) =>
			this.decide(event, ctx),
		);
	}

	decide(event: AgentBeforeSettleEvent, ctx: ExtensionContext): BoundaryResult | undefined {
		if (event.outcome === "aborted" || event.outcome === "error") return undefined;
		const view = this.ledger.view(
			ctx.sessionManager.getEntries() as never,
			ctx.sessionManager.getBranch() as never,
			event.entries,
		);
		const state = view.state;
		if (view.fault) return this.unresolved(event, view, state, "state_fault");
		if (state?.phase === "completed" && !event.continue) {
			return { entries: [...event.entries, this.closing(view, state)] };
		}
		if (!state || state.phase !== "open") return undefined;
		const allTerminal = state.tasks.every(
			(task) => task.status === "done" || task.status === "dismissed",
		);
		if (allTerminal && view.ackValid) {
			const completion = this.ledger.completionDraft(view);
			if (!completion) return undefined;
			const entries = [...event.entries, completion.draft as SessionBoundaryDraft];
			if (!event.continue) entries.push(this.closing(view, completion.state));
			return { entries };
		}
		// Another extension already owns this boundary; leave its decision alone.
		if (event.continue) return undefined;
		const reason: SettleReason = allTerminal ? "missing_ack" : "unfinished";
		return this.unresolved(event, view, state, reason);
	}

	private unresolved(
		event: AgentBeforeSettleEvent,
		view: ChecklistView,
		state: ChecklistState | null,
		reason: SettleReason,
	): BoundaryResult | undefined {
		// The audit entry records one decision per boundary state; the visible
		// notice repeats on every later settle, so an open list stays reported.
		const audited = view.notices.some(
			(notice) =>
				notice.anchorId === view.anchorId &&
				notice.checklistId === (state?.checklistId ?? null) &&
				notice.revision === (state?.revision ?? null) &&
				notice.reason === reason,
		);
		const text = !state
			? `Checklist unresolved: ${view.fault ?? "the checklist state is unreadable"}.`
			: reason === "state_fault"
				? `Checklist unresolved: ${view.fault}. ${this.contract.brief(state)}`
				: reason === "cannot_continue"
					? `Checklist unresolved: the host cannot continue this run automatically. ${this.contract.brief(state)}`
					: this.contract.unresolvedNotice(state, reason, view.ackValid);
		const entries: SessionBoundaryDraft[] = [];
		if (state && !audited) entries.push(this.audit(view, state, "unresolved", reason));
		entries.push(this.contract.notice(text, true, view.anchorId, state, reason));
		return { entries: [...event.entries, ...entries] };
	}

	/** The closing summary a completed list reports at every settle. */
	private closing(view: ChecklistView, state: ChecklistState): SessionBoundaryDraft {
		const summary = view.ack?.checklistId === state.checklistId ? view.ack.summary : null;
		const text = this.contract.closingSummary(state, summary);
		return this.contract.notice(text, true, view.anchorId, state, "summary");
	}

	private audit(
		view: ChecklistView,
		state: ChecklistState,
		decision: SettleEvent["decision"],
		reason: SettleReason,
	): SessionBoundaryDraft {
		const event: SettleEvent = {
			schema: SCHEMA,
			eventId: randomUUID(),
			anchorId: view.anchorId,
			checklistId: state.checklistId,
			revision: state.revision,
			decision,
			reason,
		};
		return {
			type: "custom",
			customType: ChecklistContract.SETTLE_TYPE,
			data: event,
		};
	}
}
