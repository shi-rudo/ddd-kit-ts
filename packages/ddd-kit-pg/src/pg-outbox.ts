import {
	type AggregateIdentity,
	type AnyDomainEvent,
	type CommitPosition,
	type CommittedDomainEvent,
	type DeadLetterRecord,
	type DispatchTrackingOutbox,
	type EventCommitCandidate,
	type ExecutionContext,
	type FailedOutboxDelivery,
	KitWiringError,
	type OutboxPostponement,
	type OutboxRecord,
	type TrackedOutboxRecord,
} from "@shirudo/ddd-kit";
import { advisoryLockKey } from "./advisory-lock-key";
import {
	admitToEventSource,
	type EventSourceTables,
} from "./event-source-head";
import { lastErrorColumn } from "./last-error-column";
import { PgEventDecodeError } from "./pg-errors";
import type { PgEventCodec } from "./pg-event-codec";
import {
	fromPgPool,
	inBoundedTransaction,
	type PgPollPool,
	setStatementDeadline,
} from "./pg-pool-executor";
import type { PgQueryExecutor } from "./pg-query-executor";
import { PgTransactionScope } from "./pg-transaction-scope";
import {
	decodeStoredEvent,
	encodeStoredEvent,
	type StoredEventRow,
	storedEventColumns,
} from "./stored-event";
import { timestamptzText } from "./timestamp-milliseconds";

const DEFAULT_MAX_DELIVERY_ATTEMPTS = 10;
/** Serializes the end of a source with the acknowledgements of its records. */
const SOURCE_END_LOCK_KEY = advisoryLockKey("ddd_kit_outbox_source_head");
const DEFAULT_PAGE_SIZE = 100;

interface PgOutboxBaseOptions {
	/**
	 * Runs the poll statements. The write statements run on the transaction that
	 * `add` receives.
	 */
	readonly pool: PgPollPool;
	/** The failed deliveries that move a record to the dead letters. Default `10`. */
	readonly maxDeliveryAttempts?: number | undefined;
	/**
	 * Lets several dispatchers run at once: `getPending` claims its records for
	 * `leaseMs`. A record returns to the polls when its lease ends, for example
	 * the record of a crashed dispatcher. `markFailed` and `postpone` end the
	 * claim of their record, and the redelivery delay of the call then holds
	 * back the record. Without this option, run one dispatcher per outbox.
	 *
	 * The lease must cover the poll, one delivery, and its acknowledgement:
	 * `OutboxDispatcher` requires more than its `deliveryTimeoutMs` +
	 * 2 * `storageTimeoutMs`, 90 seconds with the defaults. It need not cover a
	 * full batch, because the dispatcher ends a batch before the claims end.
	 * After a crash, the records wait for the end of the lease.
	 *
	 * Each claim gives its record a new `claimToken`. `markFailed`, `postpone`,
	 * `moveToDeadLetters`, and `releaseClaims` then accept only a record that
	 * `getPending` returned, and ignore the call for a claim that a later claim
	 * replaced.
	 */
	readonly claim?: { readonly leaseMs: number } | undefined;
}

/** A codec can fail to decode an event, so it requires a report for that event. */
export type PgOutboxCodecOptions<Evt extends AnyDomainEvent> =
	| {
			/** Without a codec, payloads must already be JSON. */
			readonly codec?: undefined;
			/**
			 * Gets each event whose stored time a `Date` cannot hold, for example
			 * `infinity`. A poll holds back this event and the later events of its
			 * source. Without this option, the poll rejects with the
			 * `PgEventDecodeError`, so that the hold is never silent.
			 */
			readonly onUndecodableEvent?:
				| ((error: PgEventDecodeError) => void)
				| undefined;
	  }
	| {
			/** Maps events to JSON and back. */
			readonly codec: PgEventCodec<Evt>;
			/**
			 * Gets each event that `codec` cannot decode, for example an event of a
			 * newer application. A poll holds back this event and the later events of
			 * its source, and it returns the events of the other sources. Each poll
			 * that meets the event reports it again, so wire this to your alerts. A
			 * report that throws or rejects does not stop the poll.
			 */
			readonly onUndecodableEvent: (error: PgEventDecodeError) => void;
	  };

