import type { AnyDomainEvent } from "../../domain/event/domain-event";
import { AcknowledgedRecordPendingError } from "../../errors/kit-errors";
import { computeBackoffDelay } from "../../internal/async/backoff";
import {
	DEFAULT_EXECUTION_TIMEOUT_MS,
	type ExecutionContext,
	runBoundedExecution,
} from "../../internal/async/execution";
import { PollLoop } from "../../internal/async/poll-loop";
import {
	assessDeliveryFailure,
	type DeliveryFailureAssessment,
	type DeliveryFailureClassifier,
} from "../../internal/delivery-failure";
import {
	captureObserverFunctions,
	reportToObserver,
} from "../../internal/observer";
import { assertTimerDelay } from "../../internal/validate";
import type { EventBus } from "../event-bus/ports";
import {
	type DeadLetterRecord,
	type DispatchTrackingOutbox,
	isDispatchTrackingOutbox,
	type Outbox,
	type OutboxRecord,
} from "./ports";

/**
 * Required operational observers for {@link OutboxDispatcher}. All hooks are
 * best-effort notifications: synchronous throws and rejected promises are
 * neutralized so observability cannot change delivery state. The dispatcher
 * captures and freezes these function references at construction, so later
 * mutation of the supplied object cannot disable an operational channel.
 *
 * `onDeadLetter` fires immediately after `markFailed` reports the exact
 * transition. It is not a durable notification boundary: a process can stop
 * after the store commits the transition and before the callback runs. Keep
 * polling {@link DispatchTrackingOutbox.deadLetters} for durable alerting and
 * reconciliation; the hook provides low-latency diagnostics.
 */
export interface OutboxDispatcherObservers<Evt extends AnyDomainEvent> {
	/**
	 * A publish, acknowledgement, or failure-tracking operation failed.
	 * Delivery failures include their accounting assessment. Store failures do
	 * not; they are operationally distinct from poison-message attempts.
	 */
	readonly onDispatchError: (
		error: unknown,
		record: OutboxRecord<Evt>,
		assessment?: DeliveryFailureAssessment,
	) => void;
	/** Reading the pending page failed. */
	readonly onPollError: (error: unknown) => void;
	/** A tracked record crossed the store's dead-letter threshold. */
	readonly onDeadLetter: (record: DeadLetterRecord<Evt>) => void;
}

/**
 * Delivery target of the {@link OutboxDispatcher}: one driven port with a
 * single question, "deliver this record's event". The consumer implements
 * it against the real transport (message broker, webhook, queue
 * producer); {@link eventBusSink} adapts the in-process `EventBus` for
 * setups without a broker.
 *
 * The sink is called once per record, sequentially, in the order of `getPending`. A
 * throw signals delivery failure; the dispatcher stops the batch,
 * reports the failure, and retries later (see the dispatcher contract).
 * Sinks must tolerate duplicate delivery: the dispatcher is
 * at-least-once by construction (a crash or ack failure between
 * `publish` and `markDispatched` redelivers). Dedupe on
 * `record.event.eventId`; projection sinks use the event's full gap-proof
 * commit cursor.
 *
 * **Resolve only after the transport acknowledged.** The dispatcher
 * calls `markDispatched` as soon as `publish` resolves, so the
 * resolution IS the delivery confirmation: await the broker's ack
 * (Kafka producer confirm, SQS SendMessage response, JetStream publish
 * ack, HTTP 2xx) before returning. A fire-and-forget publish that
 * resolves early marks records dispatched that the broker may never
 * have stored, which silently voids the at-least-once guarantee the
 * outbox exists to provide.
 *
 * Pass `context.signal` into the transport or enforce a native timeout no
 * later than `context.deadlineAt`. The dispatcher bounds its own wait, but it
 * cannot terminate a foreign promise that ignores cancellation; such an
 * adapter can leave zombie I/O overlapping the retry and is not production
 * conforming. The record remains pending unless `publish` had already resolved
 * and its dispatch acknowledgement was persisted.
 */
export interface OutboxSink<Evt extends AnyDomainEvent> {
	publish: (
		record: OutboxRecord<Evt>,
		context: ExecutionContext,
	) => Promise<void>;
}

