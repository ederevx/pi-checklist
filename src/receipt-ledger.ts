/**
 * pi-checklist — reconstruction, validation, and persistence of checklist state.
 *
 * The single owner of checklist truth. State is never held in a cache: every
 * call derives the branch view from session entries, so compaction, reload,
 * resume, and /tree navigation are correct by construction. Custom entries are
 * authoritative for transitions; tool receipts are authoritative for the
 * catalogue acknowledgement and for the model's acknowledgement of the list.
 */

import { randomUUID } from "node:crypto";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	ChecklistContract,
	CONTRACT_VERSION,
	MAX_TASKS,
	POLICY_VERSION,
	SCHEMA,
	SOURCE_MESSAGE,
	type Acknowledgement,
	type BranchEntry,
	type ChecklistDetails,
	type ChecklistOperation,
	type ChecklistPolicyVersion,
	type ChecklistState,
	type ChecklistView,
	type NoticeDetails,
	type ReplacedChecklist,
	type SettleEvent,
	type StateEvent,
	type TaskStatus,
	type TransitionResult,
} from "./checklist-contract.ts";

export type TransitionCommand =
	| { kind: "create"; title: string; tasks: string[]; anchorId: string; actor: "model" }
	| {
			kind: "replace";
			checklistId: string;
			revision: number;
			title: string;
			tasks: string[];
			reason: string;
			anchorId: string;
			actor: "model";
	  }
	| { kind: "add"; checklistId: string; revision: number; title: string; anchorId: string; actor: "model" }
	| {
			kind: "amend";
			checklistId: string;
			revision: number;
			taskId: string;
			title: string;
			reason: string;
			actor: "model";
	  }
	| {
			kind: "update";
			checklistId: string;
			revision: number;
			taskId: string;
			status: TaskStatus;
			note?: string;
			actor: "model";
	  }
	| {
			kind: "removeTask";
			checklistId: string;
			revision: number;
			taskId: string;
			actor: "model";
		}
	| { kind: "hold"; reason: string; actor: "user" }
	| { kind: "release"; actor: "user" }
	| { kind: "dismissTask"; taskId: string; reason: string; actor: "user" }
	| {
			kind: "dismissTask";
			checklistId: string;
			revision: number;
			taskId: string;
			reason: string;
			anchorId: string;
			actor: "model";
	  }
	| { kind: "dismissList"; reason: string; actor: "user" }
	| {
			kind: "dismissList";
			checklistId: string;
			revision: number;
			reason: string;
			anchorId: string;
			actor: "model";
	  };

interface NextTransition {
	details: ChecklistDetails;
	event?: StateEvent;
	state?: ChecklistState;
}

/** One step of a branch replay: the event, where it sits, and what preceded it. */
interface ReplayStep {
	previous: ChecklistState | null;
	event: StateEvent;
	branch: readonly BranchEntry[];
	index: number;
	previousIndex: number;
	precedingPreReceiptIds: readonly string[];
	usedPreReceiptIds: readonly string[];
	acceptedIds: readonly string[];
}

export class ReceiptLedger {
	private readonly pi: ExtensionAPI;
	private readonly contract = new ChecklistContract();

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	/** Rebuild the branch view. Drafts are boundary entries proposed in this dispatch. */
	view(
		sessionEntries: readonly BranchEntry[],
		branchEntries: readonly BranchEntry[],
		drafts: readonly unknown[] = [],
	): ChecklistView {
		const branch: BranchEntry[] = [
			...branchEntries,
			...drafts.map((draft, index) => this.draftEntry(draft, index)),
		];
		const preReceiptIds = this.preReceipts(sessionEntries);
		const branchPreReceiptIds = this.preReceipts(branch);
		const usedPreReceiptIds: string[] = [];
		const precedingPreReceiptIds: string[] = [];
		const events: StateEvent[] = [];
		const acceptedIds: string[] = [];
		let state: ChecklistState | null = null;
		let fault: string | null = null;
		let stateIndex = -1;
		let highestPolicy: ChecklistPolicyVersion = 1;

		for (let index = 0; index < branch.length; index += 1) {
			const entry = branch[index];
			if (entry.type !== "custom" || entry.customType !== ChecklistContract.STATE_TYPE) {
				const receiptId = this.preReceiptId(entry);
				if (receiptId && !precedingPreReceiptIds.includes(receiptId)) {
					precedingPreReceiptIds.push(receiptId);
				}
				continue;
			}
			if (fault !== null) break;
			const read = this.stateEvent(entry);
			if (read.fault) {
				fault = read.fault;
				break;
			}
			const event = read.event;
			if (!event) continue;
			const policy = event.policyVersion ?? 1;
			if (policy < highestPolicy) {
				fault = "a historical transition follows a current one";
				break;
			}
			highestPolicy = policy;
			const issue = this.transitionIssue({
				previous: state,
				event,
				branch,
				index,
				previousIndex: stateIndex,
				precedingPreReceiptIds,
				usedPreReceiptIds,
				acceptedIds,
			});
			if (issue) {
				fault = issue;
				break;
			}
			if (event.operation === "create" && event.preReceiptId) usedPreReceiptIds.push(event.preReceiptId);
			if (event.operation === "replace" && event.preReceiptId) usedPreReceiptIds.push(event.preReceiptId);
			state = event.state;
			events.push(event);
			stateIndex = index;
			acceptedIds.push(event.state.checklistId);
		}

		const anchorIndex = this.lastIndex(branch, (entry) => this.isAnchor(entry));
		const userIndex = this.lastIndex(branch, (entry) => this.isUser(entry));
		const anchorId = anchorIndex >= 0 ? branch[anchorIndex].id : null;
		const latestWorkIndex = this.latestWorkIndex(branch, userIndex);
		const acks = this.acknowledgements(branch, state, stateIndex, userIndex, latestWorkIndex);
		const validAck = acks.find((ack) => ack.valid);
		const ack = validAck ?? acks[acks.length - 1] ?? null;
		const active = state !== null && (state.phase === "open" || state.phase === "held");
		const ackValid = active && validAck !== undefined;

		return {
			acknowledged: preReceiptIds.length > 0,
			branchPreReceiptIds,
			state,
			stateEntryId: stateIndex >= 0 ? branch[stateIndex].id : null,
			fault,
			preReceiptIds,
			usedPreReceiptIds,
			events,
			ack,
			ackValid,
			anchorId,
			notices: this.notices(branch),
		};
	}

	/** Rebuild from a context, without boundary drafts. */
	fromContext(ctx: ExtensionContext): ChecklistView {
		return this.view(
			ctx.sessionManager.getEntries() as unknown as BranchEntry[],
			ctx.sessionManager.getBranch() as unknown as BranchEntry[],
		);
	}

	/** Apply one model or user command, persisting a canonical transition. */
	transition(command: TransitionCommand, ctx: ExtensionContext): TransitionResult {
		const view = this.fromContext(ctx);
		const next = this.next(command, view, this.branchOf(ctx));
		if (next.event) this.pi.appendEntry(ChecklistContract.STATE_TYPE, next.event);
		return { ok: next.details.kind !== "error", details: next.details, state: next.state };
	}

	private branchOf(ctx: ExtensionContext): BranchEntry[] {
		return ctx.sessionManager.getBranch() as unknown as BranchEntry[];
	}

