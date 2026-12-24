import { boundMember } from "../member-function";
import { assertTimerDelay } from "../validate";
import { computeBackoffDelay } from "./backoff";

/** The options that give a failed delivery its redelivery delay. */
export interface RedeliveryDelayOptions {
	readonly redeliveryDelayMs?: number;
	readonly maxRedeliveryDelayMs?: number;
	readonly random?: () => number;
}

/**
 * The options that give a delivery its redelivery delay after a transient
 * failure.
 */
export interface TransientRedeliveryDelayOptions {
	readonly redeliveryDelayMs?: number;
	readonly maxTransientRedeliveryDelayMs?: number;
	readonly random?: () => number;
}

const DEFAULT_REDELIVERY_DELAY_MS = 1000;
const DEFAULT_MAX_REDELIVERY_DELAY_MS = 3_600_000;
const DEFAULT_MAX_TRANSIENT_REDELIVERY_DELAY_MS = 30_000;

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
	return createGrowingDelay(
		owner,
		options.redeliveryDelayMs,
		boundMember(options, "random"),
		{
			option: "maxRedeliveryDelayMs",
			given: options.maxRedeliveryDelayMs,
			defaultMs: DEFAULT_MAX_REDELIVERY_DELAY_MS,
		},
	);
}

/**
 * The ceiling for a redelivery delay that the rule of the loop did not
 * compute. The returned function gives the delay, up to
 * `maxRedeliveryDelayMs`, with no jitter. Throws a `RangeError` when the
 * option is not a valid delay.
 */
export function createRedeliveryDelayCeiling(
	owner: string,
	options: Pick<RedeliveryDelayOptions, "maxRedeliveryDelayMs">,
): (delayMs: number) => number {
	const maxDelayMs =
		options.maxRedeliveryDelayMs ?? DEFAULT_MAX_REDELIVERY_DELAY_MS;
	assertTimerDelay(owner, "maxRedeliveryDelayMs", maxDelayMs);
	return (delayMs) => Math.min(delayMs, maxDelayMs);
}

/**
 * The rule for the redelivery delay after a transient failure. It is the
 * rule of {@link createRedeliveryDelay} with a ceiling of its own,
 * `maxTransientRedeliveryDelayMs`. The returned function takes the earlier
 * transient failures of the same work.
 */
export function createTransientRedeliveryDelay(
	owner: string,
	options: TransientRedeliveryDelayOptions,
): (earlierTransientFailures: number) => number {
	return createGrowingDelay(
		owner,
		options.redeliveryDelayMs,
		boundMember(options, "random"),
		{
			option: "maxTransientRedeliveryDelayMs",
			given: options.maxTransientRedeliveryDelayMs,
			defaultMs: DEFAULT_MAX_TRANSIENT_REDELIVERY_DELAY_MS,
		},
	);
}

interface DelayCeiling {
	readonly option: string;
	readonly given: number | undefined;
	readonly defaultMs: number;
}

function createGrowingDelay(
	owner: string,
	givenBaseDelayMs: number | undefined,
	givenRandom: (() => number) | undefined,
	ceiling: DelayCeiling,
): (earlierFailures: number) => number {
	const baseDelayMs = givenBaseDelayMs ?? DEFAULT_REDELIVERY_DELAY_MS;
	assertTimerDelay(owner, "redeliveryDelayMs", baseDelayMs);
	const maxDelayMs = ceiling.given ?? ceiling.defaultMs;
	assertTimerDelay(owner, ceiling.option, maxDelayMs);
	if (baseDelayMs > maxDelayMs) {
		const base = describeOption(baseDelayMs, givenBaseDelayMs);
		const max = describeOption(maxDelayMs, ceiling.given);
		throw new RangeError(
			`${owner}: redeliveryDelayMs (${base}) must not be above ` +
				`${ceiling.option} (${max})`,
		);
	}
	const random = givenRandom ?? Math.random;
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
