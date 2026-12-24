import { boundMember } from "../member-function";
import { assertPositiveInteger, assertTimerDelay } from "../validate";
import { computeBackoffDelay } from "./backoff";
import { type DrainOutcome, joinWithoutBlockingOnAbort } from "./in-flight";
import { sleepResolvingOnAbort } from "./sleep";

/** Numeric options every kit poll loop shares; see the concrete classes. */
export interface PollLoopOptions {
	batchSize?: number;
	pollIntervalMs?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	random?: () => number;
}

/**
 * The hardened poll-loop shell shared by `OutboxDispatcher` and
 * `DeadlineProcessor`, so the operationally tricky parts exist exactly
 * once: the never-rejecting `run(signal)` cadence (idle sleep after a
 * pass without a failure, jittered streak backoff after a failed pass),
 * the pause that a failure of the receiver requests, the reentrancy-safe `drainOnce` that runs one pass at a time, and
 * option validation.
 * Subclasses implement one thing: {@link pass}, the delivery semantics
 * of their port. Internal plumbing, not exported from the package
 * entries.
 */
export abstract class PollLoop {
	protected readonly batchSize: number;
	private readonly pollIntervalMs: number;
	private readonly baseDelayMs: number;
	private readonly maxDelayMs: number;
	private readonly jitter: () => number;

	/**
	 * Failed cycles since the last clean one; drives the backoff.
	 * Subclasses bump it once per failed cycle and reset it on clean or
	 * empty cycles.
	 */
	protected consecutiveFailures = 0;

	/** The end of the pause on the monotonic clock, which no clock change moves. */
	private pausedUntil = 0;

	private inFlightPass?: Promise<DrainOutcome>;

	/**
	 * The pass that starts when the pass in flight ends. All the calls that
	 * arrive during the pass in flight share it.
	 */
	private nextPass?: Promise<DrainOutcome>;

	protected constructor(context: string, options: PollLoopOptions) {
		const batchSize = options.batchSize ?? 32;
		assertPositiveInteger(context, "batchSize", batchSize);
		this.batchSize = batchSize;
		this.pollIntervalMs = options.pollIntervalMs ?? 250;
		this.baseDelayMs = options.baseDelayMs ?? 50;
		this.maxDelayMs = options.maxDelayMs ?? 5000;
		assertTimerDelay(context, "pollIntervalMs", this.pollIntervalMs);
		assertTimerDelay(context, "baseDelayMs", this.baseDelayMs);
		assertTimerDelay(context, "maxDelayMs", this.maxDelayMs);
		this.jitter = boundMember(options, "random") ?? Math.random;
	}

	/**
	 * One full pass over the backlog: loop batches until nothing is
	 * pending (`"drained"`) or a failure ends the cycle (`"stopped"`).
	 * Must never reject; only ever one pass is in flight.
	 */
	protected abstract pass(signal?: AbortSignal): Promise<"drained" | "stopped">;

	/**
	 * Runs the poll loop until `signal` aborts, then resolves. Never
	 * rejects. A `"stopped"` pass with a failure streak sleeps the backoff
	 * of that streak. Each other pass sleeps `pollIntervalMs`: a pass that
	 * stopped without a failure has no failure to pace. A pause replaces
	 * the two: the loop sleeps until the pause ends.
	 */
	async run(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			const outcome = await this.drainOnce(signal);
			if (signal.aborted) return;
			await sleepResolvingOnAbort(this.delayAfterPass(outcome), signal);
		}
	}

	/**
	 * Single pass for cron triggers and serverless runtimes; returns
	 * without sleeping (the tick cadence is the retry pacing; only
	 * `run` sleeps the backoff).
	 *
	 * Reentrancy-safe: a call during an in-flight pass starts no competing
	 * pass. It waits for the next pass, which starts when the pass in flight
	 * ends. The pass in flight can have made its last read before the call,
	 * so its answer does not cover a record that was stored between the two.
	 * All the calls that arrive during one pass share the next pass. The next
	 * pass runs with the `signal` of the first of these calls. The `signal`
	 * of each other call ends only the wait of that call.
	 *
	 * With producers that keep the backlog non-empty, "until drained"
	 * can outlast a bounded invocation: pass a `signal` wired to your
	 * runtime's deadline (`AbortSignal.timeout(...)`) so the pass ends
	 * cleanly; completed work stays acknowledged, the rest waits for
	 * the next tick.
	 *
	 * During a pause that the failure classifier requested, the call starts
	 * no pass and resolves with `"paused"`. It resolves without I/O, so a
	 * loop that calls again at once blocks the event loop. The instance
	 * holds the pause, so keep the instance between the ticks.
	 */
	async drainOnce(signal?: AbortSignal): Promise<DrainOutcome> {
		// The next pass comes first: when a pass ends, no pass is in flight
		// until the next pass starts, and a call in that gap must not start
		// a competing pass.
		if (this.nextPass === undefined) {
			const inFlight = this.inFlightPass;
			if (inFlight === undefined) return this.startPass(signal);
			if (signal?.aborted) return "stopped";
			const startNextPass = (): Promise<DrainOutcome> => {
				this.nextPass = undefined;
				return this.startPass(signal);
			};
			this.nextPass = inFlight.then(startNextPass, startNextPass);
		}
		return joinWithoutBlockingOnAbort(this.nextPass, signal);
	}

	/**
	 * Starts a pause of at least `minimumMs` and at least the backoff of the
	 * current failure streak. The backoff paces a receiver that names no
	 * time or the time `0`.
	 */
	protected pauseFor(minimumMs: number): void {
		this.pausedUntil =
			performance.now() + Math.max(minimumMs, this.currentBackoff());
	}

	private remainingPauseMs(): number {
		return Math.max(0, Math.ceil(this.pausedUntil - performance.now()));
	}

	private startPass(signal?: AbortSignal): Promise<DrainOutcome> {
		if (!signal?.aborted && this.remainingPauseMs() > 0) {
			return Promise.resolve("paused");
		}
		const pass = this.pass(signal);
		this.inFlightPass = pass;
		const clear = (): void => {
			if (this.inFlightPass === pass) this.inFlightPass = undefined;
		};
		void pass.then(clear, clear);
		return pass;
	}

	private delayAfterPass(outcome: DrainOutcome): number {
		const pauseMs = this.remainingPauseMs();
		if (pauseMs > 0) return pauseMs;
		const failed = outcome === "stopped" && this.consecutiveFailures > 0;
		return failed ? this.currentBackoff() : this.pollIntervalMs;
	}

	/** Backoff for the current consecutive-failure streak. */
	private currentBackoff(): number {
		return computeBackoffDelay(this.consecutiveFailures, {
			baseDelayMs: this.baseDelayMs,
			maxDelayMs: this.maxDelayMs,
			random: this.jitter,
		});
	}
}
