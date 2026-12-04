import type { Aggregate } from "../../domain/aggregate/aggregate";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import { deepEqual } from "../../internal/structural/deep-equal";
import {
	type ChildRowChanges,
	childRowChanges,
} from "../../persistence/repository/child-row-changes";
import type { ChildRowKey } from "../../persistence/repository/child-row-key";
import type { PersistenceModel } from "../../persistence/repository/persistence-model";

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

/** The change set that {@link relationalPersistence} derives. It is frozen. */
export interface RelationalChangeSet<
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
> {
	/**
	 * The current root row, if it differs from the baseline or the aggregate
	 * is new. `undefined` if the root row did not change.
	 */
	readonly root: TRootRow | undefined;
	/** The row changes of each child table, by the name of the table. */
	readonly children: {
		readonly [TName in keyof TChildRows]: ChildRowChanges<
			TChildRows[TName][number]
		>;
	};
}

/**
 * One statement of a child table. It receives all rows of one kind in one
 * call, and never an empty list.
 */
export type ChildRowStatement<TCtx, TRow> = (
	transaction: TCtx,
	rows: readonly TRow[],
) => void | Promise<void>;

/** One child table of {@link relationalPersistence}. */
export interface ChildTable<TCtx, TName extends string, TRow> {
	/** The name of the table. It is the name of its rows in `rows`. */
	readonly name: TName;
	/** The key of a row. No two rows of one aggregate have the same key. */
	readonly key: (row: TRow) => ChildRowKey;
	/**
	 * Whether a baseline row and the current row with the same key hold the
	 * same content. The default is the structural equality of the package.
	 */
	readonly equals?: (baselineRow: TRow, currentRow: TRow) => boolean;
	readonly insert: ChildRowStatement<TCtx, TRow>;
	readonly update?: ChildRowStatement<TCtx, TRow>;
	readonly remove: ChildRowStatement<TCtx, TRow>;
}

/**
 * The child rows before the compiler reads `rows`. A statement with a
 * declared row type is assignable to a statement of these rows, so the
 * compiler accepts the child tables and reads `rows` next.
 *
 * @inline
 */
type ChildRowsNotReadYet = Readonly<
	// biome-ignore lint/suspicious/noExplicitAny: with `never` rows, one error in a child table makes each row callback of the definition a second error
	Record<string, readonly any[]>
>;

/**
 * The entries of the child tables, in the order of the list. The name of an
 * entry selects the row type of its statements.
 *
 * @inline
 */
type ChildTables<
	TCtx,
	TChildRows extends ChildRowsByTable<TChildRows>,
	TNames extends readonly (keyof TChildRows & string)[],
> = {
	readonly [TIndex in keyof TNames]: ChildTable<
		TCtx,
		TNames[TIndex],
		TChildRows[TNames[TIndex]][number]
	>;
};

/** The compiler error of a child table that `rows` gives and the list lacks. */
export interface ChildTableNotListed<TName> {
	readonly "the list of child tables must hold each table that rows gives": TName;
}

/**
 * The compiler error of a definition whose row types the compiler did not
 * read. The cause is another error of the definition, or `children` before
 * a `rows` whose parameter has no declared type.
 */
export interface ChildRowTypesNotRead {
	readonly "correct each other error of the definition, and write rows before children": never;
}

/**
 * Rejects the child rows of `rows` if the compiler did not read their types,
 * or if the list lacks one of their tables.
 *
 * @inline
 */
type ChildRowsCheck<
	TChildRows,
	TNames extends readonly unknown[],
> = string extends keyof TChildRows
	? ChildRowTypesNotRead
	: {
			readonly [TName in Exclude<
				keyof TChildRows,
				TNames[number]
			>]: ChildTableNotListed<TName>;
		};

/** The input of {@link relationalPersistence}. */
export interface RelationalPersistenceDefinition<
	TCtx,
	TAggregate,
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
	TNames extends readonly (keyof TChildRows & string)[],
> {
	/**
	 * Maps the aggregate to its rows. It must be deterministic, and it must
	 * return new rows on each call, as `PersistenceModel.capture` requires.
	 *
	 * Write `rows` before `children`, or declare the type of its parameter.
	 * The compiler reads the row types of the child tables from `rows`.
	 */
	readonly rows: (aggregate: TAggregate) => {
		readonly root: TRootRow;
		readonly children: TChildRows & NoInfer<ChildRowsCheck<TChildRows, TNames>>;
	};
	/** The child tables. Each table that `rows` gives has one entry. */
	readonly children: ChildTables<TCtx, TChildRows, TNames>;
}

