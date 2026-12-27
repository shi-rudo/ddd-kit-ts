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
import type {
	DeadLetterDeadline,
	DeadlineStore,
	DueDeadline,
} from "./deadline-store";

/**
 * Required operational observers for {@link DeadlineProcessor}. All hooks are
 * best-effort notifications: synchronous throws and rejected promises are
 * neutralized so observability cannot change delivery state. The processor
 * captures and freezes these function references at construction, so later
 * mutation of the supplied object cannot disable an operational channel.
 *
 * `onDeadLetter` fires immediately after `markFailed` or
 * `moveToDeadLetters` reports the exact transition. It is not a durable
 * notification boundary: a process can stop after the store commits the
 * transition and before the callback runs. Keep polling
 * {@link DeadlineStore.deadLetters} for durable alerting and
 * reconciliation; the hook provides low-latency diagnostics.
 */
export interface DeadlineProcessorObservers<TPayload> {
	/**
	 * A handler, acknowledgement, failure-tracking, or postponement operation
	 * failed. Handler failures include their accounting assessment; store
	 * failures do not consume poison-message attempts and have no assessment.
	 */
	readonly onDeliveryError: (
		error: unknown,
		deadline: DueDeadline<TPayload>,
		assessment?: DeliveryFailureAssessment,
	) => void;
	/** Reading the poll clock or due page failed. */
	readonly onPollError: (error: unknown) => void;
	/** The store moved a deadline to its dead-letter set. */
	readonly onDeadLetter: (deadline: DeadLetterDeadline<TPayload>) => void;
}

/** Construction options for {@link DeadlineProcessor}. */
export interface DeadlineProcessorOptions<TPayload> {
	/** The poll surface; see {@link DeadlineStore}. */
	store: DeadlineStore<TPayload>;

	/** Complete, required operational observer bundle. */
	observers: DeadlineProcessorObservers<TPayload>;

	/**
	 * Receives each due deadline as an input. A throw signals delivery
	 * failure. After a permanent failure, the processor moves the deadline
	 * to the dead letters. It reports each other failure that counts via
	 * `markFailed` (the store dead-letters past its ceiling), and it
	 * postpones a deadline that stays pending. Then it moves on to the next
	 * deadline; neighbors are independent. Remember the guide's discipline: a
	 * delivered deadline is a proposal, so check it against current
	 * state before acting. Pass `context.signal` to I/O adapters or enforce a
	 * native timeout no later than `context.deadlineAt`. The shell bounds its
	 * wait but cannot terminate an ignored foreign promise; production handlers
	 * must prevent zombie work from overlapping a retry.
	 */
	handler: (
		deadline: DueDeadline<TPayload>,
		context: ExecutionContext,
	) => Promise<void> | void;

	/** Deadlines fetched per poll. Default `32`. */
	batchSize?: number;

	/** Idle sleep between polls when nothing is due. Default `250`ms. */
	pollIntervalMs?: number;

	/**
	 * First backoff delay after a cycle in which the store or the clock
	 * failed; grows exponentially with the processor's consecutive-failure
	 * streak and is jittered. A handler failure does not start this backoff.
	 * Default `50`ms.
	 */
	baseDelayMs?: number;

	/** Ceiling for the failure backoff. Default `5000`ms. */
	maxDelayMs?: number;

	/**
	 * How long a deadline stays postponed after its first failed delivery.
	 * The delay starts at the failure. After a counted failure, it doubles
	 * for each earlier attempt of the deadline, with jitter, up to
	 * `maxRedeliveryDelayMs`. After a transient failure, it doubles for each
	 * earlier transient failure of the deadline, with jitter, up to
	 * `maxTransientRedeliveryDelayMs`. A pass delivers a deadline at most one time, so
	 * `0` means the next pass. Default `1000`ms.
	 */
	redeliveryDelayMs?: number;

	/**
	 * Ceiling for the redelivery delay after a counted failure. It must not
	 * be below `redeliveryDelayMs`; the same value gives a delay that does
	 * not grow. It is also the ceiling for a redelivery delay that
	 * {@link classifyFailure} gives, after each kind of failure. Default
	 * `3600000`ms (1 hour).
	 */
	maxRedeliveryDelayMs?: number;