/**
 * Adapts the in-process {@link EventBus} as an {@link OutboxSink}: the
 * zero-broker setup where the outbox still provides durability and
 * replay, and subscribers run in-process. Handler errors propagate as
 * delivery failures, so failed events retry through the normal
 * dispatcher loop instead of being lost.
 *
 * **Do not combine with `withCommit`'s `bus` fast path on the same
 * bus.** `withCommit({ scope, outbox, bus })` already publishes every
 * committed event to that bus post-commit, and the outbox record stays
 * pending regardless; a dispatcher with `eventBusSink(bus)` then
 * publishes the same event to the same subscribers a second time, on
 * EVERY commit, by construction. Pick one: omit `bus` from `withCommit`
 * and let the dispatcher deliver (durable, replayable), or keep the
 * fast path and point the dispatcher's sink at a different transport.
 *
 * **Retries are per event, not per handler.** One `publish` fans out to
 * ALL subscribers of the event's type, and the bus reports errors only
 * after every handler ran; the outbox tracks the EVENT, not individual
 * handlers. When one subscriber keeps failing, each retry re-executes
 * its co-subscribers too, up to the attempt ceiling. In-process
 * handlers are therefore consumers in the checklist sense: they must
 * be idempotent (dedupe on `eventId`), or non-idempotent reactions
 * (send mail, charge a card) must not share an event subscription with
 * failure-prone handlers. Per-handler delivery tracking is what broker
 * consumer groups (or per-subscriber checkpoints, see the read-model
 * guide) provide; this sink deliberately does not reimplement it.
 *
 * **Subscribe first, then start the dispatcher.** Publishing to a bus
 * with ZERO subscribers for the event's type resolves as delivered
 * (pub/sub semantics: delivery to all current subscribers, even none),
 * so the dispatcher acks the record and it never comes back. Records
 * polled in a startup window before module wiring registered its
 * subscriptions are therefore consumed without any handler seeing
 * them; register every subscription before `run()`/`drainOnce()`. A
 * `subscribeAll` consumer counts as a subscriber for every type. The
 * same holds for reactions added later: a new subscriber does not see
 * already-dispatched history; replay is a read-model concern, not a
 * bus feature.
 */
export function eventBusSink<Evt extends AnyDomainEvent>(
	bus: EventBus<Evt>,
): OutboxSink<Evt> {
	return {
		publish: (record, context) =>
			bus.publish([record.event], {
				signal: context.signal,
				timeoutMs: Math.max(0, context.deadlineAt - Date.now()),
			}),
	};
}

const DEFAULT_MAX_REDELIVERY_DELAY_MS = 3_600_000;

/** Construction options for {@link OutboxDispatcher}. */
export interface OutboxDispatcherOptions<Evt extends AnyDomainEvent> {
	/**
	 * The poll surface. Pass a {@link DispatchTrackingOutbox} to get
	 * bounded retries: the dispatcher reports each delivery failure via
	 * `markFailed`, and the store dead-letters records past its attempt
	 * ceiling so a poison message stops blocking the queue. With a plain
	 * {@link Outbox}, a poison message retries forever, rate-limited by
	 * the backoff ceiling (documented trade-off; prefer the tracking
	 * port in production).
	 *
	 * The tracking capability is detected STRUCTURALLY at runtime
	 * (`markFailed` and `deadLetters` both present). A wrapper or
	 * decorator around a tracking outbox must forward both methods;
	 * one that exposes only the plain `Outbox` surface silently turns
	 * bounded retries off. It must also forward `requeueDeadLetters`, which
	 * an operator calls.
	 *
	 * The dispatcher never writes, so `never` accepts an outbox of any
	 * transaction type.
	 */
	outbox: Outbox<Evt, never> | DispatchTrackingOutbox<Evt, never>;

	/** Where events go; see {@link OutboxSink}. */
	sink: OutboxSink<Evt>;

	/**
	 * Complete, required operational observer bundle. A plain `Outbox` never
	 * calls `onDeadLetter`, but the complete bundle remains required so changing
	 * the adapter to a tracking outbox cannot silently omit the alarm path.
	 */
	observers: OutboxDispatcherObservers<Evt>;

	/** Records fetched per poll. Default `32`. */
	batchSize?: number;

