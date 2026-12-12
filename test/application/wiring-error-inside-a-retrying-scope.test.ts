import { describe, expect, it } from "vite-plus/test";
import {
	invalidFlushStatementError,
	repositoryErrorMappingFailedError,
} from "../../src/application/unit-of-work/errors";
import {
	ConcurrencyConflictError,
	RetryingTransactionScope,
	type TransactionScope,
} from "../../src/index";

const identity = { aggregateType: "Account", aggregateId: "a-1" };

const lostRace = () =>
	new ConcurrencyConflictError({
		reason: "stale_version",
		identity,
		expectedVersion: 1,
		actualVersion: 2,
	});

const wiringErrorsWithARetryableCause = [
	[
		"REPOSITORY_ERROR_MAPPING_FAILED",
		() =>
			repositoryErrorMappingFailedError({
				identity,
				intent: "update",
				persistenceError: lostRace(),
				mapperError: new TypeError("mapper defect"),
			}),
	],
	[
		"INVALID_FLUSH_STATEMENT",
		() =>
			invalidFlushStatementError({
				identity,
				intent: "add",
				reason: "duplicate_check_failed",
				cause: lostRace(),
				classifierCause: new TypeError("classifier defect"),
			}),
	],
] as const;

describe("a wiring error with a retryable cause inside a RetryingTransactionScope", () => {
	it.each(wiringErrorsWithARetryableCause)(
		"rejects with %s on the first attempt",
		async (_code, wiringError) => {
			const raised = wiringError();
			let attempts = 0;
			const failing: TransactionScope<undefined> = {
				transactional: async () => {
					attempts += 1;
					throw raised;
				},
			};
			const scope = new RetryingTransactionScope(failing, {
				sleep: async () => {},
			});

			const rejection = await scope
				.transactional(async () => "unreachable")
				.catch((error: unknown) => error);

			expect(rejection).toBe(raised);
			expect(attempts).toBe(1);
		},
	);
});