	/**
	 * Ceiling for the redelivery delay after a transient failure. It must not
	 * be below `redeliveryDelayMs`; the same value gives a delay that does
	 * not grow. When an outage ends, a postponed deadline waits at most this
	 * long, and then for its turn in a pass. During the outage, the failing
	 * deadlines take the processor for the sum of their handler times one
	 * time per ceiling. If that sum is above the ceiling, a healthy deadline
	 * waits up to that sum, so set a higher ceiling for handlers that fail
	 * slowly. A redelivery delay that {@link classifyFailure} gives has the
	 * ceiling `maxRedeliveryDelayMs`. Default `30000`ms.
	 */
	maxTransientRedeliveryDelayMs?: number;

	/**
	 * Maximum time to await one deadline handler. The handler receives the same
	 * deadline as an AbortSignal and an absolute `deadlineAt`. Default `30000`ms.
	 * The expiry consumes an attempt, whatever {@link classifyFailure} says.
	 */
	deliveryTimeoutMs?: number;

	/**
	 * Maximum time to await one poll-store read, acknowledgement, failure
	 * update, postponement, or move to the dead letters. The store receives
	 * the same cooperative context. This bounds the worker's wait; production
	 * adapters must also cancel or natively bound the underlying I/O. Default
	 * `30000`ms.
	 */
	storageTimeoutMs?: number;

	/**
	 * Classifies handler failures as transient, permanent, or unknown. A
	 * transient failure postpones the deadline and counts no attempt, so a
	 * deadline that keeps failing as transient stays pending and never
	 * reaches the dead letters. The exception is the expiry of
	 * `deliveryTimeoutMs`: it counts an attempt also when the classifier
	 * answers transient. An unknown failure counts an attempt, and the
	 * store dead-letters the deadline at its ceiling. A permanent failure
	 * counts an attempt and moves the deadline to the dead letters, whatever
	 * its attempt count. The default is `classifyDeliveryFailure`, which
	 * answers transient or unknown. Only a custom classifier answers
	 * permanent. A throwing or invalid custom classifier becomes unknown
	 * and is exposed through the observer assessment without replacing the
	 * original handler error.
	 *
	 * A classifier can answer a `DeliveryFailureClassification` in place of
	 * the kind, and give the redelivery delay with it. With
	 * `pausesWorker: true`, the processor delivers nothing during that
	 * delay. Use it when all the deadlines go to one receiver.
	 */
	classifyFailure?: DeliveryFailureClassifier;

	/**
	 * Jitter source for the failure backoff and for the redelivery delay,
	 * injectable for deterministic tests. Default `Math.random`.
	 */
	random?: () => number;

	/**
	 * The clock the poll passes to {@link DeadlineStore.due}. Omit it to use
	 * `() => new Date()`. An injected clock that throws or returns an invalid
	 * `Date` fails the cycle before the store is read, reports through
	 * `onPollError`, and participates in the normal failure backoff. The
	 * processor reads the clock again to postpone a failed deadline. A failure
	 * of that read ends the pass as a failed postponement does.
	 */
	clock?: () => Date;
}

/**
 * The hardened delivery loop for {@link DeadlineStore}: poll due
 * deadlines, hand each one to the handler, acknowledge or report the
 * failure. The delivery semantics are deliberately simpler than the
 * outbox dispatcher's, because deadlines carry no ordering: a HANDLER
 * failure does not stop the pass. After a permanent failure, the processor
 * moves the deadline to the dead letters via `moveToDeadLetters`. It
 * reports each other failure that counts via `markFailed` and postpones
 * the deadline when it stays pending. The neighbors keep flowing in the
 * same pass. The postponement starts at `redeliveryDelayMs` and doubles
 * for each failure of the same kind of the same deadline: up to
 * `maxRedeliveryDelayMs` after a counted failure, and up to
 * `maxTransientRedeliveryDelayMs` after a transient one. So a full batch of
 * deadlines that keep failing does not hold back the other due deadlines.
 *
 * What it shares with the dispatcher is the loop hardening, which is
 * exactly the part hand-rolled loops get wrong:
 *
 * - **Never rejects.** Clock and poll errors, handler throws, ack failures,
 *   and observer bugs are absorbed and reported; `run(signal)` resolves on
 *   abort and never becomes an unhandled rejection.
 * - **Backs off when the store fails.** A cycle in which the clock, the
 *   poll, the acknowledgement, a failure update, a postponement, or a move
 *   to the dead letters failed ends the pass and grows the jittered
 *   exponential backoff toward
 *   `maxDelayMs` (one step per cycle); an empty backlog or a cycle without
 *   such a failure resets the streak. A handler failure is not a store
 *   failure: it does not change the backoff, and one handler failure does
 *   not end the pass.
 * - **One delivery per pass.** A pass delivers a deadline at most one time.
 *   If a postponement ends while the pass runs, the deadline waits for the
 *   next pass, and that pass returns `"stopped"` without a backoff step.
 * - **Bounded memory per pass.** A pass ends after the batch in which it
 *   reaches 10000 failed deadlines. It returns `"stopped"` without a backoff
 *   step, and the next pass delivers the other due deadlines.
 * - **Reentrancy-safe.** A `drainOnce` call while a pass is in flight
 *   starts no competing poll (overlapping cron ticks would
 *   double-deliver). It waits for the next pass, which starts when the
 *   pass in flight ends; a waiting call still honors its own signal.
 * - **At-least-once.** A crash or ack failure after handling
 *   redelivers; handlers stay idempotent (the guide shows the
 *   idempotency-store wiring). Delivered deadlines are acknowledged in
 *   ONE `markDelivered` call per cycle, and an ack failure ends the
 *   cycle: it signals the store's write path, not a poison record, so
 *   it is reported per affected deadline, never to `markFailed`
 *   (counting it toward the poison ceiling would dead-letter healthy
 *   work), and the backoff paces the redelivery instead of the pass
 *   re-running every handler against a dead write path.
 * - **Bounded waiting requires bounded adapters.** Delivery and store operations
 *   receive cooperative cancellation and an absolute deadline. The processor
 *   returns after its configured bound even when a promise ignores the signal,
 *   but only the adapter can terminate native I/O and prevent late work from
 *   overlapping a retry. A late idempotent acknowledgement remains valid.
 *
 * Run one logical processor per store unless the adapter's `due`
 * claims records; the same rule as the dispatcher.
 */