	/** Idle sleep between polls when the outbox is empty. Default `250`ms. */
	pollIntervalMs?: number;

	/**
	 * First backoff delay of the poll loop after a failed cycle. The delay
	 * doubles for each consecutive failed cycle, with jitter, up to
	 * `maxDelayMs`. Default `50`ms.
	 */
	baseDelayMs?: number;

	/** Ceiling for the failure backoff. Default `5000`ms. */
	maxDelayMs?: number;

	/**
	 * How long a tracking outbox holds back a record after its first counted
	 * failure. The delay doubles for each earlier attempt of the record, with
	 * jitter, up to `maxRedeliveryDelayMs`. The outbox measures the delay with
	 * its own clock. It holds back the later records of that source too, and
	 * the records of the other sources flow. `0` means the next poll. A
	 * transient failure gets no redelivery delay: the failure backoff of the
	 * poll loop paces it. Default `1000`ms.
	 */
	redeliveryDelayMs?: number;

	/**
	 * Ceiling for the redelivery delay. It must not be below
	 * `redeliveryDelayMs`. The same value gives a delay that does not grow.
	 * Default `3600000`ms (1 hour).
	 */
	maxRedeliveryDelayMs?: number;

	/**
	 * Maximum time to await one sink publication. The sink receives the same
	 * deadline as an AbortSignal and an absolute `deadlineAt`. Default `30000`ms.
	 * With a tracking outbox, the expiry consumes an attempt, whatever
	 * {@link classifyFailure} says.
	 */
	deliveryTimeoutMs?: number;

	/**
	 * Maximum time to await one poll-store read, acknowledgement, or failure
	 * update. The store receives the same cooperative context. This bounds the
	 * worker's wait; production adapters must also cancel or natively bound the
	 * underlying I/O. Default `30000`ms.
	 */
	storageTimeoutMs?: number;

	/**
	 * Jitter source for the failure backoff and the redelivery delay,
	 * injectable for deterministic tests. Default `Math.random`.
	 */
	random?: () => number;

	/**
	 * Classifies delivery errors as transient, permanent, or unknown. Transient
	 * failures back off without consuming the poison ceiling; permanent and
	 * unknown failures count. The default walks the cause chain, and the nearest
	 * marker decides: native `TimeoutError` and `retryable: true` are transient,
	 * `retryable: false` is permanent, and unmapped errors are unknown. A throwing or invalid custom
	 * classifier becomes unknown and is exposed through the observer assessment
	 * without replacing the original delivery error.
	 */
	classifyFailure?: DeliveryFailureClassifier;
}

