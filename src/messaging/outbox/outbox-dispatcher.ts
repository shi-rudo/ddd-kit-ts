import {
	type AggregateIdentity,
	encodeAggregateIdentity,
} from "../../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import { AcknowledgedRecordPendingError } from "../../errors/kit-errors";
import {
	DEFAULT_EXECUTION_TIMEOUT_MS,
	type ExecutionContext,
	isExecutionTimeOver,
	runBoundedExecution,
} from "../../internal/async/execution";
import { PollLoop } from "../../internal/async/poll-loop";
import {
	createRedeliveryDelay,
	createRedeliveryDelayCeiling,
	createTransientRedeliveryDelay,
} from "../../internal/async/redelivery-delay";
import {
	assessDeliveryFailure,
	type DeliveryFailureAssessment,
	type DeliveryFailureClassifier,
} from "../../internal/delivery-failure";
import { boundMember } from "../../internal/member-function";
import {
	captureObserverFunctions,
	reportToObserver,
} from "../../internal/observer";
import { assertTimerDelay } from "../../internal/validate";
import type { EventBus } from "../event-bus/ports";
import {
	type AcknowledgedIds,
	createAcknowledgedIds,
} from "./acknowledged-ids";
import {
	type DeadLetterRecord,
	type DispatchTrackingOutbox,
	isDispatchTrackingOutbox,
	type Outbox,
	type OutboxRecord,
	type TrackedOutboxRecord,
} from "./ports";