	/** Validate and describe one model acknowledgement. */
	acknowledge(
		checklistId: string,
		revision: number,
		summary: string,
		toolCallId: string,
		ctx: ExtensionContext,
	): TransitionResult {
		const branch = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
		const view = this.view(ctx.sessionManager.getEntries() as unknown as BranchEntry[], branch);
		if (!view.acknowledged) return this.failure("PRE_REQUIRED", this.contract.ackDenial());
		if (!view.state) return this.failure("NO_CHECKLIST", "No checklist is open on this branch.");
		const reference = this.referenceIssue(view.state, checklistId, revision);
		if (reference) {
			return this.failure(reference.code, reference.message, view.state.checklistId, view.state.revision);
		}
		if (view.state.phase !== "open" && view.state.phase !== "held") {
			return this.failure("NOT_OPEN", `Checklist is ${view.state.phase}.`, checklistId, revision);
		}
		const text = summary.trim();
		if (!text) return this.failure("SUMMARY_REQUIRED", "An acknowledgement needs a non-empty summary.", checklistId, revision);
		if (!this.soleCall(branch, toolCallId)) {
			return this.failure(
				"NOT_SOLE_CALL",
				"checklist ack must be the only tool call in its assistant message.",
				checklistId,
				revision,
			);
		}
		if (!this.acknowledgesCurrentWork(branch, view, toolCallId)) {
			return this.failure(
				"STALE_ACK",
				"Review the newest results first; an acknowledgement must follow the latest work and list change.",
				checklistId,
				revision,
			);
		}
		return {
			ok: true,
			details: { schema: SCHEMA, kind: "ack", checklistId, revision, summary: text },
		};
	}

	/** The completion transition the settle gate appends. */
	completionDraft(view: ChecklistView): { draft: unknown; state: ChecklistState } | undefined {
		const state = view.state;
		const ack = view.ack;
		if (!state || !ack || !view.ackValid) return undefined;
		const next: ChecklistState = { ...state, revision: state.revision + 1, phase: "completed" };
		const event: StateEvent = {
			schema: SCHEMA,
			policyVersion: POLICY_VERSION,
			eventId: randomUUID(),
			operation: "complete",
			actor: "gate",
			previousRevision: state.revision,
			reason: null,
			preReceiptId: null,
			ackReceiptEntryId: ack.receiptEntryId,
			state: next,
		};
		return { draft: { type: "custom", customType: ChecklistContract.STATE_TYPE, data: event }, state: next };
	}

	/** The canonical event for one well-formed state entry, or a fault. */
	private stateEvent(entry: BranchEntry): { event?: StateEvent; fault?: string } {
		const data = this.record(entry.data);
		if (!data || data.schema !== SCHEMA) return { fault: "unsupported pi-checklist state record" };
		const policy = data.policyVersion === undefined ? 1 : data.policyVersion;
		if (policy !== 1 && policy !== 2 && policy !== 3 && policy !== 4 && policy !== 5) return { fault: "unsupported pi-checklist policy version" };
		const state = this.readState(data.state, policy);
		if (!state) return { fault: "malformed pi-checklist state snapshot" };
		if (
			typeof data.eventId !== "string" ||
			typeof data.operation !== "string" ||
			typeof data.actor !== "string"
		) {
			return { fault: "malformed pi-checklist transition record" };
		}
		if (!ChecklistContract.OPERATIONS.includes(data.operation as ChecklistOperation)) {
			return { fault: "unknown pi-checklist transition operation" };
		}
		if (data.previousRevision !== null && typeof data.previousRevision !== "number") {
			return { fault: "malformed pi-checklist revision record" };
		}
		if (
			data.operation === "amend" &&
			(data.preReceiptId != null || data.ackReceiptEntryId != null || data.replacedChecklist != null)
		) {
			return { fault: "amendment carries metadata it does not own" };
		}
		if (
			data.relatedTaskId !== undefined &&
			data.relatedTaskId !== null &&
			typeof data.relatedTaskId !== "string"
		) {
			return { fault: "malformed pi-checklist amendment record" };
		}
		return {
			event: {
				schema: SCHEMA,
				policyVersion: policy as ChecklistPolicyVersion,
				eventId: data.eventId,
				operation: data.operation as StateEvent["operation"],
				actor: data.actor as StateEvent["actor"],
				previousRevision: data.previousRevision as number | null,
				reason: typeof data.reason === "string" ? data.reason : null,
				preReceiptId: typeof data.preReceiptId === "string" ? data.preReceiptId : null,
				ackReceiptEntryId: typeof data.ackReceiptEntryId === "string" ? data.ackReceiptEntryId : null,
				anchorId: typeof data.anchorId === "string" ? data.anchorId : null,
				relatedTaskId: typeof data.relatedTaskId === "string" ? data.relatedTaskId : null,
				replacedChecklist: this.readReplaced(data.replacedChecklist),
				state,
			},
		};
	}

	/** The displaced list a replacement names, or null when the record carries none. */
	private readReplaced(value: unknown): ReplacedChecklist | null {
		const replaced = this.record(value);
		if (
			!replaced ||
			typeof replaced.checklistId !== "string" ||
			typeof replaced.revision !== "number" ||
			typeof replaced.title !== "string" ||
			(replaced.phase !== "open" && replaced.phase !== "held") ||
			(replaced.holdReason !== null && typeof replaced.holdReason !== "string")
		) {
			return null;
		}
		return {
			checklistId: replaced.checklistId,
			revision: replaced.revision,
			title: replaced.title,
			phase: replaced.phase,
			holdReason: typeof replaced.holdReason === "string" ? replaced.holdReason : null,
		};
	}

	private readState(value: unknown, policy: ChecklistPolicyVersion = 1): ChecklistState | null {
		const state = this.record(value);
		if (!state) return null;
		if (
			typeof state.checklistId !== "string" ||
			typeof state.title !== "string" ||
			typeof state.revision !== "number" ||
			!Number.isInteger(state.revision) ||
			state.revision < 1 ||
			typeof state.phase !== "string" ||
			!Array.isArray(state.tasks)
		) {
			return null;
		}
		if (!["open", "held", "completed", "dismissed"].includes(state.phase)) return null;
		if (state.tasks.length < 1 || state.tasks.length > MAX_TASKS) return null;
		const tasks = [];
		for (const value of state.tasks) {
			const task = this.record(value);
			if (
				!task ||
				typeof task.taskId !== "string" ||
				typeof task.title !== "string" ||
				typeof task.status !== "string" ||
				!["pending", "in_progress", "done", "dismissed"].includes(task.status)
			) {
				return null;
			}
			const sourceAnchorId = this.sourceAnchor(task.sourceAnchorId, policy);
			if (sourceAnchorId === undefined) return null;
			tasks.push({
				taskId: task.taskId,
				title: task.title,
				status: task.status as TaskStatus,
				note: typeof task.note === "string" ? task.note : null,
				sourceAnchorId,
			});
		}
		return {
			checklistId: state.checklistId,
			revision: state.revision,
			title: state.title,
			phase: state.phase as ChecklistState["phase"],
			tasks,
			holdReason: typeof state.holdReason === "string" ? state.holdReason : null,
		};
	}

