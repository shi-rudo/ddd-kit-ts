import { describe, expect, it, vi } from "vite-plus/test";
import {
	type AggregateIdentity,
	encodeAggregateIdentity,
} from "../domain/aggregate/aggregate-identity";
import {
	createDomainEvent,
	type DomainEvent,
} from "../domain/event/domain-event";
import type { EventCommitCandidate } from "../messaging/committed-event";
import { InMemoryOutbox } from "../messaging/outbox/outbox";
import type {
	DeadLetterRecord,
	FailedOutboxDelivery,
	Outbox,
	OutboxPostponement,
	OutboxRecord,
	TrackedOutboxRecord,
} from "../messaging/outbox/ports";
import { InMemoryTransactionScope } from "../persistence/repository/adapters/in-memory-transaction-scope";
import type { InMemoryTransaction } from "../persistence/repository/in-memory-transaction";
import {
	createOutboxContractTests,
	type OutboxContractHarness,
} from "./outbox-contract";

type TestEvent = DomainEvent<"ThingHappened", { n: number }>;

type ReportedRecord = Pick<
	OutboxRecord<TestEvent>,
	"dispatchId" | "claimToken"
>;

const MAX_ATTEMPTS = 3;
const COMMIT_SIZE_TEST =
	"rejects an event whose commit size differs from the stored events of its commit";
const BELOW_THE_HEAD_TEST = "rejects a new event below the source head";
const REUSED_ID_TEST =
	"rejects an event id that is reused for another source, sequence, or commit size";
const ROLLBACK = Symbol("rollback");

/** An outbox whose rollback keeps the writes: the rollback tests must reject it. */
class OutboxKeepingRolledBackWrites extends InMemoryOutbox<TestEvent> {
	override beginTransaction(): InMemoryTransaction {
		const transaction = super.beginTransaction();
		return {
			commit: () => transaction.commit(),
			rollback: () => transaction.commit(),
		};
	}
}

/** An outbox whose `add` revives a dead letter: the requeue tests must reject it. */
class OutboxRequeuingOnAdd extends InMemoryOutbox<TestEvent> {
	override async add(
		events: ReadonlyArray<EventCommitCandidate<TestEvent>>,
	): Promise<void> {
		await super.add(events);
		await this.requeueDeadLetters(events.map(({ event }) => event.eventId));
	}
}

/** A port-legal outbox without the eventId dedupe: it rejects an exact retry of add. */
class OutboxRejectingAnExactRetry extends InMemoryOutbox<TestEvent> {
	private readonly addedIds = new Set<string>();

	override async add(
		events: ReadonlyArray<EventCommitCandidate<TestEvent>>,
	): Promise<void> {
		for (const { event } of events) {
			if (this.addedIds.has(event.eventId)) {
				throw new Error(`event ${event.eventId} is already in the outbox`);
			}
		}
		await super.add(events);
		for (const { event } of events) this.addedIds.add(event.eventId);
	}
}

type Candidate = EventCommitCandidate<TestEvent>;

/** Tells if a candidate breaks one source rule against an earlier candidate. */
type BreaksRule = (candidate: Candidate, earlier: Candidate) => boolean;

const sameSource: BreaksRule = (candidate, earlier) =>
	encodeAggregateIdentity(candidate.source) ===
	encodeAggregateIdentity(earlier.source);

const hasAnotherCommitSize: BreaksRule = (candidate, earlier) =>
	sameSource(candidate, earlier) &&
	candidate.event.eventId !== earlier.event.eventId &&
	candidate.position.aggregateVersion === earlier.position.aggregateVersion &&
	candidate.position.commitSize !== earlier.position.commitSize;

const isBelowTheHead: BreaksRule = (candidate, earlier) =>
	sameSource(candidate, earlier) &&
	candidate.event.eventId !== earlier.event.eventId &&
	candidate.position.aggregateVersion < earlier.position.aggregateVersion;

const reusesTheIdForAnotherSource: BreaksRule = (candidate, earlier) =>
	candidate.event.eventId === earlier.event.eventId &&
	!sameSource(candidate, earlier);

const reusesTheIdForAnotherSequence: BreaksRule = (candidate, earlier) =>
	candidate.event.eventId === earlier.event.eventId &&
	sameSource(candidate, earlier) &&
	candidate.position.commitSequence !== earlier.position.commitSequence;

const reusesTheIdForAnotherCommitSize: BreaksRule = (candidate, earlier) =>
	candidate.event.eventId === earlier.event.eventId &&
	sameSource(candidate, earlier) &&
	candidate.position.commitSequence === earlier.position.commitSequence &&
	candidate.position.commitSize !== earlier.position.commitSize;

/** An outbox that drops a candidate that breaks the rule, and reports no error. */
class OutboxDroppingAConflict extends InMemoryOutbox<TestEvent> {
	private readonly accepted: Candidate[] = [];

	constructor(private readonly breaksRule: BreaksRule) {
		super({ maxDeliveryAttempts: MAX_ATTEMPTS });
	}

	override async add(events: ReadonlyArray<Candidate>): Promise<void> {
		const conflicts = events.filter((candidate) =>
			this.accepted.some((earlier) => this.breaksRule(candidate, earlier)),
		);
		await this.handleConflicts(conflicts);
		const rest = events.filter((candidate) => !conflicts.includes(candidate));
		await super.add(rest);
		this.accepted.push(...rest);
	}

	protected async handleConflicts(
		_conflicts: ReadonlyArray<Candidate>,
	): Promise<void> {}
}

/**
 * An outbox that writes a record of the source before it rejects the conflict.
 * It writes outside the transaction, so the rollback does not hide the record.
 */
class OutboxWritingBeforeItRejects extends OutboxDroppingAConflict {
	override beginTransaction(): InMemoryTransaction {
		const transaction = super.beginTransaction();
		return {
			commit: () => transaction.commit(),
			rollback: () => transaction.commit(),
		};
	}

	protected override async handleConflicts(
		conflicts: ReadonlyArray<Candidate>,
	): Promise<void> {
		for (const { event, source } of conflicts) {
			await InMemoryOutbox.prototype.add.call(this, [
				{
					event: { ...event, eventId: `${event.eventId}-written` },
					source,
					position: { aggregateVersion: 100, commitSequence: 0, commitSize: 1 },
				},
			]);
			throw new Error("conflict");
		}
	}
}

/** An outbox that requeues every dead letter: the requeue tests must reject it. */
class OutboxRequeuingEveryDeadLetter extends InMemoryOutbox<TestEvent> {
	override async requeueDeadLetters(): Promise<void> {
		const deadLetters = await this.deadLetters();
		await super.requeueDeadLetters(deadLetters.map((r) => r.dispatchId));
	}
}

/** An outbox that finalizes a requeued record again: the requeue tests must reject it. */
class OutboxRefinalizingARequeue extends InMemoryOutbox<TestEvent> {
	private readonly requeuedIds = new Set<string>();

	override async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
	): Promise<void> {
		await super.requeueDeadLetters(dispatchIds);
		for (const id of dispatchIds) this.requeuedIds.add(id);
	}

	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending(limit);
		return pending.map((record) =>
			this.requeuedIds.has(record.dispatchId)
				? {
						...record,
						position: {
							...record.position,
							previousEventfulAggregateVersion:
								record.position.aggregateVersion,
						},
					}
				: record,
		);
	}
}

/** An outbox without the requeue method: the suite must name the gap. */
class OutboxWithoutRequeue extends InMemoryOutbox<TestEvent> {
	override requeueDeadLetters =
		undefined as unknown as InMemoryOutbox<TestEvent>["requeueDeadLetters"];
}

/** An outbox without the postpone method: the suite must name the gap. */
class OutboxWithoutPostpone extends InMemoryOutbox<TestEvent> {
	override postpone =
		undefined as unknown as InMemoryOutbox<TestEvent>["postpone"];
}

/** An outbox without the moveToDeadLetters method: the suite must name the gap. */
class OutboxWithoutMoveToDeadLetters extends InMemoryOutbox<TestEvent> {
	override moveToDeadLetters =
		undefined as unknown as InMemoryOutbox<TestEvent>["moveToDeadLetters"];
}

/** An outbox without the releaseClaims method: the suite must name the gap. */
class OutboxWithoutReleaseClaims extends InMemoryOutbox<TestEvent> {
	override releaseClaims =
		undefined as unknown as InMemoryOutbox<TestEvent>["releaseClaims"];
}

/** An outbox without the property claimLeaseMs: the suite must name the gap. */
class OutboxWithoutClaimLease extends InMemoryOutbox<TestEvent> {
	constructor() {
		super({ maxDeliveryAttempts: MAX_ATTEMPTS });
		delete (this as { claimLeaseMs?: unknown }).claimLeaseMs;
	}
}

/**
 * A claiming reference: `getPending` hides each record that it returned until
 * `expireClaims` runs, as a lease hides it until the lease ends. It also hides
 * each later record of a source while a claim holds an earlier record. Each
 * claim has a new token, and `markFailed`, `postpone`, `moveToDeadLetters`,
 * and `releaseClaims` accept only the newest token of a record. An accepted
 * postponement or release ends the claim.
 */