/**
 * Required operational observers for {@link OutboxDispatcher}. All hooks are
 * best-effort notifications: synchronous throws and rejected promises are
 * neutralized so observability cannot change delivery state. The dispatcher
 * captures and freezes these function references at construction, so later
 * mutation of the supplied object cannot disable an operational channel.
 *
 * `onDeadLetter` fires immediately after `markFailed` or
 * `moveToDeadLetters` reports the exact transition. It is not a durable
 * notification boundary: a process can stop after the store commits the
 * transition and before the callback runs. Keep polling
 * {@link DispatchTrackingOutbox.deadLetters} for durable alerting and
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
	/**
	 * Reading the pending page failed, or the release of claims failed. After
	 * a failed release, the records wait for the end of their claims.
	 */
	readonly onPollError: (error: unknown) => void;
	/** The store moved a tracked record to its dead-letter set. */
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
 * throw signals delivery failure; the dispatcher reports the failure and
 * retries later (see the dispatcher contract).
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
 * **Several failed handlers give one classification.** The bus then
 * rejects with an `AggregateError`. The default classifier reads it as
 * transient only if each handler failed as transient. One unknown failure
 * counts an attempt for the event.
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
	 * bounded retries off. It must also forward `postpone`,
	 * `moveToDeadLetters`, `releaseClaims`, and `requeueDeadLetters`. The
	 * dispatcher throws at construction when a tracking outbox has no
	 * `postpone`, no `moveToDeadLetters`, or no `releaseClaims`. An operator
	 * calls `requeueDeadLetters`. The wrapper must also forward
	 * `claimLeaseMs`. The dispatcher throws at construction without it, and
	 * for a lease that is not greater than `deliveryTimeoutMs` +
	 * 2 * `storageTimeoutMs`.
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
	 * failure, and after its first transient failure. After a counted
	 * failure, the delay doubles for each earlier attempt of the record, with
	 * jitter, up to `maxRedeliveryDelayMs`. After a transient failure, the
	 * delay doubles for each earlier postponement of the record, with jitter,
	 * up to `maxTransientRedeliveryDelayMs`. The outbox measures the delay
	 * with its own clock. It holds back the later records of that source too,
	 * and the records of the other sources flow. `0` means the next poll.
	 * Default `1000`ms.
	 */
	redeliveryDelayMs?: number;

	/**
	 * Ceiling for the redelivery delay after a counted failure. It must not
	 * be below `redeliveryDelayMs`. The same value gives a delay that does
	 * not grow. It is also the ceiling for a redelivery delay that
	 * {@link classifyFailure} gives, after each kind of failure. Default
	 * `3600000`ms (1 hour).
	 */
	maxRedeliveryDelayMs?: number;

	/**
	 * Ceiling for the redelivery delay after a transient failure. It must not
	 * be below `redeliveryDelayMs`. The same value gives a delay that does
	 * not grow. A transient failure counts no attempt, so no attempt ceiling
	 * ends an outage. When the outage ends, a postponed record waits at most
	 * this long, and then for the next poll. A redelivery delay that
	 * {@link classifyFailure} gives has the ceiling `maxRedeliveryDelayMs`.
	 * Default `30000`ms.
	 */
	maxTransientRedeliveryDelayMs?: number;

	/**
	 * Maximum time to await one sink publication. The sink receives the same
	 * deadline as an AbortSignal and an absolute `deadlineAt`. Default `30000`ms.
	 * With a tracking outbox, the expiry consumes an attempt, whatever
	 * {@link classifyFailure} says.
	 */
	deliveryTimeoutMs?: number;

	/**
	 * Maximum time to await one poll-store read, acknowledgement, failure
	 * update, postponement, move to the dead letters, or release of claims.
	 * The store receives the same cooperative context. This bounds the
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
	 * Classifies delivery errors as transient, permanent, or unknown. With a
	 * tracking outbox, a transient failure postpones the record and counts no
	 * attempt. The exception is the expiry of `deliveryTimeoutMs`: it counts
	 * an attempt also when the classifier answers transient. An unknown
	 * failure counts an attempt, and the record dead-letters at the attempt
	 * ceiling. A permanent failure counts an attempt and moves the record to
	 * the dead letters, whatever its attempt count. The default is
	 * `classifyDeliveryFailure`, which answers transient or unknown. Only a
	 * custom classifier answers permanent. A throwing or invalid custom
	 * classifier becomes unknown and is exposed through the observer
	 * assessment without replacing the original delivery error.
	 *
	 * A classifier can answer a `DeliveryFailureClassification` in place of
	 * the kind, and give the redelivery delay with it. Without a tracking
	 * outbox, that delay has no effect: the outbox cannot store it, and the
	 * failure backoff of the dispatcher applies. With `pausesWorker: true`,
	 * the dispatcher sends nothing during the delay, also without a tracking
	 * outbox. Use it when one receiver gets all the records of the
	 * dispatcher.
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
 *   `sink.publish` calls (one call acks the delivered records before
 *   each failure report and at the end of a batch); a crash or a failed
 *   ack between publish and ack redelivers. Sinks and subscribers dedupe
 *   on `eventId` or the full gap-proof commit cursor
 *   (`domain-event-design.md`).
 * - **Sequential, in the order of each source.** Records dispatch one at
 *   a time in the order of `getPending`. With a tracking outbox, a failed
 *   delivery holds back only its source. The pass skips the later records
 *   of that source in the batch, because a delivery past a failed event
 *   breaks the per-aggregate causal order that `withCommit` promises
 *   subscribers. After the batch, the outbox holds back the source for
 *   the redelivery delay, and the pass delivers each record that a later
 *   poll returns. The records of the other sources flow. The pass ends at
 *   the second failed delivery in a row, so an outage of the sink costs
 *   two failed deliveries for each pass. With a plain {@link Outbox}, the
 *   first failed delivery ends the pass, and the failed record blocks the
 *   queue until its delivery succeeds.
 * - **Never rejects, always backs off.** Storage errors from
 *   `getPending` and `markDispatched` are reported to the observers and
 *   absorbed; every failed cycle grows the backoff of the poll loop
 *   toward `maxDelayMs`, so a persistent fault degrades to a slow,
 *   observable retry cadence instead of a hot loop or a dead loop. A
 *   cycle fails when the store fails, when two deliveries fail in a row,
 *   or when a delivery fails with a plain `Outbox`. One failed delivery
 *   whose record waits in a tracking outbox for its redelivery delay is
 *   not a failed cycle: the delay is the pace of that record.
 * - **Bounded retries only with tracking.** With a
 *   {@link DispatchTrackingOutbox}, unknown delivery failures are
 *   reported via `markFailed`. A transient failure is reported via
 *   `postpone`, which counts no attempt. A failure report carries a
 *   redelivery delay that grows with the attempts of the record. A
 *   postponement carries one that grows with the postponements of the
 *   record. The outbox holds back the record for that delay, so a failing
 *   record does not stop the other sources. A permanent failure is
 *   reported via `moveToDeadLetters`: the record dead-letters below the
 *   attempt ceiling, and the later records of its source flow. Two
 *   permanent failures in a row end the pass, as each two failed
 *   deliveries in a row do. As a result, a sink that rejects each record
 *   dead-letters two records for each cycle, not the backlog. The expiry
 *   of the dispatcher's own delivery budget always consumes an attempt.
 *   The shared default is `classifyDeliveryFailure`, which never answers
 *   permanent. Consumers can override it through
 *   {@link OutboxDispatcherOptions.classifyFailure};
 *   the store owns the ceiling and the dead-letter set (wire
 *   `deadLetters()` to alerting). An ack failure
 *   (`markDispatched` throwing) is NOT reported as a delivery failure:
 *   the events were delivered, and counting them toward the poison
 *   ceiling would dead-letter healthy records; they surface via
 *   `onDispatchError`, once per record of the failed ack (every
 *   one of them will redeliver), and a persistent ack fault is an
 *   operational incident the observer makes visible on every cycle.
 * - **One logical instance per outbox** unless the adapter's
 *   `getPending` claims records (see the port contract). The dispatcher
 *   itself adds no cross-instance coordination. With a tracking outbox
 *   that claims, it starts a delivery only if the claim covers the delivery
 *   and the storage calls after it. If not, it
 *   acknowledges the delivered records, releases the others, and polls
 *   again. A process that stops for a time, a sink that ignores the abort,
 *   and a failed acknowledgement can still cause a second delivery.
 * - **Graceful stop.** `run(signal)` resolves (never rejects) when the
 *   signal fires, also mid-sleep and mid-batch. It does not wait for the
 *   delivery in flight. The sink gets the abort through its
 *   {@link ExecutionContext} and can still run after `run` resolved. The
 *   record stays pending, so a later poll delivers it again. With a
 *   tracking outbox that claims, that record keeps its claim, because the
 *   sink can have the event. The dispatcher releases the claims of the
 *   records that it did not hand to the sink, and it waits for that call at
 *   most `storageTimeoutMs`.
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
	private readonly redeliveryDelayAfter: (earlierFailures: number) => number;
	private readonly capRedeliveryDelay: (delayMs: number) => number;
	private readonly transientRedeliveryDelayAfter: (
		earlierPostponements: number,
	) => number;

	/**
	 * Whether the outbox passed at construction implements the
	 * dispatch-tracking protocol (`markFailed` AND `deadLetters`), i.e.
	 * whether bounded retries and dead-lettering are active. Detection
	 * is structural and happens ONCE, here. Assert this in your wiring
	 * tests: a decorator that forwards only the plain `Outbox` methods
	 * silently turns tracking off, and this flag is where that loss
	 * becomes visible instead of surfacing as an endless poison retry.
	 * The constructor throws when the outbox implements the protocol and
	 * has no `postpone`, no `moveToDeadLetters`, no `releaseClaims`, or no
	 * `claimLeaseMs`.
	 */
	readonly usesDispatchTracking: boolean;

	/** The tracking view of the outbox, when it qualifies (see above). */
	private readonly trackingOutbox?: TrackingView<Evt>;

	/** How long the claims of a poll last. `Infinity` without claims. */
	private readonly claimLeaseMs: number;

	constructor(options: OutboxDispatcherOptions<Evt>) {
		super("OutboxDispatcher", options);
		this.observers = captureObserverFunctions(
			"OutboxDispatcher",
			options.observers,
			["onDispatchError", "onPollError", "onDeadLetter"],
		);
		this.outbox = options.outbox;
		this.trackingOutbox = trackingViewOf(options.outbox);
		this.usesDispatchTracking = this.trackingOutbox !== undefined;
		this.sink = options.sink;
		this.classifyFailure = boundMember(options, "classifyFailure");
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
		this.claimLeaseMs =
			this.trackingOutbox?.claimLeaseMs ?? Number.POSITIVE_INFINITY;
		// The claims begin during the poll, so the lease also covers the poll.
		const neededMs = this.deliveryTimeoutMs + 2 * this.storageTimeoutMs;
		// The negation also rejects NaN.
		if (!(this.claimLeaseMs > neededMs)) {
			throw new RangeError(
				`OutboxDispatcher: the claimLeaseMs of the outbox must be greater than deliveryTimeoutMs + 2 * storageTimeoutMs (${neededMs}), got ${this.claimLeaseMs}. ` +
					"The lease must cover the poll, one delivery, and its acknowledgement.",
			);
		}
		this.redeliveryDelayAfter = createRedeliveryDelay(
			"OutboxDispatcher",
			options,
		);
		this.capRedeliveryDelay = createRedeliveryDelayCeiling(
			"OutboxDispatcher",
			options,
		);
		this.transientRedeliveryDelayAfter = createTransientRedeliveryDelay(
			"OutboxDispatcher",
			options,
		);
	}

	/**
	 * One full dispatch pass (the `run`/`drainOnce` shell lives on the
	 * shared poll loop): dispatches pending records batch by batch until
	 * the backlog is empty or a failure ends the pass. The result is
	 * `"drained"` only when the backlog is empty, and no delivery and no
	 * release of claims failed in the pass. A failed record stays pending, or the tracking outbox
	 * dead-letters it. A tracking outbox returns the record when its
	 * redelivery delay ends, and the pass delivers it when that occurs
	 * before the end of the pass. A plain outbox returns it at the next
	 * cycle.
	 */
	protected async pass(signal?: AbortSignal): Promise<"drained" | "stopped"> {
		const pass: DispatchPass = {
			acknowledged: createAcknowledgedIds(this.batchSize),
			deliveryFailed: false,
			failuresInARow: 0,
		};
		while (!signal?.aborted) {
			let batch: ReadonlyArray<OutboxRecord<Evt>>;
			// From the start of the poll, because the claims begin during it. The
			// result is never later than the end of the claims in the store.
			const claimsEndAt = performance.now() + this.claimLeaseMs;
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
				return pass.deliveryFailed ? "stopped" : "drained";
			}
			const repeated = batch.find((record) =>
				pass.acknowledged.has(record.dispatchId),
			);
			if (repeated !== undefined) {
				this.consecutiveFailures += 1;
				reportToObserver(() =>
					this.observers.onPollError(
						new AcknowledgedRecordPendingError(repeated.dispatchId),
					),
				);
				// The repeated records keep their claims: a release returns them to
				// the head of the next poll, and each pass then stops at them.
				await this.releaseClaims(
					batch.filter((record) => !pass.acknowledged.has(record.dispatchId)),
				);
				return "stopped";
			}
			const sourceless = batch.find((record) => !hasSource(record));
			if (sourceless !== undefined) {
				this.consecutiveFailures += 1;
				reportToObserver(() =>
					this.observers.onPollError(
						new TypeError(
							`OutboxDispatcher: the outbox returned record "${sourceless.dispatchId}" without a valid source. ` +
								"An outbox must return the aggregate type and the aggregate id of each record.",
						),
					),
				);
				// The records without a source keep their claims, for the same reason.
				await this.releaseClaims(batch.filter(hasSource));
				return "stopped";
			}
			// The records that the dispatcher did not hand to the sink.
			const unattempted = new Set(batch);
			const failuresBeforeBatch = this.consecutiveFailures;
			const outcome = await this.dispatchBatch(
				batch,
				unattempted,
				claimsEndAt,
				pass,
				signal,
			);
			const released = await this.releaseClaims(unattempted);
			if (outcome === "pass ended") return "stopped";
			// A further poll would claim the next page too, and a second
			// dispatcher would find less and less work.
			if (outcome === "claims ending" && !released) {
				// The acknowledgement of this batch reset the streak. Without the
				// earlier value, the backoff never grows.
				this.consecutiveFailures = failuresBeforeBatch + 1;
				return "stopped";
			}
		}
		return "stopped";
	}

	/**
	 * Dispatches one batch sequentially. Acks the delivered records in one
	 * `markDispatched` call before each failure report and at the end of the
	 * batch. Removes each record from `unattempted` before its delivery begins.
	 * Ends the batch before a delivery that can outlast the claims.
	 * Returns `"claims ending"` in that case, and `"completed"` after the last
	 * record. Returns `"pass ended"` when the pass must end: after a failed delivery
	 * that ends it, after a store failure, after an abort, or when no
	 * time was left for a delivery after the poll.
	 */
	private async dispatchBatch(
		batch: ReadonlyArray<OutboxRecord<Evt>>,
		unattempted: Set<OutboxRecord<Evt>>,
		claimsEndAt: number,
		pass: DispatchPass,
		signal?: AbortSignal,
	): Promise<"completed" | "claims ending" | "pass ended"> {
		let delivered: OutboxRecord<Evt>[] = [];
		// The outbox holds back a failed source only from the next poll. The
		// later records of the source in this batch are already here.
		const failedSources = new Set<string>();
		// An abort mid-batch leaves records unpublished; not a failure, but
		// not a completed batch either.
		let interrupted = false;
		let claimsEnding = false;
		for (const record of batch) {
			if (signal?.aborted) {
				interrupted = true;
				break;
			}
			// A delivery past a failed record breaks the order of its source.
			if (
				failedSources.size > 0 &&
				failedSources.has(encodeAggregateIdentity(record.source))
			) {
				continue;
			}
			// A failed delivery stores its report after the acknowledgement of the
			// delivered records.
			const storageCalls = delivered.length > 0 ? 2 : 1;
			if (!this.claimCoversADelivery(claimsEndAt, storageCalls)) {
				if (unattempted.size < batch.length) {
					claimsEnding = true;
					break;
				}
				this.consecutiveFailures += 1;
				reportToObserver(() =>
					this.observers.onPollError(this.noTimeForADeliveryError()),
				);
				return "pass ended";
			}
			unattempted.delete(record);
			let boundedContext: ExecutionContext | undefined;
			let failed:
				| { readonly error: unknown; readonly ownBudgetExpired: boolean }
				| undefined;
			try {
				await runBoundedExecution(
					"OutboxDispatcher.publish",
					{ signal, timeoutMs: this.deliveryTimeoutMs },
					(context) => {
						boundedContext = context;
						return this.sink.publish(record, context);
					},
				);
			} catch (error) {
				if (signal?.aborted) {
					interrupted = true;
					break;
				}
				failed = {
					error,
					ownBudgetExpired:
						boundedContext !== undefined && isExecutionTimeOver(boundedContext),
				};
			}
			if (failed === undefined) {
				delivered.push(record);
				pass.failuresInARow = 0;
				continue;
			}

			pass.deliveryFailed = true;
			pass.failuresInARow += 1;
			// Ack before the failure report, so that the delivered records do
			// not redeliver when the report fails.
			const acked = await this.acknowledge(delivered, pass, signal);
			delivered = [];
			const assessment = assessDeliveryFailure(
				failed.error,
				this.classifyFailure,
			);
			const failedRecord = await this.reportFailedDelivery(
				record,
				failed.error,
				assessment,
				failed.ownBudgetExpired,
				signal,
			);
			if (
				!acked ||
				failedRecord === "unreported" ||
				assessment.pausesWorker ||
				this.trackingOutbox === undefined ||
				pass.failuresInARow >= FAILURES_IN_A_ROW_THAT_END_A_PASS
			) {
				// One streak bump per failed cycle, whatever combination of
				// failures occurred, so the backoff grows exactly one
				// exponential step per cycle as documented.
				this.consecutiveFailures += 1;
				if (assessment.pausesWorker) {
					this.pauseFor(
						this.capRedeliveryDelay(assessment.redeliveryDelayMs ?? 0),
					);
				}
				return "pass ended";
			}
			// A dead letter does not hold back its source.
			if (failedRecord === "pending") {
				failedSources.add(encodeAggregateIdentity(record.source));
			}
		}

		const acked = await this.acknowledge(delivered, pass, signal);
		if (!acked) {
			this.consecutiveFailures += 1;
			return "pass ended";
		}
		if (interrupted) return "pass ended";
		return claimsEnding ? "claims ending" : "completed";
	}

	/** Whether a delivery and the storage calls after it end before the claims do. */
	private claimCoversADelivery(
		claimsEndAt: number,
		storageCalls: 1 | 2,
	): boolean {
		return (
			performance.now() +
				this.deliveryTimeoutMs +
				storageCalls * this.storageTimeoutMs <
			claimsEndAt
		);
	}

	private noTimeForADeliveryError(): DOMException {
		return new DOMException(
			`OutboxDispatcher: no time was left for a delivery after the poll. The claims last ${this.claimLeaseMs}ms (claimLeaseMs), ` +
				`and one delivery with its acknowledgement needs up to ${this.deliveryTimeoutMs + this.storageTimeoutMs}ms. The process probably stopped for a time.`,
			"TimeoutError",
		);
	}

	/**
	 * Ends the claims of the records, so that they do not wait for the end of
	 * their lease.
	 * Returns `false` when the outbox did not store the release.
	 */
	private async releaseClaims(
		records: Iterable<OutboxRecord<Evt>>,
	): Promise<boolean> {
		const tracking = this.trackingOutbox;
		const claimed = [...records].filter(
			(record) => record.claimToken !== undefined,
		);
		if (tracking === undefined || claimed.length === 0) return true;
		try {
			// Without the owner signal: a shutdown is the main reason for a
			// release, and the storage timeout bounds the call.
			await runBoundedExecution(
				"OutboxDispatcher.releaseClaims",
				{ timeoutMs: this.storageTimeoutMs },
				(context) => tracking.releaseClaims(claimed, context),
			);
			return true;
		} catch (error) {
			reportToObserver(() => this.observers.onPollError(error));
			return false;
		}
	}

	/**
	 * Acks the delivered records in one round-trip and adds their ids to the
	 * pass. Returns `false` when the outbox did not store the ack.
	 */
	private async acknowledge(
		delivered: ReadonlyArray<OutboxRecord<Evt>>,
		pass: DispatchPass,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (delivered.length === 0) return true;
		const dispatchIds = delivered.map((record) => record.dispatchId);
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
				(context) => this.outbox.markDispatched(dispatchIds, context),
			);
			for (const dispatchId of dispatchIds) pass.acknowledged.add(dispatchId);
			this.consecutiveFailures = 0;
			return true;
		} catch (error) {
			// The events WERE delivered; a failed ack means they will
			// redeliver (the documented at-least-once duplicates), so it
			// must not count toward the poison ceiling. The growing
			// consecutive-failure backoff rate-limits the duplicates.
			// Every record of the ack is affected; report each one, so the
			// operator can match the coming duplicates to this ack failure
			// instead of chasing them individually.
			if (!signal?.aborted) {
				for (const record of delivered) {
					reportToObserver(() => this.observers.onDispatchError(error, record));
				}
			}
			return false;
		}
	}

	/**
	 * Reports one failed delivery to the observers and to a tracking outbox:
	 * a permanent failure as a move to the dead letters, a transient failure
	 * as a postponement, each other failure as a failure report. Returns the
	 * state of the record after the report. The state is `"unreported"` when
	 * the outbox did not store the report.
	 */
	private async reportFailedDelivery(
		record: OutboxRecord<Evt>,
		error: unknown,
		assessment: DeliveryFailureAssessment,
		ownBudgetExpired: boolean,
		signal?: AbortSignal,
	): Promise<"pending" | "dead-lettered" | "unreported"> {
		reportToObserver(() =>
			this.observers.onDispatchError(error, record, assessment),
		);
		const tracking = this.trackingOutbox;
		if (tracking === undefined) return "pending";
		try {
			// A retry cannot repair a permanent failure. A further attempt
			// only holds back the source of the record.
			if (assessment.kind === "permanent") {
				const deadLetter = await runBoundedExecution(
					"OutboxDispatcher.moveToDeadLetters",
					{ signal, timeoutMs: this.storageTimeoutMs },
					(context) => tracking.moveToDeadLetters(record, { error }, context),
				);
				return this.deadLetterState(deadLetter);
			}
			const minimumDelayMs =
				assessment.redeliveryDelayMs === undefined
					? 0
					: this.capRedeliveryDelay(assessment.redeliveryDelayMs);
			// The expiry of the dispatcher's own delivery budget is evidence
			// against this record, not a transient fault: without an attempt,
			// a sink that hangs on it would block its source forever.
			if (assessment.kind === "transient" && !ownBudgetExpired) {
				const redeliveryDelayMs = Math.max(
					minimumDelayMs,
					this.transientRedeliveryDelayAfter(countOf(record, "postponements")),
				);
				await runBoundedExecution(
					"OutboxDispatcher.postpone",
					{ signal, timeoutMs: this.storageTimeoutMs },
					(context) =>
						tracking.postpone(record, { redeliveryDelayMs }, context),
				);
				return "pending";
			}
			const redeliveryDelayMs = Math.max(
				minimumDelayMs,
				this.redeliveryDelayAfter(countOf(record, "attempts")),
			);
			const deadLetter = await runBoundedExecution(
				"OutboxDispatcher.markFailed",
				{ signal, timeoutMs: this.storageTimeoutMs },
				(context) =>
					tracking.markFailed(record, { error, redeliveryDelayMs }, context),
			);
			return this.deadLetterState(deadLetter);
		} catch (reportError) {
			if (!signal?.aborted) {
				reportToObserver(() =>
					this.observers.onDispatchError(reportError, record),
				);
			}
			return "unreported";
		}
	}

	/** Reports a dead letter to the observers and returns the state of its record. */
	private deadLetterState(
		deadLetter: DeadLetterRecord<Evt> | undefined,
	): "pending" | "dead-lettered" {
		if (deadLetter === undefined) return "pending";
		reportToObserver(() => this.observers.onDeadLetter(deadLetter));
		return "dead-lettered";
	}
}