	/** A recorded prompt source, or undefined when the record is malformed for its policy. */
	private sourceAnchor(value: unknown, policy: ChecklistPolicyVersion): string | null | undefined {
		if (value === undefined) return policy >= 2 ? undefined : null;
		if (value === null) return null;
		return typeof value === "string" && value.trim() ? value : undefined;
	}

	private transitionIssue(step: ReplayStep): string | null {
		const { previous, event } = step;
		const state = event.state;
		if (event.operation !== "amend" && event.relatedTaskId !== null && event.relatedTaskId !== undefined) {
			return "amendment metadata on a non-amendment transition";
		}
		if (event.operation === "create") return this.createIssue(step);
		if (event.operation === "replace") return this.replaceIssue(step);
		if (previous === null) return "first transition is not a create";
		if (state.checklistId !== previous.checklistId) return "checklist identity changed";
		if (event.previousRevision !== previous.revision) return "transition revision does not match the previous state";
		if (state.revision !== previous.revision + 1) return "transition revision does not advance by one";
		if (state.title !== previous.title) return "checklist title changed";
		if (!this.allowedActor(event)) return "transition actor is not allowed";
		if (event.operation === "add") {
			const sourced = this.sourcedAdditionIssue(step);
			if (sourced) return sourced;
		}
		const taskIssue = this.taskTransitionIssue(previous, state, event);
		if (taskIssue) return taskIssue;
		const openIssue = this.openStateIssue(previous, state, event);
		if (openIssue) return openIssue;
		if (event.operation === "amend") {
			const amendment = this.amendmentEventIssue(step);
			if (amendment) return amendment;
		}
		if (event.operation === "hold" && (state.phase !== "held" || !state.holdReason)) return "malformed hold transition";
		if (event.operation === "release" && (state.phase !== "open" || state.holdReason !== null)) return "malformed release transition";
		if (event.operation === "dismiss_list" && state.phase !== "dismissed") return "malformed list dismissal";
		if (event.operation === "complete") {
			if (event.actor !== "gate" || state.phase !== "completed" || !event.ackReceiptEntryId) {
				return "malformed completion transition";
			}
			if (state.tasks.some((task) => task.status !== "done" && task.status !== "dismissed")) {
				return "completion with unfinished tasks";
			}
		}
		return this.dismissalIssue(step);
	}

	/** Rules for the transition that starts a list from nothing. */
	private createIssue(step: ReplayStep): string | null {
		const { previous, event } = step;
		const state = event.state;
		if (event.actor !== "model") return "create transition is not model-authored";
		if (event.previousRevision !== null || state.revision !== 1 || state.phase !== "open") {
			return "malformed create transition";
		}
		if (previous && previous.phase !== "completed" && previous.phase !== "dismissed") {
			return "create over a live checklist";
		}
		if (previous && previous.checklistId === state.checklistId) return "create reused a checklist identity";
		if (!event.preReceiptId) return "create transition has no pre_checklist receipt";
		return (
			this.sourcedTasksIssue(step) ??
			this.receiptIssue(step) ??
			this.newListIssue(state) ??
			this.taskSetIssue(state, 1, MAX_TASKS)
		);
	}

	/** Rules for the transition that starts a new list over a live one. */
	private replaceIssue(step: ReplayStep): string | null {
		const { previous, event } = step;
		const state = event.state;
		if (event.actor !== "model") return "replacement transition is not model-authored";
		if (!previous) return "replacement has no previous checklist";
		if (previous.phase !== "open" && previous.phase !== "held") return "replacement over a closed checklist";
		if (event.previousRevision !== previous.revision) return "replacement revision does not match the previous state";
		if (state.revision !== 1 || state.phase !== "open") return "malformed replacement transition";
		if (event.ackReceiptEntryId !== null) return "replacement carries a completion acknowledgement";
		if (step.acceptedIds.includes(state.checklistId)) return "replacement reused a checklist identity";
		if (!this.describes(step.event.replacedChecklist ?? null, previous)) {
			return "replacement does not describe the checklist it replaced";
		}
		if (!event.reason?.trim()) return "replacement has no reason";
		if ((event.policyVersion ?? 1) >= 2) {
			const sourced = this.sourcedTasksIssue(step);
			if (sourced) return sourced;
		} else {
			const anchor = this.anchorIssue(step.branch, event.anchorId ?? null, step.index, step.previousIndex, event.policyVersion ?? 1);
			if (anchor) return anchor.message;
		}
		if (!event.preReceiptId) return "replacement transition has no pre_checklist receipt";
		return this.receiptIssue(step) ?? this.newListIssue(state) ?? this.taskSetIssue(state, 1, MAX_TASKS);
	}

	/** A receipt is spent once and must already sit on this branch. */
	private receiptIssue(step: ReplayStep): string | null {
		const id = step.event.preReceiptId as string;
		if (!step.precedingPreReceiptIds.includes(id)) {
			return "transition uses a receipt that is absent or later on this branch";
		}
		if (step.usedPreReceiptIds.includes(id)) return "transition reused a consumed receipt";
		return null;
	}

	/** A list starts with a title, no hold, and nothing already finished. */
	private newListIssue(state: ChecklistState): string | null {
		if (!state.title.trim()) return "a new list has no title";
		if (state.holdReason !== null) return "a new list starts with a hold reason";
		if (state.tasks.some((task) => task.status !== "pending" || task.note !== null)) {
			return "a new list starts with terminal or annotated tasks";
		}
		return null;
	}

	/** Add and update run on an open list and never move its phase or hold. */
	private openStateIssue(
		previous: ChecklistState,
		state: ChecklistState,
		event: StateEvent,
	): string | null {
		if (event.operation !== "add" && event.operation !== "amend" && event.operation !== "update") return null;
		if (previous.phase !== "open" || state.phase !== "open") return "the change requires an open checklist";
		return state.holdReason === previous.holdReason ? null : "the change altered the hold reason";
	}

	/** The displaced list a replacement names is the state it replaced. */
	private describes(replaced: ReplacedChecklist | null, previous: ChecklistState): boolean {
		return (
			replaced !== null &&
			replaced.checklistId === previous.checklistId &&
			replaced.revision === previous.revision &&
			replaced.title === previous.title &&
			replaced.phase === previous.phase &&
			replaced.holdReason === previous.holdReason
		);
	}

	/** A dismissal preserves unrelated state and carries its recorded reason. */
	private dismissalIssue(step: ReplayStep): string | null {
		const { previous, event } = step;
		if (event.operation !== "dismiss_task" && event.operation !== "dismiss_list") return null;
		if (previous === null) return "dismissal has no previous checklist";
		if (previous.phase !== "open" && previous.phase !== "held") return "dismissal over a closed checklist";
		if (event.preReceiptId !== null || event.ackReceiptEntryId !== null) {
			return "dismissal carries metadata it does not own";
		}
		const reason = event.reason?.trim();
		if (!reason) return "dismissal has no reason";
		if (event.actor === "model") {
			const anchor = this.anchorIssue(step.branch, event.anchorId ?? null, step.index, step.previousIndex, event.policyVersion ?? 1);
			if (anchor) return anchor.message;
		}
		if (event.operation === "dismiss_list") {
			return event.state.holdReason === reason ? null : "list dismissal does not carry its reason";
		}
		if (event.state.phase !== previous.phase) return "task dismissal changed the phase";
		if (event.state.holdReason !== previous.holdReason) return "task dismissal changed the hold reason";
		const index = event.state.tasks.findIndex(
			(task, position) => task.status === "dismissed" && previous.tasks[position]?.status !== "dismissed",
		);
		if (index < 0) return "task dismissal changed no task";
		return event.state.tasks[index].note === reason ? null : "task dismissal does not carry its reason";
	}