class ClaimingInMemoryOutbox extends InMemoryOutbox<TestEvent> {
	override readonly claimLeaseMs: number | undefined = 60_000;
	private readonly claimed = new Set<string>();
	private readonly newestClaimTokens = new Map<string, string>();
	private claims = 0;

	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const claimable = this.claimable(await super.getPending());
		const page =
			limit === undefined ? claimable : claimable.slice(0, Math.max(0, limit));
		return page.map((record) => {
			this.claims += 1;
			const claimToken = String(this.claims);
			this.claimed.add(record.dispatchId);
			this.newestClaimTokens.set(record.dispatchId, claimToken);
			return { ...record, claimToken };
		});
	}

	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (this.newestClaimToken(record.dispatchId) !== record.claimToken) {
			return undefined;
		}
		return super.markFailed(record, failure);
	}

	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		if (this.newestClaimToken(record.dispatchId) !== record.claimToken) return;
		await super.postpone(record, postponement);
		this.endClaim(record.dispatchId);
	}

	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (this.newestClaimToken(record.dispatchId) !== record.claimToken) {
			return undefined;
		}
		return super.moveToDeadLetters(record, failure);
	}

	override async releaseClaims(
		records: ReadonlyArray<ReportedRecord>,
	): Promise<void> {
		for (const { dispatchId, claimToken } of records) {
			if (this.newestClaimToken(dispatchId) === claimToken) {
				this.endClaim(dispatchId);
			}
		}
	}

	protected endClaim(dispatchId: string): void {
		this.claimed.delete(dispatchId);
	}

	protected newestClaimToken(dispatchId: string): string | undefined {
		return this.newestClaimTokens.get(dispatchId);
	}

	protected claimable(
		pending: ReadonlyArray<TrackedOutboxRecord<TestEvent>>,
	): ReadonlyArray<TrackedOutboxRecord<TestEvent>> {
		const heldSources = new Set<string>();
		const claimable: Array<TrackedOutboxRecord<TestEvent>> = [];
		for (const record of pending) {
			const source = encodeAggregateIdentity(record.source);
			if (this.isClaimed(record)) heldSources.add(source);
			else if (!heldSources.has(source)) claimable.push(record);
		}
		return claimable;
	}

	/** A requeue returns the record to pending, so it ends the old claim. */
	override async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
	): Promise<void> {
		const deadLetters = new Set(
			(await this.deadLetters()).map((record) => record.dispatchId),
		);
		await super.requeueDeadLetters(dispatchIds);
		for (const id of dispatchIds) {
			this.claimed.delete(id);
			if (deadLetters.has(id)) this.endClaimToken(id);
		}
	}

	protected endClaimToken(dispatchId: string): void {
		this.newestClaimTokens.delete(dispatchId);
	}

	protected isClaimed(
		record: Pick<OutboxRecord<TestEvent>, "dispatchId">,
	): boolean {
		return this.claimed.has(record.dispatchId);
	}

	expireClaims(): void {
		this.claimed.clear();
	}
}

/** A claiming outbox whose release keeps the claims. */
class OutboxKeepingTheReleasedClaims extends ClaimingInMemoryOutbox {
	override async releaseClaims(): Promise<void> {}
}

/** A claiming outbox that ends the newest claim for the release of a replaced claim. */
class OutboxReleasingAReplacedClaim extends ClaimingInMemoryOutbox {
	override async releaseClaims(
		records: ReadonlyArray<ReportedRecord>,
	): Promise<void> {
		for (const { dispatchId } of records) this.endClaim(dispatchId);
	}
}

/** An outbox that counts an attempt for a release. */
class OutboxCountingAnAttemptForARelease extends InMemoryOutbox<TestEvent> {
	override async releaseClaims(
		records: ReadonlyArray<ReportedRecord>,
	): Promise<void> {
		for (const record of records) {
			await super.markFailed(record, { redeliveryDelayMs: 0 });
		}
	}
}

/** An outbox whose release ends the redelivery delay of a record. */
class OutboxEndingTheDelayAtARelease extends InMemoryOutbox<TestEvent> {
	override async releaseClaims(
		records: ReadonlyArray<ReportedRecord>,
	): Promise<void> {
		for (const record of records) {
			await super.postpone(record, { redeliveryDelayMs: 0 });
		}
	}
}

/** An outbox whose release returns a dead letter to pending. */
class OutboxRevivingADeadLetterAtARelease extends InMemoryOutbox<TestEvent> {
	override async releaseClaims(
		records: ReadonlyArray<ReportedRecord>,
	): Promise<void> {
		await super.requeueDeadLetters(records.map((record) => record.dispatchId));
	}
}

/** A claiming outbox that accepts the failure report of a replaced claim. */
class OutboxAcceptingTheReportOfAReplacedClaim extends ClaimingInMemoryOutbox {
	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		return super.markFailed(
			{ ...record, claimToken: this.newestClaimToken(record.dispatchId) },
			failure,
		);
	}
}

/** A claiming outbox that accepts a failure report for a claim that a requeue ended. */
class OutboxKeepingAClaimThroughARequeue extends ClaimingInMemoryOutbox {
	protected override endClaimToken(): void {}
}

/** A claiming outbox that drops a failure report after the end of its claim. */
class OutboxCountingOnlyALiveClaim extends ClaimingInMemoryOutbox {
	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (!this.isClaimed(record)) return undefined;
		return super.markFailed(record, failure);
	}
}

/** A claiming outbox that accepts the move to the dead letters of a replaced claim. */
class OutboxAcceptingTheMoveOfAReplacedClaim extends ClaimingInMemoryOutbox {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		return super.moveToDeadLetters(
			{ ...record, claimToken: this.newestClaimToken(record.dispatchId) },
			failure,
		);
	}
}

/** A claiming outbox that counts an attempt for the move of a claim that is not the newest. */
class OutboxCountingTheMoveOfAnOldClaim extends ClaimingInMemoryOutbox {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (this.newestClaimToken(record.dispatchId) !== record.claimToken) {
			// The method of the reference: it counts for each token.
			await InMemoryOutbox.prototype.markFailed.call(this, record, {
				...failure,
				redeliveryDelayMs: 0,
			});
			return undefined;
		}
		return super.moveToDeadLetters(record, failure);
	}
}

/** A claiming outbox that drops a move to the dead letters after the end of its claim. */
class OutboxMovingOnlyForALiveClaim extends ClaimingInMemoryOutbox {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (!this.isClaimed(record)) return undefined;
		return super.moveToDeadLetters(record, failure);
	}
}

/** A claiming outbox that keeps the claim of a postponed record. */
class OutboxKeepingAClaimThroughAPostponement extends ClaimingInMemoryOutbox {
	protected override endClaim(): void {}
}

/** A claiming outbox that accepts the postponement of a replaced claim. */
class OutboxAcceptingThePostponementOfAReplacedClaim extends ClaimingInMemoryOutbox {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		return super.postpone(
			{ ...record, claimToken: this.newestClaimToken(record.dispatchId) },
			postponement,
		);
	}
}

/** A claiming outbox that ends the newest claim for the postponement of a replaced claim. */
class OutboxEndingTheNewestClaimForAReplacedClaim extends ClaimingInMemoryOutbox {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		if (this.newestClaimToken(record.dispatchId) !== record.claimToken) {
			this.endClaim(record.dispatchId);
			return;
		}
		return super.postpone(record, postponement);
	}
}

/** A claiming outbox that counts the postponement of a claim that is not the newest. */
class OutboxCountingThePostponementOfAnOldClaim extends ClaimingInMemoryOutbox {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		if (this.newestClaimToken(record.dispatchId) !== record.claimToken) {
			// The method of the reference: it counts and does not end the claim.
			return InMemoryOutbox.prototype.postpone.call(this, record, {
				redeliveryDelayMs: 0,
			});
		}
		return super.postpone(record, postponement);
	}
}

/** An outbox that counts a failure or a postponement and holds back nothing. */
class OutboxIgnoringTheRedeliveryDelay extends InMemoryOutbox<TestEvent> {
	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		return super.markFailed(record, { ...failure, redeliveryDelayMs: 0 });
	}

	override async postpone(record: ReportedRecord): Promise<void> {
		return super.postpone(record, { redeliveryDelayMs: 0 });
	}
}

/**
 * Keeps its own set of delayed records in place of the redelivery delay of
 * the reference, so that a subclass can break one rule of the delay.
 */
class OutboxWithItsOwnDelayedRecords extends InMemoryOutbox<TestEvent> {
	protected readonly delayedIds = new Set<string>();

	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (failure.redeliveryDelayMs > 0) this.delayedIds.add(record.dispatchId);
		return super.markFailed(record, { ...failure, redeliveryDelayMs: 0 });
	}

	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		if (postponement.redeliveryDelayMs > 0) {
			this.delayedIds.add(record.dispatchId);
		}
		return super.postpone(record, { redeliveryDelayMs: 0 });
	}
}

/** An outbox that returns the later records of a source while an earlier record waits. */
class OutboxHoldingBackOnlyTheFailedRecord extends OutboxWithItsOwnDelayedRecords {
	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending();
		return pending
			.filter((record) => !this.delayedIds.has(record.dispatchId))
			.slice(0, limit);
	}
}

/** An outbox that returns nothing while a record of any source waits. */
class OutboxStoppingEverySourceForARedeliveryDelay extends OutboxWithItsOwnDelayedRecords {
	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending();
		return pending.some((record) => this.delayedIds.has(record.dispatchId))
			? []
			: pending.slice(0, limit);
	}
}

