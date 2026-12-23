import type { PublicIssue } from "@shirudo/base-error";
import {
	definePublicErrors,
	LocalizedMessageSet,
} from "@shirudo/base-error/public-error";
import { sanitizePublicIssues } from "./public-issues";

/** Options for {@link createKitPublicErrors}. */
export interface KitPublicErrorsOptions {
	/**
	 * Adds the `message` of each validation issue to `details.issues`.
	 * Default `false`. Set it only for messages that you wrote: the default
	 * messages of Valibot and ArkType (and of Zod 3 for `enum`) embed the
	 * rejected value.
	 */
	readonly issueMessages?: boolean;
}

/** Details shape carried by the validation views this catalog projects. */
export interface PublicErrorViewDetails {
	/** Whitelisted field issues, present only for a validation error. */
	readonly issues: readonly PublicIssue[];
}

/** Single-locale message set for the kit's built-in English texts. */
function english(message: string): LocalizedMessageSet {
	return new LocalizedMessageSet({
		baseLocale: "en",
		messages: { en: message },
	});
}

/**
 * The matcher and the details projection of the validation family for one
 * catalog.
 *
 * The matcher duck-types the base-error validation family by capability,
 * not `instanceof` (duplicate installs), and not by a name whitelist
 * (custom codes): a SCREAMING_SNAKE `name` (base-error names a
 * `ValidationError` after its code), `category === "VALIDATION"` (kit and
 * convention-following consumer errors carry DOMAIN / INFRASTRUCTURE /
 * WIRING, so a structured infrastructure error exposing a
 * `publicIssues()` method is NOT mistaken for one), and a `publicIssues()`
 * that actually returns an array. Reads and the probe call may throw on
 * hostile inputs; `project` contains a throwing matcher as a miss, which
 * keeps the projection total.
 *
 * The match keeps the array that the probe call returned, so the
 * projection reads it instead of calling `publicIssues()` a second time.
 * Each catalog keeps its own arrays, because the probe asks for messages
 * only with `issueMessages`.
 */
function validationErrorProjection(options: {
	readonly issueMessages: boolean;
}) {
	const matchedIssues = new WeakMap<object, unknown[]>();
	return {
		match(error: unknown): error is object {
			if (typeof error !== "object" || error === null) return false;
			const { name, category, publicIssues } = error as {
				name?: unknown;
				category?: unknown;
				publicIssues?: unknown;
			};
			if (
				typeof name !== "string" ||
				!/^[A-Z][A-Z0-9_]*$/.test(name) ||
				category !== "VALIDATION" ||
				typeof publicIssues !== "function"
			) {
				return false;
			}
			const issues: unknown = publicIssues.call(error, {
				messages: options.issueMessages,
			});
			if (!Array.isArray(issues)) return false;
			matchedIssues.set(error, issues);
			return true;
		},
		projectDetails(error: object): PublicErrorViewDetails {
			return {
				issues: sanitizePublicIssues(matchedIssues.get(error) ?? [], options),
			};
		},
	};
}

/**
 * Builds the kit's public-error catalog: one descriptor per kit code that
 * the client can act on, ready for base-error's `project` / `localize`
 * / `toProblem` pipeline, and the single source of truth behind
 * `toPublicErrorView`. Every other kit code is a server fault and gives the
 * `INTERNAL_ERROR` fallback. Messages are client-safe and carry no occurrence
 * data (no id, version, or technical detail).
 *
 * A FACTORY, deliberately not a shared instance: base-error's
 * `registerByCode` / `register` widen the TYPE but register into the
 * same underlying catalog, so a shared export would let one consumer's
 * extension leak into every other (and a second registration of the
 * same code throws). Each caller builds its own catalog at its
 * composition root and extends that:
 *
 * ```ts
 * import { createKitPublicErrors } from "@shirudo/ddd-kit/public-errors";
 *
 * const catalog = createKitPublicErrors().registerByCode(
 *   "ORDER_ALREADY_SHIPPED",
 *   {
 *     publicCode: "ORDER_ALREADY_SHIPPED",
 *     status: 409,
 *     userMessages: new LocalizedMessageSet({
 *       baseLocale: "en",
 *       messages: { en: "This order has already been shipped." },
 *     }),
 *   },
 * );
 * ```
 *
 * Kit errors resolve by their stable `code` (since v3,
 * `error.name === error.code`); the base-error validation family resolves
 * by capability (see the matcher), with its whitelisted issues projected
 * under `details.issues`. The message of an issue crosses only with
 * {@link KitPublicErrorsOptions.issueMessages}. Everything else degrades
 * to the `INTERNAL_ERROR` fallback.
 */