	/** The anchor must be a user, system, or extension message on this branch, after the current revision. */
	private anchorIssue(
		branch: readonly BranchEntry[],
		anchorId: string | null,
		index: number,
		previousIndex: number,
		policy: ChecklistPolicyVersion = POLICY_VERSION,
	): { code: string; message: string } | null {
		const id = (anchorId ?? "").trim();
		if (!id) {
			return {
				code: "ANCHOR_REQUIRED",
				message: `A model dismissal or replacement needs the anchorId of the ${SOURCE_MESSAGE} that changed priorities.`,
			};
		}
		const anchorIndex = branch.findIndex((entry) => entry.id === id);
		if (anchorIndex < 0) {
			return { code: "ANCHOR_INVALID", message: `anchorId ${JSON.stringify(id)} names no entry on this branch.` };
		}
		if (!this.isAnchor(branch[anchorIndex], policy)) {
			return { code: "ANCHOR_INVALID", message: `anchorId ${JSON.stringify(id)} does not name a ${SOURCE_MESSAGE}.` };
		}
		if (previousIndex < 0 || anchorIndex <= previousIndex) {
			return {
				code: "ANCHOR_INVALID",
				message: `anchorId ${JSON.stringify(id)} does not follow the current checklist revision.`,
			};
		}
		if (anchorIndex >= index) {
			return { code: "ANCHOR_INVALID", message: `anchorId ${JSON.stringify(id)} does not precede the transition.` };
		}
		return null;
	}

	/** The anchor an addition must satisfy: the latest user prompt, system message, or extension message, after the latest revision. */
	private additionAnchorIssue(
		branch: readonly BranchEntry[],
		anchorId: string | null,
		index: number,
		previousIndex: number,
		policy: ChecklistPolicyVersion = POLICY_VERSION,
	): { code: string; message: string } | null {
		const id = (anchorId ?? "").trim();
		if (!id) {
			return {
				code: "ANCHOR_REQUIRED",
				message: `Checklist additions require anchorId naming the latest ${SOURCE_MESSAGE}.`,
			};
		}
		const latestUserIndex = this.lastIndex(branch.slice(0, index), (entry) => this.isAnchor(entry, policy));
		if (latestUserIndex < 0) {
			return { code: "USER_PROMPT_REQUIRED", message: `Checklist additions require a ${SOURCE_MESSAGE} on this branch.` };
		}
		const anchorIndex = branch.findIndex((entry) => entry.id === id);
		if (anchorIndex < 0 || anchorIndex >= index || !this.isAnchor(branch[anchorIndex], policy)) {
			return {
				code: "ANCHOR_INVALID",
				message: `anchorId must name a ${SOURCE_MESSAGE} preceding this addition on the active branch.`,
			};
		}
		if (anchorIndex !== latestUserIndex) {
			return { code: "ANCHOR_STALE", message: `Checklist additions must cite the latest ${SOURCE_MESSAGE} on this branch.` };
		}
		if (anchorIndex <= previousIndex) {
			return {
				code: "NEW_USER_PROMPT_REQUIRED",
				message: `Checklist additions require a new ${SOURCE_MESSAGE} after the latest checklist revision.`,
			};
		}
		return null;
	}

	/** A replacement or create introduces tasks that each cite the prompt that sourced them. */
	private sourcedTasksIssue(step: ReplayStep): string | null {
		if ((step.event.policyVersion ?? 1) < 2) return null;
		const anchor = this.additionAnchorIssue(step.branch, step.event.anchorId ?? null, step.index, step.previousIndex, step.event.policyVersion ?? 1);
		if (anchor) return anchor.message;
		const expected = (step.event.anchorId ?? "").trim();
		return step.event.state.tasks.every((task) => task.sourceAnchorId === expected)
			? null
			: "a new task does not cite the prompt that sourced it";
	}

	/** The same rule for the one task an add appends. */
	private sourcedAdditionIssue(step: ReplayStep): string | null {
		if ((step.event.policyVersion ?? 1) < 2) return null;
		const anchor = this.additionAnchorIssue(step.branch, step.event.anchorId ?? null, step.index, step.previousIndex, step.event.policyVersion ?? 1);
		if (anchor) return anchor.message;
		const added = step.event.state.tasks[step.event.state.tasks.length - 1];
		return added.sourceAnchorId === (step.event.anchorId ?? "").trim()
			? null
			: "the added task does not cite the prompt that sourced it";
	}

	/** The live check an addition shares: a fresh user prompt, cited as its source. */
	private liveAdditionIssue(
		view: ChecklistView,
		branch: readonly BranchEntry[],
		anchorId: string,
	): NextTransition | null {
		const previousIndex = branch.findIndex((entry) => entry.id === view.stateEntryId);
		const anchor = this.additionAnchorIssue(branch, anchorId, branch.length, previousIndex);
		return anchor ? this.nextFailure(anchor.code, anchor.message) : null;
	}

	/** Replay checks for a model amendment event and its inherited source. */
	private amendmentEventIssue(step: ReplayStep): string | null {
		const { previous, event } = step;
		if (!previous) return "amendment has no previous checklist";
		if ((event.policyVersion ?? 1) < 3) return "amendment transition requires the current policy";
		if (
			event.preReceiptId !== null ||
			event.ackReceiptEntryId !== null ||
			(event.replacedChecklist ?? null) !== null
		) {
			return "amendment carries metadata it does not own";
		}
		const relatedTaskId = event.relatedTaskId?.trim() ?? "";
		if (!relatedTaskId) return "amendment has no related task";
		const issue = this.amendmentIssue(previous, step.branch, step.index, relatedTaskId, event.reason ?? "", event.policyVersion ?? 1);
		if (issue) return issue.message;
		const related = previous.tasks.find((task) => task.taskId === relatedTaskId);
		if (!related || event.anchorId !== related.sourceAnchorId) {
			return "amendment anchor does not match its related task source";
		}
		const added = event.state.tasks[event.state.tasks.length - 1];
		if (!added || added.sourceAnchorId !== related.sourceAnchorId) {
			return "the amended task does not inherit its related task source";
		}
		return null;
	}

