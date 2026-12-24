/**
 * Selects a `timestamptz` column as the text of its milliseconds since 1970.
 * The text does not depend on the type parsers of the pool or on the time zone
 * of the session. `extract` returns `numeric`, so no float rounds the value.
 * `floor` removes the microseconds, which a `Date` cannot hold.
 */
export const selectMilliseconds = (column: string): string =>
	`floor(extract(epoch FROM ${column}) * 1000)::text`;

/**
 * Builds the `Date` of a column that {@link selectMilliseconds} selected.
 * Throws a `RangeError` for a time that a `Date` cannot hold, for example
 * `infinity`: an invalid `Date` would fail later and name no column.
 */
export function dateFromMilliseconds(
	milliseconds: string,
	column: string,
): Date {
	const date = new Date(Number(milliseconds));
	if (Number.isNaN(date.getTime())) {
		throw new RangeError(
			`${column} is outside the range of a Date: ${milliseconds} milliseconds since 1970`,
		);
	}
	return date;
}
