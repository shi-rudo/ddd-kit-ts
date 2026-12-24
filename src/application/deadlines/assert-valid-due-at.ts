import { isDate } from "../../internal/structural/plain-data";

/**
 * Throws a `TypeError` that names `dueAt` if the value is not a valid `Date`.
 * An adapter of `DeadlineStore` calls it in `schedule` before it writes. No
 * poll returns a deadline without a valid time, so its process never wakes up.
 *
 * @param subject - Names the call at the start of the message, for example
 * `MyDeadlineStore.schedule (checkout/order-1)`.
 */
export function assertValidDueAt(dueAt: unknown, subject: string): void {
	if (isDate(dueAt) && Number.isFinite(dueAt.getTime())) return;
	throw new TypeError(
		`${subject}: dueAt must be a valid Date, got ${describeValue(dueAt)}`,
	);
}

function describeValue(value: unknown): string {
	if (isDate(value)) return "an invalid Date";
	return value === null ? "null" : typeof value;
}