	/** An amendment cites an unfinished task whose source message is still latest. */
	private amendmentIssue(
		state: ChecklistState,
		branch: readonly BranchEntry[],
		index: number,
		taskId: string,
		reason: string,
		policy: ChecklistPolicyVersion = POLICY_VERSION,
	): { code: string; message: string } | null {
		if (!reason.trim()) {
			return {
				code: "REASON_REQUIRED",
				message: "An amendment needs a reason explaining how it relates to the originating request.",
			};
		}
		const related = state.tasks.find((task) => task.taskId === taskId);
		if (!related) return { code: "UNKNOWN_TASK", message: "No such task in this checklist." };
		if (related.status === "done" || related.status === "dismissed") {
			return {
				code: "AMEND_TASK_TERMINAL",
				message: "An amendment must cite an unfinished task.",
			};
		}
		const anchorId = related.sourceAnchorId;
		if (!anchorId) {
			return {
				code: "SCOPE_SOURCE_REQUIRED",
				message: "A legacy task has no source message to anchor an amendment; ask the user to add the task.",
			};
		}
		const anchorIndex = branch.findIndex((entry) => entry.id === anchorId);
		if (anchorIndex < 0 || anchorIndex >= index || !this.isAnchor(branch[anchorIndex], policy)) {
			return {
				code: "ANCHOR_INVALID",
				message: `Related task source ${JSON.stringify(anchorId)} names no ${SOURCE_MESSAGE} preceding this amendment on the active branch.`,
			};
		}
		const latestUserIndex = this.lastIndex(branch.slice(0, index), (entry) => this.isAnchor(entry, policy));
		if (latestUserIndex !== anchorIndex) {
			return {
				code: "ANCHOR_STALE",
				message: `An amendment's originating message must remain the latest ${SOURCE_MESSAGE} on this branch.`,
			};
		}
		return null;
	}

	private allowedActor(event: StateEvent): boolean {
		if (
			event.operation === "create" ||
			event.operation === "replace" ||
			event.operation === "add" ||
			event.operation === "amend" ||
			event.operation === "update" ||
			event.operation === "remove_task"
		) {
			return event.actor === "model";
		}
		if (event.operation === "complete") return event.actor === "gate";
		if (event.operation === "dismiss_task" || event.operation === "dismiss_list") {
			return event.actor === "user" || event.actor === "model";
		}
		return event.actor === "user";
	}

	private taskSetIssue(state: ChecklistState, min: number, max: number): string | null {
		if (state.tasks.length < min || state.tasks.length > max) return "task count is outside the limit";
		if (new Set(state.tasks.map((task) => task.taskId)).size !== state.tasks.length) return "duplicate task identity";
		if (state.tasks.some((task) => !task.title.trim())) return "empty task title";
		return null;
	}

	private taskTransitionIssue(previous: ChecklistState, next: ChecklistState, event: StateEvent): string | null {
		const countIssue = this.taskSetIssue(next, 1, MAX_TASKS);
		if (countIssue) return countIssue;
		if (event.operation === "add" || event.operation === "amend") {
			if (next.tasks.length !== previous.tasks.length + 1) return "add did not append exactly one task";
			if (!this.sameTasks(previous.tasks, next.tasks.slice(0, previous.tasks.length))) return "add changed an existing task";
			const added = next.tasks[next.tasks.length - 1];
			if (added.status !== "pending" || added.note !== null) return "added task is not pending and empty";
			return null;
		}
		if (event.operation === "remove_task") {
			if (next.tasks.length !== previous.tasks.length - 1) return "removal did not drop exactly one task";
			const kept = new Set(next.tasks.map((task) => task.taskId));
			const dropped = previous.tasks.filter((task) => !kept.has(task.taskId));
			if (dropped.length !== 1) return "removal dropped no task";
			if (dropped[0].status !== "done") return "removal dropped a task that was not done";
			const survivors = previous.tasks.filter((task) => task.taskId !== dropped[0].taskId);
			return this.sameTasks(survivors, next.tasks) ? null : "removal changed a surviving task";
		}
		if (next.tasks.length !== previous.tasks.length) return "transition changed the task count";
		if (!this.sameIdentities(previous.tasks, next.tasks)) return "transition changed task identities";
		const changed = next.tasks.filter((task, index) => JSON.stringify(task) !== JSON.stringify(previous.tasks[index]));
		if (event.operation === "update") {
			if (changed.length > 1) return "update changed more than one task";
			if (changed.some((task) => task.status === "dismissed")) return "update dismissed a task";
			return null;
		}
		if (event.operation === "dismiss_task") {
			if (changed.length !== 1) return "task dismissal must change exactly one task";
			const index = next.tasks.findIndex(
				(task, position) => JSON.stringify(task) !== JSON.stringify(previous.tasks[position]),
			);
			if (index < 0) return "task dismissal changed no task";
			if (previous.tasks[index].status === "dismissed") return "task was already dismissed";
			if (next.tasks[index].status !== "dismissed" || !next.tasks[index].note) return "malformed task dismissal";
			return null;
		}
		if (changed.length !== 0) return "transition changed tasks it does not own";
		return null;
	}

	private sameIdentities(left: ChecklistState["tasks"], right: ChecklistState["tasks"]): boolean {
		return left.every(
			(task, index) =>
				task.taskId === right[index].taskId &&
				task.title === right[index].title &&
				task.sourceAnchorId === right[index].sourceAnchorId,
		);
	}

	private sameTasks(left: ChecklistState["tasks"], right: ChecklistState["tasks"]): boolean {
		return JSON.stringify(left) === JSON.stringify(right);
	}

	private next(
		command: TransitionCommand,
		view: ChecklistView,
		branch: readonly BranchEntry[],
	): NextTransition {
		if (view.fault) return this.nextFailure("STATE_FAULT", view.fault);
		if (command.kind === "create") return this.create(command, view, branch);
		if (command.kind === "replace") return this.replace(command, view, branch);
		const state = view.state;
		if (!state) return this.nextFailure("NO_CHECKLIST", "No checklist is open on this branch.");
		if (command.kind === "hold") return this.hold(command, state);
		if (command.kind === "release") return this.release(command, state);
		if (command.kind === "dismissTask") return this.dismissTask(command, state, view, branch);
		if (command.kind === "dismissList") return this.dismissList(command, state, view, branch);
		if (state.phase !== "open") return this.nextFailure("NOT_OPEN", `Checklist is ${state.phase}.`);
		const reference = this.referenceIssue(state, command.checklistId, command.revision);
		if (reference) return this.nextFailure(reference.code, reference.message);
		if (command.kind === "add" || command.kind === "amend") return this.add(command, state, view, branch);
		if (command.kind === "removeTask") return this.removeTask(command, state);
		return this.update(command, state);
	}

	private create(
		command: Extract<TransitionCommand, { kind: "create" }>,
		view: ChecklistView,
		branch: readonly BranchEntry[],
	): NextTransition {
		if (view.state && (view.state.phase === "open" || view.state.phase === "held")) {
			return this.nextFailure("ALREADY_OPEN", "A checklist is already open on this branch.");
		}
		if (!view.acknowledged) return this.nextFailure("PRE_REQUIRED", this.contract.ackDenial());
		const addition = this.liveAdditionIssue(view, branch, command.anchorId);
		if (addition) return addition;
		const drafted = this.draftState(command.title, command.tasks, command.anchorId.trim());
		if (!drafted.state) return drafted.failure as NextTransition;
		const preReceiptId = this.freshReceipt(view);
		if (!preReceiptId) {
			return this.nextFailure("PRE_REQUIRED", "Call pre_checklist again before starting this checklist.");
		}
		return this.mutation(
			this.event("create", "model", null, drafted.state, preReceiptId, null, null, {
				anchorId: command.anchorId.trim(),
			}),
		);
	}

