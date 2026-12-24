import type { Aggregate } from "../../domain/aggregate/aggregate";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import { boundMember } from "../../internal/member-function";
import { deepEqual } from "../../internal/structural/deep-equal";
import {
	type ChildRowChanges,
	childRowChanges,
} from "../../persistence/repository/child-row-changes";
import {
	type ChildRowKey,
	encodeChildRowKey,
	encodeReferencedChildRowKey,
} from "../../persistence/repository/child-row-key";
import type { PersistenceModel } from "../../persistence/repository/persistence-model";
import {
	childRowCountMismatchError,
	invalidRelationalChangeSetError,
	invalidRelationalRowsError,
	missingReferencedChildRowError,
} from "./errors";
import type { AggregatePersistenceWrite } from "./persistence-contract";
import {
	describeReceived,
	type MatchedRows,
	type VersionedFlushStatements,
	type VersionedWrite,
	versionedFlush,
	versionedLock,
} from "./versioned-flush";

/** The rows of each child table of one aggregate, by the name of the table. */
export type ChildRowsByTable<TChildRows> = {
	readonly [TName in keyof TChildRows]: readonly unknown[];
};

/** The rows that store one aggregate: the root row and the child rows. */
export interface RelationalRows<
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
> {
	readonly root: TRootRow;
	/** The rows of each child table, by the name of the table. */
	readonly children: TChildRows;
}

// #region relational-change-set
/** The change set that {@link relationalPersistence} derives. It is frozen. */
export interface RelationalChangeSet<
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
> {
	/** The current root row. */
	readonly root: TRootRow;
	/** `true` for a changed root row and for a new aggregate. */
	readonly rootChanged: boolean;
	/** The row changes of each child table, by the name of the table. */
	readonly children: {
		readonly [TName in keyof TChildRows]: ChildRowChanges<
			TChildRows[TName][number]
		>;
	};
	/**
	 * The rows of each child table at the baseline, by the name of the table.
	 * A new aggregate has no rows here. `isEmpty` does not read these rows.
	 */
	readonly baselineChildren: {
		readonly [TName in keyof TChildRows]: readonly TChildRows[TName][number][];
	};
	/**
	 * Each reference of a current row to a child row that the aggregate does
	 * not hold. `flush` rejects an add and an update of a change set that
	 * has an entry here. `isEmpty` does not read this list.
	 */
	readonly missingReferencedChildRows: readonly MissingReferencedChildRow[];
}

/**
 * A reference of a current row to a child row that the aggregate does not
 * hold.
 */
export interface MissingReferencedChildRow {
	/** The child table of the row that holds the reference. */
	readonly table: string;
	/** The key of the row that holds the reference. */
	readonly key: ChildRowKey;
	/** The child table that the row references. */
	readonly referencedTable: string;
	/**
	 * The key that the `references` function gave. No current row of
	 * `referencedTable` has it.
	 */
	readonly referencedKey: ChildRowKey;
}
// #endregion relational-change-set

/**
 * One statement of a child table. It receives all rows of one kind in one
 * call, and never an empty list. `TReturn` is `MatchedRows` for a statement
 * that returns the count of the rows that it matched.
 */
export type ChildRowStatement<TCtx, TRow, TReturn = void> = (
	transaction: TCtx,
	rows: readonly TRow[],
) => TReturn | Promise<TReturn>;

/**
 * One child table of {@link relationalPersistence}. `TReferenced` is the
 * names of the child tables that the table can reference.
 */
