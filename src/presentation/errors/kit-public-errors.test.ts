import { ValidationError } from "@shirudo/base-error";
import {
	LocalizedMessageSet,
	project,
	toProblem,
} from "@shirudo/base-error/public-error";
import { describe, expect, it } from "vite-plus/test";
import {
	DomainTransitionGuardRejectedError,
	InvalidDomainTransitionError,
} from "../../domain/state-machine/errors";
import { createMoneyFactory } from "../../domain/value-object/money/factory";
import { moneyFromDto } from "../../domain/value-object/money/money";
import {
	AggregateNotFoundError,
	ConcurrencyConflictError,
	DomainError,
	ExpectedVersionMismatchError,
	IdempotencyClaimLostError,
	IdempotencyInFlightError,
	IdempotencyKeyReuseError,
	IdempotencyReconciliationRequiredError,
	type KitErrorCode,
} from "../../errors/kit-errors";
import { createKitPublicErrors } from "./kit-public-errors";
import { toPublicErrorView } from "./public-error-view";

class OrderAlreadyShippedError extends DomainError<"ORDER_ALREADY_SHIPPED"> {
	constructor(orderId: string) {
		super({
			code: "ORDER_ALREADY_SHIPPED",
			message: `Order ${orderId} has already been shipped`,
		});
	}
}

/**
 * The status of each kit code. `undefined` means that the code falls back to
 * INTERNAL_ERROR on purpose: the client cannot act on it.
 */