type TrackingView<Evt extends AnyDomainEvent> = Pick<
	DispatchTrackingOutbox<Evt, never>,
	| "markFailed"
	| "postpone"
	| "moveToDeadLetters"
	| "releaseClaims"
	| "claimLeaseMs"
>;

/**
 * The tracking view of the outbox, or `undefined` for a plain outbox.
 * Throws for an outbox that counts attempts and has no `postpone`, no
 * `moveToDeadLetters`, or no `releaseClaims`. Without `postpone`, the
 * dispatcher has no report for a transient failure. Without
 * `moveToDeadLetters`, it has no report for a permanent failure. Without
 * `releaseClaims`, a claimed record that it did not deliver waits for the end
 * of its claim. It also throws without `claimLeaseMs`: the dispatcher then
 * cannot end a batch before its claims end.
 */
function trackingViewOf<Evt extends AnyDomainEvent>(
	outbox: Outbox<Evt, never> | DispatchTrackingOutbox<Evt, never>,
): TrackingView<Evt> | undefined {
	if (!isDispatchTrackingOutbox(outbox)) return undefined;
	const view = outbox as Partial<TrackingView<Evt>>;
	for (const method of [
		"postpone",
		"moveToDeadLetters",
		"releaseClaims",
	] as const) {
		if (typeof view[method] !== "function") {
			throw new TypeError(
				`OutboxDispatcher: the outbox has markFailed and deadLetters, but no ${method}. ` +
					`A tracking outbox must implement ${method}, and a wrapper must forward it.`,
			);
		}
	}
	if (!("claimLeaseMs" in outbox)) {
		throw new TypeError(
			"OutboxDispatcher: the outbox has markFailed and deadLetters, but no claimLeaseMs. " +
				"A tracking outbox must state claimLeaseMs, undefined if it does not claim, and a wrapper must forward it.",
		);
	}
	return outbox as TrackingView<Evt>;
}

