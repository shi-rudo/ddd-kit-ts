import { assertTimerDelay } from "../validate";
import { computeBackoffDelay } from "./backoff";

/** The options that give a failed delivery its redelivery delay. */
export interface RedeliveryDelayOptions {
	readonly redeliveryDelayMs?: number;
	readonly maxRedeliveryDelayMs?: number;
	readonly random?: () => number;
}

const DEFAULT_REDELIVERY_DELAY_MS = 1000;
const DEFAULT_MAX_REDELIVERY_DELAY_MS = 3_600_000;

/**
 * The rule for the redelivery delay of a delivery loop. The returned
 * function gives the delay after a failed delivery: `redeliveryDelayMs`,
 * doubled for each earlier failure of the same work, with jitter, up to
 * `maxRedeliveryDelayMs`. Throws a `RangeError` when the options give no
 * valid delay. `owner` names the loop in the message.
 */
export function createRedeliveryDelay(
	owner: string,
	options: RedeliveryDelayOptions,
): (earlierFailures: number) => number {
	const baseDelayMs = options.redeliveryDelayMs ?? DEFAULT_REDELIVERY_DELAY_MS;
	assertTimerDelay(owner, "redeliveryDelayMs", baseDelayMs);
	const maxDelayMs =
		options.maxRedeliveryDelayMs ?? DEFAULT_MAX_REDELIVERY_DELAY_MS;
	assertTimerDelay(owner, "maxRedeliveryDelayMs", maxDelayMs);
	if (baseDelayMs > maxDelayMs) {
		const base = describeOption(baseDelayMs, options.redeliveryDelayMs);
		const max = describeOption(maxDelayMs, options.maxRedeliveryDelayMs);
		throw new RangeError(
			`${owner}: redeliveryDelayMs (${base}) must not be above ` +
				`maxRedeliveryDelayMs (${max})`,
		);
	}
	const random = options.random ?? Math.random;
	return (earlierFailures) =>
		computeBackoffDelay(earlierFailures + 1, {
			baseDelayMs,
			maxDelayMs,
			random,
		});
}

function describeOption(value: number, given: number | undefined): string {
	return given === undefined ? `${value}, the default` : `${value}`;
}