const STATUS_OF_KIT_CODE: Record<KitErrorCode, number | undefined> = {
	ACKNOWLEDGED_RECORD_PENDING: undefined,
	AGGREGATE_DELETED: undefined,
	AGGREGATE_NOT_FOUND: 404,
	AGGREGATE_TRACKING: undefined,
	CHILD_ROW_COUNT_MISMATCH: undefined,
	COMMIT_FAILED: undefined,
	CONCURRENCY_CONFLICT: 409,
	DIRECT_EVENT_RECORDING: undefined,
	DIRECT_STATE_MUTATION: undefined,
	DOMAIN_TRANSITION_GUARD_REJECTED: 409,
	DUPLICATE_AGGREGATE: 409,
	DUPLICATE_CHILD_ROW_KEY: undefined,
	DUPLICATE_ENTITY_ID: undefined,
	DUPLICATE_EVENT_ID: undefined,
	DUPLICATE_HANDLER_REGISTRATION: undefined,
	DUPLICATE_KIT_COPY: undefined,
	ENTITY_ID_MISMATCH: undefined,
	ERROR_MAPPER_FAILED: undefined,
	EVENT_AGGREGATE_IDENTITY_INVALID: undefined,
	EVENT_BUS_CLOSED: undefined,
	EVENT_COLLECTION_FAILED: undefined,
	EVENT_ID_INVALID: undefined,
	EVENT_ID_REQUIRED: undefined,
	EVENT_OCCURRED_AT_INVALID: undefined,
	EVENT_OCCURRED_AT_REQUIRED: undefined,
	EVENT_PAYLOAD_INVALID: undefined,
	EVENT_PAYLOAD_SCHEMA_ASYNC: undefined,
	EVENT_SCHEMA_VERSION_INVALID: undefined,
	EVENT_TYPE_INVALID: undefined,
	EXPECTED_VERSION_MISMATCH: 409,
	FOLD_RETURNED_NO_STATE: undefined,
	FOREIGN_EVENT: undefined,
	HAND_BUILT_EVENT: undefined,
	IDEMPOTENCY_CLAIM_LOST: 503,
	IDEMPOTENCY_COMPLETED_WITHOUT_CLAIM: undefined,
	IDEMPOTENCY_IN_FLIGHT: 409,
	IDEMPOTENCY_KEY_REUSE: 422,
	IDEMPOTENCY_RECONCILIATION_REQUIRED: 503,
	INVALID_CHILD_ROW_KEY: undefined,
	INVALID_COMMAND_MESSAGE: undefined,
	INVALID_DOMAIN_MACHINE_CONTEXT: undefined,
	INVALID_DOMAIN_MACHINE_DEFINITION: undefined,
	INVALID_DOMAIN_MACHINE_INPUT: undefined,
	INVALID_DOMAIN_MACHINE_SNAPSHOT: undefined,
	INVALID_DOMAIN_TRANSITION: 409,
	INVALID_DOMAIN_TRANSITION_GUARD_RESULT: undefined,
	INVALID_DOMAIN_TRANSITION_RESULT: undefined,
	INVALID_EVENT_STREAM_PAGE: undefined,
	INVALID_FLUSH_STATEMENT: undefined,
	INVALID_INTEGRATION_MESSAGE: undefined,
	INVALID_MONEY: 422,
	INVALID_MONEY_ARGUMENT: undefined,
	INVALID_MONEY_SCALE: undefined,
	INVALID_RELATIONAL_CHANGE_SET: undefined,
	INVALID_RELATIONAL_ROWS: undefined,
	INVALID_REPOSITORY_ADAPTER: undefined,
	INVALID_REPOSITORY_DEFINITION: undefined,
	INVALID_VERSION: undefined,
	IN_MEMORY_CAPACITY_EXCEEDED: undefined,
	MISATTRIBUTED_EVENT: undefined,
	MISSING_ENTITY_ID: undefined,
	MISSING_FOLD: undefined,
	MISSING_HANDLER: undefined,
	MISSING_REFERENCED_CHILD_ROW: undefined,
	MONEY_CURRENCY_MISMATCH: 422,
	MONEY_PRECISION_LOSS: 422,
	MONEY_SCALE_MISMATCH: 422,
	MONEY_SNAPSHOT_LIMIT_EXCEEDED: undefined,
	NESTED_UNIT_OF_WORK: undefined,
	PENDING_EVENT_BATCH_MISMATCH: undefined,
	PENDING_EVENT_LIMIT_EXCEEDED: undefined,
	PROJECTION_GAP: undefined,
	PROJECTION_IDENTITY_VIOLATION: undefined,
	PROJECTION_ORDER_VIOLATION: undefined,
	PROJECTION_RECEIPT_VIOLATION: undefined,
	PROTOTYPE_POLLUTION: undefined,
	PUBLISH_DEPTH_EXCEEDED: undefined,
	REENTRANT_APPLY: undefined,
	REENTRANT_DOMAIN_STATE_MACHINE_EVALUATION: undefined,
	REENTRANT_EVENT_RECORDING: undefined,
	REPLAY_REJECTED: undefined,
	REPLAY_TARGET_MISMATCH: undefined,
	REPOSITORY_ERROR_MAPPING_FAILED: undefined,
	ROLLBACK_FAILED: undefined,
	SNAPSHOT_CORRUPTED: undefined,
	SNAPSHOT_SCHEMA_MISMATCH: undefined,
	SNAPSHOT_TIME_INVALID: undefined,
	SNAPSHOT_VERSION_NOT_RESTORED: undefined,
	SNAPSHOT_WITH_PENDING_EVENTS: undefined,
	TRANSACTION_CLOSED: undefined,
	UNKNOWN_CURRENCY: 422,
	UNMANAGED_INSTANCE: undefined,
	UNPROJECTABLE_EVENT: undefined,
	UNREGISTERED_CHANGES: undefined,
	UNREGISTERED_HANDLER: undefined,
	UNREPLAYABLE_AGGREGATE: undefined,
};

describe("the public status of each kit code", () => {
	it.each(Object.entries(STATUS_OF_KIT_CODE))("%s: %s", (code, status) => {
		expect(createKitPublicErrors().transportFor(code)?.status).toBe(status);
	});
});