export interface ChildTable<TCtx, TRow, TReferenced extends string = never> {
	/** The key of a row. No two rows of one aggregate have the same key. */
	readonly key: (row: TRow) => ChildRowKey;
	/**
	 * Whether a baseline row and the current row with the same key hold the
	 * same content. The default is the structural equality of the package.
	 */
	readonly equals?: (baselineRow: TRow, currentRow: TRow) => boolean;
	readonly insert: ChildRowStatement<TCtx, TRow>;
	/**
	 * Updates the changed rows, and returns the count of the rows that it
	 * matched. It must match each row that it receives. Without it, the flush
	 * removes the baseline row of a changed row and inserts the current row.
	 * A table that another table references must have it.
	 */
	readonly update?: ChildRowStatement<TCtx, TRow, MatchedRows>;
	/**
	 * Removes rows, and returns the count of the rows that it matched. It
	 * receives the rows as they were at the baseline, and it must match each
	 * of them.
	 */
	readonly remove: ChildRowStatement<TCtx, TRow, MatchedRows>;
	/**
	 * The child tables that a foreign key of this table points to, by the
	 * name of the table. The function of a table gives the key of the row
	 * that a row of this table references. It gives `null` or `undefined`
	 * for a row that references no row. The reference order places this
	 * table after each of these tables. The root row is never an entry.
	 *
	 * The key must be the key that the key function of the referenced table
	 * gives for the referenced row. The change set names each current row
	 * whose function gives a key that no current row of the referenced table
	 * has.
	 */
	readonly references?: {
		readonly [TOther in TReferenced]?: (
			row: TRow,
		) => ChildRowKey | null | undefined;
	};
	/**
	 * What removes the rows of this table when the repository removes the
	 * aggregate. With `"definition"`, the `remove` statement removes them.
	 * With `"schema"`, no statement runs: the foreign key of the table must
	 * have `ON DELETE CASCADE`. The default is `"definition"`.
	 */
	readonly removalCascade?: "definition" | "schema";
}

/**
 * The child tables, by the name of the table. The name of a table selects
 * the row type of its statements, and a table references the other names
 * only.
 *
 * @inline
 */
type ChildTables<TCtx, TChildRows extends ChildRowsByTable<TChildRows>> = {
	readonly [TName in keyof TChildRows]: ChildTable<
		TCtx,
		TChildRows[TName][number],
		Exclude<keyof TChildRows, TName> & string
	>;
};

/** The input of {@link relationalPersistence}. */
export interface RelationalPersistenceDefinition<
	TCtx,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
> {
	/**
	 * Maps the aggregate to its rows. It must be deterministic, and it must
	 * return new rows on each call, as `PersistenceModel.capture` requires.
	 *
	 * Write `rows` before `root` and `children`, or declare the type of its
	 * parameter. The compiler reads the row types from `rows`.
	 */
	readonly rows: (aggregate: TAggregate) => {
		readonly root: TRootRow;
		readonly children: TChildRows;
	};
	/**
	 * The statements of the root row, as `versionedFlush` takes them, and
	 * `lock`. The root row holds the version of the aggregate.
	 */
	readonly root: NoInfer<
		VersionedFlushStatements<
			TCtx,
			TAggregate,
			RelationalChangeSet<TRootRow, TChildRows>
		> & {
			/**
			 * Locks the root row where the stored version equals
			 * `write.expectedVersion`, until the transaction ends. It writes
			 * nothing, and it returns the count of rows that the predicate
			 * matched. In PostgreSQL, it is a `SELECT ... FOR UPDATE`.
			 *
			 * A remove runs it before the first remove statement of a child
			 * table. A remove and an update of one aggregate then lock the root
			 * row first, and they cannot wait for each other. A definition must
			 * have it if it has `remove` and a child table whose
			 * `removalCascade` is `"definition"`.
			 */
			readonly lock?: (
				transaction: TCtx,
				write: VersionedWrite<
					TAggregate,
					RelationalChangeSet<TRootRow, TChildRows>
				>,
			) => MatchedRows | Promise<MatchedRows>;
		}
	>;
	/**
	 * The child tables, by the name of the table. Each table that `rows` gives
	 * has one entry, with the name of its rows in `rows`.
	 */
	readonly children: NoInfer<ChildTables<TCtx, TChildRows>>;
}

/**
 * The result of {@link relationalPersistence}. It holds two properties of
 * a repository definition.
 */
export interface RelationalPersistence<
	TCtx,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
> {
	readonly persistence: PersistenceModel<
		TAggregate,
		RelationalRows<TRootRow, TChildRows>,
		RelationalChangeSet<TRootRow, TChildRows>
	>;
	readonly flush: (
		transaction: TCtx,
		write: AggregatePersistenceWrite<
			TAggregate,
			RelationalChangeSet<TRootRow, TChildRows>
		>,
	) => Promise<void>;
}

/** @inline */
type RelationalPersistenceBuilder<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TCtx,
> = <TRootRow extends object, TChildRows extends ChildRowsByTable<TChildRows>>(
	definition: RelationalPersistenceDefinition<
		TCtx,
		TAggregate,
		TRootRow,
		TChildRows
	>,
) => RelationalPersistence<TCtx, TAggregate, TRootRow, TChildRows>;

