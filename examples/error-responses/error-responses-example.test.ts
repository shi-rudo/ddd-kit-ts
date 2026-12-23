import { describe, expect, it } from "vite-plus/test";
import {
	AggregateNotFoundError,
	ConcurrencyConflictError,
	ForeignEventError,
	KitWiringError,
} from "../../src/errors/kit-errors";
import {
	errorResponse,
	OrderAlreadyShippedError,
} from "./error-responses-example";

const identity = { aggregateType: "Order", aggregateId: "secret-order" };

const conflict = (reason: "stale_version" | "version_unchanged") =>
	new ConcurrencyConflictError({
		reason,
		identity,
		expectedVersion: 1,
		actualVersion: 2,
	});

describe("the HTTP response for an error", () => {
	it.each([
		["a missing aggregate", new AggregateNotFoundError({ identity }), 404],
		["a concurrency conflict", conflict("stale_version"), 409],
		[
			"a domain error of the application",
			new OrderAlreadyShippedError("secret-order"),
			409,
		],
	])("has the status of the catalog for %s", async (_, error, status) => {
		const response = errorResponse(error);

		expect(response.status).toBe(status);
		expect(response.headers.get("content-type")).toContain(
			"application/problem+json",
		);
		expect(await response.json()).toMatchObject({ status, code: error.code });
	});

	it.each([
		[
			"an infrastructure error that the client cannot act on",
			new ForeignEventError({
				eventType: "OrderShipped",
				expected: identity,
				actual: { aggregateType: "Invoice", aggregateId: "secret-invoice" },
			}),
		],
		[
			"a wiring error",
			new KitWiringError({
				code: "TRANSACTION_CLOSED",
				message: "secret message",
			}),
		],
		["an unknown error", new Error("secret message")],
	])("is a 500 without a detail for %s", async (_, error) => {
		const response = errorResponse(error);

		expect(response.status).toBe(500);
		const body = await response.text();
		expect(body).toContain("INTERNAL_ERROR");
		expect(body).not.toContain("secret");
	});

	it("offers a retry for a conflict, but not for a defect of the adapter", async () => {
		const offered = await errorResponse(conflict("stale_version")).json();
		const refused = await errorResponse(conflict("version_unchanged")).json();

		expect(offered.retryable).toBe(true);
		expect(refused.retryable).not.toBe(true);
	});
});
