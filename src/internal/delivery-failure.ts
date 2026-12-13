import { findInCauseChain } from "@shirudo/base-error";

/** Operational classification applied to one failed background delivery. */
export type DeliveryFailureKind = "transient" | "permanent" | "unknown";

/** Consumer-owned translation from an adapter error to delivery semantics. */
export type DeliveryFailureClassifier = (error: unknown) => DeliveryFailureKind;

/** Result of applying a delivery-failure classifier safely. */
export interface DeliveryFailureAssessment {
	/** How the shell will account for and recover from the failure. */
	readonly kind: DeliveryFailureKind;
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
 * name of a native `TimeoutError` decides. So a wrapper that marks a failure
 * permanent wins over a retryable cause. `retryable: false` is permanent,
 * also on an error with a connection code. `retryable: true`, a
 * `TimeoutError`, and the connection codes `ECONNREFUSED`, `ECONNRESET`,
 * `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, and `ENETUNREACH` are
 * transient. Unmapped errors stay unknown and use the shell's safe accounting
 * default.
 */
export function classifyDeliveryFailure(error: unknown): DeliveryFailureKind {
	const decisive = findInCauseChain(error, isDecisiveFailure) as
		| FailureMarkers
		| undefined;
	if (decisive === undefined) return "unknown";
	return decisive.retryable === false ? "permanent" : "transient";
}

function isDecisiveFailure(node: unknown): boolean {
	if (node === null || typeof node !== "object") return false;
	const { name, retryable, code } = node as FailureMarkers;
	return (
		typeof retryable === "boolean" ||
		name === "TimeoutError" ||
		CONNECTION_FAILURE_CODES.has(code)
	);
}

/** Applies a custom/default classifier without letting it break the worker. */
export function assessDeliveryFailure(
	error: unknown,
	classifier: DeliveryFailureClassifier = classifyDeliveryFailure,
): DeliveryFailureAssessment {
	try {
		const kind = classifier(error);
		if (KINDS.has(kind)) return Object.freeze({ kind });
		return Object.freeze({
			kind: "unknown",
			classifierError: new TypeError(
				`Delivery failure classifier returned invalid kind: ${String(kind)}`,
			),
		});
	} catch (classifierError) {
		return Object.freeze({ kind: "unknown", classifierError });
	}
}
