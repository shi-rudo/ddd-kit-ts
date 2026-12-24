import { findInCauseChain } from "@shirudo/base-error";
import {
	isInfrastructureErrorLike,
	type KitErrorCode,
} from "../errors/kit-errors";

/** Operational classification applied to one failed background delivery. */
export type DeliveryFailureKind = "transient" | "permanent" | "unknown";

/**
 * The answer of a classifier that knows more than the kind of a failure.
 */
export interface DeliveryFailureClassification {
	readonly kind: DeliveryFailureKind;
	/**
	 * The minimum time in milliseconds before the next delivery, as a finite
	 * number of at least `0`. The worker uses the larger value of this delay
	 * and the delay that it computes, and it adds no jitter to this delay.
	 * So a small value cannot stop the growth of the computed delay. A value
	 * above the `maxRedeliveryDelayMs` of the worker becomes that ceiling. A
	 * permanent failure has no next delivery, so the value has no effect
	 * there. `undefined` is the same as no property. If the value is not
	 * valid, the kind stays, and the worker computes the delay. The
	 * assessment then holds a `classifierError`.
	 */
	readonly redeliveryDelayMs?: number | undefined;
	/**
	 * `true` states that the failure belongs to the receiver of all the
	 * deliveries of the worker, for example a receiver that limits the rate
	 * of the requests. The worker then ends its pass and delivers nothing
	 * during the pause. The pause lasts for `redeliveryDelayMs`, up to the
	 * `maxRedeliveryDelayMs` of the worker, and at least for the failure
	 * backoff of the worker. So give the two properties together. The pause
	 * applies after each kind of failure. Each worker instance keeps its
	 * pause in memory. If the value is not a boolean, the worker does not
	 * pause, and the assessment holds a `classifierError`.
	 */
	readonly pausesWorker?: boolean | undefined;
}

/** Consumer-owned translation from an adapter error to delivery semantics. */
export type DeliveryFailureClassifier = (
	error: unknown,
) => DeliveryFailureKind | DeliveryFailureClassification;

/** Result of applying a delivery-failure classifier safely. */
export interface DeliveryFailureAssessment {
	/** How the shell will account for and recover from the failure. */
	readonly kind: DeliveryFailureKind;
	/**
	 * The redelivery delay that the classifier gave, before the worker
	 * applies its `maxRedeliveryDelayMs` and the delay that it computes.
	 * Absent when the classifier gave no valid delay.
	 */
	readonly redeliveryDelayMs?: number;
	/** `true` when the classifier requested a pause of the worker. */
	readonly pausesWorker?: true;
	/** Classifier bug or invalid return value, when classification itself failed. */
	readonly classifierError?: unknown;
}

const KINDS = new Set<DeliveryFailureKind>([
	"transient",
	"permanent",
	"unknown",
]);

interface FailureMarkers {
	readonly name?: unknown;
	readonly retryable?: unknown;
	readonly code?: unknown;
	readonly commitOutcome?: unknown;
}

/**
 * The codes that the platform sets on the error of a connection that failed
 * or closed. `ENOTFOUND` is not a member: a retry does not correct a host
 * name that DNS does not know.
 */
const CONNECTION_FAILURE_CODES: ReadonlySet<unknown> = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETUNREACH",
]);

/**
 * Default delivery classification. The nearest error in the cause chain that
 * carries a `retryable` marker, a connection code of the platform, or the
 * name of a native `TimeoutError` decides. `retryable: true`, a
 * `TimeoutError`, and the connection codes `ECONNREFUSED`, `ECONNRESET`,
 * `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, and `ENETUNREACH` are
 * transient. `retryable: false` is unknown, also on an error with a
 * connection code. So a wrapper with `retryable: false` wins over a
 * retryable cause, and the failure counts an attempt. Unmapped errors are
 * unknown too.
 *
 * A unit of work that did not commit rejects with a `ROLLBACK_FAILED` error,
 * or with a `COMMIT_FAILED` error whose `commitOutcome` is `"not-committed"`.
 * Such an error takes its `retryable` marker from its cause. So its
 * `retryable: false` does not decide, and the rule reads the cause. A
 * `COMMIT_FAILED` error with the outcome `"unknown"` decides as each other
 * error does, because its writes can be durable.
 *
 * If no error in the cause chain decides, the members of an `AggregateError`
 * in the chain do. The failure is transient only if the error has members and
 * the rule reads each of them as transient. So one unknown member counts an
 * attempt for the whole failure.
 *
 * The rule never answers permanent. `retryable: false` states that the error
 * knows no safe retry. It does not state that each later attempt fails. Only
 * a custom classifier knows the failures that no retry can repair.
 */