	private replace(
		command: Extract<TransitionCommand, { kind: "replace" }>,
		view: ChecklistView,
		branch: readonly BranchEntry[],
	): NextTransition {
		const state = view.state;
		if (!state) return this.nextFailure("NO_CHECKLIST", "No checklist is open on this branch.");
		if (state.phase !== "open" && state.phase !== "held") {
			return this.nextFailure("NOT_OPEN", `Checklist is ${state.phase}.`);
		}
		const addition = this.liveAdditionIssue(view, branch, command.anchorId);
		if (addition) return addition;
		const refused = this.modelReference(view, branch, command);
		if (refused) return refused;
		const drafted = this.draftState(command.title, command.tasks, command.anchorId.trim());
		if (!drafted.state) return drafted.failure as NextTransition;
		const preReceiptId = this.freshReceipt(view);
		if (!preReceiptId) {
			return this.nextFailure("PRE_REQUIRED", "Call pre_checklist again before replacing this checklist.");
		}
		return this.mutation(
			this.event("replace", "model", state, drafted.state, preReceiptId, command.reason.trim(), null, {
				anchorId: command.anchorId.trim(),
				replacedChecklist: this.replacedSnapshot(state),
			}),
		);
	}

	private add(
		command: Extract<TransitionCommand, { kind: "add" | "amend" }>,
		state: ChecklistState,
		view: ChecklistView,
		branch: readonly BranchEntry[],
	): NextTransition {
		if (state.tasks.length >= MAX_TASKS) {
			return this.nextFailure("TASK_LIMIT", `A checklist holds at most ${MAX_TASKS} tasks.`);
		}
		const title = command.title.trim();
		if (!title) return this.nextFailure("TITLE_REQUIRED", "A task needs a non-empty title.");
		if (command.kind === "amend") {
			const issue = this.amendmentIssue(state, branch, branch.length, command.taskId, command.reason);
			if (issue) return this.nextFailure(issue.code, issue.message);
			const related = state.tasks.find((task) => task.taskId === command.taskId);
			const anchorId = related?.sourceAnchorId ?? "";
			const next: ChecklistState = {
				...state,
				revision: state.revision + 1,
				tasks: [...state.tasks, { taskId: randomUUID(), title, status: "pending", note: null, sourceAnchorId: anchorId }],
			};
			return this.mutation(
				this.event("amend", "model", state, next, null, command.reason.trim(), null, {
					anchorId,
					relatedTaskId: command.taskId,
				}),
			);
		}
		const addition = this.liveAdditionIssue(view, branch, command.anchorId);
		if (addition) return addition;
		const anchorId = command.anchorId.trim();
		const next: ChecklistState = {
			...state,
			revision: state.revision + 1,
			tasks: [...state.tasks, { taskId: randomUUID(), title, status: "pending", note: null, sourceAnchorId: anchorId }],
		};
		return this.mutation(this.event("add", "model", state, next, null, null, null, { anchorId }));
	}

	private update(command: Extract<TransitionCommand, { kind: "update" }>, state: ChecklistState): NextTransition {
		const index = state.tasks.findIndex((task) => task.taskId === command.taskId);
		if (index < 0) return this.nextFailure("UNKNOWN_TASK", "No such task in this checklist.");
		const task = state.tasks[index];
		if (task.status === "dismissed") return this.nextFailure("TASK_DISMISSED", "The user dismissed this task.");
		const note = command.note === undefined ? task.note : command.note.trim() || null;
		if (command.status === "done" && !note) {
			return this.nextFailure("NOTE_REQUIRED", "Marking a task done requires a completion note.");
		}
		if (command.status === task.status && note === task.note) {
			return {
				details: {
					schema: SCHEMA,
					kind: "mutation",
					action: "update",
					eventId: `revision-${state.checklistId}-${state.revision}`,
					checklistId: state.checklistId,
					revision: state.revision,
					anchorId: null,
				},
				state,
			};
		}
		const tasks = state.tasks.map((candidate, position) =>
			position === index ? { ...candidate, status: command.status, note } : candidate,
		);
		const next: ChecklistState = { ...state, revision: state.revision + 1, tasks };
		return this.mutation(this.event("update", "model", state, next, null));
	}

	private removeTask(
		command: Extract<TransitionCommand, { kind: "removeTask" }>,
		state: ChecklistState,
	): NextTransition {
		const index = state.tasks.findIndex((task) => task.taskId === command.taskId);
		if (index < 0) return this.nextFailure("UNKNOWN_TASK", "No such task in this checklist.");
		if (state.tasks[index].status !== "done") {
			return this.nextFailure(
				"TASK_NOT_DONE",
				"Only a completed task can be removed; finish it, or dismiss it with a reason.",
			);
		}
		if (state.tasks.length <= 1) {
			return this.nextFailure("TASK_LIMIT", "A checklist keeps at least one task; dismiss the list instead.");
		}
		const tasks = state.tasks.filter((_task, position) => position !== index);
		const next: ChecklistState = { ...state, revision: state.revision + 1, tasks };
		return this.mutation(this.event("remove_task", "model", state, next, null));
	}

	private hold(command: Extract<TransitionCommand, { kind: "hold" }>, state: ChecklistState): NextTransition {
		if (state.phase !== "open") return this.nextFailure("NOT_OPEN", `Checklist is ${state.phase}.`);
		const reason = command.reason.trim();
		if (!reason) return this.nextFailure("REASON_REQUIRED", "A hold needs a reason.");
		const next: ChecklistState = { ...state, revision: state.revision + 1, phase: "held", holdReason: reason };
		return this.mutation(this.event("hold", "user", state, next, null, reason));
	}

	private release(command: Extract<TransitionCommand, { kind: "release" }>, state: ChecklistState): NextTransition {
		if (state.phase !== "held") return this.nextFailure("NOT_HELD", "The checklist is not held.");
		const next: ChecklistState = { ...state, revision: state.revision + 1, phase: "open", holdReason: null };
		return this.mutation(this.event("release", command.actor, state, next, null));
	}

	private dismissTask(
		command: Extract<TransitionCommand, { kind: "dismissTask" }>,
		state: ChecklistState,
		view: ChecklistView,
		branch: readonly BranchEntry[],
	): NextTransition {
		if (state.phase !== "open" && state.phase !== "held") {
			return this.nextFailure("NOT_OPEN", `Checklist is ${state.phase}.`);
		}
		if (command.actor === "model") {
			const refused = this.modelReference(view, branch, command);
			if (refused) return refused;
		}
		const index = state.tasks.findIndex((task) => task.taskId === command.taskId);
		if (index < 0) return this.nextFailure("UNKNOWN_TASK", "No such task in this checklist.");
		if (state.tasks[index].status === "dismissed") {
			return this.nextFailure("TASK_DISMISSED", "The task is already dismissed.");
		}
		const reason = command.reason.trim();
		if (!reason) return this.nextFailure("REASON_REQUIRED", "A dismissal needs a reason.");
		const tasks = state.tasks.map((task, position) =>
			position === index ? { ...task, status: "dismissed" as TaskStatus, note: reason } : task,
		);
		const next: ChecklistState = { ...state, revision: state.revision + 1, tasks };
		const extra = command.actor === "model" ? { anchorId: command.anchorId.trim() } : {};
		return this.mutation(this.event("dismiss_task", command.actor, state, next, null, reason, null, extra));
	}