/**
 * One child table as `relationalPersistence` read it, with its defaults.
 *
 * @inline
 */
interface ReadChildTable<TCtx, TName extends string> {
	readonly name: TName;
	readonly key: (row: unknown) => ChildRowKey;
	readonly equals:
		| ((baselineRow: unknown, currentRow: unknown) => boolean)
		| undefined;
	readonly insert: ChildRowStatement<TCtx, unknown>;
	readonly update: ChildRowStatement<TCtx, unknown, MatchedRows> | undefined;
	readonly remove: ChildRowStatement<TCtx, unknown, MatchedRows>;
	/** The references, in the order of the names of the referenced tables. */
	readonly references: readonly ReadChildTableReference[];
	readonly removalCascade: "definition" | "schema";
}

/**
 * One reference of a child table as `relationalPersistence` read it.
 *
 * @inline
 */
interface ReadChildTableReference {
	readonly referencedTable: string;
	readonly referencedKeyOf: (row: unknown) => ChildRowKey | null | undefined;
}

/**
 * Reads each child table one time and gives the tables in reference order.
 *
 * @throws TypeError if a table has an unknown `removalCascade`, if
 * `references` is no plain object or holds an entry that is no function, if a
 * reference names no child table, if the references form a cycle, or if a
 * referenced table has no update statement.
 */
function childTablesInReferenceOrder<TCtx, TName extends string>(
	children: Readonly<Record<TName, ChildTable<TCtx, never, string>>>,
): readonly ReadChildTable<TCtx, TName>[] {
	type Table = ReadChildTable<TCtx, TName>;

	// The default sort compares UTF-16 code units, so no locale changes it.
	const names = (Object.keys(children) as TName[]).sort();
	const tables = names.map((name): Table => {
		const table = children[name];
		const removalCascade = table.removalCascade ?? "definition";
		if (removalCascade !== "definition" && removalCascade !== "schema") {
			throw new TypeError(
				`relationalPersistence: the removalCascade of the child table "${name}" is "${String(removalCascade)}". The value must be "definition" or "schema".`,
			);
		}
		const referenceFunctions = referenceFunctionsOf(name, table);
		return {
			name,
			key: boundMember(table, "key") as Table["key"],
			equals: boundMember(table, "equals") as Table["equals"],
			insert: boundMember(table, "insert") as Table["insert"],
			update: boundMember(table, "update") as Table["update"],
			remove: boundMember(table, "remove") as Table["remove"],
			references: Object.keys(referenceFunctions)
				.sort()
				.map((referencedTable) => ({
					referencedTable,
					referencedKeyOf: referenceFunctions[
						referencedTable
					] as ReadChildTableReference["referencedKeyOf"],
				})),
			removalCascade,
		};
	});
	const tablesByName = new Map<string, Table>(
		tables.map((table) => [table.name, table]),
	);

	for (const { name, references } of tables) {
		for (const { referencedTable } of references) {
			if (!tablesByName.has(referencedTable)) {
				throw new TypeError(
					`relationalPersistence: the child table "${name}" references "${referencedTable}", which is no child table of the definition.`,
				);
			}
		}
	}

	const placed = new Set<string>();
	const hasPlace = ({ referencedTable }: ReadChildTableReference): boolean =>
		placed.has(referencedTable);
	const inReferenceOrder: Table[] = [];
	let withoutPlace = tables;
	while (withoutPlace.length > 0) {
		const next = withoutPlace.find(({ references }) =>
			references.every(hasPlace),
		);
		if (next === undefined) {
			throw referenceCycleError(withoutPlace, tablesByName, placed);
		}
		placed.add(next.name);
		inReferenceOrder.push(next);
		withoutPlace = withoutPlace.filter((table) => table !== next);
	}

	for (const { name, references } of inReferenceOrder) {
		for (const { referencedTable } of references) {
			// Each reference names a child table: the check of the names ran.
			const { update } = tablesByName.get(referencedTable) as Table;
			if (update === undefined) {
				throw new TypeError(
					`relationalPersistence: the child table "${name}" references "${referencedTable}", which has no update statement. Without an update statement, the flush removes a changed row of "${referencedTable}" and inserts it again. A row of "${name}" can reference that row. Give "${referencedTable}" an update statement.`,
				);
			}
		}
	}

	return inReferenceOrder;
}

