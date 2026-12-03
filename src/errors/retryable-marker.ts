import { findInCauseChain } from "@shirudo/base-error";

/**
 * The `retryable` marker that decides for `error`: the marker of the error
 * nearest to `error` in its cause chain that states one. An error that
 * states `retryable: false` overrules a retryable cause, because it knows
 * more than its cause. `undefined` when no error in the chain states a
 * marker.
 */
export function nearestRetryableMarker(error: unknown): boolean | undefined {
	return findInCauseChain(error, statesRetryable)?.retryable;
}

function statesRetryable(node: unknown): node is { retryable: boolean } {
	return (
		node !== null &&
		typeof node === "object" &&
		typeof (node as { retryable?: unknown }).retryable === "boolean"
	);
}