describe("the public view of an outcome that the client can act on", () => {
	const key = "secret-key";
	const token = "secret-token";
	const fingerprint = "secret-fingerprint";

	it.each([
		{
			error: new IdempotencyInFlightError({ key }),
			status: 409,
			retryable: true,
		},
		{
			error: new IdempotencyKeyReuseError({
				key,
				storedFingerprint: fingerprint,
				receivedFingerprint: "secret-other",
			}),
			status: 422,
			retryable: undefined,
		},
		{
			error: new IdempotencyClaimLostError({ key, token }),
			status: 503,
			retryable: true,
		},
		{
			error: new IdempotencyReconciliationRequiredError({
				key,
				fingerprint,
				token,
				expiredAt: "2026-01-01T00:00:00.000Z",
			}),
			status: 503,
			retryable: undefined,
		},
		{
			error: new InvalidDomainTransitionError("secret-state", "Cancel"),
			status: 409,
			retryable: undefined,
		},
		{
			error: new DomainTransitionGuardRejectedError("secret-state", "Cancel"),
			status: 409,
			retryable: undefined,
		},
	])(
		"answers $error.code with $status and no technical detail",
		({ error, status, retryable }) => {
			const catalog = createKitPublicErrors();

			const view = toPublicErrorView(error, { catalog });
			const problem = toProblem(catalog, view);

			expect(view.code).toBe(error.code);
			expect(view.retryable).toBe(retryable);
			expect(problem.status).toBe(status);
			expect(JSON.stringify(problem.body)).not.toContain("secret");
		},
	);

	it("tells the client to keep the key while the outcome is unknown", () => {
		const view = toPublicErrorView(
			new IdempotencyReconciliationRequiredError({
				key,
				fingerprint,
				token,
				expiredAt: "2026-01-01T00:00:00.000Z",
			}),
		);

		expect(view.message).toBe(
			"It is not yet known if an earlier request with this idempotency key took effect. Do not send the request with a new key.",
		);
	});
});