/**
 * The `references` of one child table, by the name of the referenced table.
 *
 * @throws TypeError if `references` is no plain object, or if an entry is no
 * function. The compiler finds most of these faults. Without
 * `exactOptionalPropertyTypes`, it accepts an entry that is `undefined`.
 * This check rejects that entry, because the table would lose the reference
 * without an error.
 */
function referenceFunctionsOf(
	name: string,
	table: ChildTable<never, never, string>,
): Readonly<Record<string, unknown>> {
	const references: NonNullable<unknown> = table.references ?? {};
	const received = notAPlainObject(references);
	if (received !== undefined) {
		throw new TypeError(
			`relationalPersistence: the references of the child table "${name}" is ${received}. It must be a plain object that holds one function for each referenced child table, by the name of that table.`,
		);
	}
	for (const [referenced, referencedKeyOf] of Object.entries(
		references as object,
	)) {
		if (typeof referencedKeyOf !== "function") {
			throw new TypeError(
				`relationalPersistence: the references of the child table "${name}" holds no function for "${referenced}". The function gives the key of the referenced row. For a row that references no row, it gives null or undefined.`,
			);
		}
	}
	return references as Readonly<Record<string, unknown>>;
}

/**
 * What `value` is, if it is no plain object. A `Map` or an instance of a
 * class gives no entry for a table, so the table would lose its references
 * without an error.
 */
function notAPlainObject(value: NonNullable<unknown>): string | undefined {
	if (Array.isArray(value)) return "an array";
	if (typeof value !== "object") return `a value of the type "${typeof value}"`;
	const prototype: object | null = Object.getPrototypeOf(value);
	return prototype === null || Object.getPrototypeOf(prototype) === null
		? undefined
		: "an object that is no plain object";
}

/**
 * Names the tables of one cycle. `withoutPlace` holds one table or more,
 * and none of them can get a place. Each of them thus references a table
 * of `withoutPlace`, and a walk along these references comes back to a
 * table that it visited.
 */
function referenceCycleError<TTable extends ReadChildTable<never, string>>(
	withoutPlace: readonly TTable[],
	tablesByName: ReadonlyMap<string, TTable>,
	placed: ReadonlySet<string>,
): TypeError {
	const walked: string[] = [];
	let name = (withoutPlace[0] as TTable).name;
	while (!walked.includes(name)) {
		walked.push(name);
		const { references } = tablesByName.get(name) as TTable;
		const { referencedTable } = references.find(
			(reference) => !placed.has(reference.referencedTable),
		) as ReadChildTableReference;
		name = referencedTable;
	}
	const [first, ...next] = [...walked.slice(walked.indexOf(name)), name].map(
		(table) => `"${table}"`,
	);
	return new TypeError(
		`relationalPersistence: the references of the child tables form a cycle: ${first} references ${next.join(", which references ")}.`,
	);
}

