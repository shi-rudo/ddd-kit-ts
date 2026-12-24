import { isDate } from "./structural/plain-data";

/**
 * Throws a `TypeError` that starts with `subject` if the value is not a valid
 * `Date`. A store calls it for each time that it gets, before it writes: an
 * invalid time compares as false with every other time, so no poll returns its
 * record.
 *
 * @param subject - Names the call and the field, for example
 * `MyDeadlineStore.schedule (checkout/order-1): dueAt`.
 */
export function assertValidDate(value: unknown, subject: string): void {
	if (isDate(value) && Number.isFinite(value.getTime())) return;
	throw new TypeError(
		`${subject} must be a valid Date, got ${describeValue(value)}`,
	);
}

function describeValue(value: unknown): string {
	if (isDate(value)) return "an invalid Date";
	return value === null ? "null" : typeof value;
}