export class DeadlineProcessor<TPayload = unknown> extends PollLoop {
	private readonly store: DeadlineStore<TPayload>;
	private readonly handler: (
		deadline: DueDeadline<TPayload>,
		context: ExecutionContext,
	) => Promise<void> | void;
	private readonly clock: () => Date;
	private readonly observers: DeadlineProcessorObservers<TPayload>;
	private readonly deliveryTimeoutMs: number;
	private readonly storageTimeoutMs: number;
	private readonly redeliveryDelayAfter: (earlierFailures: number) => number;
	private readonly transientRedeliveryDelayAfter: (
		earlierTransientFailures: number,
	) => number;
	private readonly capRedeliveryDelay: (delayMs: number) => number;
	private readonly classifyFailure?: DeliveryFailureClassifier;

	constructor(options: DeadlineProcessorOptions<TPayload>) {
		super("DeadlineProcessor", options);
		this.observers = captureObserverFunctions(
			"DeadlineProcessor",
			options.observers,
			["onDeliveryError", "onPollError", "onDeadLetter"],
		);
		assertPollSurface(options.store);
		this.store = options.store;
		this.handler = boundMember(options, "handler");
		this.classifyFailure = boundMember(options, "classifyFailure");
		this.clock = boundMember(options, "clock") ?? (() => new Date());
		this.deliveryTimeoutMs =
			options.deliveryTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
		this.storageTimeoutMs =
			options.storageTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
		assertTimerDelay(
			"DeadlineProcessor",
			"deliveryTimeoutMs",
			this.deliveryTimeoutMs,
		);
		assertTimerDelay(
			"DeadlineProcessor",
			"storageTimeoutMs",
			this.storageTimeoutMs,
		);
		this.redeliveryDelayAfter = createRedeliveryDelay(
			"DeadlineProcessor",
			options,
		);
		this.transientRedeliveryDelayAfter = createTransientRedeliveryDelay(
			"DeadlineProcessor",
			options,
		);
		this.capRedeliveryDelay = createRedeliveryDelayCeiling(
			"DeadlineProcessor",
			options,
		);
	}