export function createKitPublicErrors(options: KitPublicErrorsOptions = {}) {
	const validation = validationErrorProjection({
		issueMessages: options.issueMessages === true,
	});
	return definePublicErrors({
		fallback: {
			publicCode: "INTERNAL_ERROR",
			status: 500,
			userMessages: english("An unexpected error occurred."),
		},
	})
		.registerByCode("AGGREGATE_NOT_FOUND", {
			publicCode: "AGGREGATE_NOT_FOUND",
			status: 404,
			userMessages: english("The requested resource could not be found."),
		})
		.registerByCode("CONCURRENCY_CONFLICT", {
			publicCode: "CONCURRENCY_CONFLICT",
			status: 409,
			retryable: true,
			// A conflict whose reason is version_unchanged names a defect of the
			// adapter, and the kit marks it not retryable. Telling the client to
			// retry would move the repeated load out of the process instead of
			// stopping it.
			projectRetryable: (error) =>
				(error as { readonly retryable?: unknown }).retryable !== false,
			userMessages: english(
				"The resource was modified by another request. Please reload and try again.",
			),
		})
		.registerByCode("DUPLICATE_AGGREGATE", {
			publicCode: "DUPLICATE_AGGREGATE",
			status: 409,
			userMessages: english("The resource already exists."),
		})
		.registerByCode("EXPECTED_VERSION_MISMATCH", {
			publicCode: "EXPECTED_VERSION_MISMATCH",
			status: 409,
			userMessages: english(
				"The resource changed after you read it. Reload it and decide again.",
			),
		})
		.registerByCode("IDEMPOTENCY_IN_FLIGHT", {
			publicCode: "IDEMPOTENCY_IN_FLIGHT",
			status: 409,
			retryable: true,
			userMessages: english(
				"An earlier request with this idempotency key is still in progress. Try again later with the same key.",
			),
		})
		.registerByCode("IDEMPOTENCY_KEY_REUSE", {
			publicCode: "IDEMPOTENCY_KEY_REUSE",
			status: 422,
			userMessages: english(
				"This idempotency key was already used for a different request.",
			),
		})
		.registerByCode("IDEMPOTENCY_CLAIM_LOST", {
			publicCode: "IDEMPOTENCY_CLAIM_LOST",
			// A server fault, as IDEMPOTENCY_RECONCILIATION_REQUIRED is, so the
			// alerts must see a 5xx. The client still gets a code of its own,
			// because a new key could run the command a second time.
			status: 503,
			retryable: true,
			userMessages: english(
				"The request could not be completed. Try again with the same idempotency key.",
			),
		})
		.registerByCode("IDEMPOTENCY_RECONCILIATION_REQUIRED", {
			publicCode: "IDEMPOTENCY_RECONCILIATION_REQUIRED",
			status: 503,
			userMessages: english(
				"It is not yet known if an earlier request with this idempotency key took effect. Do not send the request with a new key.",
			),
		})
		.registerByCode("INVALID_DOMAIN_TRANSITION", {
			publicCode: "INVALID_DOMAIN_TRANSITION",
			status: 409,
			userMessages: english(
				"This action is not possible in the current state of the resource.",
			),
		})
		.registerByCode("DOMAIN_TRANSITION_GUARD_REJECTED", {
			publicCode: "DOMAIN_TRANSITION_GUARD_REJECTED",
			status: 409,
			userMessages: english(
				"The conditions for this action are not met in the current state of the resource.",
			),
		})
		.registerByCode("INVALID_MONEY", {
			publicCode: "INVALID_MONEY",
			status: 422,
			userMessages: english(
				"The submitted amount is not a valid monetary value.",
			),
		})
		.registerByCode("MONEY_CURRENCY_MISMATCH", {
			publicCode: "MONEY_CURRENCY_MISMATCH",
			status: 422,
			userMessages: english("The amounts involved use different currencies."),
		})
		.registerByCode("MONEY_SCALE_MISMATCH", {
			publicCode: "MONEY_SCALE_MISMATCH",
			status: 422,
			userMessages: english(
				"The amounts involved use different decimal precisions.",
			),
		})
		.registerByCode("MONEY_PRECISION_LOSS", {
			publicCode: "MONEY_PRECISION_LOSS",
			status: 422,
			userMessages: english(
				"The submitted amount has more decimal places than the currency allows.",
			),
		})
		.registerByCode("UNKNOWN_CURRENCY", {
			publicCode: "UNKNOWN_CURRENCY",
			status: 422,
			userMessages: english("The currency is not supported."),
		})
		.register({
			match: validation.match,
			descriptor: {
				publicCode: "VALIDATION_FAILED",
				status: 422,
				userMessages: english("The submitted data is invalid."),
				projectDetails: validation.projectDetails,
			},
		});
}