export function classifyDeliveryFailure(
	error: unknown,
): Exclude<DeliveryFailureKind, "permanent"> {
	return isTransient(error, []) ? "transient" : "unknown";
}

function isTransient(
	error: unknown,
	enclosing: ReadonlyArray<AggregateError>,
): boolean {
	const decisive = findInCauseChain(error, isDecisiveFailure) as
		| FailureMarkers
		| undefined;
	if (decisive !== undefined) return decisive.retryable !== false;
	const aggregate = findInCauseChain(
		error,
		(node): node is AggregateError => node instanceof AggregateError,
	);
	// An aggregate that contains itself has no end.
	if (aggregate === undefined || enclosing.includes(aggregate)) return false;
	return (
		aggregate.errors.length > 0 &&
		aggregate.errors.every((member) =>
			isTransient(member, [...enclosing, aggregate]),
		)
	);
}

function isDecisiveFailure(node: unknown): boolean {
	if (node === null || typeof node !== "object") return false;
	const { name, retryable, code } = node as FailureMarkers;
	if (retryable !== true && isUnitOfWorkErrorWithoutCommit(node)) return false;
	return (
		typeof retryable === "boolean" ||
		name === "TimeoutError" ||
		CONNECTION_FAILURE_CODES.has(code)
	);
}

function isUnitOfWorkErrorWithoutCommit(node: object): boolean {
	if (!isInfrastructureErrorLike(node)) return false;
	const { code, commitOutcome } = node as FailureMarkers;
	return (
		code === ("ROLLBACK_FAILED" satisfies KitErrorCode) ||
		(code === ("COMMIT_FAILED" satisfies KitErrorCode) &&
			commitOutcome === "not-committed")
	);
}

/**
 * Applies a classifier to the error of a failed delivery, and never throws.
 * If the classifier throws or returns an invalid kind, the kind is
 * `"unknown"`, and `classifierError` holds the fault. An invalid
 * `redeliveryDelayMs` or `pausesWorker` keeps the rest of the answer, and
 * `classifierError` holds a `TypeError` for the first of them. Without a
 * classifier, {@link classifyDeliveryFailure} applies. The assessment is
 * frozen.
 */
export function assessDeliveryFailure(
	error: unknown,
	classifier: DeliveryFailureClassifier = classifyDeliveryFailure,
): DeliveryFailureAssessment {
	try {
		const answer = classifier(error);
		const { kind, redeliveryDelayMs, pausesWorker } =
			typeof answer === "object" && answer !== null
				? answer
				: {
						kind: answer,
						redeliveryDelayMs: undefined,
						pausesWorker: undefined,
					};
		if (!KINDS.has(kind)) {
			return Object.freeze({
				kind: "unknown",
				classifierError: new TypeError(
					`Delivery failure classifier returned invalid kind: ${String(kind)}`,
				),
			});
		}
		// The classifier knows the kind, so only the invalid property falls to
		// the rule of the worker.
		const invalid = [
			redeliveryDelayMs === undefined || isRedeliveryDelay(redeliveryDelayMs)
				? undefined
				: `redeliveryDelayMs: ${String(redeliveryDelayMs)}`,
			pausesWorker === undefined || typeof pausesWorker === "boolean"
				? undefined
				: `pausesWorker: ${String(pausesWorker)}`,
		].find((fault) => fault !== undefined);
		return Object.freeze({
			kind,
			...(isRedeliveryDelay(redeliveryDelayMs) && { redeliveryDelayMs }),
			...(pausesWorker === true && { pausesWorker }),
			...(invalid !== undefined && {
				classifierError: new TypeError(
					`Delivery failure classifier returned invalid ${invalid}`,
				),
			}),
		});
	} catch (classifierError) {
		return Object.freeze({ kind: "unknown", classifierError });
	}
}

function isRedeliveryDelay(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