	/**
	 * One full delivery pass (the `run`/`drainOnce` shell lives on the
	 * shared poll loop): delivers due deadlines batch by batch until
	 * nothing is due, the store failed, a failure requested a pause, or the
	 * pass reached its limit of failed deadlines.
	 */
	protected async pass(signal?: AbortSignal): Promise<"drained" | "stopped"> {
		const failedInThisPass = new Set<string>();
		while (!signal?.aborted) {
			let page: ReadonlyArray<DueDeadline<TPayload>>;
			try {
				page = await runBoundedExecution(
					"DeadlineProcessor.due",
					{ signal, timeoutMs: this.storageTimeoutMs },
					(context) => this.store.due(this.now(), this.batchSize, context),
				);
			} catch (error) {
				if (signal?.aborted) return "stopped";
				this.consecutiveFailures += 1;
				reportToObserver(() => this.observers.onPollError(error));
				return "stopped";
			}
			if (page.length === 0) {
				this.consecutiveFailures = 0;
				return "drained";
			}
			// A postponement can end while the pass runs. The deadline then
			// waits for the next pass, so one pass cannot spin on it.
			const batch = page.filter(
				(deadline) => !failedInThisPass.has(deadline.deliveryId),
			);
			if (batch.length === 0) {
				this.consecutiveFailures = 0;
				return "stopped";
			}

			// Handler failures do NOT stop the batch: deadlines carry no
			// cross-address ordering, so a poison deadline blocks only
			// itself. A store failure does: it signals the write path, and
			// each later handler would run against it.
			let storeFailed = false;
			let requestedPauseMs: number | undefined;
			const delivered: DueDeadline<TPayload>[] = [];
			for (const deadline of batch) {
				if (signal?.aborted) break;
				let boundedContext: ExecutionContext | undefined;
				try {
					await runBoundedExecution(
						"DeadlineProcessor.handler",
						{ signal, timeoutMs: this.deliveryTimeoutMs },
						(context) => {
							boundedContext = context;
							return this.handler(deadline, context);
						},
					);
					delivered.push(deadline);
				} catch (error) {
					if (signal?.aborted) break;
					failedInThisPass.add(deadline.deliveryId);
					const assessment = assessDeliveryFailure(error, this.classifyFailure);
					reportToObserver(() =>
						this.observers.onDeliveryError(error, deadline, assessment),
					);
					if (assessment.pausesWorker) {
						requestedPauseMs = this.capRedeliveryDelay(
							assessment.redeliveryDelayMs ?? 0,
						);
					}
					// The processor's own delivery budget expiring is
					// deterministic evidence against THIS deliveryId, not a
					// transient infrastructure hiccup: without consuming an
					// attempt, a handler that permanently ignores
					// context.signal never reaches the dead letter and every
					// redelivery spawns another zombie execution.
					const ownBudgetExpired =
						!signal?.aborted &&
						boundedContext !== undefined &&
						isExecutionTimeOver(boundedContext);
					try {
						if (assessment.kind === "permanent") {
							await this.moveToDeadLetters(deadline, error, signal);
						} else {
							await this.settleFailedDelivery(
								deadline,
								error,
								{
									counts: assessment.kind === "unknown" || ownBudgetExpired,
									redeliveryDelayMs: assessment.redeliveryDelayMs,
								},
								signal,
							);
						}
					} catch (storeError) {
						if (signal?.aborted) break;
						storeFailed = true;
						reportToObserver(() =>
							this.observers.onDeliveryError(storeError, deadline),
						);
						break;
					}
					if (requestedPauseMs !== undefined) break;
				}
			}

			// One ack round-trip per cycle. An ack failure DOES stop the
			// cycle: it signals the store's write path, not a poison
			// record; continuing would re-run every handler against a dead
			// write path on each backoff step. Every handled deadline will
			// redeliver (the documented duplicates), so each is reported.
			let acked = true;
			if (delivered.length > 0) {
				try {
					// A completed handler keeps one bounded acknowledgement attempt
					// when shutdown won immediately after completion. An acknowledgement
					// that was already running remains owner-cancellable.
					const acknowledgementSignal = signal?.aborted ? undefined : signal;
					await runBoundedExecution(
						"DeadlineProcessor.markDelivered",
						{
							signal: acknowledgementSignal,
							timeoutMs: this.storageTimeoutMs,
						},
						(context) =>
							this.store.markDelivered(
								delivered.map((deadline) => deadline.deliveryId),
								context,
							),
					);
				} catch (error) {
					acked = false;
					if (!signal?.aborted) {
						for (const deadline of delivered) {
							reportToObserver(() =>
								this.observers.onDeliveryError(error, deadline),
							);
						}
					}
				}
			}

			if (storeFailed || !acked || requestedPauseMs !== undefined) {
				// One streak bump per failed cycle; run()'s backoff sleep
				// paces the retry (a bare drainOnce loop gets its pacing
				// from the tick cadence instead).
				const receiverAccepted =
					requestedPauseMs !== undefined && delivered.length > 0;
				if (receiverAccepted && acked && !storeFailed) {
					this.consecutiveFailures = 0;
				}
				this.consecutiveFailures += 1;
				if (requestedPauseMs !== undefined) this.pauseFor(requestedPauseMs);
				return "stopped";
			}
			this.consecutiveFailures = 0;
			// An abort mid-batch left deadlines unhandled; not a failure,
			// but not a drained backlog either.
			if (signal?.aborted) return "stopped";
			// Checked before the next read, so that a store that claims does
			// not claim a page that this pass does not deliver.
			if (failedInThisPass.size >= FAILED_DEADLINES_THAT_END_A_PASS) {
				return "stopped";
			}
		}
		return "stopped";
	}

