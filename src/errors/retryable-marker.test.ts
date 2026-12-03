import { describe, expect, it } from "vite-plus/test";
import { nearestRetryableMarker } from "./retryable-marker";

function failure(
	message: string,
	markers: { readonly retryable?: boolean; readonly cause?: unknown } = {},
): Error {
	const { cause, ...rest } = markers;
	return Object.assign(new Error(message, { cause }), rest);
}

describe("nearestRetryableMarker", () => {
	it("lets an outer retryable false win over a deeper retryable true", () => {
		const error = failure("rejected for good", {
			retryable: false,
			cause: failure("connection reset", { retryable: true }),
		});

		expect(nearestRetryableMarker(error)).toBe(false);
	});

	it("lets an outer retryable true win over a deeper retryable false", () => {
		const error = failure("try again later", {
			retryable: true,
			cause: failure("validation failed", { retryable: false }),
		});

		expect(nearestRetryableMarker(error)).toBe(true);
	});

	it("takes the marker of a cause when the outer error carries none", () => {
		const error = failure("driver wrapped the failure", {
			cause: failure("serialization failure", { retryable: true }),
		});

		expect(nearestRetryableMarker(error)).toBe(true);
	});

	it("finds no marker in a chain without one", () => {
		const error = failure("unmapped", { cause: failure("driver error") });

		expect(nearestRetryableMarker(error)).toBeUndefined();
	});

	it("ignores a retryable property that is not a boolean", () => {
		const error = Object.assign(new Error("odd marker"), { retryable: "yes" });

		expect(nearestRetryableMarker(error)).toBeUndefined();
	});

	it("finds no marker in a circular cause chain without one", () => {
		const first = new Error("first");
		const second = new Error("second", { cause: first });
		Object.assign(first, { cause: second });

		expect(nearestRetryableMarker(second)).toBeUndefined();
	});

	it("finds no marker in a value that is not an object", () => {
		expect(nearestRetryableMarker("connection reset")).toBeUndefined();
	});
});
