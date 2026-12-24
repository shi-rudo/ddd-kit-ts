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
