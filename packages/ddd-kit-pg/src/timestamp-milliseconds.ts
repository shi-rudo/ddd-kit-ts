import { assertValidDate } from "@shirudo/ddd-kit";

/**
 * Selects a `timestamptz` column as the text of its milliseconds since 1970.
 * The text does not depend on the type parsers of the pool or on the time zone
 * of the session. `extract` returns `numeric`, so no float rounds the value.
 * `floor` removes the microseconds, which a `Date` cannot hold.
 */
export const selectMilliseconds = (column: string): string =>
	`floor(extract(epoch FROM ${column}) * 1000)::text`;

/**
 * Builds the `Date` of a column that {@link selectMilliseconds} selected. A time
 * that a `Date` cannot hold, for example `infinity`, gives an invalid `Date`.
 */
export const dateFromMilliseconds = (milliseconds: string): Date =>
	new Date(Number(milliseconds));

const LARGEST_TIME_OF_A_DATE = 8.64e15;

/**
 * Builds the `Date` as {@link dateFromMilliseconds} does, but a time that a
 * `Date` cannot hold gives the earliest or the latest valid `Date`.
 */
export const dateClampedToValidRange = (milliseconds: string): Date =>
	new Date(
		Math.min(
			Math.max(Number(milliseconds), -LARGEST_TIME_OF_A_DATE),
			LARGEST_TIME_OF_A_DATE,
		),
	);

/** 24 November 4714 BC, 00:00 UTC. A `Date` never exceeds the latest `timestamptz`. */
const EARLIEST_TIMESTAMPTZ = Date.UTC(-4713, 10, 24);

/**
 * Throws if a `timestamptz` column cannot store the time: a `TypeError` for a
 * value that is not a valid `Date`, and a `RangeError` for a time before the
 * earliest `timestamptz`. `subject` names the call and the field.
 */
export function assertStorableTimestamp(date: Date, subject: string): void {
	assertValidDate(date, subject);
	if (date.getTime() >= EARLIEST_TIMESTAMPTZ) return;
	throw new RangeError(
		`${subject} must not be before ${new Date(EARLIEST_TIMESTAMPTZ).toISOString()}, ` +
			`the earliest timestamptz of PostgreSQL, got ${date.toISOString()}`,
	);
}

/**
 * Returns the text of a `timestamptz` parameter, exact to the millisecond.
 * PostgreSQL does not accept the signed six-digit years of `toISOString`, and it
 * has no year 0: the year 0 of a `Date` is the year 1 BC. A time before the
 * earliest `timestamptz` gives `-infinity`, which compares correctly with each
 * stored time. So call {@link assertStorableTimestamp} before you store the text.
 */
export function timestamptzText(date: Date): string {
	if (date.getTime() < EARLIEST_TIMESTAMPTZ) return "-infinity";
	const monthToMilliseconds = date.toISOString().slice(-20);
	const year = date.getUTCFullYear();
	const yearOfEra = String(year > 0 ? year : 1 - year).padStart(4, "0");
	return `${yearOfEra}${monthToMilliseconds}${year > 0 ? "" : " BC"}`;
}