/**
 * Minimal polling dispatcher over the {@link Outbox} poll surface: the
 * delivery half of the transactional outbox for setups that do not plug
 * in an external delivery solution (see the outbox guide, "External
 * dispatchers", for that path). Intended for tests, moduliths without a
 * broker, and single-process deployments; it is deliberately a loop
 * over the kit's own port, not a messaging framework.
 *
 * Contract:
 *
 * - **At-least-once.** `markDispatched` runs only AFTER successful
 *   `sink.publish` calls (the delivered prefix of a batch is acked in
 *   one call); a crash or a failed ack between publish and ack
 *   redelivers. Sinks and subscribers dedupe on `eventId` or the
 *   full gap-proof commit cursor
 *   (`domain-event-design.md`).
 * - **Sequential, stop-on-failure.** Records dispatch one at a time in
 *   the order of `getPending`, and the first failure stops the batch: continuing
 *   past a failed event would break the per-aggregate causal order
 *   `withCommit` promises subscribers. The price is head-of-line
 *   blocking; the escape is the tracking outbox's attempt ceiling,
 *   which dead-letters a poison record so the queue flows again.
 * - **Never rejects, always backs off.** Storage errors from
 *   `getPending` and `markDispatched` are reported to the observers and
 *   absorbed; every failed cycle grows the backoff of the poll loop
 *   toward `maxDelayMs`, so a persistent fault degrades to a slow,
 *   observable retry cadence instead of a hot loop or a dead loop.
 * - **Bounded retries only with tracking.** With a
 *   {@link DispatchTrackingOutbox}, permanent and unknown delivery failures
 *   are reported via `markFailed`; transient failures back off without
 *   consuming the poison ceiling. Each report carries a redelivery delay
 *   that grows with the attempts of the record. The outbox holds back the
 *   record for that delay, so a failing record does not stop the other
 *   sources. The expiry of the dispatcher's own
 *   delivery budget always consumes an attempt. The shared default
 *   recognizes native timeouts and `retryable` markers, and consumers can
 *   override it through {@link OutboxDispatcherOptions.classifyFailure};
 *   the store owns the ceiling and the dead-letter set (wire
 *   `deadLetters()` to alerting). An ack failure
 *   (`markDispatched` throwing) is NOT reported as a delivery failure:
 *   the events were delivered, and counting them toward the poison
 *   ceiling would dead-letter healthy records; they surface via
 *   `onDispatchError`, once per record of the delivered prefix (every
 *   one of them will redeliver), and a persistent ack fault is an
 *   operational incident the observer makes visible on every cycle.
 * - **One logical instance per outbox** unless the adapter's
 *   `getPending` claims records (see the port contract). The dispatcher
 *   itself adds no cross-instance coordination.
 * - **Graceful stop.** `run(signal)` resolves (never rejects) when the
 *   signal fires: mid-sleep immediately, mid-batch after the in-flight
 *   record settles.
 *
 * For cron triggers and serverless runtimes, use {@link drainOnce} per
 * tick instead of the long-running `run`.
 *
 * @example
 * ```ts
 * const dispatcher = new OutboxDispatcher({
 *   outbox,
 *   sink,
 *   observers: {
 *     onDispatchError: (error, record) =>
 *       log.warn({ error, eventId: record.event.eventId }, "dispatch failed"),
 *     onPollError: (error) => log.warn({ error }, "outbox poll failed"),
 *     onDeadLetter: (record) =>
 *       alerts.page({ eventId: record.event.eventId }, "outbox dead letter"),
 *   },
 * });
 * const stop = new AbortController();
 * void dispatcher.run(stop.signal);
 * // on shutdown:
 * stop.abort();
 * ```
 */
export class OutboxDispatcher<Evt extends AnyDomainEvent> extends PollLoop {
	private readonly outbox:
		| Outbox<Evt, never>
		| DispatchTrackingOutbox<Evt, never>;
	private readonly sink: OutboxSink<Evt>;
	private readonly classifyFailure?: DeliveryFailureClassifier;
	private readonly observers: OutboxDispatcherObservers<Evt>;
	private readonly deliveryTimeoutMs: number;
	private readonly storageTimeoutMs: number;
	private readonly redeliveryDelayMs: number;
	private readonly maxRedeliveryDelayMs: number;
	private readonly random: () => number;

	/**
	 * Whether the outbox passed at construction implements the
	 * dispatch-tracking protocol (`markFailed` AND `deadLetters`), i.e.
	 * whether bounded retries and dead-lettering are active. Detection
	 * is structural and happens ONCE, here. Assert this in your wiring
	 * tests: a decorator that forwards only the plain `Outbox` methods
	 * silently turns tracking off, and this flag is where that loss
	 * becomes visible instead of surfacing as an endless poison retry.
	 */
	readonly usesDispatchTracking: boolean;

	/** The tracking view of the outbox, when it qualifies (see above). */
	private readonly trackingOutbox?: Pick<
		DispatchTrackingOutbox<Evt, never>,
		"markFailed"
	>;