/** The result of {@link relationalPersistence}. */
export interface RelationalPersistence<
	TAggregate,
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
> {
	readonly persistence: PersistenceModel<
		TAggregate,
		RelationalRows<TRootRow, TChildRows>,
		RelationalChangeSet<TRootRow, TChildRows>
	>;
}

/** @inline */
type RelationalPersistenceBuilder<TAggregate, TCtx> = <
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows> = ChildRowsNotReadYet,
	const TNames extends readonly (keyof TChildRows &
		string)[] = readonly (keyof TChildRows & string)[],
>(
	definition: RelationalPersistenceDefinition<
		TCtx,
		TAggregate,
		TRootRow,
		TChildRows,
		TNames
	>,
) => RelationalPersistence<TAggregate, TRootRow, TChildRows>;

/**
 * What the comparison of the rows of one child table needs.
 *
 * @inline
 */
interface ChildTableComparison<TName extends string> {
	readonly name: TName;
	readonly key: (row: unknown) => ChildRowKey;
	readonly equals:
		| ((baselineRow: unknown, currentRow: unknown) => boolean)
		| undefined;
}

function childTableComparisons<TName extends string>(
	children: readonly ChildTable<never, TName, never>[],
): readonly ChildTableComparison<TName>[] {
	const names = new Set<string>();
	return children.map(({ name, key, equals }) => {
		if (names.has(name)) {
			throw new TypeError(
				`relationalPersistence: the child table "${name}" occurs two ` +
					"times in children. Each child table has one entry.",
			);
		}
		names.add(name);
		return {
			name,
			key: key as ChildTableComparison<TName>["key"],
			equals: equals as ChildTableComparison<TName>["equals"],
		};
	});
}

/**
 * Derives the `PersistenceModel` of an aggregate that a root row and the
 * rows of its child tables store.
 *
 * The baseline is the rows of the aggregate. The change set holds the root
 * row, if it changed, and for each child table the rows to insert, to
 * update, and to remove. `relationalPersistence` reads `rows` and each child
 * table one time, when it builds the model.
 *
 * Two captures are equal if the change set between them is empty. A child
 * table with its own row equality thus has one definition of a change.
 *
 * @throws TypeError if a child table occurs two times in `children`.
 */
export function relationalPersistence<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TCtx,
>(): RelationalPersistenceBuilder<TAggregate, TCtx> {
	return <
		TRootRow extends object,
		TChildRows extends ChildRowsByTable<TChildRows>,
		const TNames extends readonly (keyof TChildRows & string)[],
	>(
		definition: RelationalPersistenceDefinition<
			TCtx,
			TAggregate,
			TRootRow,
			TChildRows,
			TNames
		>,
	): RelationalPersistence<TAggregate, TRootRow, TChildRows> => {
		type Rows = RelationalRows<TRootRow, TChildRows>;
		type ChangeSet = RelationalChangeSet<TRootRow, TChildRows>;

		const { rows } = definition;
		const tables = childTableComparisons<TNames[number]>(definition.children);

		const changesBetween = (
			baseline: Rows | undefined,
			current: Rows,
		): ChangeSet => {
			const children: Partial<
				Record<TNames[number], ChildRowChanges<unknown>>
			> = {};
			for (const { name, key, equals } of tables) {
				const { inserted, updated, removed } = childRowChanges({
					table: name,
					baseline: baseline?.children[name],
					current: current.children[name],
					key,
					...(equals === undefined ? {} : { equals }),
				});
				children[name] = Object.freeze({
					inserted: Object.freeze(inserted),
					updated: Object.freeze(updated),
					removed: Object.freeze(removed),
				});
			}
			const rootChanged =
				baseline === undefined || !deepEqual(baseline.root, current.root);
			return Object.freeze({
				root: rootChanged ? current.root : undefined,
				children: Object.freeze(children) as ChangeSet["children"],
			});
		};

		const isEmpty = (changes: ChangeSet): boolean =>
			changes.root === undefined &&
			tables.every(({ name }) => {
				const { inserted, updated, removed } = changes.children[name];
				return (
					inserted.length === 0 && updated.length === 0 && removed.length === 0
				);
			});

		return {
			persistence: {
				capture: rows,
				captureEquals: (a, b) => isEmpty(changesBetween(a, b)),
				changes: (baseline, aggregate) =>
					changesBetween(baseline, rows(aggregate)),
				isEmpty,
			},
		};
	};
}