describe("createKitPublicErrors catalog", () => {
	const kitPublicErrors = createKitPublicErrors();

	it("carries transport metadata for the kit's public codes", () => {
		expect(kitPublicErrors.transportFor("AGGREGATE_NOT_FOUND")?.status).toBe(
			404,
		);
		expect(kitPublicErrors.transportFor("CONCURRENCY_CONFLICT")?.status).toBe(
			409,
		);
		expect(kitPublicErrors.transportFor("DUPLICATE_AGGREGATE")?.status).toBe(
			409,
		);
		expect(kitPublicErrors.transportFor("VALIDATION_FAILED")?.status).toBe(422);
		expect(kitPublicErrors.fallback.publicCode).toBe("INTERNAL_ERROR");
		expect(kitPublicErrors.fallback.status).toBe(500);
	});

	it("carries transport metadata for the money boundary codes", () => {
		expect(kitPublicErrors.transportFor("INVALID_MONEY")?.status).toBe(422);
		expect(kitPublicErrors.transportFor("MONEY_PRECISION_LOSS")?.status).toBe(
			422,
		);
		expect(kitPublicErrors.transportFor("UNKNOWN_CURRENCY")?.status).toBe(422);
		expect(
			kitPublicErrors.transportFor("MONEY_CURRENCY_MISMATCH")?.status,
		).toBe(422);
		expect(kitPublicErrors.transportFor("MONEY_SCALE_MISMATCH")?.status).toBe(
			422,
		);
	});

	it("projects an invalid scale of the currency table as an internal error, not as a rejection of the amount", () => {
		const money = createMoneyFactory({
			scaleFor: () => "2" as unknown as number,
		});
		let thrown: unknown;
		try {
			money.parse("10.99", "EUR");
		} catch (error) {
			thrown = error;
		}

		expect(toPublicErrorView(thrown).code).toBe("INTERNAL_ERROR");
	});

	it("projects money errors by their code with client-safe messages", () => {
		let thrown: unknown;
		try {
			moneyFromDto({ amountMinor: "10.99", currency: "EUR", scale: 2 });
		} catch (error) {
			thrown = error;
		}
		const view = toPublicErrorView(thrown);
		expect(view.code).toBe("INVALID_MONEY");
		// the client-safe message never echoes the technical input details
		expect(view.message).not.toContain("10.99");
		expect(view.message).toBe(
			"The submitted amount is not a valid monetary value.",
		);
	});

	it("projects kit errors by their code, carrying the retryable hint", () => {
		const view = project(
			kitPublicErrors,
			new ConcurrencyConflictError({
				reason: "stale_version",
				identity: { aggregateType: "Order", aggregateId: "o-1" },
				expectedVersion: 1,
				actualVersion: 2,
			}),
		);

		expect(view.code).toBe("CONCURRENCY_CONFLICT");
		expect(view.retryable).toBe(true);
	});

	it("projects an expected version mismatch as a 409 without the retryable hint", () => {
		const view = toPublicErrorView(
			new ExpectedVersionMismatchError({
				identity: { aggregateType: "Order", aggregateId: "o-1" },
				intent: "update",
				expectedVersion: 3,
				loadedVersion: 4,
			}),
		);

		expect(view.code).toBe("EXPECTED_VERSION_MISMATCH");
		expect(view.retryable).toBeUndefined();
		expect(view.message).toBe(
			"The resource changed after you read it. Reload it and decide again.",
		);
		expect(
			kitPublicErrors.transportFor("EXPECTED_VERSION_MISMATCH")?.status,
		).toBe(409);
	});

	it("projects a ValidationError with sanitized issues without their messages under details", () => {
		const error = new ValidationError("invalid").addIssues([
			{ message: "must be a valid email", path: ["email"] },
		]);

		const view = project(kitPublicErrors, error);

		expect(view.code).toBe("VALIDATION_FAILED");
		expect(view.details).toEqual({
			issues: [{ path: ["email"], pointer: "email" }],
		});
	});

	it("projects the message of each issue only for a catalog built with issueMessages", () => {
		const error = new ValidationError("invalid").addIssues([
			{ message: "must be a valid email", path: ["email"] },
		]);

		const view = project(createKitPublicErrors({ issueMessages: true }), error);

		expect(view.details).toEqual({
			issues: [
				{ message: "must be a valid email", path: ["email"], pointer: "email" },
			],
		});
	});

	it("keeps a message off the wire without issueMessages, even when publicIssues() returns one", () => {
		const oversharing = {
			name: "VALIDATION_FAILED",
			category: "VALIDATION",
			publicIssues: () => [{ message: "password hunter2 is too short" }],
		};

		const view = project(createKitPublicErrors(), oversharing);

		expect(view.details).toEqual({ issues: [{}] });
	});

	it("degrades unknown errors to the INTERNAL_ERROR fallback", () => {
		const view = project(kitPublicErrors, new Error("pg pool exhausted"));

		expect(view.code).toBe("INTERNAL_ERROR");
		expect(view.details).toBeUndefined();
	});

	it("consumers extend their own factory instance; other instances stay untouched", () => {
		const extended = createKitPublicErrors().registerByCode(
			"ORDER_ALREADY_SHIPPED",
			{
				publicCode: "ORDER_ALREADY_SHIPPED",
				status: 409,
				userMessages: new LocalizedMessageSet({
					baseLocale: "en",
					messages: { en: "This order has already been shipped." },
				}),
			},
		);

		const consumerError = new OrderAlreadyShippedError("o-1");

		expect(project(extended, consumerError).code).toBe("ORDER_ALREADY_SHIPPED");
		// A fresh kit catalog is untouched: the same error falls back there.
		expect(project(createKitPublicErrors(), consumerError).code).toBe(
			"INTERNAL_ERROR",
		);
	});

	it("toPublicErrorView accepts an extended catalog", () => {
		const extended = createKitPublicErrors().registerByCode(
			"ORDER_ALREADY_SHIPPED",
			{
				publicCode: "ORDER_ALREADY_SHIPPED",
				status: 409,
				userMessages: new LocalizedMessageSet({
					baseLocale: "en",
					messages: {
						en: "This order has already been shipped.",
						de: "Diese Bestellung wurde bereits versandt.",
					},
				}),
			},
		);

		const view = toPublicErrorView(new OrderAlreadyShippedError("o-1"), {
			locale: "de-DE",
			catalog: extended,
		});

		expect(view.code).toBe("ORDER_ALREADY_SHIPPED");
		expect(view.message).toBe("Diese Bestellung wurde bereits versandt.");
		expect(view.locale).toBe("de");
	});

	it("kit errors keep their safe views through the default delegation", () => {
		const view = toPublicErrorView(
			new AggregateNotFoundError({
				identity: { aggregateType: "Order", aggregateId: "o-1" },
			}),
		);

		expect(view.code).toBe("AGGREGATE_NOT_FOUND");
		expect(view.message).toBe("The requested resource could not be found.");
		expect(view.locale).toBe("en");
	});
});