export type PgOutboxOptions<Evt extends AnyDomainEvent> = PgOutboxBaseOptions &
	PgOutboxCodecOptions<Evt>;

interface OutboxRow extends StoredEventRow {
	readonly position: string;
	readonly aggregate_type: string;
	readonly aggregate_id: string;
	readonly aggregate_version: string;
	readonly commit_sequence: number;
	readonly commit_size: number;
	readonly previous_eventful_aggregate_version: string | null;
	readonly attempts: number;
	readonly postponements: number;
	readonly last_error: string | null;
	readonly claim_count: string;
}

const OUTBOX_COLUMNS = `
	${storedEventColumns("outbox")},
	outbox.position::text AS position,
	outbox.aggregate_type,
	outbox.aggregate_id,
	outbox.aggregate_version::text AS aggregate_version,
	outbox.commit_sequence,
	outbox.commit_size,
	outbox.previous_eventful_aggregate_version::text
		AS previous_eventful_aggregate_version,
	outbox.attempts,
	outbox.postponements,
	outbox.last_error,
	outbox.claim_count::text AS claim_count`;

/** The first event of each source that a poll holds back, by its row. */
type HeldRows = ReadonlyArray<OutboxRow>;

/** Reads up to `scanLimit` rows in their order, without the held events. */
type ReadRows = (
	scanLimit: number,
	held: HeldRows,
) => Promise<ReadonlyArray<OutboxRow>>;

/**
 * The condition that leaves out the held events, and its values. It is empty
 * without a held event, so the planner sees the plain poll in the normal case.
 */
function withoutHeld(held: HeldRows, firstParameter: number) {
	if (held.length === 0) return { condition: "", values: [] };
	const [types, ids, positions] = [0, 1, 2].map(
		(offset) => `$${firstParameter + offset}`,
	);
	return {
		condition: `AND NOT EXISTS (
			SELECT 1
			FROM unnest(${types}::text[], ${ids}::text[], ${positions}::bigint[])
				AS held (aggregate_type, aggregate_id, position)
			WHERE held.aggregate_type = outbox.aggregate_type
				AND held.aggregate_id = outbox.aggregate_id
				AND held.position <= outbox.position
		)`,
		values: [
			held.map((row) => row.aggregate_type),
			held.map((row) => row.aggregate_id),
			held.map((row) => row.position),
		],
	};
}

/**
 * A durable outbox. `add` and `endEventSources` write on the transaction that
 * they receive, so the records commit or roll back with the aggregate. One
 * instance can serve every request. Run `sql/outbox.sql` to create the tables.
 *
 * The table keeps JSON. `add` rejects a payload or metadata that JSON does not
 * keep exactly. Use a {@link PgEventCodec} to map such a value.
 *
 * With `claim`, a poll holds back a later event of a source while an earlier
 * one is claimed, so that competing dispatchers keep the order per aggregate.
 * The claims of all dispatchers run one after another, each in a short
 * transaction.
 *
 * A poll holds back a failed record until the redelivery delay of its failure
 * report ends, and the later events of its source too. The clock of the
 * database measures the delay. A postponement holds back a record in the same
 * way and counts no attempt.
 *
 * A poll also holds back an event that the codec cannot decode, and the later
 * events of its source. It reports the event to `onUndecodableEvent`, claims
 * nothing of that source from there on, and counts no attempt. Without that
 * option, the poll rejects.
 *
 * The table keeps a delivered record, so that a retry of its commit stays a
 * retry. Delete old records with your own job. A removed aggregate is the
 * exception: `endEventSources` deletes its delivered records, and
 * `markDispatched` deletes each later record of it. Never delete a row of
 * `ddd_kit_outbox_source_head` whose `ended` is true.
 *
 * `addForDeliveryByCaller` is for a caller that delivers the events itself, in
 * the transaction of the commit. No dispatcher reads its records.
 */
