import { KitWiringError } from "../../errors/kit-errors";

/** One part of a {@link ChildRowKey}. A number part is never `NaN`. */
export type ChildRowKeyPart = string | number | bigint;

/**
 * The key of one row of a child table: one value, or a tuple for a key of
 * more than one column. A tuple has at least one part.
 *
 * The type of each part belongs to the key: `1`, `"1"`, and `1n` are three
 * different keys, and `"a"` is not `["a"]`. `0` and `-0` are the same key.
 */
export type ChildRowKey = ChildRowKeyPart | readonly ChildRowKeyPart[];

/** The row list of a child table that an error names. */
export type ChildRowSide = "baseline" | "current";

/**
 * Gives a text that two keys share only if they are the same key.
 *
 * Each part carries its type and the length of its text. Without the
 * length, a text part could hold the text of a part border, and one part
 * would read as two.
 *
 * @throws KitWiringError `INVALID_CHILD_ROW_KEY` if `key` is not a
 * {@link ChildRowKey} at run time.
 */
export function encodeChildRowKey(key: ChildRowKey, table: string): string {
	return encodedKey(key) ?? rejectKey({ table, received: key });
}

/**
 * Gives the text of {@link encodeChildRowKey} for a key that a `references`
 * function of `table` returned for a row of `referencedTable`.
 *
 * @throws KitWiringError `INVALID_CHILD_ROW_KEY` if `key` is not a
 * {@link ChildRowKey} at run time.
 */
export function encodeReferencedChildRowKey(
	key: ChildRowKey,
	tables: { readonly table: string; readonly referencedTable: string },
): string {
	return encodedKey(key) ?? rejectKey({ ...tables, received: key });
}

/** `undefined` for a value that is not a {@link ChildRowKey}. */
function encodedKey(key: unknown): string | undefined {
	if (!Array.isArray(key)) return encodeKeyPart(key);
	if (key.length === 0) return undefined;
	let encoded = "(";
	for (const part of key) {
		const encodedPart = encodeKeyPart(part);
		if (encodedPart === undefined) return undefined;
		encoded += encodedPart;
	}
	return encoded;
}

function encodeKeyPart(part: unknown): string | undefined {
	switch (typeof part) {
		case "string":
			return tagged("s", part);
		case "number":
			// String(-0) is "0", so 0 and -0 get one encoding.
			return Number.isNaN(part) ? undefined : tagged("n", String(part));
		case "bigint":
			return tagged("b", String(part));
		default:
			return undefined;
	}
}

function tagged(tag: string, text: string): string {
	return `${tag}${text.length}:${text}`;
}

function rejectKey(options: InvalidChildRowKeyErrorOptions): never {
	throw invalidChildRowKeyError(options);
}

/** Options of the `INVALID_CHILD_ROW_KEY` error. */
export interface InvalidChildRowKeyErrorOptions {
	/** The child table whose function returned the value. */
	readonly table: string;
	/**
	 * The child table that `table` references, if a `references` function
	 * returned the value. Absent if the key function returned it.
	 */
	readonly referencedTable?: string;
	/** The value that the function returned. */
	readonly received: unknown;
}

/**
 * The key function or a `references` function of a child table returned a
 * value that is not a {@link ChildRowKey}. A wiring error: the function
 * reads a column that the row does not hold, or the row came from the store
 * without that column.
 */
export function invalidChildRowKeyError(
	options: InvalidChildRowKeyErrorOptions,
): KitWiringError<"INVALID_CHILD_ROW_KEY"> {
	const { table, referencedTable } = options;
	const received = describeChildRowKey(options.received);
	const aKey =
		"A key is a string, a number that is not NaN, a bigint, or a tuple of at least one of these.";
	if (referencedTable === undefined) {
		return new KitWiringError({
			code: "INVALID_CHILD_ROW_KEY",
			message: `The key function of the child table "${table}" returned ${received}. ${aKey}`,
			details: { table, received },
		});
	}
	return new KitWiringError({
		code: "INVALID_CHILD_ROW_KEY",
		message: `The references function of the child table "${table}" for the child table "${referencedTable}" returned ${received}. ${aKey} For a row that references no row, the function returns null or undefined.`,
		details: { table, referencedTable, received },
	});
}

/** Options of the `DUPLICATE_CHILD_ROW_KEY` error. */
export interface DuplicateChildRowKeyErrorOptions {
	readonly table: string;
	readonly key: ChildRowKey;
	readonly side: ChildRowSide;
}

/**
 * Two rows of one row list of a child table have the same key. A wiring
 * error: the key function does not read the full key of the table, or the
 * aggregate holds one child two times.
 */
export function duplicateChildRowKeyError(
	options: DuplicateChildRowKeyErrorOptions,
): KitWiringError<"DUPLICATE_CHILD_ROW_KEY"> {
	const key = describeChildRowKey(options.key);
	return new KitWiringError({
		code: "DUPLICATE_CHILD_ROW_KEY",
		message: `Two ${options.side} rows of the child table "${options.table}" have the key ${key}. Each row of one child table needs its own key.`,
		details: { table: options.table, key, side: options.side },
	});
}

/** A text for a key in the message and the details of an error. */
export function describeChildRowKey(key: unknown): string {
	return Array.isArray(key)
		? `[${key.map(describeKeyPart).join(", ")}]`
		: describeKeyPart(key);
}

// Never throws: an object is described by its kind, so the coded error
// reaches the caller for every value.
function describeKeyPart(part: unknown): string {
	if (typeof part === "string") return `${JSON.stringify(part)} (string)`;
	if (part === null) return "null";
	if (part === undefined) return "undefined";
	if (typeof part === "object") return Array.isArray(part) ? "array" : "object";
	if (typeof part === "function") return "function";
	return `${String(part)} (${typeof part})`;
}
