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
export interface ChildTable<TCtx, TRow> {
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
 * The child tables, by the name of the table. The name of a table selects
 * the row type of its statements.
 *
 * @inline
 */
type ChildTables<TCtx, TChildRows extends ChildRowsByTable<TChildRows>> = {
	readonly [TName in keyof TChildRows]: ChildTable<
		TCtx,
		TChildRows[TName][number]
	>;
};

/** The input of {@link relationalPersistence}. */
export interface RelationalPersistenceDefinition<
	TCtx,
	TAggregate,
	TRootRow extends object,
	TChildRows extends ChildRowsByTable<TChildRows>,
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
		readonly children: TChildRows;
	};
	/**
	 * The child tables, by the name of the table. Each table that `rows` gives
	 * has one entry, with the name of its rows in `rows`.
	 */
	readonly children: NoInfer<ChildTables<TCtx, TChildRows>>;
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
	TChildRows extends ChildRowsByTable<TChildRows>,
>(
	definition: RelationalPersistenceDefinition<
		TCtx,
		TAggregate,
		TRootRow,
		TChildRows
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
	children: Readonly<Record<TName, ChildTable<never, never>>>,
): readonly ChildTableComparison<TName>[] {
	return (Object.keys(children) as TName[]).map((name) => {
		const { key, equals } = children[name];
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
	): RelationalPersistence<TAggregate, TRootRow, TChildRows> => {
		type Rows = RelationalRows<TRootRow, TChildRows>;
		type ChangeSet = RelationalChangeSet<TRootRow, TChildRows>;

		const { rows } = definition;
		const tables = childTableComparisons<keyof TChildRows & string>(
			definition.children,
		);

		const changesBetween = (
			baseline: Rows | undefined,
			current: Rows,
		): ChangeSet => {
			const children: Partial<
				Record<keyof TChildRows & string, ChildRowChanges<unknown>>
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