	constructor(options: OutboxDispatcherOptions<Evt>) {
		super("OutboxDispatcher", options);
		this.observers = captureObserverFunctions(
			"OutboxDispatcher",
			options.observers,
			["onDispatchError", "onPollError", "onDeadLetter"],
		);
		this.outbox = options.outbox;
		this.trackingOutbox = isDispatchTrackingOutbox(options.outbox)
			? options.outbox
			: undefined;
		this.usesDispatchTracking = this.trackingOutbox !== undefined;
		this.sink = options.sink;
		this.classifyFailure = options.classifyFailure;
		this.deliveryTimeoutMs =
			options.deliveryTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
		this.storageTimeoutMs =
			options.storageTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
		assertTimerDelay(
			"OutboxDispatcher",
			"deliveryTimeoutMs",
			this.deliveryTimeoutMs,
		);
		assertTimerDelay(
			"OutboxDispatcher",
			"storageTimeoutMs",
			this.storageTimeoutMs,
		);
		this.redeliveryDelayMs = options.redeliveryDelayMs ?? 1000;
		assertTimerDelay(
			"OutboxDispatcher",
			"redeliveryDelayMs",
			this.redeliveryDelayMs,
		);
		this.maxRedeliveryDelayMs =
			options.maxRedeliveryDelayMs ?? DEFAULT_MAX_REDELIVERY_DELAY_MS;
		assertTimerDelay(
			"OutboxDispatcher",
			"maxRedeliveryDelayMs",
			this.maxRedeliveryDelayMs,
		);
		if (this.redeliveryDelayMs > this.maxRedeliveryDelayMs) {
			throw new RangeError(
				`OutboxDispatcher: redeliveryDelayMs (${this.redeliveryDelayMs}) must not be above ` +
					`maxRedeliveryDelayMs (${this.maxRedeliveryDelayMs})`,
			);
		}
		this.random = options.random ?? Math.random;
	}

	/**
	 * One full dispatch pass (the `run`/`drainOnce` shell lives on the
	 * shared poll loop): dispatches pending records batch by batch until
	 * the backlog is empty or a failure stops progress. A `"stopped"`
	 * pass leaves the failed record pending (or dead-lettered by a
	 * tracking outbox). A tracking outbox returns the record when its
	 * redelivery delay ends. A plain outbox returns it at the next cycle.
	 */
	protected async pass(signal?: AbortSignal): Promise<"drained" | "stopped"> {
		const acknowledged = new Set<string>();
		while (!signal?.aborted) {
			let batch: ReadonlyArray<OutboxRecord<Evt>>;
			try {
				batch = await runBoundedExecution(
					"OutboxDispatcher.getPending",
					{ signal, timeoutMs: this.storageTimeoutMs },
					(context) => this.outbox.getPending(this.batchSize, context),
				);
			} catch (error) {
				if (signal?.aborted) return "stopped";
				this.consecutiveFailures += 1;
				reportToObserver(() => this.observers.onPollError(error));
				return "stopped";
			}
			if (batch.length === 0) {
				// An empty backlog is proof of a healthy state: reset the
				// failure streak so the next, unrelated failure starts its
				// backoff at attempt 1 instead of inheriting an old streak
				// (e.g. after the store dead-lettered a poison record).
				this.consecutiveFailures = 0;
				return "drained";
			}
			const repeated = batch.find((record) =>
				acknowledged.has(record.dispatchId),
			);
			if (repeated !== undefined) {
				this.consecutiveFailures += 1;
				reportToObserver(() =>
					this.observers.onPollError(
						new AcknowledgedRecordPendingError(repeated.dispatchId),
					),
				);
				return "stopped";
			}
			const completed = await this.dispatchBatch(batch, acknowledged, signal);
			if (!completed) return "stopped";
		}
		return "stopped";
	}