/**
 * Derives the `PersistenceModel` and the `flush` of an aggregate that a
 * root row and the rows of its child tables store. Spread the result into
 * the definition of the repository.
 *
 * The baseline is the rows of the aggregate. The change set holds the
 * current root row and `rootChanged`. For each child table, it holds the
 * rows to insert, to update, and to remove. `relationalPersistence` reads
 * `rows`, each root statement, and each child table one time, when it
 * builds the result.
 *
 * Two captures are equal if the change set between them is empty. A child
 * table with its own row equality thus has one definition of a change.
 *
 * The reference order places a child table after each table that it
 * references. Of the tables that can come next, the table with the smallest
 * name comes next. The order of the properties of `children` has no effect.
 *
 * `flush` runs the statements of one write in this order:
 *
 * - For an add: the root insert, then the child inserts in reference order.
 * - For an update: the root update, then the removes of the child tables
 *   that no table references, in reverse reference order. Then, for each
 *   child table in reference order, the update and then the insert. Then
 *   the removes of the child tables that another table references, in
 *   reverse reference order. The root update runs for an empty change set
 *   too. If it matches no row, no child statement runs.
 * - For a remove: the root lock, then the remove statement of each child
 *   table in reverse reference order, then the root remove. A table
 *   removes the rows that it held at the baseline, unless its
 *   `removalCascade` is `"schema"`. If no table has rows to remove, the
 *   lock does not run. If the lock matches no row, no child statement
 *   runs.
 *
 * The root statements behave as in `versionedFlush`. The root lock raises
 * the same errors as the root remove. If the root has no remove statement,
 * a remove throws `INVALID_FLUSH_STATEMENT` and runs no statement.
 *
 * The error of a child statement reaches `mapError` unchanged:
 * `isDuplicateIdentity` classifies the errors of the root insert only.
 *
 * The update statement and the remove statement of a child table return
 * the count of the rows that they matched. If that count is not the count
 * of the rows that the statement received, `flush` throws
 * `CHILD_ROW_COUNT_MISMATCH` and runs no later statement.
 *
 * The change set names each reference of a current row to a child row
 * that the aggregate does not hold. If `missingReferencedChildRows` has an
 * entry, `flush` throws `MISSING_REFERENCED_CHILD_ROW` for an add and for
 * an update, and runs no statement. A remove does not read the list, so
 * the repository can remove such an aggregate. A capture does not call a
 * `references` function, so such an aggregate can load.
 *
 * `flush` reads only a change set that `persistence` derived. If the
 * root row, `children`, `baselineChildren`, the entry of a child table, or
 * `missingReferencedChildRows` is absent, `flush` throws
 * `INVALID_RELATIONAL_CHANGE_SET` and runs no statement.
 *
 * `persistence` checks the result of `rows` on each call. `rows` can give
 * no root row, no array for a child table, or the rows of a table that
 * `children` does not declare. `persistence` then throws
 * `INVALID_RELATIONAL_ROWS`. If a `references` function returns a value
 * that is no key, `persistence.changes` throws `INVALID_CHILD_ROW_KEY`. That
 * error comes for each write, also for a remove.
 *
 * @throws TypeError if a table has an unknown `removalCascade`, if
 * `references` is no plain object or holds an entry that is no function, if a
 * reference names no child table, if the references form a cycle, or if a
 * table that another table references has no update statement.
 * @throws TypeError if the root has a remove statement and no lock
 * statement, and the `removalCascade` of a child table is `"definition"`.
 */