/** An outbox that fills the page of a poll first and then removes the records that wait. */
class OutboxCountingADelayedRecordAgainstTheLimit extends OutboxWithItsOwnDelayedRecords {
	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const page = await super.getPending(limit);
		const delayedSources = new Set<string>();
		return page.filter((record) => {
			const source = `${record.source.aggregateType}/${record.source.aggregateId}`;
			if (this.delayedIds.has(record.dispatchId)) delayedSources.add(source);
			return !delayedSources.has(source);
		});
	}
}

/** An outbox that holds back a requeued record again. */
class OutboxKeepingTheRedeliveryDelayThroughARequeue extends InMemoryOutbox<TestEvent> {
	override async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
	): Promise<void> {
		await super.requeueDeadLetters(dispatchIds);
		for (const dispatchId of dispatchIds) {
			await super.markFailed({ dispatchId }, { redeliveryDelayMs: 3_600_000 });
		}
	}
}

const isValidRedeliveryDelay = (redeliveryDelayMs: number): boolean =>
	Number.isFinite(redeliveryDelayMs) && redeliveryDelayMs >= 0;

/** An outbox that reads a failure report without a valid redelivery delay as a delay of 0. */
class OutboxAcceptingAFailureReportWithoutADelay extends InMemoryOutbox<TestEvent> {
	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		return super.markFailed(
			record,
			isValidRedeliveryDelay(failure.redeliveryDelayMs)
				? failure
				: { ...failure, redeliveryDelayMs: 0 },
		);
	}
}

/** An outbox that counts the attempt of a failure report that it rejects. */
class OutboxCountingARejectedFailureReport extends InMemoryOutbox<TestEvent> {
	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		if (isValidRedeliveryDelay(failure.redeliveryDelayMs)) {
			return super.markFailed(record, failure);
		}
		await super.markFailed(record, { ...failure, redeliveryDelayMs: 0 });
		throw new RangeError("the redelivery delay is not valid");
	}
}

/** An outbox that counts an attempt for a postponement. */
class OutboxCountingAnAttemptForAPostponement extends InMemoryOutbox<TestEvent> {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		await super.postpone(record, postponement);
		await super.markFailed(record, {
			redeliveryDelayMs: postponement.redeliveryDelayMs,
		});
	}
}

/** An outbox that holds back a postponed record and counts no postponement. */
class OutboxNotCountingAPostponement extends InMemoryOutbox<TestEvent> {
	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending(limit);
		return pending.map((record) => ({ ...record, postponements: 0 }));
	}
}

/** An outbox that sets the attempt count of a record to 0 at a postponement. */
class OutboxForgettingTheAttemptCountAtAPostponement extends InMemoryOutbox<TestEvent> {
	private readonly postponedIds = new Set<string>();

	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		await super.postpone(record, postponement);
		this.postponedIds.add(record.dispatchId);
	}

	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending(limit);
		return pending.map((record) =>
			this.postponedIds.has(record.dispatchId)
				? { ...record, attempts: 0 }
				: record,
		);
	}
}

/**
 * Keeps its own postponement count in place of the count of the reference,
 * so that a subclass can break one rule of the count.
 */
class OutboxWithItsOwnPostponementCount extends InMemoryOutbox<TestEvent> {
	protected readonly postponementCounts = new Map<string, number>();

	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		await super.postpone(record, postponement);
		this.postponementCounts.set(
			record.dispatchId,
			(this.postponementCounts.get(record.dispatchId) ?? 0) + 1,
		);
	}

	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending(limit);
		return pending.map((record) => ({
			...record,
			postponements: this.postponementCounts.get(record.dispatchId) ?? 0,
		}));
	}

	override async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
	): Promise<void> {
		const deadLetters = new Set(
			(await this.deadLetters()).map((record) => record.dispatchId),
		);
		await super.requeueDeadLetters(dispatchIds);
		for (const id of dispatchIds) {
			if (deadLetters.has(id)) this.forgetPostponements(id);
		}
	}

	protected forgetPostponements(dispatchId: string): void {
		this.postponementCounts.delete(dispatchId);
	}
}

/** An outbox that sets the postponement count of a record to 0 at a failure report. */
class OutboxForgettingThePostponementCountAtAFailureReport extends OutboxWithItsOwnPostponementCount {
	override async markFailed(
		record: ReportedRecord,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		this.forgetPostponements(record.dispatchId);
		return super.markFailed(record, failure);
	}
}

/** An outbox that keeps the postponement count of a record through a requeue. */
class OutboxKeepingThePostponementCountThroughARequeue extends OutboxWithItsOwnPostponementCount {
	protected override forgetPostponements(): void {}
}

/** An outbox that reads a postponement without a valid redelivery delay as a delay of 0. */
class OutboxAcceptingAPostponementWithoutADelay extends InMemoryOutbox<TestEvent> {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		return super.postpone(
			record,
			isValidRedeliveryDelay(postponement.redeliveryDelayMs)
				? postponement
				: { redeliveryDelayMs: 0 },
		);
	}
}

/** An outbox that counts a postponement that it rejects. */
class OutboxCountingARejectedPostponement extends InMemoryOutbox<TestEvent> {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		if (isValidRedeliveryDelay(postponement.redeliveryDelayMs)) {
			return super.postpone(record, postponement);
		}
		await super.postpone(record, { redeliveryDelayMs: 0 });
		throw new RangeError("the redelivery delay is not valid");
	}
}

/** An outbox that holds back the record of a postponement that it rejects. */
class OutboxHoldingBackForARejectedPostponement extends InMemoryOutbox<TestEvent> {
	private rejected = false;

	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		if (isValidRedeliveryDelay(postponement.redeliveryDelayMs)) {
			return super.postpone(record, postponement);
		}
		this.rejected = true;
		throw new RangeError("the redelivery delay is not valid");
	}

	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		return this.rejected ? [] : super.getPending(limit);
	}
}

/** An outbox whose postponement returns a dead letter to pending. */
class OutboxRequeuingOnAPostponement extends InMemoryOutbox<TestEvent> {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		await this.requeueDeadLetters([record.dispatchId]);
		return super.postpone(record, postponement);
	}
}

/** An outbox whose postponement clears a dead letter. */
class OutboxClearingADeadLetterOnAPostponement extends InMemoryOutbox<TestEvent> {
	override async postpone(
		record: ReportedRecord,
		postponement: OutboxPostponement,
	): Promise<void> {
		await this.markDispatched([record.dispatchId]);
		return super.postpone(record, postponement);
	}
}

/** A claiming outbox that returns a later record of a source while a claim holds an earlier one. */
class OutboxClaimingPastAHeldRecord extends ClaimingInMemoryOutbox {
	protected override claimable(
		pending: ReadonlyArray<TrackedOutboxRecord<TestEvent>>,
	): ReadonlyArray<TrackedOutboxRecord<TestEvent>> {
		return pending.filter((record) => !this.isClaimed(record));
	}
}

class OutboxHoldingOnlyTheNextRecord extends ClaimingInMemoryOutbox {
	protected override claimable(
		pending: ReadonlyArray<TrackedOutboxRecord<TestEvent>>,
	): ReadonlyArray<TrackedOutboxRecord<TestEvent>> {
		const predecessorIsClaimed = new Map<string, boolean>();
		const claimable: Array<TrackedOutboxRecord<TestEvent>> = [];
		for (const record of pending) {
			const source = encodeAggregateIdentity(record.source);
			const claimed = this.isClaimed(record);
			if (!claimed && predecessorIsClaimed.get(source) !== true) {
				claimable.push(record);
			}
			predecessorIsClaimed.set(source, claimed);
		}
		return claimable;
	}
}

class OutboxHoldingByAggregateVersion extends ClaimingInMemoryOutbox {
	protected override claimable(
		pending: ReadonlyArray<TrackedOutboxRecord<TestEvent>>,
	): ReadonlyArray<TrackedOutboxRecord<TestEvent>> {
		const claimedVersions = new Map<string, number>();
		const claimable: Array<TrackedOutboxRecord<TestEvent>> = [];
		for (const record of pending) {
			const source = encodeAggregateIdentity(record.source);
			const version = record.position.aggregateVersion;
			const claimedVersion = claimedVersions.get(source);
			if (this.isClaimed(record)) {
				if (claimedVersion === undefined) claimedVersions.set(source, version);
			} else if (claimedVersion === undefined || version <= claimedVersion) {
				claimable.push(record);
			}
		}
		return claimable;
	}
}

/** A port-legal outbox that returns one record per poll. */
class OutboxWithShortPages extends InMemoryOutbox<TestEvent> {
	override async getPending(): Promise<
		ReadonlyArray<TrackedOutboxRecord<TestEvent>>
	> {
		return super.getPending(1);
	}
}

/** An outbox that returns a requeued record last: the requeue tests must reject it. */
class OutboxRequeuingAtTheTail extends InMemoryOutbox<TestEvent> {
	private readonly requeuedIds = new Set<string>();

	override async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
	): Promise<void> {
		await super.requeueDeadLetters(dispatchIds);
		for (const id of dispatchIds) this.requeuedIds.add(id);
	}

	override async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<TestEvent>>> {
		const pending = await super.getPending();
		const isRequeued = (record: TrackedOutboxRecord<TestEvent>) =>
			this.requeuedIds.has(record.dispatchId);
		return [
			...pending.filter((record) => !isRequeued(record)),
			...pending.filter(isRequeued),
		].slice(0, limit);
	}
}

