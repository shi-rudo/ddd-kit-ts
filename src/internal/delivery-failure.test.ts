import { describe, expect, it } from "vite-plus/test";
import { nearestRetryableMarker } from "../errors/retryable-marker";
import { classifyDeliveryFailure } from "./delivery-failure";

function failure(
	message: string,
	markers: {
		readonly retryable?: boolean;
		readonly code?: unknown;
		readonly cause?: unknown;
	} = {},
): Error {
	const { cause, ...rest } = markers;
	return Object.assign(new Error(message, { cause }), rest);
}

describe("classifyDeliveryFailure", () => {
	it("treats an error that states retryable false as unknown, so the failure counts and the attempt ceiling applies", () => {
		const error = failure("rejected", { retryable: false });

		expect(classifyDeliveryFailure(error)).toBe("unknown");
	});

	it("lets an outer retryable false win over a deeper retryable true", () => {
		const error = failure("rejected", {
			retryable: false,
			cause: failure("connection reset", { retryable: true }),
		});

		expect(classifyDeliveryFailure(error)).toBe("unknown");
	});

	it("lets an outer retryable true win over a deeper retryable false", () => {
		const error = failure("try again later", {
			retryable: true,
			cause: failure("validation failed", { retryable: false }),
		});

		expect(classifyDeliveryFailure(error)).toBe("transient");
	});

	it("takes the marker of a cause when the outer error carries none", () => {
		const error = failure("publish failed", {
			cause: failure("broker unavailable", { retryable: true }),
		});

		expect(classifyDeliveryFailure(error)).toBe("transient");
	});

	it("treats a native TimeoutError as transient", () => {
		const error = new DOMException("publish timed out", "TimeoutError");

		expect(classifyDeliveryFailure(error)).toBe("transient");
	});

	it("treats a TimeoutError without a marker as transient when its cause states retryable false, where the nearest marker alone answers false", () => {
		const error = new DOMException("publish timed out", "TimeoutError");
		Object.defineProperty(error, "cause", {
			value: failure("rejected for good", { retryable: false }),
		});

		expect(classifyDeliveryFailure(error)).toBe("transient");
		expect(nearestRetryableMarker(error)).toBe(false);
	});

	it.each([
		"ECONNREFUSED",
		"ECONNRESET",
		"ETIMEDOUT",
		"EAI_AGAIN",
		"EPIPE",
		"EHOSTUNREACH",
		"ENETUNREACH",
	])("treats an error with the connection code %s as transient", (code) => {
		const error = failure("connect failed", { code });

		expect(classifyDeliveryFailure(error)).toBe("transient");
	});

	it("takes the connection code of a cause when the outer error carries none", () => {
		const error = new TypeError("fetch failed", {
			cause: failure("connect ECONNREFUSED 127.0.0.1:5672", {
				code: "ECONNREFUSED",
			}),
		});

		expect(classifyDeliveryFailure(error)).toBe("transient");
	});

	it("lets an outer retryable false win over a deeper connection code", () => {
		const error = failure("the broker rejected the message", {
			retryable: false,
			cause: failure("write EPIPE", { code: "EPIPE" }),
		});

		expect(classifyDeliveryFailure(error)).toBe("unknown");
	});

	it("lets retryable false win over a connection code on the same error", () => {
		const error = failure("read ECONNRESET", {
			retryable: false,
			code: "ECONNRESET",
		});

		expect(classifyDeliveryFailure(error)).toBe("unknown");
	});

	it("lets an outer connection code win over a deeper retryable false", () => {
		const error = failure("read ECONNRESET", {
			code: "ECONNRESET",
			cause: failure("rejected for good", { retryable: false }),
		});

		expect(classifyDeliveryFailure(error)).toBe("transient");
	});

	it.each([
		["a host name that DNS does not know", "ENOTFOUND"],
		["a missing file", "ENOENT"],
		["a connection code in lower case", "econnrefused"],
		["a number", 111],
	])("treats an error whose code is %s as unknown", (_case, code) => {
		const error = failure("delivery failed", { code });

		expect(classifyDeliveryFailure(error)).toBe("unknown");
	});

	it("treats an error without a marker as unknown", () => {
		expect(classifyDeliveryFailure(new Error("unmapped"))).toBe("unknown");
	});

	it("treats a circular cause chain without a marker as unknown", () => {
		const first = new Error("first");
		const second = new Error("second", { cause: first });
		Object.assign(first, { cause: second });

		expect(classifyDeliveryFailure(second)).toBe("unknown");
	});
});
