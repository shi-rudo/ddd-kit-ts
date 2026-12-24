import { boundMember } from "../../internal/member-function";
import { deepEqual } from "../../internal/structural/deep-equal";
import {
	type ChildRowKey,
	type ChildRowSide,
	duplicateChildRowKeyError,
	encodeChildRowKey,
} from "./child-row-key";

/** Options of {@link childRowChanges}. */
export interface ChildRowChangesOptions<TRow> {
	/** The name of the child table. An error names it. */
	readonly table: string;
	/**
	 * The rows of the child table at the baseline. `undefined` for an
	 * aggregate that has no baseline: each current row is then inserted.
	 */
	readonly baseline: readonly TRow[] | undefined;
	/** The rows of the child table now. */
	readonly current: readonly TRow[];
	/** The key of a row. No two rows of one row list have the same key. */
	readonly key: (row: TRow) => ChildRowKey;
	/**
	 * Whether a baseline row and the current row with the same key hold the
	 * same content. The default is the structural equality of the package,
	 * which compares `Date` values by their time.
	 */
	readonly equals?: (baselineRow: TRow, currentRow: TRow) => boolean;
}

// #region child-row-changes
/** The row changes of one child table; see {@link childRowChanges}. */
export interface ChildRowChanges<TRow> {
	/** The current rows whose key the baseline does not hold. */
	readonly inserted: readonly TRow[];
	/** The current rows whose baseline row holds other content. */
	readonly updated: readonly TRow[];
	/**
	 * The baseline row of each row of `updated`, in the same order. A
	 * statement that removes an updated row must read this row: a key
	 * function can give one key for two values of a column.
	 */
	readonly updatedBaseline: readonly TRow[];
	/** The baseline rows whose key the current rows do not hold. */
	readonly removed: readonly TRow[];
}
// #endregion child-row-changes

/**
 * Compares the baseline rows of one child table with its current rows and
 * gives the rows to insert, to update, and to remove.
 *
 * `inserted` and `updated` keep the order of the current rows and hold
 * current rows. `removed` keeps the order of the baseline rows and holds
 * baseline rows, so a remove statement can read each column of the row
 * that the store holds. `updatedBaseline` holds the baseline row of each
 * row of `updated`.
 *
 * @throws KitWiringError `DUPLICATE_CHILD_ROW_KEY` if two rows of one row
 * list have the same key.
 * @throws KitWiringError `INVALID_CHILD_ROW_KEY` if the key function
 * returns a value that is not a {@link ChildRowKey}.
 *
 * @example
 * ```ts
 * const lines = childRowChanges({
 *   table: "order_lines",
 *   baseline: baseline?.lines,
 *   current: current.lines,
 *   key: (line) => line.lineId,
 * });
 * ```
 */
export function childRowChanges<TRow>(
	options: ChildRowChangesOptions<TRow>,
): ChildRowChanges<TRow> {
	const equals = boundMember(options, "equals") ?? deepEqual;
	const baselineRows = rowsByKey(options, "baseline", options.baseline ?? []);
	const currentRows = rowsByKey(options, "current", options.current);

	const inserted: TRow[] = [];
	const updated: TRow[] = [];
	const updatedBaseline: TRow[] = [];
	for (const [key, currentRow] of currentRows) {
		if (!baselineRows.has(key)) {
			inserted.push(currentRow);
			continue;
		}
		const baselineRow = baselineRows.get(key) as TRow;
		if (!equals(baselineRow, currentRow)) {
			updated.push(currentRow);
			updatedBaseline.push(baselineRow);
		}
	}
	const removed: TRow[] = [];
	for (const [key, baselineRow] of baselineRows) {
		if (!currentRows.has(key)) removed.push(baselineRow);
	}
	return { inserted, updated, updatedBaseline, removed };
}

/** The rows of one row list by their encoded key, in the order of the list. */
function rowsByKey<TRow>(
	options: Pick<ChildRowChangesOptions<TRow>, "table" | "key">,
	side: ChildRowSide,
	rows: readonly TRow[],
): Map<string, TRow> {
	const byKey = new Map<string, TRow>();
	for (const row of rows) {
		const key = options.key(row);
		const encoded = encodeChildRowKey(key, options.table);
		if (byKey.has(encoded)) {
			throw duplicateChildRowKeyError({ table: options.table, key, side });
		}
		byKey.set(encoded, row);
	}
	return byKey;
}