	/**
	 * Dispatches one batch sequentially and acks the delivered prefix in
	 * a single `markDispatched` call, and adds the acked ids to
	 * `acknowledged`. Returns `true` when every record was delivered and
	 * acked, `false` when the pass stopped early (publish failure, ack
	 * failure, or abort).
	 */
	private async dispatchBatch(
		batch: ReadonlyArray<OutboxRecord<Evt>>,
		acknowledged: Set<string>,
		signal?: AbortSignal,
	): Promise<boolean> {
		const delivered: string[] = [];
		let failedRecord: OutboxRecord<Evt> | undefined;
		let failure: unknown;
		let ownBudgetExpired = false;
		for (const record of batch) {
			if (signal?.aborted) break;
			let boundedContext: ExecutionContext | undefined;
			try {
				await runBoundedExecution(
					"OutboxDispatcher.publish",
					{ signal, timeoutMs: this.deliveryTimeoutMs },
					(context) => {
						boundedContext = context;
						return this.sink.publish(record, context);
					},
				);
				delivered.push(record.dispatchId);
			} catch (error) {
				if (signal?.aborted) {
					break;
				}
				failedRecord = record;
				failure = error;
				ownBudgetExpired = boundedContext?.signal.aborted === true;
				break;
			}
		}

		// Ack the delivered prefix in one round-trip, before handling the
		// failure, so delivered records do not redeliver.
		let acked = true;
		if (delivered.length > 0) {
			try {
				// A broker acknowledgement that won the publish/abort race must still
				// get one bounded persistence attempt. If shutdown had already fired
				// before this ack starts, the storage timeout owns that short grace
				// period; an ack already in flight remains owner-cancellable.
				const acknowledgementSignal = signal?.aborted ? undefined : signal;
				await runBoundedExecution(
					"OutboxDispatcher.markDispatched",
					{
						signal: acknowledgementSignal,
						timeoutMs: this.storageTimeoutMs,
					},
					(context) => this.outbox.markDispatched(delivered, context),
				);
				for (const dispatchId of delivered) acknowledged.add(dispatchId);
				this.consecutiveFailures = 0;
			} catch (error) {
				// The events WERE delivered; a failed ack means they will
				// redeliver (the documented at-least-once duplicates), so it
				// must not count toward the poison ceiling. The growing
				// consecutive-failure backoff rate-limits the duplicates.
				// Every record in the delivered prefix is affected; report
				// each one, so the operator can match the coming duplicates
				// to this ack failure instead of chasing them individually.
				acked = false;
				if (!signal?.aborted) {
					for (const context of batch.slice(0, delivered.length)) {
						reportToObserver(() =>
							this.observers.onDispatchError(error, context),
						);
					}
				}
			}
		}

		if (failedRecord !== undefined) {
			const record = failedRecord;
			const error = failure;
			const assessment = assessDeliveryFailure(error, this.classifyFailure);
			reportToObserver(() =>
				this.observers.onDispatchError(error, record, assessment),
			);
			// The expiry of the dispatcher's own delivery budget is evidence
			// against this record, not a transient fault: without an attempt,
			// a sink that hangs on it would block the outbox forever.
			const tracking = this.trackingOutbox;
			if (
				tracking !== undefined &&
				(assessment.kind !== "transient" || ownBudgetExpired)
			) {
				try {
					const redeliveryDelayMs = this.redeliveryDelay(record);
					const deadLetter = await runBoundedExecution(
						"OutboxDispatcher.markFailed",
						{ signal, timeoutMs: this.storageTimeoutMs },
						(context) =>
							tracking.markFailed(
								record,
								{ error, redeliveryDelayMs },
								context,
							),
					);
					if (deadLetter !== undefined) {
						reportToObserver(() => this.observers.onDeadLetter(deadLetter));
					}
				} catch (markError) {
					if (!signal?.aborted) {
						reportToObserver(() =>
							this.observers.onDispatchError(markError, record),
						);
					}
				}
			}
		}

		// One streak bump per failed cycle, whatever combination of ack and
		// publish failures occurred, so the backoff grows exactly one
		// exponential step per cycle as documented.
		if (failedRecord !== undefined || !acked) {
			this.consecutiveFailures += 1;
		}
		if (failedRecord !== undefined) return false;
		if (!acked) return false;
		// An abort mid-batch left records unpublished; not a failure, but
		// not a completed batch either.
		if (signal?.aborted && delivered.length < batch.length) return false;
		return true;
	}

	/**
	 * The delay for the failure report of this record: `redeliveryDelayMs`,
	 * doubled for each earlier attempt of the record, with jitter, up to the
	 * ceiling. Throws when the outbox returned no valid attempt count,
	 * because the delay cannot grow without it.
	 */
	private redeliveryDelay(record: OutboxRecord<Evt>): number {
		const { attempts } = record;
		if (
			attempts === undefined ||
			!Number.isSafeInteger(attempts) ||
			attempts < 0
		) {
			throw new TypeError(
				`OutboxDispatcher: the outbox returned record "${record.dispatchId}" with attempts ${String(attempts)}. ` +
					"A tracking outbox must return an integer of at least 0.",
			);
		}
		return computeBackoffDelay(attempts + 1, {
			baseDelayMs: this.redeliveryDelayMs,
			maxDelayMs: this.maxRedeliveryDelayMs,
			random: this.random,
		});
	}
}