/** An outbox whose move to the dead letters is a failure report. */
class OutboxMovingToTheDeadLettersAtTheCeiling extends InMemoryOutbox<TestEvent> {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		return super.markFailed(record, { ...failure, redeliveryDelayMs: 0 });
	}
}

/** An outbox that counts no attempt for a move to the dead letters. */
class OutboxMovingToTheDeadLettersWithoutACount extends InMemoryOutbox<TestEvent> {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		const deadLetter = await super.moveToDeadLetters(record, failure);
		return deadLetter && { ...deadLetter, attempts: deadLetter.attempts - 1 };
	}
}

/** An outbox whose move to the dead letters drops the attempts of the earlier failure reports. */
class OutboxMovingToTheDeadLettersWithOneAttempt extends InMemoryOutbox<TestEvent> {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		const deadLetter = await super.moveToDeadLetters(record, failure);
		return deadLetter && { ...deadLetter, attempts: 1 };
	}
}

/** An outbox that returns the dead letter again for each later move. */
class OutboxRepeatingTheMoveToTheDeadLetters extends InMemoryOutbox<TestEvent> {
	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		const deadLetters = await this.deadLetters();
		return (
			deadLetters.find(
				(deadLetter) => deadLetter.dispatchId === record.dispatchId,
			) ?? super.moveToDeadLetters(record, failure)
		);
	}
}

/** An outbox whose requeue ignores a record that a move dead-lettered. */
class OutboxNotRequeuingAMovedRecord extends InMemoryOutbox<TestEvent> {
	private readonly movedIds = new Set<string>();

	override async moveToDeadLetters(
		record: ReportedRecord,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<TestEvent> | undefined> {
		this.movedIds.add(record.dispatchId);
		return super.moveToDeadLetters(record, failure);
	}

	override async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
	): Promise<void> {
		return super.requeueDeadLetters(
			dispatchIds.filter((id) => !this.movedIds.has(id)),
		);
	}
}

function createInMemoryHarness(
	createOutbox = () =>
		new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: MAX_ATTEMPTS }),
): OutboxContractHarness<TestEvent> {
	return {
		createEnvironment: async () => {
			const outbox = createOutbox();
			const scope = new InMemoryTransactionScope([outbox]);
			const rolledBack = (write: () => Promise<void>) =>
				scope
					.transactional(async () => {
						await write();
						throw ROLLBACK;
					})
					.catch((error: unknown) => {
						if (error !== ROLLBACK) throw error;
					});
			return {
				outbox,
				addCommitted: (events) => scope.transactional(() => outbox.add(events)),
				addRolledBack: (events) => rolledBack(() => outbox.add(events)),
				endEventSourcesCommitted: (sources) =>
					scope.transactional(() => outbox.endEventSources(sources)),
				endEventSourcesRolledBack: (sources) =>
					rolledBack(() => outbox.endEventSources(sources)),
			};
		},
		createEvent: (seed) =>
			createDomainEvent(
				"ThingHappened",
				{ n: seed },
				{ eventId: `evt-${seed}` },
			),
		failuresToDeadLetter: MAX_ATTEMPTS,
		// The in-memory reference dedupes on eventId and does not claim.
		dedupesOnEventId: true,
		providesRolledBackAdds: true,
		providesRolledBackEnds: true,
	};
}

/** The in-memory reference behind the plain `Outbox` port, without dispatch tracking. */
function createPlainOutboxHarness(): OutboxContractHarness<TestEvent> {
	const harness = createInMemoryHarness();
	return {
		...harness,
		createEnvironment: async () => {
			const environment = await harness.createEnvironment();
			const outbox = environment.outbox;
			const plainOutbox: Outbox<TestEvent, never> = {
				add: (events, tx) => outbox.add(events, tx),
				endEventSources: (sources, tx) => outbox.endEventSources(sources, tx),
				getPending: (limit, context) => outbox.getPending(limit, context),
				markDispatched: (dispatchIds, context) =>
					outbox.markDispatched(dispatchIds, context),
			};
			return { ...environment, outbox: plainOutbox };
		},
		failuresToDeadLetter: undefined,
	};
}

/** A claiming outbox, with the hook that ends its claims. */
function createClaimingInMemoryHarness(
	createOutbox = () =>
		new ClaimingInMemoryOutbox({ maxDeliveryAttempts: MAX_ATTEMPTS }),
): OutboxContractHarness<TestEvent> {
	const harness = createInMemoryHarness(createOutbox);
	return {
		...harness,
		createEnvironment: async () => {
			const environment = await harness.createEnvironment();
			const outbox = environment.outbox as ClaimingInMemoryOutbox;
			return {
				...environment,
				expireClaims: async () => outbox.expireClaims(),
			};
		},
		claimsOnGetPending: true,
		providesClaimExpiry: true,
	};
}