export class PgOutbox<Evt extends AnyDomainEvent>
	implements DispatchTrackingOutbox<Evt, PgQueryExecutor>
{
	private readonly poll: PgQueryExecutor;
	private readonly claimScope: PgTransactionScope;
	private readonly maxDeliveryAttempts: number;
	/** The option `claim.leaseMs`, or `undefined` without `claim`. */
	readonly claimLeaseMs: number | undefined;
	private readonly codec: PgEventCodec<Evt> | undefined;
	private readonly onUndecodableEvent:
		| ((error: PgEventDecodeError) => unknown)
		| undefined;

	constructor(options: PgOutboxOptions<Evt>) {
		this.poll = fromPgPool(options.pool);
		// The claim needs a new snapshot after the wait for its lock.
		this.claimScope = new PgTransactionScope(options.pool, {
			isolationLevel: "read committed",
		});
		this.maxDeliveryAttempts = positiveInteger(
			"maxDeliveryAttempts",
			options.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS,
		);
		this.claimLeaseMs =
			options.claim && positiveInteger("leaseMs", options.claim.leaseMs);
		if (
			options.codec !== undefined &&
			typeof options.onUndecodableEvent !== "function"
		) {
			throw new TypeError(
				"PgOutbox: the option `codec` needs the option `onUndecodableEvent`. A poll holds back an event that the codec cannot decode, and only this report shows it.",
			);
		}
		this.codec = options.codec;
		// The options can be a class instance, and its method needs it as `this`.
		this.onUndecodableEvent = options.onUndecodableEvent?.bind(options);
	}

	async add(
		candidates: ReadonlyArray<EventCommitCandidate<Evt>>,
		tx: PgQueryExecutor,
	): Promise<void> {
		for (const { candidate, event } of this.encoded("add", candidates)) {
			await addOne(candidate, event, tx, "dispatcher");
		}
	}

	/**
	 * Stores the events of a commit that the caller delivers. The call applies
	 * the rules of `add`. It returns each record that it stored, with the
	 * predecessor link of its commit. No dispatcher reads these records.
	 *
	 * Deliver the returned records on the same `tx`, so that the delivery commits
	 * together with the records. A retry of a stored event returns no record,
	 * because the first call returned it.
	 *
	 * Use `add` or this call for one source, not the two. A pending record of
	 * `add` does not hold back a record of this call. The receiver then sees the
	 * order of the source in the predecessor links only.
	 */
	async addForDeliveryByCaller(
		candidates: ReadonlyArray<EventCommitCandidate<Evt>>,
		tx: PgQueryExecutor,
	): Promise<ReadonlyArray<CommittedDomainEvent<Evt>>> {
		const committed: CommittedDomainEvent<Evt>[] = [];
		for (const { candidate, event } of this.encoded(
			"addForDeliveryByCaller",
			candidates,
		)) {
			const position = await addOne(candidate, event, tx, "caller");
			if (position !== undefined) {
				committed.push({
					event: candidate.event,
					source: candidate.source,
					position,
				});
			}
		}
		return committed;
	}

	/** Encodes each event before the first write, so a bad event writes nothing. */
	private encoded(
		call: string,
		candidates: ReadonlyArray<EventCommitCandidate<Evt>>,
	) {
		return candidates.map((candidate, index) => ({
			candidate,
			event: encodeStoredEvent(
				candidate.event,
				this.codec,
				`PgOutbox.${call} candidates[${index}]`,
			),
		}));
	}

	/**
	 * Ends each source and deletes its delivered records, so that the outbox
	 * keeps no copy of a removed aggregate. Its pending records and dead letters
	 * stay until their delivery, and `markDispatched` then deletes them.
	 */
	async endEventSources(
		sources: ReadonlyArray<AggregateIdentity>,
		tx: PgQueryExecutor,
	): Promise<void> {
		if (sources.length === 0) return;
		await tx.query(`SELECT pg_advisory_xact_lock(${SOURCE_END_LOCK_KEY})`);
		for (const source of sources) {
			// A source without a head has no events, so it stays open.
			await tx.query(
				`UPDATE ddd_kit_outbox_source_head
				SET ended = true
				WHERE aggregate_type = $1
					AND aggregate_id = $2
					AND last_eventful_aggregate_version IS NOT NULL`,
				[source.aggregateType, source.aggregateId],
			);
			await tx.query(
				`DELETE FROM ddd_kit_outbox
				WHERE aggregate_type = $1
					AND aggregate_id = $2
					AND status = 'dispatched'`,
				[source.aggregateType, source.aggregateId],
			);
		}
	}

	async getPending(
		limit: number = DEFAULT_PAGE_SIZE,
		context?: ExecutionContext,
	): Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>> {
		if (!Number.isSafeInteger(limit)) {
			throw new RangeError(
				`PgOutbox: limit must be an integer, got ${String(limit)}`,
			);
		}
		if (limit < 1) return [];
		return this.claimLeaseMs === undefined
			? this.readPending(limit, context)
			: this.claimPending(limit, this.claimLeaseMs, context);
	}

	private readPending(
		limit: number,
		context: ExecutionContext | undefined,
	): Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>> {
		return this.decodedPage(limit, async (scanLimit, held) => {
			const { condition, values } = withoutHeld(held, 2);
			// statement_timestamp and not clock_timestamp: the clock moves between two
			// rows. A delay that ends after the row of its record would then let a
			// later event of the source pass without it.
			const { rows } = await this.poll.query<OutboxRow>(
				`SELECT ${OUTBOX_COLUMNS}
				FROM ddd_kit_outbox AS outbox
				WHERE outbox.status = 'pending'
					AND NOT EXISTS (
						SELECT 1
						FROM ddd_kit_outbox AS delayed
						WHERE delayed.aggregate_type = outbox.aggregate_type
							AND delayed.aggregate_id = outbox.aggregate_id
							AND delayed.position <= outbox.position
							AND delayed.status = 'pending'
							AND delayed.deliverable_at > statement_timestamp()
					)
					${condition}
				ORDER BY outbox.position
				LIMIT $1`,
				[scanLimit, ...values],
				context,
			);
			return rows;
		});
	}

	/**
	 * The lock and the read are two statements, because READ COMMITTED gives each
	 * statement a new snapshot. In one statement, the snapshot would come before
	 * the lock. The poll would then miss the claim of the poll before it, and hand
	 * a later event of a source to another dispatcher.
	 *
	 * The decode runs before the claim. An event that the codec cannot decode then
	 * stays unclaimed, and a dispatcher whose codec decodes it can claim it at
	 * once.
	 */
	private claimPending(
		limit: number,
		leaseMs: number,
		context: ExecutionContext | undefined,
	): Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>> {
		// The statement timeout applies to each statement on its own.
		const keepDeadline = async (tx: PgQueryExecutor) => {
			if (context === undefined) return;
			context.signal.throwIfAborted();
			await setStatementDeadline(tx, context);
		};
		const claim = async (tx: PgQueryExecutor) => {
			await tx.query(
				`SELECT pg_advisory_xact_lock(${advisoryLockKey("ddd_kit_outbox")})`,
			);
			const records = await this.decodedPage(limit, async (scanLimit, held) => {
				await keepDeadline(tx);
				return lockClaimable(tx, scanLimit, held);
			});
			if (records.length === 0) return records;
			await keepDeadline(tx);
			// clock_timestamp and not now: now is the start of the transaction, before
			// the wait for the lock, and that wait would shorten the lease.
			const { rows } = await tx.query<{
				readonly event_id: string;
				readonly claim_count: string;
			}>(
				`UPDATE ddd_kit_outbox
				SET
					claimed_until = clock_timestamp() + $2 * interval '1 millisecond',
					claim_count = claim_count + 1
				WHERE event_id = ANY($1::text[])
				RETURNING event_id, claim_count::text AS claim_count`,
				[records.map(({ dispatchId }) => dispatchId), leaseMs],
			);
			const claimTokens = new Map(
				rows.map((row) => [row.event_id, row.claim_count]),
			);
			return records.map((record) => ({
				...record,
				claimToken: claimTokens.get(record.dispatchId),
			}));
		};
		return context === undefined
			? this.claimScope.transactional(claim)
			: inBoundedTransaction(this.claimScope, context, claim);
	}

	/**
	 * Reads again without the sources that it must hold back, until a page has
	 * `limit` records or no event fails to decode. Each read doubles its size, so
	 * a long run of unreadable events costs few reads. It reports each event when
	 * it finds it, because a later read can fail and would then hide the report.
	 */
	private async decodedPage(
		limit: number,
		read: ReadRows,
	): Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>> {
		const held: OutboxRow[] = [];
		for (let scanLimit = limit; ; scanLimit *= 2) {
			const records: TrackedOutboxRecord<Evt>[] = [];
			// `read` leaves out the sources of the earlier rounds.
			const heldInThisRead = new Set<string>();
			for (const row of await read(scanLimit, held)) {
				if (records.length === limit) break;
				if (heldInThisRead.has(sourceKeyOf(row))) continue;
				try {
					records.push(this.toRecord(row));
				} catch (error) {
					if (!(error instanceof PgEventDecodeError)) throw error;
					// Without a report, the hold of this source would be silent.
					if (this.onUndecodableEvent === undefined) throw error;
					held.push(row);
					heldInThisRead.add(sourceKeyOf(row));
					this.report(error);
				}
			}
			if (records.length === limit || heldInThisRead.size === 0) {
				return records;
			}
		}
	}

	/** Reports are notifications, so their failure must not stop the delivery. */
	private report(error: PgEventDecodeError): void {
		try {
			Promise.resolve(this.onUndecodableEvent?.(error)).catch(() => {});
		} catch {
			// The next poll reports the event again.
		}
	}

	/** Deletes the record of an ended source in place of marking it. */
	async markDispatched(
		dispatchIds: ReadonlyArray<string>,
		context?: ExecutionContext,
	): Promise<void> {
		const acknowledge = async (tx: PgQueryExecutor) => {
			// Shared, so acknowledgements do not wait for each other. They wait for
			// an open removal, and the next statement then sees its end mark.
			await tx.query(
				`SELECT pg_advisory_xact_lock_shared(${SOURCE_END_LOCK_KEY})`,
			);
			if (context !== undefined) await setStatementDeadline(tx, context);
			await tx.query(
				`WITH acknowledged AS (
					SELECT outbox.position, coalesce(head.ended, false) AS ended
					FROM ddd_kit_outbox AS outbox
					LEFT JOIN ddd_kit_outbox_source_head AS head
						USING (aggregate_type, aggregate_id)
					WHERE outbox.event_id = ANY($1::text[])
						AND outbox.status IN ('pending', 'dead')
				),
				removed AS (
					DELETE FROM ddd_kit_outbox AS outbox
					USING acknowledged
					WHERE outbox.position = acknowledged.position
						AND acknowledged.ended
						AND outbox.status IN ('pending', 'dead')
				)
				UPDATE ddd_kit_outbox AS outbox
				SET status = 'dispatched', dispatched_at = now(), claimed_until = NULL
				FROM acknowledged
				WHERE outbox.position = acknowledged.position
					AND NOT acknowledged.ended
					AND outbox.status IN ('pending', 'dead')`,
				[dispatchIds],
			);
		};
		await (context === undefined
			? this.claimScope.transactional(acknowledge)
			: inBoundedTransaction(this.claimScope, context, acknowledge));
	}

	async markFailed(
		record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
		failure: FailedOutboxDelivery,
		context?: ExecutionContext,
	): Promise<DeadLetterRecord<Evt> | undefined> {
		const { dispatchId, claimToken } = this.polledRecord(
			"failure report",
			record,
		);
		const redeliveryDelayMs = redeliveryDelayOf(
			"failure report",
			dispatchId,
			failure,
		);
		const { rows } = await this.poll.query<
			OutboxRow & { readonly status: string }
		>(
			`WITH failed AS (
				UPDATE ddd_kit_outbox
				SET
					attempts = attempts + 1,
					last_error = coalesce($2, last_error),
					status = CASE WHEN attempts + 1 >= $3 THEN 'dead' ELSE 'pending' END,
					claimed_until = NULL,
					deliverable_at = CASE
						WHEN $5::double precision > 0
						THEN clock_timestamp()
							+ $5::double precision * interval '1 millisecond'
					END
				WHERE event_id = $1
					AND status = 'pending'
					AND ($4::text IS NULL OR claim_count::text = $4)
				RETURNING *
			)
			SELECT ${OUTBOX_COLUMNS}, outbox.status
			FROM failed AS outbox`,
			[
				dispatchId,
				lastErrorColumn(failure.error),
				this.maxDeliveryAttempts,
				claimToken ?? null,
				redeliveryDelayMs,
			],
			context,
		);
		const row = rows[0];
		return row?.status === "dead" ? this.toDeadLetter(row) : undefined;
	}

	async moveToDeadLetters(
		record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
		failure: Pick<FailedOutboxDelivery, "error">,
		context?: ExecutionContext,
	): Promise<DeadLetterRecord<Evt> | undefined> {
		const { dispatchId, claimToken } = this.polledRecord(
			"move to the dead letters",
			record,
		);
		const { rows } = await this.poll.query<OutboxRow>(
			`WITH moved AS (
				UPDATE ddd_kit_outbox
				SET
					attempts = attempts + 1,
					last_error = coalesce($2, last_error),
					status = 'dead',
					claimed_until = NULL,
					deliverable_at = NULL
				WHERE event_id = $1
					AND status = 'pending'
					AND ($3::text IS NULL OR claim_count::text = $3)
				RETURNING *
			)
			SELECT ${OUTBOX_COLUMNS}
			FROM moved AS outbox`,
			[
				dispatchId,
				// A caller without types can pass no failure at all.
				lastErrorColumn((failure as typeof failure | undefined)?.error),
				claimToken ?? null,
			],
			context,
		);
		const row = rows[0];
		return row === undefined ? undefined : this.toDeadLetter(row);
	}

	async postpone(
		record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
		postponement: OutboxPostponement,
		context?: ExecutionContext,
	): Promise<void> {
		const { dispatchId, claimToken } = this.polledRecord(
			"postponement",
			record,
		);
		const redeliveryDelayMs = redeliveryDelayOf(
			"postponement",
			dispatchId,
			postponement,
		);
		// The count stops at the largest integer of the column. A statement
		// that fails there postpones nothing.
		await this.poll.query(
			`UPDATE ddd_kit_outbox
			SET
				postponements = LEAST(postponements, 2147483646) + 1,
				claimed_until = NULL,
				deliverable_at = CASE
					WHEN $3::double precision > 0
					THEN clock_timestamp()
						+ $3::double precision * interval '1 millisecond'
				END
			WHERE event_id = $1
				AND status = 'pending'
				AND ($2::text IS NULL OR claim_count::text = $2)`,
			[dispatchId, claimToken ?? null, redeliveryDelayMs],
			context,
		);
	}

	/** Without the option `claim`, no record has a claim, so it does nothing. */
	async releaseClaims(
		records: ReadonlyArray<
			Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">
		>,
		context?: ExecutionContext,
	): Promise<void> {
		const claims = records.map((record) =>
			this.polledRecord("release of a claim", record),
		);
		if (this.claimLeaseMs === undefined || claims.length === 0) return;
		await this.poll.query(
			`UPDATE ddd_kit_outbox AS outbox
			SET claimed_until = NULL
			FROM unnest($1::text[], $2::text[]) AS released (event_id, claim_token)
			WHERE outbox.event_id = released.event_id
				AND outbox.claim_count::text = released.claim_token
				AND outbox.status = 'pending'`,
			[
				claims.map(({ dispatchId }) => dispatchId),
				claims.map(({ claimToken }) => claimToken),
			],
			context,
		);
	}

	/**
	 * Checks a record that `getPending` returned to the caller, and returns
	 * its id and its claim token. `call` names the call in the message.
	 */
	private polledRecord(
		call: PolledRecordCall,
		{
			dispatchId,
			claimToken,
		}: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
	): Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken"> {
		// An unknown id is a legal no-op, so a call without an id must not
		// pass as one.
		if (typeof dispatchId !== "string") {
			throw new TypeError(
				`PgOutbox: the ${call} has no string dispatchId. Pass the record that getPending returned.`,
			);
		}
		// Without the token, the call for a replaced claim would count, and
		// it would end the newest claim.
		if (this.claimLeaseMs !== undefined && claimToken === undefined) {
			throw new TypeError(
				`PgOutbox: the ${call} for record "${dispatchId}" has no claimToken. With the option \`claim\`, pass the record that getPending returned.`,
			);
		}
		return { dispatchId, claimToken };
	}

	async deadLetters(): Promise<ReadonlyArray<DeadLetterRecord<Evt>>> {
		const { rows } = await this.poll.query<OutboxRow>(
			`SELECT ${OUTBOX_COLUMNS}
			FROM ddd_kit_outbox AS outbox
			WHERE outbox.status = 'dead'
			ORDER BY outbox.position`,
		);
		return rows.map((row) => this.toDeadLetter(row));
	}

	async requeueDeadLetters(
		dispatchIds: ReadonlyArray<string>,
		context?: ExecutionContext,
	): Promise<void> {
		// The new count ends the claim from before the requeue, so a late failure
		// report for that claim does not count against the fresh budget.
		await this.poll.query(
			`UPDATE ddd_kit_outbox
			SET
				status = 'pending',
				attempts = 0,
				postponements = 0,
				last_error = NULL,
				claimed_until = NULL,
				deliverable_at = NULL,
				claim_count = claim_count + 1
			WHERE event_id = ANY($1::text[]) AND status = 'dead'`,
			[dispatchIds],
			context,
		);
	}

	private toRecord(row: OutboxRow): TrackedOutboxRecord<Evt> {
		return {
			dispatchId: row.event_id,
			...this.toCommittedEvent(row),
			attempts: row.attempts,
			postponements: row.postponements,
		};
	}

	private toDeadLetter(row: OutboxRow): DeadLetterRecord<Evt> {
		return {
			dispatchId: row.event_id,
			...this.toCommittedEvent(row),
			attempts: row.attempts,
			...(row.last_error === null ? {} : { lastError: row.last_error }),
		};
	}

	private toCommittedEvent(row: OutboxRow) {
		const source = {
			aggregateType: row.aggregate_type,
			aggregateId: row.aggregate_id,
		};
		return {
			event: decodeStoredEvent(row, source, this.codec),
			source,
			position: {
				aggregateVersion: Number(row.aggregate_version),
				commitSequence: row.commit_sequence,
				commitSize: row.commit_size,
				previousEventfulAggregateVersion:
					row.previous_eventful_aggregate_version === null
						? null
						: Number(row.previous_eventful_aggregate_version),
			},
		};
	}
}