	/**
	 * Moves the deadline to the dead letters, because a retry cannot repair
	 * a permanent failure. Rejects with the store failure.
	 */
	private async moveToDeadLetters(
		deadline: DueDeadline<TPayload>,
		error: unknown,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const deadLetter = await runBoundedExecution(
			"DeadlineProcessor.moveToDeadLetters",
			{ signal, timeoutMs: this.storageTimeoutMs },
			(context) =>
				this.store.moveToDeadLetters(deadline.deliveryId, error, context),
		);
		if (deadLetter !== undefined) {
			reportToObserver(() => this.observers.onDeadLetter(deadLetter));
		}
	}

	/**
	 * Records the failed delivery in the store: counts the attempt when the
	 * failure counts, and postpones the deadline when it stays pending.
	 * Rejects with the store failure.
	 */
	private async settleFailedDelivery(
		deadline: DueDeadline<TPayload>,
		error: unknown,
		failure: {
			readonly counts: boolean;
			readonly redeliveryDelayMs: number | undefined;
		},
		signal: AbortSignal | undefined,
	): Promise<void> {
		// The first write must not count an attempt that no postponement follows.
		const attempts = countOf(deadline, "attempts");
		const postponements = countOf(deadline, "postponements");
		if (failure.counts) {
			const deadLetter = await runBoundedExecution(
				"DeadlineProcessor.markFailed",
				{ signal, timeoutMs: this.storageTimeoutMs },
				(context) => this.store.markFailed(deadline.deliveryId, error, context),
			);
			if (deadLetter !== undefined) {
				reportToObserver(() => this.observers.onDeadLetter(deadLetter));
				return;
			}
		}
		const minimumDelayMs =
			failure.redeliveryDelayMs === undefined
				? 0
				: this.capRedeliveryDelay(failure.redeliveryDelayMs);
		const delayMs = Math.max(
			minimumDelayMs,
			failure.counts
				? this.redeliveryDelayAfter(attempts)
				: this.transientRedeliveryDelayAfter(
						// Each failure that leaves the deadline pending postpones it, so a
						// postponement without an attempt is a transient failure. If the
						// process stopped between the two writes of a counted failure, an
						// attempt has no postponement.
						Math.max(0, postponements - attempts),
					),
		);
		await runBoundedExecution(
			"DeadlineProcessor.postpone",
			{ signal, timeoutMs: this.storageTimeoutMs },
			(context) =>
				this.store.postpone(
					deadline.deliveryId,
					new Date(this.now().getTime() + delayMs),
					context,
				),
		);
	}

	/**
	 * Reads and validates the clock before the store is consulted.
	 * The caller reports any throw and applies backoff.
	 */
	private now(): Date {
		const value = this.clock();
		if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
			throw new TypeError("DeadlineProcessor: clock must return a valid Date");
		}
		return value;
	}
}

/**
 * Throws when the store returned no valid count, because a postponement to an
 * invalid time can hide the deadline for good.
 */
function countOf(
	deadline: DueDeadline,
	count: "attempts" | "postponements",
): number {
	const value = deadline[count];
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new TypeError(
			`DeadlineProcessor: the store returned deadline ${deadline.deliveryId} ` +
				`with ${count} ${String(value)}; expected an integer >= 0`,
		);
	}
	return value;
}

/**
 * A pass remembers each deadline that failed in it, so that it delivers none
 * of them again. This limit bounds that memory. The end of a pass loses no
 * deadline: the next pass delivers the deadlines that are still due.
 */
const FAILED_DEADLINES_THAT_END_A_PASS = 10_000;

const POLL_SURFACE = [
	"due",
	"markDelivered",
	"markFailed",
	"postpone",
	"moveToDeadLetters",
] as const;

/**
 * Throws when the store lacks a method that the processor calls. Without
 * this check, the first call of the method fails as a store failure in each
 * cycle, and the loop only backs off.
 */
function assertPollSurface(
	// A caller without types can pass no store at all.
	store: Partial<Record<(typeof POLL_SURFACE)[number], unknown>> | undefined,
): void {
	for (const method of POLL_SURFACE) {
		if (typeof store?.[method] !== "function") {
			throw new TypeError(
				`DeadlineProcessor: the store has no ${method}. ` +
					`A deadline store must implement ${method}, and a wrapper must forward it.`,
			);
		}
	}
}