	private dismissList(
		command: Extract<TransitionCommand, { kind: "dismissList" }>,
		state: ChecklistState,
		view: ChecklistView,
		branch: readonly BranchEntry[],
	): NextTransition {
		if (state.phase !== "open" && state.phase !== "held") {
			return this.nextFailure("NOT_OPEN", `Checklist is ${state.phase}.`);
		}
		if (command.actor === "model") {
			const refused = this.modelReference(view, branch, command);
			if (refused) return refused;
		}
		const reason = command.reason.trim();
		if (!reason) return this.nextFailure("REASON_REQUIRED", "A dismissal needs a reason.");
		const next: ChecklistState = { ...state, revision: state.revision + 1, phase: "dismissed", holdReason: reason };
		const extra = command.actor === "model" ? { anchorId: command.anchorId.trim() } : {};
		return this.mutation(this.event("dismiss_list", command.actor, state, next, null, reason, null, extra));
	}

	/** The reference and anchor a model dismissal or replacement must satisfy. */
	private modelReference(
		view: ChecklistView,
		branch: readonly BranchEntry[],
		command: { checklistId: string; revision: number; reason: string; anchorId: string },
	): NextTransition | null {
		const state = view.state;
		if (!state) return this.nextFailure("NO_CHECKLIST", "No checklist is open on this branch.");
		const reference = this.referenceIssue(state, command.checklistId, command.revision);
		if (reference) return this.nextFailure(reference.code, reference.message);
		if (!command.reason.trim()) {
			return this.nextFailure("REASON_REQUIRED", "A dismissal or replacement needs a reason.");
		}
		const stateIndex = branch.findIndex((entry) => entry.id === view.stateEntryId);
		const anchor = this.anchorIssue(branch, command.anchorId, branch.length, stateIndex);
		if (anchor) return this.nextFailure(anchor.code, anchor.message);
		return null;
	}

	/** A new list from a title and task titles, or the refusal it earns. */
	private draftState(
		title: string,
		tasks: string[],
		sourceAnchorId: string,
	): { state?: ChecklistState; failure?: NextTransition } {
		if (tasks.length < 1 || tasks.length > MAX_TASKS) {
			return { failure: this.nextFailure("TASK_LIMIT", `A checklist needs one to ${MAX_TASKS} tasks.`) };
		}
		const titles = tasks.map((value) => value.trim());
		if (titles.some((value) => !value)) {
			return { failure: this.nextFailure("TITLE_REQUIRED", "Every task needs a non-empty title.") };
		}
		const heading = title.trim();
		if (!heading) return { failure: this.nextFailure("TITLE_REQUIRED", "A checklist needs a non-empty title.") };
		return {
			state: {
				checklistId: randomUUID(),
				revision: 1,
				title: heading,
				phase: "open",
				tasks: titles.map((value) => ({
					taskId: randomUUID(),
					title: value,
					status: "pending",
					note: null,
					sourceAnchorId,
				})),
				holdReason: null,
			},
		};
	}

	/** The newest pre_checklist receipt this branch has not spent. */
	private freshReceipt(view: ChecklistView): string | null {
		return (
			[...view.branchPreReceiptIds]
				.reverse()
				.find((id) => !view.usedPreReceiptIds.includes(id)) ?? null
		);
	}

	/** What a replacement displaced, kept in the event that replaced it. */
	private replacedSnapshot(state: ChecklistState): ReplacedChecklist {
		return {
			checklistId: state.checklistId,
			revision: state.revision,
			title: state.title,
			phase: state.phase === "held" ? "held" : "open",
			holdReason: state.holdReason,
		};
	}

	private event(
		operation: StateEvent["operation"],
		actor: StateEvent["actor"],
		previous: ChecklistState | null,
		state: ChecklistState,
		preReceiptId: string | null,
		reason: string | null = null,
		ackReceiptEntryId: string | null = null,
		extra: Partial<StateEvent> = {},
	): StateEvent {
		return {
			schema: SCHEMA,
			policyVersion: POLICY_VERSION,
			eventId: randomUUID(),
			operation,
			actor,
			previousRevision: previous ? previous.revision : null,
			reason,
			preReceiptId,
			ackReceiptEntryId,
			anchorId: null,
			relatedTaskId: null,
			replacedChecklist: null,
			state,
			...extra,
		};
	}

	private mutation(event: StateEvent): NextTransition {
		const operation = event.operation === "create" || event.operation === "add" || event.operation === "amend" || event.operation === "update"
			? event.operation
			: "update";
		return {
			event,
			details: {
				schema: SCHEMA,
				kind: "mutation",
				action: operation,
				eventId: event.eventId,
				checklistId: event.state.checklistId,
				revision: event.state.revision,
				anchorId: event.anchorId ?? null,
			},
			state: event.state,
		};
	}

	private referenceIssue(
		state: ChecklistState,
		checklistId: string,
		revision: number,
	): { code: string; message: string } | null {
		if (state.checklistId !== checklistId) {
			return {
				code: "UNKNOWN_CHECKLIST",
				message: `No checklist ${JSON.stringify(checklistId)} on this branch; the current checklist is ${JSON.stringify(state.checklistId)} revision ${state.revision}.`,
			};
		}
		if (state.revision !== revision) {
			return {
				code: "STALE_REVISION",
				message: `Checklist ${state.checklistId} is at revision ${state.revision}, not ${revision}.`,
			};
		}
		return null;
	}

	private nextFailure(code: string, message: string): NextTransition {
		return {
			details: {
				schema: SCHEMA,
				kind: "error",
				code,
				message,
				checklistId: null,
				revision: null,
			},
		};
	}

	private failure(code: string, message: string, checklistId: string | null = null, revision: number | null = null): TransitionResult {
		return {
			ok: false,
			details: { schema: SCHEMA, kind: "error", code, message, checklistId, revision },
		};
	}

	private draftEntry(draft: unknown, index: number): BranchEntry {
		const value = this.record(draft) ?? {};
		const type = typeof value.type === "string" ? value.type : "custom";
		return {
			type,
			id: `draft-${index}`,
			customType: typeof value.customType === "string" ? value.customType : undefined,
			data: value.data,
			details: value.details,
			content: value.content,
			display: typeof value.display === "boolean" ? value.display : undefined,
			message: undefined,
		};
	}

	private preReceipts(entries: readonly BranchEntry[]): string[] {
		const ids: string[] = [];
		for (const entry of entries) {
			const receiptId = this.preReceiptId(entry);
			if (receiptId && !ids.includes(receiptId)) ids.push(receiptId);
		}
		return ids;
	}

	private preReceiptId(entry: BranchEntry): string | undefined {
		if (!this.isToolResult(entry) || entry.message?.toolName !== "pre_checklist" || entry.message.isError) {
			return undefined;
		}
		const details = this.record(entry.message.details);
		if (
			details?.schema === SCHEMA &&
			details.kind === "pre" &&
			typeof details.contractVersion === "number" &&
			details.contractVersion >= 1 &&
			details.contractVersion <= CONTRACT_VERSION &&
			typeof details.receiptId === "string"
		) {
			return details.receiptId;
		}
		return undefined;
	}