const sourceKeyOf = (row: OutboxRow): string =>
	JSON.stringify([row.aggregate_type, row.aggregate_id]);

/**
 * Locks the rows that a dispatcher can claim, and returns them in their order.
 *
 * SKIP LOCKED passes over a row that another statement holds, for example a late
 * markFailed after its lease. A later event of that source must then wait too, so
 * the outer query keeps an event only after every earlier pending event of its
 * source in the same read. The clock also moves between two rows, and the outer
 * query holds back the later event of a source whose lease or redelivery delay
 * ends in that time.
 */
async function lockClaimable(
	tx: PgQueryExecutor,
	scanLimit: number,
	held: HeldRows,
): Promise<ReadonlyArray<OutboxRow>> {
	const { condition, values } = withoutHeld(held, 2);
	const { rows } = await tx.query<OutboxRow>(
		`WITH locked AS (
			SELECT outbox.position AS row_position, ${OUTBOX_COLUMNS}
			FROM ddd_kit_outbox AS outbox
			WHERE outbox.status = 'pending'
				AND (
					outbox.claimed_until IS NULL
					OR outbox.claimed_until <= clock_timestamp()
				)
				AND (
					outbox.deliverable_at IS NULL
					OR outbox.deliverable_at <= clock_timestamp()
				)
				AND NOT EXISTS (
					SELECT 1
					FROM ddd_kit_outbox AS earlier
					WHERE earlier.aggregate_type = outbox.aggregate_type
						AND earlier.aggregate_id = outbox.aggregate_id
						AND earlier.position < outbox.position
						AND earlier.status = 'pending'
						AND (
							earlier.claimed_until > clock_timestamp()
							OR earlier.deliverable_at > clock_timestamp()
						)
				)
				${condition}
			ORDER BY outbox.position
			LIMIT $1
			FOR UPDATE OF outbox SKIP LOCKED
		)
		SELECT locked.*
		FROM locked
		WHERE NOT EXISTS (
			SELECT 1
			FROM ddd_kit_outbox AS earlier
			WHERE earlier.aggregate_type = locked.aggregate_type
				AND earlier.aggregate_id = locked.aggregate_id
				AND earlier.position < locked.row_position
				AND earlier.status = 'pending'
				AND earlier.position NOT IN (SELECT row_position FROM locked)
		)
		ORDER BY locked.row_position`,
		[scanLimit, ...values],
	);
	return rows;
}