describe("outbox contract suite against InMemoryOutbox", () => {
	const tests = createOutboxContractTests(createInMemoryHarness());

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("no test is skipped for the in-memory reference", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});

	it("the rollback tests reject an outbox whose rollback keeps the writes", async () => {
		const mutantTests = createOutboxContractTests(
			createInMemoryHarness(
				() =>
					new OutboxKeepingRolledBackWrites({
						maxDeliveryAttempts: MAX_ATTEMPTS,
					}),
			),
		);
		const rollbackTests = mutantTests.filter((test) =>
			test.name.startsWith("a rolled-back"),
		);

		expect(rollbackTests).toHaveLength(2);
		for (const test of rollbackTests) {
			await expect(test.run()).rejects.toThrow(/Contract violated/);
		}
	});

	it("pins the source-position integrity laws in the portable suite", () => {
		expect(tests.map((test) => test.name)).toEqual(
			expect.arrayContaining([
				"finalizes complete commit receipts and links the next eventful commit",
				"rejects different event identities at one qualified source position",
				"keeps event-source heads isolated by aggregate type and id",
				"rejects a new event of an ended event source",
				COMMIT_SIZE_TEST,
				BELOW_THE_HEAD_TEST,
				REUSED_ID_TEST,
			]),
		);
	});

	it.each([
		["another commit size", COMMIT_SIZE_TEST, hasAnotherCommitSize],
		["a version below the head", BELOW_THE_HEAD_TEST, isBelowTheHead],
		[
			"a reused id at another source",
			REUSED_ID_TEST,
			reusesTheIdForAnotherSource,
		],
		[
			"a reused id at another sequence",
			REUSED_ID_TEST,
			reusesTheIdForAnotherSequence,
		],
		[
			"a reused id with another commit size",
			REUSED_ID_TEST,
			reusesTheIdForAnotherCommitSize,
		],
	])(
		"the source rules kill an adapter that accepts %s, or that writes before it rejects",
		async (_conflict, testName, breaksRule) => {
			const runAgainst = (createOutbox: () => InMemoryOutbox<TestEvent>) =>
				createOutboxContractTests(createInMemoryHarness(createOutbox))
					.find((test) => test.name === testName)
					?.run();

			await expect(
				runAgainst(() => new OutboxDroppingAConflict(breaksRule)),
			).rejects.toThrow(/Contract violated: .* must reject/);
			await expect(
				runAgainst(() => new OutboxWritingBeforeItRejects(breaksRule)),
			).rejects.toThrow(/Contract violated: .* must leave/);
		},
	);

	it("the ended-source law kills an adapter that ignores endEventSources", async () => {
		const mutant = createInMemoryHarness();
		const createEnvironment = mutant.createEnvironment;
		mutant.createEnvironment = async () => {
			const environment = await createEnvironment();
			return { ...environment, endEventSourcesCommitted: async () => {} };
		};
		const endedSourceTest = createOutboxContractTests(mutant).find(
			(test) => test.name === "rejects a new event of an ended event source",
		);
		expect(endedSourceTest).toBeDefined();
		await expect(endedSourceTest?.run()).rejects.toThrow(
			/a new event of an ended event source must reject/,
		);
	});

	it("the ended-source law kills an adapter that keys the end mark by aggregate type only", async () => {
		const mutant = createInMemoryHarness();
		const createEnvironment = mutant.createEnvironment;
		mutant.createEnvironment = async () => {
			const environment = await createEnvironment();
			const knownSources: AggregateIdentity[] = [];
			return {
				...environment,
				addCommitted: async (events) => {
					for (const { source } of events) knownSources.push(source);
					await environment.addCommitted(events);
				},
				endEventSourcesCommitted: (sources) =>
					environment.endEventSourcesCommitted(
						knownSources.filter((known) =>
							sources.some(
								(source) => source.aggregateType === known.aggregateType,
							),
						),
					),
			};
		};
		const endedSourceTest = createOutboxContractTests(mutant).find(
			(test) => test.name === "rejects a new event of an ended event source",
		);
		expect(endedSourceTest).toBeDefined();
		await expect(endedSourceTest?.run()).rejects.toThrow(
			/ending one source must not end another/,
		);
	});

	it("the source-chain law kills an adapter that drops every predecessor", async () => {
		const mutant = createInMemoryHarness();
		const createEnvironment = mutant.createEnvironment;
		mutant.createEnvironment = async () => {
			const environment = await createEnvironment();
			const realOutbox = environment.outbox as Outbox<TestEvent>;
			const outbox: Outbox<TestEvent> = {
				add: (events) => realOutbox.add(events, undefined),
				getPending: async (limit) =>
					(await realOutbox.getPending(limit)).map((record) => ({
						...record,
						position: {
							...record.position,
							previousEventfulAggregateVersion: null,
						},
					})),
				markDispatched: (ids) => realOutbox.markDispatched(ids),
				endEventSources: (sources) =>
					realOutbox.endEventSources(sources, undefined),
			};
			return { ...environment, outbox };
		};
		const sourceChainTest = createOutboxContractTests(mutant).find(
			(test) =>
				test.name ===
				"finalizes complete commit receipts and links the next eventful commit",
		);
		expect(sourceChainTest).toBeDefined();
		await expect(sourceChainTest?.run()).rejects.toThrow(
			/links? the next eventful commit|link the next eventful commit/i,
		);
	});

	it("the requeue tests kill an adapter whose add revives a dead letter", async () => {
		const mutant = createInMemoryHarness(
			() => new OutboxRequeuingOnAdd({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const retryTest = createOutboxContractTests(mutant).find(
			(test) => test.name === "an exact retry of add leaves a dead letter dead",
		);
		expect(retryTest).toBeDefined();
		await expect(retryTest?.run()).rejects.toThrow(
			/a late retry of add must not revive a dead letter/,
		);
	});

	it("the dead-letter retry test accepts a port-legal adapter that rejects an exact retry", async () => {
		const withoutDedupe = createInMemoryHarness(
			() =>
				new OutboxRejectingAnExactRetry({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		withoutDedupe.dedupesOnEventId = undefined;
		const retryTest = createOutboxContractTests(withoutDedupe).find(
			(test) => test.name === "an exact retry of add leaves a dead letter dead",
		);

		await expect(retryTest?.run()).resolves.toBeUndefined();
	});

	it("the dead-letter retry test kills a dedupe adapter that rejects an exact retry", async () => {
		const declaredDedupe = createInMemoryHarness(
			() =>
				new OutboxRejectingAnExactRetry({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const retryTest = createOutboxContractTests(declaredDedupe).find(
			(test) => test.name === "an exact retry of add leaves a dead letter dead",
		);

		await expect(retryTest?.run()).rejects.toThrow(/already in the outbox/);
	});

	it("the requeue tests kill an adapter that returns a requeued record last", async () => {
		const mutant = createInMemoryHarness(
			() => new OutboxRequeuingAtTheTail({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const orderTest = createOutboxContractTests(mutant).find(
			(test) =>
				test.name === "a requeued record returns to its commit-order place",
		);
		expect(orderTest).toBeDefined();
		await expect(orderTest?.run()).rejects.toThrow(
			/must return a requeued record before its successor/,
		);
	});

	it("the requeue tests kill an adapter that requeues every dead letter", async () => {
		const mutant = createInMemoryHarness(
			() =>
				new OutboxRequeuingEveryDeadLetter({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const namedIdsTest = createOutboxContractTests(mutant).find(
			(test) =>
				test.name === "requeueDeadLetters moves only the named dead letters",
		);
		expect(namedIdsTest).toBeDefined();
		await expect(namedIdsTest?.run()).rejects.toThrow(
			/must leave every other dead letter dead/,
		);
	});

	it("the requeue tests kill an adapter that finalizes a requeued record again", async () => {
		const mutant = createInMemoryHarness(
			() =>
				new OutboxRefinalizingARequeue({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const budgetTest = createOutboxContractTests(mutant).find((test) =>
			test.name.startsWith("requeueDeadLetters returns a dead letter"),
		);
		await expect(budgetTest?.run()).rejects.toThrow(
			/must keep its commit position/,
		);
	});

	it("names a tracking outbox without requeueDeadLetters", async () => {
		const mutant = createInMemoryHarness(
			() => new OutboxWithoutRequeue({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const budgetTest = createOutboxContractTests(mutant).find((test) =>
			test.name.startsWith("requeueDeadLetters returns a dead letter"),
		);
		await expect(budgetTest?.run()).rejects.toThrow(
			/must implement requeueDeadLetters/,
		);
	});

	it("names a tracking outbox without postpone", async () => {
		const mutant = createInMemoryHarness(
			() => new OutboxWithoutPostpone({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const countTest = createOutboxContractTests(mutant).find(
			(test) => test.name === "postpone counts one postponement and no attempt",
		);

		await expect(countTest?.run()).rejects.toThrow(/must implement postpone/);
	});

	it("names a tracking outbox without moveToDeadLetters", async () => {
		const mutant = createInMemoryHarness(
			() =>
				new OutboxWithoutMoveToDeadLetters({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const moveTest = createOutboxContractTests(mutant).find((test) =>
			test.name.startsWith("moveToDeadLetters dead-letters a pending record"),
		);

		await expect(moveTest?.run()).rejects.toThrow(
			/must implement moveToDeadLetters/,
		);
	});

	it("names a tracking outbox without releaseClaims", async () => {
		const mutant = createInMemoryHarness(
			() =>
				new OutboxWithoutReleaseClaims({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const releaseTest = createOutboxContractTests(mutant).find((test) =>
			test.name.startsWith("releaseClaims returns the records"),
		);

		await expect(releaseTest?.run()).rejects.toThrow(
			/must implement releaseClaims/,
		);
	});

	const CLAIM_LEASE_TEST = "claimLeaseMs tells how long a claim lasts";

	it.each<[string, () => OutboxContractHarness<TestEvent>, RegExp]>([
		[
			"without the property",
			() => createInMemoryHarness(() => new OutboxWithoutClaimLease()),
			/must state claimLeaseMs/,
		],
		[
			"that claims and states no lease",
			() =>
				createClaimingInMemoryHarness(
					() =>
						new (class extends ClaimingInMemoryOutbox {
							override readonly claimLeaseMs = undefined;
						})({ maxDeliveryAttempts: MAX_ATTEMPTS }),
				),
			/an outbox that claims must state its lease/,
		],
		[
			"that states a lease and does not claim",
			() =>
				createInMemoryHarness(
					() =>
						new (class extends InMemoryOutbox<TestEvent> {
							override readonly claimLeaseMs = 60_000;
						})({ maxDeliveryAttempts: MAX_ATTEMPTS }),
				),
			/an outbox that does not claim must state undefined/,
		],
	])(
		"the lease test rejects a tracking outbox %s",
		async (_name, createHarness, violation) => {
			const leaseTest = createOutboxContractTests(createHarness()).find(
				(test) => test.name === CLAIM_LEASE_TEST,
			);

			await expect(leaseTest?.run()).rejects.toThrow(violation);
		},
	);

	it("the lease test accepts a claim that does not end by time", async () => {
		const endless = createClaimingInMemoryHarness(
			() =>
				new (class extends ClaimingInMemoryOutbox {
					override readonly claimLeaseMs = Number.POSITIVE_INFINITY;
				})({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const leaseTest = createOutboxContractTests(endless).find(
			(test) => test.name === CLAIM_LEASE_TEST,
		);

		await expect(leaseTest?.run()).resolves.toBeUndefined();
	});

	it("the order test accepts a port-legal adapter with short pages", async () => {
		const shortPages = createInMemoryHarness(
			() => new OutboxWithShortPages({ maxDeliveryAttempts: MAX_ATTEMPTS }),
		);
		const orderTest = createOutboxContractTests(shortPages).find(
			(test) =>
				test.name === "a requeued record returns to its commit-order place",
		);
		await expect(orderTest?.run()).resolves.toBeUndefined();
	});

	it("a plain-outbox harness leaves out the thirty-six tracking tests and skips nothing", () => {
		const plainTests = createOutboxContractTests(createPlainOutboxHarness());

		expect(plainTests).toHaveLength(tests.length - 36);
		expect(plainTests.filter((test) => test.skipped)).toEqual([]);
	});

	it("a claiming harness without claim expiry skips every un-acked re-poll test", () => {
		const claiming = createInMemoryHarness();
		claiming.claimsOnGetPending = true;
		const claimingTests = createOutboxContractTests(claiming);
		const skipped = claimingTests.filter((test) => test.skipped);
		// Head stability, re-ack non-disturbance, attempts surfacing, the four
		// tests of a redelivery delay, the failure report, the postponement, the
		// move to the dead letters, and the release for a replaced claim, seven tests
		// of a postponement, and the requeue of a pending record all re-poll
		// records an earlier poll returned without resolving them. The failure
		// report and the move to the dead letters after the end of a claim
		// need the end of the claim itself.
		expect(skipped.map((test) => test.skipped?.capability)).toEqual(
			Array.from({ length: 21 }, () => "providesClaimExpiry"),
		);
	});

	it("a claiming harness with claim expiry runs every un-acked re-poll test", () => {
		const claimingTests = createOutboxContractTests(
			createClaimingInMemoryHarness(),
		);

		expect(claimingTests.filter((test) => test.skipped)).toEqual([]);
	});

	it("a ceiling-of-one harness skips the tests that observe the attempts of a pending record", () => {
		const immediate = createInMemoryHarness();
		immediate.failuresToDeadLetter = 1;
		const immediateTests = createOutboxContractTests(immediate);
		const skipped = immediateTests.filter((test) => test.skipped);
		// A single markFailed dead-letters the record before any re-poll
		// could observe its counts or its redelivery delay, and before a
		// move to the dead letters could add to its attempts or keep its last
		// error. The other tracking tests run.
		expect(skipped.map((test) => test.skipped?.capability)).toEqual(
			Array.from({ length: 9 }, () => "failuresToDeadLetter >= 2"),
		);
	});

	it("a harness without the eventId unique key skips the dedupe tests", () => {
		const noDedupe = createInMemoryHarness();
		noDedupe.dedupesOnEventId = undefined;
		const noDedupeTests = createOutboxContractTests(noDedupe);
		const skipped = noDedupeTests.filter((test) => test.skipped);
		expect(skipped.map((test) => test.skipped?.capability)).toEqual([
			"dedupesOnEventId",
			"dedupesOnEventId",
			"dedupesOnEventId",
		]);
	});
});

describe("outbox contract suite against a plain outbox", () => {
	for (const test of createOutboxContractTests(createPlainOutboxHarness())) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}
});

describe("outbox contract suite against a claiming outbox", () => {
	for (const test of createOutboxContractTests(
		createClaimingInMemoryHarness(),
	)) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}
});

describe("the replaced-claim test of the outbox contract suite", () => {
	const REPLACED_CLAIM_TEST =
		"markFailed ignores a failure report for a claim that a later claim replaced";

	it("rejects a claiming outbox that accepts the failure report of a replaced claim", async () => {
		const mutant = createClaimingInMemoryHarness(
			() =>
				new OutboxAcceptingTheReportOfAReplacedClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const replacedClaimTest = createOutboxContractTests(mutant).find(
			(test) => test.name === REPLACED_CLAIM_TEST,
		);

		await expect(replacedClaimTest?.run()).rejects.toThrow(
			/a failure report for a replaced claim must not dead-letter the record/,
		);
	});

	it("is left out for an outbox that does not claim", () => {
		const names = createOutboxContractTests(createInMemoryHarness()).map(
			(test) => test.name,
		);

		expect(names).not.toContain(REPLACED_CLAIM_TEST);
	});
});

describe("the requeue-ended-claim test of the outbox contract suite", () => {
	const REQUEUE_ENDED_CLAIM_TEST =
		"markFailed ignores a failure report for a claim that a requeue ended";

	it("rejects a claiming outbox that accepts a failure report for a claim that a requeue ended", async () => {
		const mutant = createClaimingInMemoryHarness(
			() =>
				new OutboxKeepingAClaimThroughARequeue({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const requeueEndedClaimTest = createOutboxContractTests(mutant).find(
			(test) => test.name === REQUEUE_ENDED_CLAIM_TEST,
		);

		await expect(requeueEndedClaimTest?.run()).rejects.toThrow(
			/a failure report for a claim that a requeue ended must not dead-letter the record/,
		);
	});

	it("is left out for an outbox that does not claim", () => {
		const names = createOutboxContractTests(createInMemoryHarness()).map(
			(test) => test.name,
		);

		expect(names).not.toContain(REQUEUE_ENDED_CLAIM_TEST);
	});
});

describe("the ended-claim test of the outbox contract suite", () => {
	const ENDED_CLAIM_TEST =
		"markFailed counts a failure report for the newest claim after the end of that claim";

	it("rejects a claiming outbox that drops a failure report after the end of its claim", async () => {
		const mutant = createClaimingInMemoryHarness(
			() =>
				new OutboxCountingOnlyALiveClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const endedClaimTest = createOutboxContractTests(mutant).find(
			(test) => test.name === ENDED_CLAIM_TEST,
		);

		await expect(endedClaimTest?.run()).rejects.toThrow(
			/each failure report for the newest claim must count one attempt after the end of that claim/,
		);
	});

	it("is left out for an outbox that does not claim", () => {
		const names = createOutboxContractTests(createInMemoryHarness()).map(
			(test) => test.name,
		);

		expect(names).not.toContain(ENDED_CLAIM_TEST);
	});
});

describe("the held-source test of the outbox contract suite", () => {
	const HELD_SOURCE_TEST =
		"getPending holds back a later record of a source while a claim holds an earlier record";

	it("rejects a claiming outbox that returns a later record of a source while a claim holds an earlier one", async () => {
		const mutant = createClaimingInMemoryHarness(
			() =>
				new OutboxClaimingPastAHeldRecord({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const heldSourceTest = createOutboxContractTests(mutant).find(
			(test) => test.name === HELD_SOURCE_TEST,
		);

		await expect(heldSourceTest?.run()).rejects.toThrow(
			/a poll must not return a later record of a source while a claim holds an earlier record/,
		);
	});

	it("rejects a claiming outbox that holds back only the next record of a claimed record", async () => {
		const mutant = createClaimingInMemoryHarness(
			() =>
				new OutboxHoldingOnlyTheNextRecord({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const heldSourceTest = createOutboxContractTests(mutant).find(
			(test) => test.name === HELD_SOURCE_TEST,
		);

		await expect(heldSourceTest?.run()).rejects.toThrow(
			/a poll must not return a later record of a source while a claim holds an earlier record/,
		);
	});

	it("rejects a claiming outbox that returns a later record of the commit of a claimed record", async () => {
		const mutant = createClaimingInMemoryHarness(
			() =>
				new OutboxHoldingByAggregateVersion({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
		);
		const heldSourceTest = createOutboxContractTests(mutant).find(
			(test) => test.name === HELD_SOURCE_TEST,
		);

		await expect(heldSourceTest?.run()).rejects.toThrow(
			/a poll must not return a later record of a source while a claim holds an earlier record/,
		);
	});

	it("is left out for an outbox that does not claim", () => {
		const names = createOutboxContractTests(createInMemoryHarness()).map(
			(test) => test.name,
		);

		expect(names).not.toContain(HELD_SOURCE_TEST);
	});
});

describe("the redelivery-delay tests of the outbox contract suite", () => {
	const contractTestAgainst = (
		createOutbox: () => InMemoryOutbox<TestEvent>,
		name: string,
	) =>
		createOutboxContractTests(createInMemoryHarness(createOutbox)).find(
			(test) => test.name === name,
		);

	it("reject an outbox that holds back nothing after a failure report", async () => {
		const heldBackTest = contractTestAgainst(
			() =>
				new OutboxIgnoringTheRedeliveryDelay({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"getPending holds back a failed record while its redelivery delay runs",
		);

		await expect(heldBackTest?.run()).rejects.toThrow(
			/a poll must not return a failed record before its redelivery delay ends/,
		);
	});

	it("reject an outbox that does not return a failed record after the delay", async () => {
		vi.useFakeTimers();
		try {
			const returnedTest = contractTestAgainst(
				() =>
					new InMemoryOutbox<TestEvent>({
						maxDeliveryAttempts: MAX_ATTEMPTS,
						clock: () => new Date(0),
					}),
				"getPending returns a failed record after its redelivery delay ends",
			);

			const rejection = expect(returnedTest?.run()).rejects.toThrow(
				/a poll must return a failed record after its redelivery delay ends/,
			);
			await vi.advanceTimersByTimeAsync(60_000);

			await rejection;
		} finally {
			vi.useRealTimers();
		}
	});

	it("reject an outbox that returns a later record of a source while an earlier record waits", async () => {
		const heldSourceTest = contractTestAgainst(
			() =>
				new OutboxHoldingBackOnlyTheFailedRecord({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"getPending holds back a later record of a source while an earlier record waits for its redelivery delay",
		);

		await expect(heldSourceTest?.run()).rejects.toThrow(
			/a poll must not return a later record of a source while an earlier record waits for its redelivery delay/,
		);
	});

	it("reject an outbox that stops every source while a record waits", async () => {
		const otherSourceTest = contractTestAgainst(
			() =>
				new OutboxStoppingEverySourceForARedeliveryDelay({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"a redelivery delay does not hold back the record of another source",
		);

		await expect(otherSourceTest?.run()).rejects.toThrow(
			/a redelivery delay must not hold back the record of another source/,
		);
	});

	it("reject an outbox that counts a record that waits against the limit of a poll", async () => {
		const otherSourceTest = contractTestAgainst(
			() =>
				new OutboxCountingADelayedRecordAgainstTheLimit({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"a redelivery delay does not hold back the record of another source",
		);

		await expect(otherSourceTest?.run()).rejects.toThrow(
			/a redelivery delay must not hold back the record of another source/,
		);
	});

	it("reject an outbox that keeps the delay of a record through a requeue", async () => {
		const requeueTest = contractTestAgainst(
			() =>
				new OutboxKeepingTheRedeliveryDelayThroughARequeue({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"requeueDeadLetters ends the redelivery delay of the record",
		);

		await expect(requeueTest?.run()).rejects.toThrow(
			/a requeued record must return to pending without the redelivery delay of its last failure/,
		);
	});

	const VALIDATION_TEST =
		"markFailed rejects a failure report without a valid redelivery delay and counts no attempt";

	it("reject an outbox that accepts a failure report without a valid delay", async () => {
		const validationTest = contractTestAgainst(
			() =>
				new OutboxAcceptingAFailureReportWithoutADelay({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			VALIDATION_TEST,
		);

		await expect(validationTest?.run()).rejects.toThrow(
			/markFailed must reject the redelivery delay undefined/,
		);
	});

	it("reject an outbox that counts the attempt of a failure report that it rejects", async () => {
		const validationTest = contractTestAgainst(
			() =>
				new OutboxCountingARejectedFailureReport({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			VALIDATION_TEST,
		);

		await expect(validationTest?.run()).rejects.toThrow(
			/a rejected failure report must count no attempt/,
		);
	});
});

describe("the postponement tests of the outbox contract suite", () => {
	const contractTestAgainst = (
		createOutbox: () => InMemoryOutbox<TestEvent>,
		name: string,
	) =>
		createOutboxContractTests(createInMemoryHarness(createOutbox)).find(
			(test) => test.name === name,
		);

	it("reject an outbox that holds back nothing after a postponement", async () => {
		const heldBackTest = contractTestAgainst(
			() =>
				new OutboxIgnoringTheRedeliveryDelay({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"getPending holds back a postponed record while its redelivery delay runs",
		);

		await expect(heldBackTest?.run()).rejects.toThrow(
			/a poll must not return a postponed record before its redelivery delay ends/,
		);
	});

	it("reject an outbox that does not return a postponed record after the delay", async () => {
		vi.useFakeTimers();
		try {
			const returnedTest = contractTestAgainst(
				() =>
					new InMemoryOutbox<TestEvent>({
						maxDeliveryAttempts: MAX_ATTEMPTS,
						clock: () => new Date(0),
					}),
				"getPending returns a postponed record after its redelivery delay ends",
			);

			const rejection = expect(returnedTest?.run()).rejects.toThrow(
				/a poll must return a postponed record after its redelivery delay ends/,
			);
			await vi.advanceTimersByTimeAsync(60_000);

			await rejection;
		} finally {
			vi.useRealTimers();
		}
	});

	it("reject an outbox that returns a later record of a source while a postponed record waits", async () => {
		const heldSourceTest = contractTestAgainst(
			() =>
				new OutboxHoldingBackOnlyTheFailedRecord({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"getPending holds back a later record of a source while an earlier record waits for the end of its postponement",
		);

		await expect(heldSourceTest?.run()).rejects.toThrow(
			/a poll must not return a later record of a source while an earlier record waits for the end of its postponement/,
		);
	});

	const OTHER_SOURCE_TEST =
		"a postponement does not hold back the record of another source";

	it("reject an outbox that stops every source while a postponed record waits", async () => {
		const otherSourceTest = contractTestAgainst(
			() =>
				new OutboxStoppingEverySourceForARedeliveryDelay({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			OTHER_SOURCE_TEST,
		);

		await expect(otherSourceTest?.run()).rejects.toThrow(
			/a postponement must not hold back the record of another source/,
		);
	});

	it("reject an outbox that counts a postponed record against the limit of a poll", async () => {
		const otherSourceTest = contractTestAgainst(
			() =>
				new OutboxCountingADelayedRecordAgainstTheLimit({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			OTHER_SOURCE_TEST,
		);

		await expect(otherSourceTest?.run()).rejects.toThrow(
			/a postponement must not hold back the record of another source/,
		);
	});

	const COUNT_TEST = "postpone counts one postponement and no attempt";

	it("reject an outbox that counts an attempt for a postponement", async () => {
		const countTest = contractTestAgainst(
			() =>
				new OutboxCountingAnAttemptForAPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			COUNT_TEST,
		);

		await expect(countTest?.run()).rejects.toThrow(
			/postpone must count no attempt/,
		);
	});

	it("reject an outbox that counts no postponement", async () => {
		const countTest = contractTestAgainst(
			() =>
				new OutboxNotCountingAPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			COUNT_TEST,
		);

		await expect(countTest?.run()).rejects.toThrow(
			/postpone must count one postponement/,
		);
	});

	const KEPT_COUNTS_TEST =
		"markFailed keeps the postponement count, and postpone keeps the attempt count";

	it("reject an outbox that sets the postponement count to 0 at a failure report", async () => {
		const keptCountsTest = contractTestAgainst(
			() =>
				new OutboxForgettingThePostponementCountAtAFailureReport({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			KEPT_COUNTS_TEST,
		);

		await expect(keptCountsTest?.run()).rejects.toThrow(
			/a failure report must keep the postponement count/,
		);
	});

	it("reject an outbox that sets the attempt count to 0 at a postponement", async () => {
		const keptCountsTest = contractTestAgainst(
			() =>
				new OutboxForgettingTheAttemptCountAtAPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			KEPT_COUNTS_TEST,
		);

		await expect(keptCountsTest?.run()).rejects.toThrow(
			/a postponement must keep the attempt count/,
		);
	});

	const VALIDATION_TEST =
		"postpone rejects a postponement without a valid redelivery delay and counts nothing";

	it("reject an outbox that accepts a postponement without a valid delay", async () => {
		const validationTest = contractTestAgainst(
			() =>
				new OutboxAcceptingAPostponementWithoutADelay({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			VALIDATION_TEST,
		);

		await expect(validationTest?.run()).rejects.toThrow(
			/postpone must reject the redelivery delay undefined/,
		);
	});

	it("reject an outbox that holds back the record of a postponement that it rejects", async () => {
		const validationTest = contractTestAgainst(
			() =>
				new OutboxHoldingBackForARejectedPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			VALIDATION_TEST,
		);

		await expect(validationTest?.run()).rejects.toThrow(
			/a rejected postponement must hold back nothing/,
		);
	});

	it("reject an outbox that counts a postponement that it rejects", async () => {
		const validationTest = contractTestAgainst(
			() =>
				new OutboxCountingARejectedPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			VALIDATION_TEST,
		);

		await expect(validationTest?.run()).rejects.toThrow(
			/a rejected postponement must count nothing/,
		);
	});

	it("reject an outbox that keeps the postponement count of a record through a requeue", async () => {
		const requeueTest = contractTestAgainst(
			() =>
				new OutboxKeepingThePostponementCountThroughARequeue({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"requeueDeadLetters sets the postponement count of the record to 0",
		);

		await expect(requeueTest?.run()).rejects.toThrow(
			/a requeued record must have the postponement count 0/,
		);
	});

	const NO_OP_TEST =
		"postpone on unknown, dispatched, or dead-lettered ids changes nothing";

	it("reject an outbox whose postponement returns a dead letter to pending", async () => {
		const noOpTest = contractTestAgainst(
			() =>
				new OutboxRequeuingOnAPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			NO_OP_TEST,
		);

		await expect(noOpTest?.run()).rejects.toThrow(
			/a postponement must not return a dispatched or dead-lettered record to pending/,
		);
	});

	it("reject an outbox whose postponement clears a dead letter", async () => {
		const noOpTest = contractTestAgainst(
			() =>
				new OutboxClearingADeadLetterOnAPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			NO_OP_TEST,
		);

		await expect(noOpTest?.run()).rejects.toThrow(
			/a postponement must leave a dead letter dead and add no dead letter/,
		);
	});
});

describe("the claim tests of a postponement of the outbox contract suite", () => {
	const END_OF_CLAIM_TEST = "postpone ends the claim of the record";
	const REPLACED_CLAIM_TEST =
		"postpone ignores a postponement for a claim that a later claim replaced";
	const REQUEUE_ENDED_CLAIM_TEST =
		"postpone ignores a postponement for a claim that a requeue ended";
	const contractTestAgainst = (
		createOutbox: () => ClaimingInMemoryOutbox,
		name: string,
	) =>
		createOutboxContractTests(createClaimingInMemoryHarness(createOutbox)).find(
			(test) => test.name === name,
		);

	it("reject a claiming outbox that keeps the claim of a postponed record", async () => {
		const endOfClaimTest = contractTestAgainst(
			() =>
				new OutboxKeepingAClaimThroughAPostponement({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			END_OF_CLAIM_TEST,
		);

		await expect(endOfClaimTest?.run()).rejects.toThrow(
			/a postponed record must return after its redelivery delay, not after the end of its claim/,
		);
	});

	it("reject a claiming outbox that accepts the postponement of a replaced claim", async () => {
		const replacedClaimTest = contractTestAgainst(
			() =>
				new OutboxAcceptingThePostponementOfAReplacedClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REPLACED_CLAIM_TEST,
		);

		await expect(replacedClaimTest?.run()).rejects.toThrow(
			/a postponement for a replaced claim must hold back nothing/,
		);
	});

	it("reject a claiming outbox that ends the newest claim for the postponement of a replaced claim", async () => {
		const replacedClaimTest = contractTestAgainst(
			() =>
				new OutboxEndingTheNewestClaimForAReplacedClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REPLACED_CLAIM_TEST,
		);

		await expect(replacedClaimTest?.run()).rejects.toThrow(
			/a postponement for a replaced claim must not end the newest claim/,
		);
	});

	it("reject a claiming outbox that counts the postponement of a replaced claim", async () => {
		const replacedClaimTest = contractTestAgainst(
			() =>
				new OutboxCountingThePostponementOfAnOldClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REPLACED_CLAIM_TEST,
		);

		await expect(replacedClaimTest?.run()).rejects.toThrow(
			/a postponement for a replaced claim must count nothing/,
		);
	});

	it("reject a claiming outbox that accepts a postponement for a claim that a requeue ended", async () => {
		const requeueEndedClaimTest = contractTestAgainst(
			() =>
				new OutboxKeepingAClaimThroughARequeue({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REQUEUE_ENDED_CLAIM_TEST,
		);

		await expect(requeueEndedClaimTest?.run()).rejects.toThrow(
			/a postponement for a claim that a requeue ended must hold back nothing/,
		);
	});

	it("reject a claiming outbox that counts a postponement for a claim that a requeue ended", async () => {
		const requeueEndedClaimTest = contractTestAgainst(
			() =>
				new OutboxCountingThePostponementOfAnOldClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REQUEUE_ENDED_CLAIM_TEST,
		);

		await expect(requeueEndedClaimTest?.run()).rejects.toThrow(
			/a postponement for a claim that a requeue ended must count nothing/,
		);
	});

	it("are left out for an outbox that does not claim", () => {
		const names = createOutboxContractTests(createInMemoryHarness()).map(
			(test) => test.name,
		);

		expect(names).not.toContain(END_OF_CLAIM_TEST);
		expect(names).not.toContain(REPLACED_CLAIM_TEST);
		expect(names).not.toContain(REQUEUE_ENDED_CLAIM_TEST);
	});
});

describe("the tests of a move to the dead letters of the outbox contract suite", () => {
	const MOVE_TEST =
		"moveToDeadLetters dead-letters a pending record below the attempt ceiling and unblocks getPending";
	const contractTestAgainst = (
		createOutbox: () => InMemoryOutbox<TestEvent>,
		name: string,
	) =>
		createOutboxContractTests(createInMemoryHarness(createOutbox)).find(
			(test) => test.name === name,
		);

	it("reject an outbox that waits for the attempt ceiling", async () => {
		const moveTest = contractTestAgainst(
			() =>
				new OutboxMovingToTheDeadLettersAtTheCeiling({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			MOVE_TEST,
		);

		await expect(moveTest?.run()).rejects.toThrow(
			/moveToDeadLetters must return the dead-letter record of a pending record, whatever its attempt count/,
		);
	});

	it("reject an outbox that counts no attempt for the failed delivery", async () => {
		const moveTest = contractTestAgainst(
			() =>
				new OutboxMovingToTheDeadLettersWithoutACount({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			MOVE_TEST,
		);

		await expect(moveTest?.run()).rejects.toThrow(
			/moveToDeadLetters must count the failed delivery as one attempt/,
		);
	});

	it("reject an outbox that drops the attempts of the earlier failure reports", async () => {
		const countTest = contractTestAgainst(
			() =>
				new OutboxMovingToTheDeadLettersWithOneAttempt({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"moveToDeadLetters counts the failed delivery as one attempt on top of the earlier attempts",
		);

		await expect(countTest?.run()).rejects.toThrow(
			/moveToDeadLetters must add one attempt to the attempts of the earlier failure reports/,
		);
	});

	it("reject an outbox that repeats the dead-letter transition", async () => {
		const noOpTest = contractTestAgainst(
			() =>
				new OutboxRepeatingTheMoveToTheDeadLetters({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"moveToDeadLetters on unknown, dispatched, or dead-lettered ids changes nothing",
		);

		await expect(noOpTest?.run()).rejects.toThrow(
			/moveToDeadLetters must not repeat the dead-letter transition/,
		);
	});

	it("reject an outbox whose requeue ignores a record that a move dead-lettered", async () => {
		const requeueTest = contractTestAgainst(
			() =>
				new OutboxNotRequeuingAMovedRecord({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			"requeueDeadLetters returns a record that moveToDeadLetters dead-lettered to pending with a fresh attempt budget",
		);

		await expect(requeueTest?.run()).rejects.toThrow(
			/a requeued record must leave the dead-letter set/,
		);
	});
});

describe("the claim tests of a move to the dead letters of the outbox contract suite", () => {
	const REPLACED_CLAIM_TEST =
		"moveToDeadLetters ignores a call for a claim that a later claim replaced";
	const REQUEUE_ENDED_CLAIM_TEST =
		"moveToDeadLetters ignores a call for a claim that a requeue ended";
	const ENDED_CLAIM_TEST =
		"moveToDeadLetters dead-letters for the newest claim after the end of that claim";
	const contractTestAgainst = (
		createOutbox: () => ClaimingInMemoryOutbox,
		name: string,
	) =>
		createOutboxContractTests(createClaimingInMemoryHarness(createOutbox)).find(
			(test) => test.name === name,
		);

	it("reject a claiming outbox that accepts the move of a replaced claim", async () => {
		const replacedClaimTest = contractTestAgainst(
			() =>
				new OutboxAcceptingTheMoveOfAReplacedClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REPLACED_CLAIM_TEST,
		);

		await expect(replacedClaimTest?.run()).rejects.toThrow(
			/a call for a replaced claim must not dead-letter the record/,
		);
	});

	it("reject a claiming outbox that counts an attempt for the move of a replaced claim", async () => {
		const replacedClaimTest = contractTestAgainst(
			() =>
				new OutboxCountingTheMoveOfAnOldClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REPLACED_CLAIM_TEST,
		);

		await expect(replacedClaimTest?.run()).rejects.toThrow(
			/a call for a replaced claim must count no attempt/,
		);
	});

	it("reject a claiming outbox that accepts a move for a claim that a requeue ended", async () => {
		const requeueEndedClaimTest = contractTestAgainst(
			() =>
				new OutboxKeepingAClaimThroughARequeue({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REQUEUE_ENDED_CLAIM_TEST,
		);

		await expect(requeueEndedClaimTest?.run()).rejects.toThrow(
			/a call for a claim that a requeue ended must not dead-letter the record/,
		);
	});

	it("reject a claiming outbox that counts an attempt for a move for a claim that a requeue ended", async () => {
		const requeueEndedClaimTest = contractTestAgainst(
			() =>
				new OutboxCountingTheMoveOfAnOldClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			REQUEUE_ENDED_CLAIM_TEST,
		);

		await expect(requeueEndedClaimTest?.run()).rejects.toThrow(
			/a call for a claim that a requeue ended must count no attempt/,
		);
	});

	it("reject a claiming outbox that drops a move after the end of its claim", async () => {
		const endedClaimTest = contractTestAgainst(
			() =>
				new OutboxMovingOnlyForALiveClaim({
					maxDeliveryAttempts: MAX_ATTEMPTS,
				}),
			ENDED_CLAIM_TEST,
		);

		await expect(endedClaimTest?.run()).rejects.toThrow(
			/a call for the newest claim must dead-letter the record after the end of that claim/,
		);
	});

	it("are left out for an outbox that does not claim", () => {
		const names = createOutboxContractTests(createInMemoryHarness()).map(
			(test) => test.name,
		);

		expect(names).not.toContain(REPLACED_CLAIM_TEST);
		expect(names).not.toContain(REQUEUE_ENDED_CLAIM_TEST);
		expect(names).not.toContain(ENDED_CLAIM_TEST);
	});
});

describe("the declaration check of an outbox contract harness", () => {
	const DECLARATION_CHECK =
		"the harness declares failuresToDeadLetter exactly when the outbox tracks dispatches";
	const declarationCheck = (harness: OutboxContractHarness<TestEvent>) =>
		createOutboxContractTests(harness).find(
			(test) => test.name === DECLARATION_CHECK,
		);

	it("runs as the first test", () => {
		const tests = createOutboxContractTests(createInMemoryHarness());

		expect(tests[0]?.name).toBe(DECLARATION_CHECK);
	});

	it("fails when the harness declares no failuresToDeadLetter for a tracking outbox", async () => {
		const harness = createInMemoryHarness();
		harness.failuresToDeadLetter = undefined;

		await expect(declarationCheck(harness)?.run()).rejects.toThrow(
			/failuresToDeadLetter/,
		);
	});

	it("fails when the harness declares failuresToDeadLetter for a plain outbox", async () => {
		const harness = createPlainOutboxHarness();
		harness.failuresToDeadLetter = MAX_ATTEMPTS;

		await expect(declarationCheck(harness)?.run()).rejects.toThrow(
			/failuresToDeadLetter/,
		);
	});
});

describe("the outbox contract tests of a release", () => {
	const RETURN_TEST =
		"releaseClaims returns the records to the next poll and counts nothing";

	it.each<{
		rule: string;
		harness: OutboxContractHarness<TestEvent>;
		test: string;
		violation: RegExp;
	}>([
		{
			rule: "keeps the released claims",
			harness: createClaimingInMemoryHarness(
				() => new OutboxKeepingTheReleasedClaims(),
			),
			test: RETURN_TEST,
			violation: /the next poll must return each released record/,
		},
		{
			rule: "counts an attempt for a release",
			harness: createInMemoryHarness(
				() =>
					new OutboxCountingAnAttemptForARelease({
						maxDeliveryAttempts: MAX_ATTEMPTS,
					}),
			),
			test: RETURN_TEST,
			violation: /releaseClaims must count no attempt and no postponement/,
		},
		{
			rule: "revives a dead letter at a release",
			harness: createInMemoryHarness(
				() => new OutboxRevivingADeadLetterAtARelease(),
			),
			test: "releaseClaims on unknown, dispatched, or dead-lettered ids changes nothing",
			violation:
				/must not return a dispatched or dead-lettered record to pending/,
		},
		{
			rule: "ends the redelivery delay at a release",
			harness: createInMemoryHarness(
				() => new OutboxEndingTheDelayAtARelease(),
			),
			test: "releaseClaims keeps the redelivery delay of a record",
			violation: /must not end the redelivery delay of a record/,
		},
		{
			rule: "ends the newest claim for the release of a replaced claim",
			harness: createClaimingInMemoryHarness(
				() => new OutboxReleasingAReplacedClaim(),
			),
			test: "releaseClaims ignores a claim that a later claim replaced",
			violation:
				/the release of a replaced claim must not end the newest claim/,
		},
	])("reject an outbox that $rule", async ({ harness, test, violation }) => {
		const releaseTest = createOutboxContractTests(harness).find(
			({ name }) => name === test,
		);

		await expect(releaseTest?.run()).rejects.toThrow(violation);
	});
});
