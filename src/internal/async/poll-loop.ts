import { assertPositiveInteger, assertTimerDelay } from "../validate";
import { computeBackoffDelay } from "./backoff";
import { joinWithoutBlockingOnAbort } from "./in-flight";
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
 * the reentrancy-safe `drainOnce` that runs one pass at a time, and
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
	 * empty cycles (a subclass may bump by more, e.g. to a record's
	 * attempt count, via direct assignment).
	 */
	protected consecutiveFailures = 0;

	private inFlightPass?: Promise<"drained" | "stopped">;

	/**
	 * The pass that starts when the pass in flight ends. All the calls that
	 * arrive during the pass in flight share it.
	 */
	private nextPass?: Promise<"drained" | "stopped">;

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
		this.jitter = options.random ?? Math.random;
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
	 * stopped without a failure has no failure to pace.
	 */
	async run(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			const outcome = await this.drainOnce(signal);
			if (signal.aborted) return;
			const failed = outcome === "stopped" && this.consecutiveFailures > 0;
			await sleepResolvingOnAbort(
				failed ? this.currentBackoff() : this.pollIntervalMs,
				signal,
			);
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
	 */
	async drainOnce(signal?: AbortSignal): Promise<"drained" | "stopped"> {
		// The next pass comes first: when a pass ends, no pass is in flight
		// until the next pass starts, and a call in that gap must not start
		// a competing pass.
		if (this.nextPass === undefined) {
			const inFlight = this.inFlightPass;
			if (inFlight === undefined) return this.startPass(signal);
			if (signal?.aborted) return "stopped";
			const startNextPass = (): Promise<"drained" | "stopped"> => {
				this.nextPass = undefined;
				return this.startPass(signal);
			};
			this.nextPass = inFlight.then(startNextPass, startNextPass);
		}
		return joinWithoutBlockingOnAbort(this.nextPass, signal);
	}

	private startPass(signal?: AbortSignal): Promise<"drained" | "stopped"> {
		const pass = this.pass(signal);
		this.inFlightPass = pass;
		const clear = (): void => {
			if (this.inFlightPass === pass) this.inFlightPass = undefined;
		};
		void pass.then(clear, clear);
		return pass;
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