const OUTBOX_TABLES: EventSourceTables = {
	heads: "ddd_kit_outbox_source_head",
	records: "ddd_kit_outbox",
	eventId: "event_id",
};

/** The status and the delivery time of a new record, by the party that delivers it. */
const STATUS_OF_A_NEW_RECORD = {
	dispatcher: "'pending', NULL",
	caller: "'dispatched', now()",
} as const;

/** Stores one candidate. Returns its position, or nothing for a retry. */
async function addOne<Evt extends AnyDomainEvent>(
	candidate: EventCommitCandidate<Evt>,
	event: AnyDomainEvent,
	tx: PgQueryExecutor,
	deliveredBy: keyof typeof STATUS_OF_A_NEW_RECORD,
): Promise<CommitPosition | undefined> {
	const { source, position } = candidate;
	const admission = await admitToEventSource(
		OUTBOX_TABLES,
		{ eventId: event.eventId, source, position },
		tx,
		(reason) => rejected(event, reason),
	);
	if (admission.kind !== "new") return undefined;
	await tx.query(
		`INSERT INTO ddd_kit_outbox (
			event_id, aggregate_type, aggregate_id, aggregate_version, commit_sequence,
			commit_size, previous_eventful_aggregate_version, event_type,
			schema_version, occurred_at, payload, metadata, status, dispatched_at
		)
		VALUES (
			$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb,
			${STATUS_OF_A_NEW_RECORD[deliveredBy]}
		)`,
		[
			event.eventId,
			source.aggregateType,
			source.aggregateId,
			position.aggregateVersion,
			position.commitSequence,
			position.commitSize,
			admission.previousEventfulAggregateVersion,
			event.type,
			event.schemaVersion,
			timestamptzText(event.occurredAt),
			JSON.stringify(event.payload),
			JSON.stringify(event.metadata),
		],
	);
	return {
		...position,
		previousEventfulAggregateVersion:
			admission.previousEventfulAggregateVersion,
	};
}