export function relationalPersistence<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TCtx,
>(): RelationalPersistenceBuilder<TAggregate, TCtx> {
	return <
		TRootRow extends object,
		TChildRows extends ChildRowsByTable<TChildRows>,
	>(
		definition: RelationalPersistenceDefinition<
			TCtx,
			TAggregate,
			TRootRow,
			TChildRows
		>,
	): RelationalPersistence<TCtx, TAggregate, TRootRow, TChildRows> => {
		type Rows = RelationalRows<TRootRow, TChildRows>;
		type ChangeSet = RelationalChangeSet<TRootRow, TChildRows>;
		type RowChanges = Omit<ChangeSet, "missingReferencedChildRows">;

		const uncheckedRows = boundMember(definition, "rows");
		const tables = childTablesInReferenceOrder<TCtx, keyof TChildRows & string>(
			definition.children,
		);
		const declaredTables = new Set<string>(tables.map(({ name }) => name));

		// The compiler compares the tables of `rows` with the tables of
		// `children`. A definition without types has only this check.
		const rows = (aggregate: TAggregate): Rows => {
			const given = uncheckedRows(aggregate) as Partial<Rows> | undefined;
			const root = given?.root;
			if (typeof root !== "object" || root === null) {
				throw invalidRelationalRowsError({ reason: "no_root_row" });
			}
			const children: Readonly<Record<string, unknown>> = given?.children ?? {};
			for (const { name } of tables) {
				if (!Array.isArray(children[name])) {
					throw invalidRelationalRowsError({
						reason: "no_row_list",
						table: name,
					});
				}
			}
			const notDeclared = Object.keys(children).find(
				(name) => !declaredTables.has(name),
			);
			if (notDeclared !== undefined) {
				throw invalidRelationalRowsError({
					reason: "table_not_declared",
					table: notDeclared,
				});
			}
			return given as Rows;
		};
		const tablesInReverseOrder = [...tables].reverse();
		const referencedNames = new Set(
			tables.flatMap(({ references }) =>
				references.map(({ referencedTable }) => referencedTable),
			),
		);
		const referencedTablesInReverseOrder = tablesInReverseOrder.filter(
			({ name }) => referencedNames.has(name),
		);
		const unreferencedTablesInReverseOrder = tablesInReverseOrder.filter(
			({ name }) => !referencedNames.has(name),
		);
		const tablesWithRemovalByDefinition = tablesInReverseOrder.filter(
			({ removalCascade }) => removalCascade === "definition",
		);
		const flushRoot = versionedFlush(definition.root);
		const rootRemove = definition.root.remove;
		const lock = boundMember(definition.root, "lock");
		const currentVersion = boundMember(definition.root, "currentVersion");
		const tableThatNeedsLock = tablesWithRemovalByDefinition.at(-1);
		if (
			rootRemove !== undefined &&
			lock === undefined &&
			tableThatNeedsLock !== undefined
		) {
			throw new TypeError(
				`relationalPersistence: the root has a remove statement and no lock statement. A remove runs the remove statement of the child table "${tableThatNeedsLock.name}", and the lock statement must lock the root row first. Give the root a lock statement, or give each child table the removalCascade "schema".`,
			);
		}
		// Without `lock` or `currentVersion`, no remove comes to the lock: the
		// check above ran, and `versionedFlush` rejects `remove` without
		// `currentVersion`.
		const lockRoot =
			lock === undefined || currentVersion === undefined
				? undefined
				: versionedLock({ lock, currentVersion });

		const rowChangesBetween = (
			baseline: Rows | undefined,
			current: Rows,
		): RowChanges => {
			const children: Partial<
				Record<keyof TChildRows & string, ChildRowChanges<unknown>>
			> = {};
			const baselineChildren: Partial<
				Record<keyof TChildRows & string, readonly unknown[]>
			> = {};
			for (const { name, key, equals } of tables) {
				const { inserted, updated, updatedBaseline, removed } = childRowChanges(
					{
						table: name,
						baseline: baseline?.children[name],
						current: current.children[name],
						key,
						...(equals === undefined ? {} : { equals }),
					},
				);
				children[name] = Object.freeze({
					inserted: Object.freeze(inserted),
					updated: Object.freeze(updated),
					updatedBaseline: Object.freeze(updatedBaseline),
					removed: Object.freeze(removed),
				});
				baselineChildren[name] = Object.freeze([
					...(baseline?.children[name] ?? []),
				]);
			}
			const rootChanged =
				baseline === undefined || !deepEqual(baseline.root, current.root);
			return {
				root: current.root,
				rootChanged,
				children: Object.freeze(children) as ChangeSet["children"],
				baselineChildren: Object.freeze(
					baselineChildren,
				) as ChangeSet["baselineChildren"],
			};
		};

		// `rowChangesBetween` runs before this check: it rejects an invalid
		// key and a duplicate key of a current row.
		const missingReferencedChildRowsOf = (
			current: Rows,
		): ChangeSet["missingReferencedChildRows"] => {
			const currentKeysByTable = new Map<string, ReadonlySet<string>>(
				referencedTablesInReverseOrder.map(({ name, key }) => [
					name,
					new Set(
						current.children[name].map((row) =>
							encodeChildRowKey(key(row), name),
						),
					),
				]),
			);
			const missing: MissingReferencedChildRow[] = [];
			for (const { name: table, key, references } of tables) {
				for (const row of current.children[table]) {
					for (const { referencedTable, referencedKeyOf } of references) {
						const referencedKey = referencedKeyOf(row);
						if (referencedKey == null) continue;
						const encoded = encodeReferencedChildRowKey(referencedKey, {
							table,
							referencedTable,
						});
						// Each reference names a table that another table references.
						const currentKeys = currentKeysByTable.get(
							referencedTable,
						) as ReadonlySet<string>;
						if (currentKeys.has(encoded)) continue;
						missing.push(
							Object.freeze({
								table,
								key: key(row),
								referencedTable,
								referencedKey,
							}),
						);
					}
				}
			}
			return Object.freeze(missing);
		};

		const isEmpty = (changes: RowChanges): boolean =>
			!changes.rootChanged &&
			tables.every(({ name }) => {
				const { inserted, updated, removed } = changes.children[name];
				return (
					inserted.length === 0 && updated.length === 0 && removed.length === 0
				);
			});

		const run = async (
			statement: ChildRowStatement<TCtx, unknown>,
			transaction: TCtx,
			statementRows: readonly unknown[],
		): Promise<void> => {
			if (statementRows.length > 0) await statement(transaction, statementRows);
		};

		// The root statement that ran before holds the root row. No other
		// transaction thus changes the child rows of the aggregate, and a
		// difference of the count is a defect of the wiring.
		const runCounted = async (
			table: ReadChildTable<TCtx, keyof TChildRows & string>,
			statement: "update" | "remove",
			transaction: TCtx,
			write: AggregatePersistenceWrite<TAggregate, ChangeSet>,
			statementRows: readonly unknown[],
		): Promise<void> => {
			const counted = table[statement];
			if (counted === undefined || statementRows.length === 0) return;
			const matchedRows: unknown = await counted(transaction, statementRows);
			if (matchedRows !== statementRows.length) {
				throw childRowCountMismatchError({
					identity: write.aggregateIdentity,
					intent: write.intent,
					table: table.name,
					statement,
					expected: statementRows.length,
					received: describeReceived(matchedRows),
				});
			}
		};

		// The type of the write excludes an absent part. A repository
		// definition that replaces `persistence` can still cause one.
		const absentPartOf = (
			changes: ChangeSet | undefined,
		): string | undefined => {
			if (changes?.root == null) return "root";
			for (const part of ["children", "baselineChildren"] as const) {
				const rowsByTable = changes[part];
				if (rowsByTable == null) return part;
				const table = tables.find(({ name }) => rowsByTable[name] == null);
				if (table !== undefined) return `${part}.${table.name}`;
			}
			if (changes.missingReferencedChildRows == null) {
				return "missingReferencedChildRows";
			}
			return undefined;
		};

		const flush = async (
			transaction: TCtx,
			write: AggregatePersistenceWrite<TAggregate, ChangeSet>,
		): Promise<void> => {
			const missing = absentPartOf(write.changes.value);
			if (missing !== undefined) {
				throw invalidRelationalChangeSetError({
					identity: write.aggregateIdentity,
					intent: write.intent,
					missing,
				});
			}
			const { children, baselineChildren, missingReferencedChildRows } =
				write.changes.value;
			if (write.intent === "remove") {
				// Without a root remove statement, the root flush throws, and no
				// child statement must run before it.
				if (rootRemove === undefined) return flushRoot(transaction, write);
				const tablesWithRows = tablesWithRemovalByDefinition.filter(
					({ name }) => baselineChildren[name].length > 0,
				);
				if (tablesWithRows.length > 0) await lockRoot?.(transaction, write);
				for (const table of tablesWithRows) {
					await runCounted(
						table,
						"remove",
						transaction,
						write,
						baselineChildren[table.name],
					);
				}
				return flushRoot(transaction, write);
			}

			// An aggregate with a missing referenced child row can load and can
			// be removed. Thus the remove above does not read the list.
			const [firstMissing] = missingReferencedChildRows;
			if (firstMissing !== undefined) {
				throw missingReferencedChildRowError({
					identity: write.aggregateIdentity,
					intent: write.intent,
					...firstMissing,
					count: missingReferencedChildRows.length,
				});
			}
			await flushRoot(transaction, write);
			// No row references a row of these tables. Their removes run first,
			// so a removed row releases its unique values for the inserts.
			for (const table of unreferencedTablesInReverseOrder) {
				const { removed, updatedBaseline } = children[table.name];
				await runCounted(
					table,
					"remove",
					transaction,
					write,
					table.update === undefined
						? [...removed, ...updatedBaseline]
						: removed,
				);
			}
			for (const table of tables) {
				const { inserted, updated } = children[table.name];
				await runCounted(table, "update", transaction, write, updated);
				await run(
					table.insert,
					transaction,
					table.update === undefined ? [...inserted, ...updated] : inserted,
				);
			}
			// A row of another table references a removed row until the update
			// of that table runs. The removes of a referenced table thus run
			// last. A referenced table has an update statement, so it removes no
			// changed row.
			for (const table of referencedTablesInReverseOrder) {
				await runCounted(
					table,
					"remove",
					transaction,
					write,
					children[table.name].removed,
				);
			}
		};

		return {
			persistence: {
				capture: rows,
				captureEquals: (a, b) => isEmpty(rowChangesBetween(a, b)),
				changes: (baseline, aggregate) => {
					const current = rows(aggregate);
					return Object.freeze({
						...rowChangesBetween(baseline, current),
						missingReferencedChildRows: missingReferencedChildRowsOf(current),
					});
				},
				isEmpty,
			},
			flush,
		};
	};
}