/** The state of one pass of the dispatcher. */
interface DispatchPass {
	readonly acknowledged: AcknowledgedIds;
	/** Whether a delivery failed in the pass. */
	deliveryFailed: boolean;
	/** The failed deliveries after the last delivery of the pass. */
	failuresInARow: number;
}

/**
 * One failed delivery is evidence against one record. A second failed
 * delivery with no delivery between the two is evidence against the sink,
 * so the pass ends and an outage costs two failed deliveries for each
 * pass.
 */
const FAILURES_IN_A_ROW_THAT_END_A_PASS = 2;

function hasSource<Evt extends AnyDomainEvent>(
	record: OutboxRecord<Evt>,
): boolean {
	const source: Partial<AggregateIdentity> | undefined = record.source;
	return (
		typeof source?.aggregateType === "string" &&
		typeof source.aggregateId === "string"
	);
}

/**
 * The count that grows a delay of the record. Throws when the outbox
 * returned no valid count, because the delay cannot grow without it.
 */
function countOf<Evt extends AnyDomainEvent>(
	record: OutboxRecord<Evt>,
	count: "attempts" | "postponements",
): number {
	const value = (record as Partial<TrackedOutboxRecord<Evt>>)[count];
	if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
		throw new TypeError(
			`OutboxDispatcher: the outbox returned record "${record.dispatchId}" with ${count} ${String(value)}. ` +
				"A tracking outbox must return an integer of at least 0.",
		);
	}
	return value;
}