/** How a message names a call for a record that `getPending` returned. */
type PolledRecordCall =
	| "failure report"
	| "postponement"
	| "move to the dead letters"
	| "release of a claim";

/**
 * Returns the redelivery delay of a failure report or of a postponement.
 * Throws a `RangeError` when the delay is not valid: the call would hold
 * back nothing, and the record would return at each poll.
 */
function redeliveryDelayOf(
	call: Extract<PolledRecordCall, "failure report" | "postponement">,
	dispatchId: string,
	// A caller without types can pass no argument at all.
	delayed: { readonly redeliveryDelayMs: number } | undefined,
): number {
	const redeliveryDelayMs: unknown = delayed?.redeliveryDelayMs;
	if (
		typeof redeliveryDelayMs !== "number" ||
		!Number.isFinite(redeliveryDelayMs) ||
		redeliveryDelayMs < 0
	) {
		throw new RangeError(
			`PgOutbox: the ${call} for record "${dispatchId}" has no valid redeliveryDelayMs: got ${String(redeliveryDelayMs)}. Pass a finite number of at least 0.`,
		);
	}
	return redeliveryDelayMs;
}

function positiveInteger(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(
			`PgOutbox: ${name} must be a positive integer, got ${String(value)}`,
		);
	}
	return value;
}

function rejected(
	event: AnyDomainEvent,
	reason: string,
): KitWiringError<"EVENT_COLLECTION_FAILED"> {
	return new KitWiringError({
		code: "EVENT_COLLECTION_FAILED",
		message: `PgOutbox rejected event "${event.eventId}": ${reason}.`,
		details: { eventId: event.eventId, eventType: event.type },
	});
}
