import { describe, expect, it } from "vite-plus/test";
import { nearestRetryableMarker } from "../errors/retryable-marker";
import {
	assessDeliveryFailure,
	classifyDeliveryFailure,
	type DeliveryFailureClassifier,
} from "./delivery-failure";

const defaultRule: DeliveryFailureClassifier = classifyDeliveryFailure;
const ruleWithDelay: DeliveryFailureClassifier = () => ({
	kind: "transient",
	redeliveryDelayMs: 90_000,
});
const ruleWithTextDelay: DeliveryFailureClassifier = () => ({
	kind: "transient",
	// @ts-expect-error a redelivery delay is a number of milliseconds
	redeliveryDelayMs: "90",
});
void defaultRule;
void ruleWithDelay;
void ruleWithTextDelay;

function failure(
	message: string,
	markers: {
		readonly retryable?: boolean;
		readonly code?: unknown;
		readonly category?: unknown;
		readonly commitOutcome?: unknown;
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

	const unitOfWorkErrorsThatDidNotCommit = [
		[
			"a commit error with the outcome not-committed",
			{
				category: "INFRASTRUCTURE",
				code: "COMMIT_FAILED",
				commitOutcome: "not-committed",
			},
		],
		[
			"a rollback error",
			{ category: "INFRASTRUCTURE", code: "ROLLBACK_FAILED" },
		],
	] as const;

	it.each(unitOfWorkErrorsThatDidNotCommit)(
		"reads the connection code of the cause of %s that states retryable false",
		(_case, markers) => {
			const error = failure("the unit of work failed", {
				...markers,
				retryable: false,
				cause: failure("read ECONNRESET", { code: "ECONNRESET" }),
			});

			expect(classifyDeliveryFailure(error)).toBe("transient");
		},
	);

	it.each(unitOfWorkErrorsThatDidNotCommit)(
		"reads a TimeoutError as the cause of %s that states retryable false",
		(_case, markers) => {
			const error = failure("the unit of work failed", {
				...markers,
				retryable: false,
				cause: new DOMException("the write timed out", "TimeoutError"),
			});

			expect(classifyDeliveryFailure(error)).toBe("transient");
		},
	);

	it.each(unitOfWorkErrorsThatDidNotCommit)(
		"lets retryable false of the cause of %s win over a deeper connection code",
		(_case, markers) => {
			const error = failure("the unit of work failed", {
				...markers,
				retryable: false,
				cause: failure("the database rejected the write", {
					retryable: false,
					cause: failure("read ECONNRESET", { code: "ECONNRESET" }),
				}),
			});

			expect(classifyDeliveryFailure(error)).toBe("unknown");
		},
	);

	it.each(unitOfWorkErrorsThatDidNotCommit)(
		"treats %s as unknown when no error in its cause chain decides",
		(_case, markers) => {
			const error = failure("the unit of work failed", {
				...markers,
				retryable: false,
				cause: new Error("a constraint failed"),
			});

			expect(classifyDeliveryFailure(error)).toBe("unknown");
		},
	);

	it.each(unitOfWorkErrorsThatDidNotCommit)(
		"treats %s that states retryable true as transient, also when no error in its cause chain decides",
		(_case, markers) => {
			const error = failure("the unit of work failed", {
				...markers,
				retryable: true,
				cause: new Error("the adapter gave no marker"),
			});

			expect(classifyDeliveryFailure(error)).toBe("transient");
		},
	);

	it.each(unitOfWorkErrorsThatDidNotCommit)(
		"lets retryable false win on an error with the code of %s that is not an infrastructure error of the kit",
		(_case, markers) => {
			const error = failure("the application rejected the work", {
				...markers,
				category: undefined,
				retryable: false,
				cause: failure("read ECONNRESET", { code: "ECONNRESET" }),
			});

			expect(classifyDeliveryFailure(error)).toBe("unknown");
		},
	);

	it("treats a commit error with the outcome unknown as unknown, also when its cause has a connection code", () => {
		const error = failure("the unit of work failed", {
			category: "INFRASTRUCTURE",
			code: "COMMIT_FAILED",
			commitOutcome: "unknown",
			retryable: false,
			cause: failure("read ECONNRESET", { code: "ECONNRESET" }),
		});

		expect(classifyDeliveryFailure(error)).toBe("unknown");
	});

	it("lets retryable false win on an error with the outcome not-committed that has a different code", () => {
		const error = failure("the write failed", {
			category: "INFRASTRUCTURE",
			code: "WRITE_FAILED",
			commitOutcome: "not-committed",
			retryable: false,
			cause: failure("read ECONNRESET", { code: "ECONNRESET" }),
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

	describe("an AggregateError", () => {
		const transient = () => failure("database down", { retryable: true });

		it("is transient when each member is transient, whatever makes it transient", () => {
			const error = new AggregateError([
				transient(),
				failure("reset", { code: "ECONNRESET" }),
				failure("wrapper", { cause: transient() }),
			]);

			expect(classifyDeliveryFailure(error)).toBe("transient");
		});

		it.each([
			["states retryable false", failure("rejected", { retryable: false })],
			["has no marker", failure("unmapped")],
			["is no error", "text"],
		])("is unknown when one member %s", (_reason, member) => {
			expect(
				classifyDeliveryFailure(new AggregateError([transient(), member])),
			).toBe("unknown");
		});

		it("is unknown without members", () => {
			expect(classifyDeliveryFailure(new AggregateError([]))).toBe("unknown");
		});

		it("is read in the cause chain and as a member of another one", () => {
			const wrapped = failure("handler failed", {
				cause: new AggregateError([transient(), transient()]),
			});

			expect(classifyDeliveryFailure(wrapped)).toBe("transient");
			expect(
				classifyDeliveryFailure(new AggregateError([transient(), wrapped])),
			).toBe("transient");
		});

		it("decides with its own marker before its members", () => {
			const refused = Object.assign(new AggregateError([failure("::1")]), {
				code: "ECONNREFUSED",
			});
			const rejected = Object.assign(new AggregateError([transient()]), {
				retryable: false,
			});

			expect(classifyDeliveryFailure(refused)).toBe("transient");
			expect(classifyDeliveryFailure(rejected)).toBe("unknown");
		});

		it.each([
			[
				"transient",
				failure("reset", { code: "ECONNRESET" }),
				failure("part 1"),
			],
			["unknown", failure("rejected", { retryable: false }), transient()],
		])(
			"is %s when the marker of its cause says so, whatever its members are",
			(kind, cause, member) => {
				const error = new AggregateError([member], "batch failed", { cause });

				expect(classifyDeliveryFailure(error)).toBe(kind);
			},
		);

		it("is transient when two handlers reject with the same error object", () => {
			const shared = transient();

			expect(
				classifyDeliveryFailure(new AggregateError([shared, shared])),
			).toBe("transient");
		});

		it("is unknown when it contains itself", () => {
			const error = new AggregateError([transient()]);
			error.errors.push(failure("wrapper", { cause: error }));

			expect(classifyDeliveryFailure(error)).toBe("unknown");
		});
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

describe("assessDeliveryFailure", () => {
	const delivery = new Error("throttled");

	it("applies the default rule when it gets no classifier", () => {
		const assessment = assessDeliveryFailure(
			failure("reset", { code: "ECONNRESET" }),
		);

		expect(assessment).toEqual({ kind: "transient" });
	});

	it("gives the kind of a classifier that returns only a kind", () => {
		const assessment = assessDeliveryFailure(delivery, () => "permanent");

		expect(assessment).toEqual({ kind: "permanent" });
	});

	it("gives the kind and the redelivery delay of a classifier that returns the two", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "transient",
			redeliveryDelayMs: 90_000,
		}));

		expect(assessment).toEqual({
			kind: "transient",
			redeliveryDelayMs: 90_000,
		});
	});

	it("gives only the kind of a classification that has no redelivery delay", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "unknown",
		}));

		expect(assessment).toEqual({ kind: "unknown" });
	});

	it("reads a redelivery delay of undefined as no redelivery delay", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "transient",
			redeliveryDelayMs: undefined,
		}));

		expect(assessment).toStrictEqual({ kind: "transient" });
	});

	it("accepts a redelivery delay of 0", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "transient",
			redeliveryDelayMs: 0,
		}));

		expect(assessment).toEqual({ kind: "transient", redeliveryDelayMs: 0 });
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, "90", null])(
		"keeps the kind and reports a classifier error for the redelivery delay %s",
		(redeliveryDelayMs) => {
			const assessment = assessDeliveryFailure(delivery, () => ({
				kind: "transient",
				redeliveryDelayMs: redeliveryDelayMs as number,
			}));

			expect(assessment).toEqual({
				kind: "transient",
				classifierError: new TypeError(
					`Delivery failure classifier returned invalid redeliveryDelayMs: ${redeliveryDelayMs}`,
				),
			});
		},
	);

	it("treats a classification with an invalid kind as unknown, without its redelivery delay", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "retry" as "transient",
			redeliveryDelayMs: 90_000,
		}));

		expect(assessment).toEqual({
			kind: "unknown",
			classifierError: new TypeError(
				"Delivery failure classifier returned invalid kind: retry",
			),
		});
	});

	it.each([
		[null, "null"],
		[undefined, "undefined"],
		[{}, "undefined"],
		[true, "true"],
	])("treats the classifier result %s as unknown", (result, kind) => {
		const assessment = assessDeliveryFailure(
			delivery,
			() => result as unknown as "unknown",
		);

		expect(assessment).toEqual({
			kind: "unknown",
			classifierError: new TypeError(
				`Delivery failure classifier returned invalid kind: ${kind}`,
			),
		});
	});

	it("treats the failure as unknown and gives the error of a classifier that throws", () => {
		const classifierError = new Error("classifier bug");

		const assessment = assessDeliveryFailure(delivery, () => {
			throw classifierError;
		});

		expect(assessment).toEqual({ kind: "unknown", classifierError });
	});

	it("gives an assessment that no caller can change", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "transient",
			redeliveryDelayMs: 90_000,
		}));

		expect(Object.isFrozen(assessment)).toBe(true);
	});

	it.each(["transient", "unknown", "permanent"] as const)(
		"gives the pause that a classifier requests with a %s failure",
		(kind) => {
			const assessment = assessDeliveryFailure(delivery, () => ({
				kind,
				redeliveryDelayMs: 90_000,
				pausesWorker: true,
			}));

			expect(assessment).toStrictEqual({
				kind,
				redeliveryDelayMs: 90_000,
				pausesWorker: true,
			});
		},
	);

	it.each([false, undefined])(
		"gives no pause for a classification with pausesWorker %s",
		(pausesWorker) => {
			const assessment = assessDeliveryFailure(delivery, () => ({
				kind: "transient",
				pausesWorker,
			}));

			expect(assessment).toStrictEqual({ kind: "transient" });
		},
	);

	it("keeps the requested pause when the redelivery delay is not valid", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "transient",
			redeliveryDelayMs: Number.NaN,
			pausesWorker: true,
		}));

		expect(assessment).toStrictEqual({
			kind: "transient",
			pausesWorker: true,
			classifierError: new TypeError(
				"Delivery failure classifier returned invalid redeliveryDelayMs: NaN",
			),
		});
	});

	it("keeps the kind and the redelivery delay when pausesWorker is not a boolean", () => {
		const assessment = assessDeliveryFailure(delivery, () => ({
			kind: "transient",
			redeliveryDelayMs: 90_000,
			pausesWorker: "yes" as unknown as boolean,
		}));

		expect(assessment).toStrictEqual({
			kind: "transient",
			redeliveryDelayMs: 90_000,
			classifierError: new TypeError(
				"Delivery failure classifier returned invalid pausesWorker: yes",
			),
		});
	});
});