	private acknowledgements(
		branch: readonly BranchEntry[],
		state: ChecklistState | null,
		stateIndex: number,
		anchorIndex: number,
		latestWorkIndex: number,
	): Acknowledgement[] {
		const acks: Acknowledgement[] = [];
		for (let index = 0; index < branch.length; index += 1) {
			const entry = branch[index];
			if (!this.isToolResult(entry) || entry.message?.toolName !== "checklist" || entry.message.isError) continue;
			const details = this.record(entry.message.details);
			if (details?.schema !== SCHEMA || details.kind !== "ack") continue;
			if (typeof details.checklistId !== "string" || typeof details.revision !== "number") continue;
			const assistantIndex = this.assistantIndex(branch, entry);
			const sole = assistantIndex >= 0 && this.soleCallAt(branch, assistantIndex);
			const afterAnchor = anchorIndex < 0 || assistantIndex > anchorIndex;
			const afterWork = assistantIndex > latestWorkIndex && index > latestWorkIndex;
			const afterState = index > stateIndex;
			const matches = state !== null && state.checklistId === details.checklistId && state.revision === details.revision;
			const open = state !== null && (state.phase === "open" || state.phase === "held");
			const reason = !matches
				? "revision"
				: !open
					? "phase"
					: !sole
						? "not_sole_call"
						: !afterAnchor
							? "before_user"
							: !afterWork
								? "before_work"
								: !afterState
									? "before_state"
									: null;
			acks.push({
				receiptEntryId: entry.id,
				checklistId: details.checklistId,
				revision: details.revision,
				summary: typeof details.summary === "string" ? details.summary : "",
				valid: reason === null,
				reason,
			});
		}
		return acks;
	}

	private acknowledgesCurrentWork(branch: readonly BranchEntry[], view: ChecklistView, toolCallId: string): boolean {
		const stateIndex = this.lastIndex(branch, (entry) => {
			if (entry.type !== "custom" || entry.customType !== ChecklistContract.STATE_TYPE) return false;
			const event = this.stateEvent(entry).event;
			return event?.state.checklistId === view.state?.checklistId && event?.state.revision === view.state?.revision;
		});
		const assistantIndex = this.lastIndex(branch, (entry) => this.assistantHasCall(entry, toolCallId));
		if (assistantIndex < 0) return false;
		const anchorIndex = this.lastIndex(branch, (entry) => this.isUser(entry));
		const workIndex = this.latestWorkIndex(branch, anchorIndex);
		if (stateIndex >= 0 && assistantIndex <= stateIndex) return false;
		if (anchorIndex >= 0 && assistantIndex <= anchorIndex) return false;
		if (assistantIndex <= workIndex) return false;
		return true;
	}

	private soleCall(branch: readonly BranchEntry[], toolCallId: string): boolean {
		const index = this.lastIndex(branch, (entry) => this.assistantHasCall(entry, toolCallId));
		return index >= 0 && this.soleCallAt(branch, index);
	}

	private soleCallAt(branch: readonly BranchEntry[], index: number): boolean {
		const content = this.assistantContent(branch[index]);
		const calls = content.filter((part) => part.type === "toolCall");
		return calls.length === 1 && calls[0].name === "checklist";
	}

	private assistantHasCall(entry: BranchEntry, toolCallId: string): boolean {
		return this.assistantContent(entry).some((part) => part.type === "toolCall" && part.id === toolCallId);
	}

	private assistantContent(entry: BranchEntry): Array<Record<string, unknown>> {
		if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) {
			return [];
		}
		return entry.message.content.filter((part): part is Record<string, unknown> => this.record(part) !== undefined);
	}

	private assistantIndex(branch: readonly BranchEntry[], entry: BranchEntry): number {
		const toolCallId = entry.message?.toolCallId;
		if (typeof toolCallId !== "string") return -1;
		return this.lastIndex(branch, (candidate) => this.assistantHasCall(candidate, toolCallId));
	}

	private latestWorkIndex(branch: readonly BranchEntry[], anchorIndex: number): number {
		let latest = -1;
		for (let index = anchorIndex + 1; index < branch.length; index += 1) {
			const entry = branch[index];
			if (this.isToolResult(entry) && entry.message?.toolName !== "checklist" && entry.message?.toolName !== "pre_checklist") {
				latest = index;
			}
			if (this.isExtensionMessage(entry)) {
				latest = index;
			}
		}
		return latest;
	}

	private settleEvent(entry: BranchEntry): SettleEvent | null {
		if (entry.type !== "custom" || entry.customType !== ChecklistContract.SETTLE_TYPE) return null;
		const data = this.record(entry.data);
		if (
			!data ||
			data.schema !== SCHEMA ||
			typeof data.eventId !== "string" ||
			typeof data.checklistId !== "string" ||
			typeof data.revision !== "number" ||
			(data.decision !== "continue" && data.decision !== "unresolved") ||
			typeof data.reason !== "string"
		) {
			return null;
		}
		return {
			schema: SCHEMA,
			eventId: data.eventId,
			anchorId: typeof data.anchorId === "string" ? data.anchorId : null,
			checklistId: data.checklistId,
			revision: data.revision,
			decision: data.decision as SettleEvent["decision"],
			reason: data.reason as SettleEvent["reason"],
		};
	}

	private notices(branch: readonly BranchEntry[]): NoticeDetails[] {
		const notices: NoticeDetails[] = [];
		for (const entry of branch) {
			if (entry.type !== "custom_message" || entry.customType !== ChecklistContract.NOTICE_TYPE) continue;
			const details = this.record(entry.details);
			if (details?.schema !== SCHEMA || details.kind !== "notice") continue;
			notices.push({
				schema: SCHEMA,
				kind: "notice",
				anchorId: typeof details.anchorId === "string" ? details.anchorId : null,
				checklistId: typeof details.checklistId === "string" ? details.checklistId : null,
				revision: typeof details.revision === "number" ? details.revision : null,
				reason: typeof details.reason === "string" ? details.reason : "unknown",
			});
		}
		return notices;
	}

	private isToolResult(entry: BranchEntry): boolean {
		return entry.type === "message" && entry.message?.role === "toolResult";
	}

	private isUser(entry: BranchEntry): boolean {
		return entry.type === "message" && entry.message?.role === "user";
	}

	/** A message that can source checklist work: a user prompt, from policy 4 a system message, from policy 5 an extension message. */
	private isAnchor(entry: BranchEntry, policy: ChecklistPolicyVersion = POLICY_VERSION): boolean {
		if (this.isUser(entry)) return true;
		if (policy >= 4 && entry.type === "message" && entry.message?.role === "system") return true;
		return policy >= 5 && this.isExtensionMessage(entry);
	}

	/** A message another extension delivered into context; this extension's own notices never count. */
	private isExtensionMessage(entry: BranchEntry): boolean {
		return entry.type === "custom_message" && entry.customType !== ChecklistContract.NOTICE_TYPE;
	}

	private lastIndex(entries: readonly BranchEntry[], predicate: (entry: BranchEntry) => boolean): number {
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			if (predicate(entries[index])) return index;
		}
		return -1;
	}

	private record(value: unknown): Record<string, unknown> | undefined {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		return value as Record<string, unknown>;
	}
}
