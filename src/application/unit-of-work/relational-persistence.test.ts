import { describe, expect, it } from "vite-plus/test";
import type { Version } from "../../domain/aggregate/aggregate";
import { StateStoredAggregate } from "../../domain/aggregate/state-stored-aggregate";
import type { DomainEvent } from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import {
	ConcurrencyConflictError,
	DuplicateAggregateError,
	InfrastructureError,
	KitWiringError,
} from "../../errors/kit-errors";
import type { ChildRowKey } from "../../persistence/repository/child-row-key";
import type { PersistenceModel } from "../../persistence/repository/persistence-model";
import {
	versionAtLoad,
	type WriteExpectation,
} from "../../persistence/repository/repository";
import type { TransactionScope } from "../../persistence/repository/scope";
import { recordingOutbox } from "../../testing/recording-outbox";
import type {
	AggregatePersistenceWrite,
	AggregateWriteIntent,
} from "./persistence-contract";
import { relationalPersistence } from "./relational-persistence";
import { defineRepository, UnitOfWork } from "./unit-of-work";

type OrderId = Id<"OrderId">;
type OrderEvent = DomainEvent<"OrderPlaced", { readonly orderId: string }>;

interface OrderLine {
	readonly lineId: number;
	readonly sku: string;
	readonly quantity: number;
}

interface OrderLineDiscount {
	readonly lineId: number;
	readonly code: string;
	readonly percent: number;
}

interface OrderNote {
	readonly author: string;
	readonly position: number;
	readonly text: string;
}

interface OrderState {
	readonly customer: string;
	readonly lines: readonly OrderLine[];
	readonly discounts: readonly OrderLineDiscount[];
	readonly notes: readonly OrderNote[];
}

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
	protected readonly aggregateType = "Order";

	static place(id: OrderId, state: OrderState): Order {
		return new Order(id, state);
	}

	static reconstitute(id: OrderId, state: OrderState, version: Version): Order {
		const order = new Order(id, state);
		order.markReconstituted(version);
		return order;
	}

	get customer(): string {
		return this.state.customer;
	}

	get lines(): readonly OrderLine[] {
		return this.state.lines;
	}

	get discounts(): readonly OrderLineDiscount[] {
		return this.state.discounts;
	}

	get notes(): readonly OrderNote[] {
		return this.state.notes;
	}

	changeCustomer(customer: string): void {
		this.setState({ ...this.state, customer });
	}

	addLine(line: OrderLine): void {
		this.setState({ ...this.state, lines: [...this.state.lines, line] });
	}

	changeQuantity(lineId: number, quantity: number): void {
		this.setState({
			...this.state,
			lines: this.state.lines.map((line) =>
				line.lineId === lineId ? { ...line, quantity } : line,
			),
		});
	}

	removeLine(lineId: number): void {
		this.setState({
			...this.state,
			lines: this.state.lines.filter((line) => line.lineId !== lineId),
		});
	}

	changeNoteText(author: string, position: number, text: string): void {
		this.setState({
			...this.state,
			notes: this.state.notes.map((note) =>
				note.author === author && note.position === position
					? { ...note, text }
					: note,
			),
		});
	}
}

interface OrderLineRow extends OrderLine {
	readonly orderId: string;
}

interface OrderLineDiscountRow extends OrderLineDiscount {
	readonly orderId: string;
}

interface OrderNoteRow extends OrderNote {
	readonly orderId: string;
}

interface Transaction {
	readonly name: "transaction";
}

const transaction: Transaction = { name: "transaction" };
const orderId = "order-1" as OrderId;

const tuna: OrderLine = { lineId: 1, sku: "tuna", quantity: 1 };
const eel: OrderLine = { lineId: 2, sku: "eel", quantity: 2 };
const squid: OrderLine = { lineId: 3, sku: "squid", quantity: 1 };
const tunaSpring: OrderLineDiscount = {
	lineId: 1,
	code: "SPRING",
	percent: 10,
};
const eelLoyal: OrderLineDiscount = { lineId: 2, code: "LOYAL", percent: 5 };
const squidLaunch: OrderLineDiscount = {
	lineId: 3,
	code: "LAUNCH",
	percent: 15,
};
const greeting: OrderNote = { author: "ada", position: 1, text: "Hello" };
const farewell: OrderNote = { author: "ada", position: 2, text: "Goodbye" };
const thanks: OrderNote = { author: "ada", position: 3, text: "Thanks" };

const tunaRow: OrderLineRow = { orderId, ...tuna };
const eelRow: OrderLineRow = { orderId, ...eel };
const squidRow: OrderLineRow = { orderId, ...squid };
const tunaSpringRow: OrderLineDiscountRow = { orderId, ...tunaSpring };
const eelLoyalRow: OrderLineDiscountRow = { orderId, ...eelLoyal };
const squidLaunchRow: OrderLineDiscountRow = { orderId, ...squidLaunch };
const greetingRow: OrderNoteRow = { orderId, ...greeting };
const farewellRow: OrderNoteRow = { orderId, ...farewell };
const thanksRow: OrderNoteRow = { orderId, ...thanks };

const adaOrder: OrderState = {
	customer: "Ada",
	lines: [tuna, eel],
	discounts: [],
	notes: [greeting],
};

function loadedOrder(state: Partial<OrderState> = {}): Order {
	return Order.reconstitute(orderId, { ...adaOrder, ...state }, 1 as Version);
}

function newOrder(state: Partial<OrderState> = {}): Order {
	return Order.place(orderId, { ...adaOrder, ...state });
}

const noStatement = (): void => {};

/** An update statement or a remove statement that matches each row. */
const matchEachRow = (
	_transaction: Transaction,
	rows: readonly unknown[],
): number => rows.length;

/** The root statements of a definition whose test runs no flush. */
const noRootStatements = {
	insert: noStatement,
	isDuplicateIdentity: () => false,
};

/**
 * The definition under test. The table "order_lines" uses the default row
 * equality. The table "order_notes" has a key of two columns, and its row
 * equality ignores the letter case of the text.
 */
function orderPersistence() {
	return relationalPersistence<Order, Transaction>()({
		rows: (order) => ({
			root: { orderId: order.id, customer: order.customer },
			children: {
				order_lines: order.lines.map((line) => ({
					orderId: order.id,
					...line,
				})),
				order_notes: order.notes.map((note) => ({
					orderId: order.id,
					...note,
				})),
			},
		}),
		root: noRootStatements,
		children: {
			order_lines: {
				key: (row) => row.lineId,
				insert: noStatement,
				update: matchEachRow,
				remove: matchEachRow,
			},
			order_notes: {
				key: (row) => [row.author, row.position],
				equals: (baselineRow, currentRow) =>
					baselineRow.text.toLowerCase() === currentRow.text.toLowerCase(),
				insert: noStatement,
				remove: matchEachRow,
			},
		},
	}).persistence;
}

const noRowChanges = {
	inserted: [],
	updated: [],
	updatedBaseline: [],
	removed: [],
};

/** The child rows of `loadedOrder()` in the tables of `orderPersistence()`. */
const loadedChildRows = {
	order_lines: [tunaRow, eelRow],
	order_notes: [greetingRow],
};

describe("relationalPersistence: the derived PersistenceModel", () => {
	it("captures the root row and the rows of each child table", () => {
		const persistence = orderPersistence();

		const capture = persistence.capture(loadedOrder());

		expect(capture).toEqual({
			root: { orderId, customer: "Ada" },
			children: {
				order_lines: [tunaRow, eelRow],
				order_notes: [greetingRow],
			},
		});
	});

	it("gives the root row and each child row as inserted for a new aggregate", () => {
		const persistence = orderPersistence();
		const order = Order.place(orderId, {
			customer: "Ada",
			lines: [tuna, eel],
			discounts: [],
			notes: [greeting],
		});

		const changes = persistence.changes(undefined, order, "new");

		expect(changes).toEqual({
			root: { orderId, customer: "Ada" },
			rootChanged: true,
			children: {
				order_lines: { ...noRowChanges, inserted: [tunaRow, eelRow] },
				order_notes: { ...noRowChanges, inserted: [greetingRow] },
			},
			baselineChildren: { order_lines: [], order_notes: [] },
			missingReferencedChildRows: [],
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives an empty change set that holds the current root row for a loaded aggregate without a change", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes).toEqual({
			root: { orderId, customer: "Ada" },
			rootChanged: false,
			children: { order_lines: noRowChanges, order_notes: noRowChanges },
			baselineChildren: loadedChildRows,
			missingReferencedChildRows: [],
		});
		expect(persistence.isEmpty(changes)).toBe(true);
	});

	it("marks the root row as changed when only the root row changed", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.changeCustomer("Grace");
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes).toEqual({
			root: { orderId, customer: "Grace" },
			rootChanged: true,
			children: { order_lines: noRowChanges, order_notes: noRowChanges },
			baselineChildren: loadedChildRows,
			missingReferencedChildRows: [],
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives only the changed child row when one child row changed", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.changeQuantity(eel.lineId, 5);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes).toEqual({
			root: { orderId, customer: "Ada" },
			rootChanged: false,
			children: {
				order_lines: {
					inserted: [],
					updated: [{ ...eelRow, quantity: 5 }],
					updatedBaseline: [eelRow],
					removed: [],
				},
				order_notes: noRowChanges,
			},
			baselineChildren: loadedChildRows,
			missingReferencedChildRows: [],
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives a change set that is not empty when one child row was inserted", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.addLine(squid);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes.children.order_lines).toEqual({
			inserted: [squidRow],
			updated: [],
			updatedBaseline: [],
			removed: [],
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives a change set that is not empty when one child row was removed", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.removeLine(tuna.lineId);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes.children.order_lines).toEqual({
			inserted: [],
			updated: [],
			updatedBaseline: [],
			removed: [tunaRow],
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives a change set that is not empty when only the last child table has a change", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.changeNoteText(greeting.author, greeting.position, "Goodbye");
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes.children.order_lines).toEqual(noRowChanges);
		expect(changes.children.order_notes.updated).toEqual([
			{ ...greetingRow, text: "Goodbye" },
		]);
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("compares the rows of each child table with the key and the row equality of that table", () => {
		const persistence = orderPersistence();
		const order = loadedOrder({
			lines: [{ lineId: 1, sku: "tuna", quantity: 1 }],
			notes: [
				{ author: "ada", position: 1, text: "Hello" },
				{ author: "ada", position: 2, text: "Thanks" },
			],
		});
		const baseline = persistence.capture(order);

		order.changeNoteText("ada", 1, "HELLO");
		order.changeNoteText("ada", 2, "Thank you");
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes.children.order_lines).toEqual(noRowChanges);
		expect(changes.children.order_notes).toEqual({
			inserted: [],
			updated: [{ orderId, author: "ada", position: 2, text: "Thank you" }],
			updatedBaseline: [
				{ orderId, author: "ada", position: 2, text: "Thanks" },
			],
			removed: [],
		});
	});

	it("throws DUPLICATE_CHILD_ROW_KEY with the table and the key when two rows of one child table have the same key", () => {
		const persistence = orderPersistence();
		const order = Order.place(orderId, {
			customer: "Ada",
			lines: [tuna],
			discounts: [],
			notes: [greeting, { ...greeting, text: "Hello again" }],
		});

		const derive = () => persistence.changes(undefined, order, "new");

		expect(derive).toThrow(
			expect.objectContaining({
				code: "DUPLICATE_CHILD_ROW_KEY",
				details: {
					table: "order_notes",
					key: '["ada" (string), 1 (number)]',
					side: "current",
				},
			}),
		);
	});

	it("returns a frozen change set", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.changeQuantity(eel.lineId, 5);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(Object.isFrozen(changes)).toBe(true);
		expect(Object.isFrozen(changes.children)).toBe(true);
		expect(Object.isFrozen(changes.children.order_lines)).toBe(true);
		expect(Object.isFrozen(changes.children.order_lines.inserted)).toBe(true);
		expect(Object.isFrozen(changes.children.order_lines.updated)).toBe(true);
		expect(Object.isFrozen(changes.children.order_lines.updatedBaseline)).toBe(
			true,
		);
		expect(Object.isFrozen(changes.children.order_lines.removed)).toBe(true);
		expect(Object.isFrozen(changes.baselineChildren)).toBe(true);
		expect(Object.isFrozen(changes.baselineChildren.order_lines)).toBe(true);
		expect(Object.isFrozen(changes.missingReferencedChildRows)).toBe(true);
	});

	it("does not freeze the rows of the baseline", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		persistence.changes(baseline, order, "loaded");

		expect(Object.isFrozen(baseline.children.order_lines)).toBe(false);
	});

	it("reads the rows and the child tables once, when the definition is built", () => {
		const linesTable = {
			key: (row: OrderLine) => row.lineId,
			insert: noStatement,
			remove: matchEachRow,
		};
		const definition = {
			rows: (order: Order) => ({
				root: { orderId: order.id, customer: order.customer },
				children: { order_lines: [...order.lines] },
			}),
			root: noRootStatements,
			children: { order_lines: linesTable },
		};
		const { persistence } = relationalPersistence<Order, Transaction>()(
			definition,
		);
		const order = loadedOrder({ lines: [tuna], notes: [] });
		const baseline = persistence.capture(order);

		definition.rows = () => ({
			root: { orderId, customer: "replaced" },
			children: { order_lines: [] },
		});
		linesTable.key = () => 0;
		order.addLine(eel);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes).toEqual({
			root: { orderId, customer: "Ada" },
			rootChanged: false,
			children: {
				order_lines: { ...noRowChanges, inserted: [eel] },
			},
			baselineChildren: { order_lines: [tuna] },
			missingReferencedChildRows: [],
		});
	});
});

describe("relationalPersistence: the check of the result of rows", () => {
	interface OrderRows {
		readonly root: { readonly customer: string };
		readonly children: { readonly order_lines: readonly OrderLineRow[] };
	}

	/** A definition that declares the table "order_lines" only. */
	const persistenceWithRows = (rows: () => unknown) =>
		relationalPersistence<Order, Transaction>()({
			rows: rows as () => OrderRows,
			root: noRootStatements,
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					update: matchEachRow,
					remove: matchEachRow,
				},
			},
		}).persistence;

	const root = { customer: "Ada" };

	describe.each([
		{
			fault: "no value",
			rows: () => undefined,
			details: { reason: "no_root_row" },
		},
		{
			fault: "no root row",
			rows: () => ({ children: { order_lines: [tunaRow] } }),
			details: { reason: "no_root_row" },
		},
		{
			fault: "a root row that is no object",
			rows: () => ({ root: "Ada", children: { order_lines: [tunaRow] } }),
			details: { reason: "no_root_row" },
		},
		{
			fault: "null as the root row",
			rows: () => ({ root: null, children: { order_lines: [tunaRow] } }),
			details: { reason: "no_root_row" },
		},
		{
			fault: "no children",
			rows: () => ({ root }),
			details: { reason: "no_row_list", table: "order_lines" },
		},
		{
			fault: "no rows of a declared table",
			rows: () => ({ root, children: {} }),
			details: { reason: "no_row_list", table: "order_lines" },
		},
		{
			fault: "one row in place of the row list of a declared table",
			rows: () => ({ root, children: { order_lines: tunaRow } }),
			details: { reason: "no_row_list", table: "order_lines" },
		},
		{
			fault: "the rows of a table that children does not declare",
			rows: () => ({
				root,
				children: { order_lines: [tunaRow], order_notes: [greetingRow] },
			}),
			details: { reason: "table_not_declared", table: "order_notes" },
		},
	])("rows that give $fault", ({ rows, details }) => {
		it("throw INVALID_RELATIONAL_ROWS when the persistence captures the aggregate", () => {
			const persistence = persistenceWithRows(rows);

			const capture = () => persistence.capture(loadedOrder());

			expect(capture).toThrow(
				expect.objectContaining({ code: "INVALID_RELATIONAL_ROWS", details }),
			);
		});

		it("throw INVALID_RELATIONAL_ROWS when the persistence derives the change set", () => {
			const persistence = persistenceWithRows(rows);

			const changes = () => persistence.changes(undefined, newOrder(), "new");

			expect(changes).toThrow(
				expect.objectContaining({ code: "INVALID_RELATIONAL_ROWS", details }),
			);
		});
	});

	it("names the table in the message", () => {
		const persistence = persistenceWithRows(() => ({ root, children: {} }));

		const capture = () => persistence.capture(loadedOrder());

		expect(capture).toThrow(KitWiringError);
		expect(capture).toThrow(/"order_lines"/);
	});
});

describe("relationalPersistence: the equality of two captures", () => {
	it("holds the captures of an unchanged aggregate equal", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();

		const equal = persistence.captureEquals?.(
			persistence.capture(order),
			persistence.capture(order),
		);

		expect(equal).toBe(true);
	});

	it("holds two captures equal when the row equality of the child table holds their rows equal", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const before = persistence.capture(order);

		order.changeNoteText(greeting.author, greeting.position, "HELLO");
		const equal = persistence.captureEquals?.(
			before,
			persistence.capture(order),
		);

		expect(equal).toBe(true);
	});

	it("holds two captures unequal when the root row differs", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const before = persistence.capture(order);

		order.changeCustomer("Grace");
		const equal = persistence.captureEquals?.(
			before,
			persistence.capture(order),
		);

		expect(equal).toBe(false);
	});

	it("holds two captures unequal when a child row differs", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const before = persistence.capture(order);

		order.changeQuantity(tuna.lineId, 9);
		const equal = persistence.captureEquals?.(
			before,
			persistence.capture(order),
		);

		expect(equal).toBe(false);
	});
});

class UniqueViolation extends Error {}

type OrderChildTable = "order_lines" | "order_line_discounts" | "order_notes";

type StatementCall =
	| readonly [statement: string, table: string]
	| readonly [statement: string, table: string, rows: readonly unknown[]];

interface RecordingStatementOptions {
	/** Runs after the call is on record. A test throws from it. */
	readonly onStatement?: (statement: string, table: string) => void;
	/** The row count that the root update and the root remove return. */
	readonly matchedRows?: number;
	/** The lock statement of the root. Without it, the lock matches one row. */
	readonly lock?: (transaction: Transaction, write: unknown) => unknown;
	readonly removalCascade?: Partial<
		Record<OrderChildTable, "definition" | "schema">
	>;
	/** The value that one child statement returns in place of its row count. */
	readonly returned?: {
		readonly statement: "update" | "remove";
		readonly table: OrderChildTable;
		readonly value: unknown;
	};
	/**
	 * What the references function of "order_line_discounts" gives for a
	 * row. Without it, the function gives the `lineId` of the row.
	 */
	readonly referencedLine?: (row: OrderLineDiscountRow) => unknown;
}

function orderRows(order: Order) {
	return {
		root: { orderId: order.id, customer: order.customer },
		children: {
			order_lines: order.lines.map((line) => ({ orderId: order.id, ...line })),
			order_line_discounts: order.discounts.map((discount) => ({
				orderId: order.id,
				...discount,
			})),
			order_notes: order.notes.map((note) => ({ orderId: order.id, ...note })),
		},
	};
}

/**
 * A definition whose statements record their calls. The reference order is
 * "order_lines", "order_line_discounts", "order_notes". The properties of
 * `children` stand in another order. The table "order_line_discounts" has
 * no update statement.
 */
function recordingOrderPersistence(options: RecordingStatementOptions = {}) {
	const calls: StatementCall[] = [];
	const record = (...call: StatementCall): void => {
		calls.push(call);
		options.onStatement?.(call[0], call[1]);
	};
	const insertStatement =
		(table: OrderChildTable) =>
		(_transaction: Transaction, rows: readonly unknown[]): void =>
			record("insert", table, rows);
	const countedStatement =
		(statement: "update" | "remove", table: OrderChildTable) =>
		(_transaction: Transaction, rows: readonly unknown[]): number => {
			record(statement, table, rows);
			const { returned } = options;
			return returned?.statement === statement && returned.table === table
				? (returned.value as number)
				: rows.length;
		};
	const removalCascadeOf = (table: OrderChildTable) => {
		const removalCascade = options.removalCascade?.[table];
		return removalCascade === undefined ? {} : { removalCascade };
	};
	const definition = relationalPersistence<Order, Transaction>()({
		rows: orderRows,
		root: {
			insert: () => record("insert", "orders"),
			isDuplicateIdentity: (error) => error instanceof UniqueViolation,
			update: () => {
				record("update", "orders");
				return options.matchedRows ?? 1;
			},
			remove: () => {
				record("remove", "orders");
				return options.matchedRows ?? 1;
			},
			lock: (lockTransaction, write) => {
				record("lock", "orders");
				return (
					options.lock === undefined ? 1 : options.lock(lockTransaction, write)
				) as number;
			},
			currentVersion: () => {
				record("currentVersion", "orders");
				return 2;
			},
		},
		children: {
			order_notes: {
				key: (row) => [row.author, row.position],
				insert: insertStatement("order_notes"),
				update: countedStatement("update", "order_notes"),
				remove: countedStatement("remove", "order_notes"),
				...removalCascadeOf("order_notes"),
			},
			order_line_discounts: {
				references: {
					order_lines: (row) =>
						(options.referencedLine === undefined
							? row.lineId
							: options.referencedLine(row)) as ChildRowKey | null | undefined,
				},
				key: (row) => [row.lineId, row.code],
				insert: insertStatement("order_line_discounts"),
				remove: countedStatement("remove", "order_line_discounts"),
				...removalCascadeOf("order_line_discounts"),
			},
			order_lines: {
				key: (row) => row.lineId,
				insert: insertStatement("order_lines"),
				update: countedStatement("update", "order_lines"),
				remove: countedStatement("remove", "order_lines"),
				...removalCascadeOf("order_lines"),
			},
		},
	});
	return { definition, calls };
}

/**
 * A definition whose child statements record their calls. "a_rows"
 * references "b_rows", and "b_rows" references "c_rows". Each table holds
 * one row for each line of the order.
 */
function recordingChainPersistence() {
	const calls: (readonly [statement: string, table: string])[] = [];
	const lineRows = (order: Order): OrderLineRow[] =>
		order.lines.map((line) => ({ orderId: order.id, ...line }));
	const statementsOf = (table: string) => ({
		key: (row: OrderLineRow) => row.lineId,
		insert: (): void => {
			calls.push(["insert", table]);
		},
		update: (_transaction: Transaction, rows: readonly OrderLineRow[]) => {
			calls.push(["update", table]);
			return rows.length;
		},
		remove: (_transaction: Transaction, rows: readonly OrderLineRow[]) => {
			calls.push(["remove", table]);
			return rows.length;
		},
	});
	const definition = relationalPersistence<Order, Transaction>()({
		rows: (order) => ({
			root: { orderId: order.id },
			children: {
				a_rows: lineRows(order),
				b_rows: lineRows(order),
				c_rows: lineRows(order),
			},
		}),
		root: { ...noRootStatements, update: () => 1, currentVersion: () => 1 },
		children: {
			a_rows: {
				references: { b_rows: (row) => row.lineId },
				...statementsOf("a_rows"),
			},
			b_rows: {
				references: { c_rows: (row) => row.lineId },
				...statementsOf("b_rows"),
			},
			c_rows: statementsOf("c_rows"),
		},
	});
	return { definition, calls };
}

/**
 * The write that the Unit of Work hands to `flush`. `loaded` is the order at
 * the baseline. A write without it is the write of a new order.
 */
function orderWrite<TBaseline, TChangeSet>(
	persistence: PersistenceModel<Order, TBaseline, TChangeSet>,
	intent: AggregateWriteIntent,
	orders: { readonly loaded?: Order; readonly current: Order },
): AggregatePersistenceWrite<Order, TChangeSet> {
	const { loaded, current } = orders;
	const changes =
		loaded === undefined
			? persistence.changes(undefined, current, "new")
			: persistence.changes(persistence.capture(loaded), current, "loaded");
	return Object.freeze({
		intent,
		aggregateIdentity: current.aggregateIdentity,
		expectedVersion: loaded?.version,
		version: ((loaded?.version ?? 0) + 1) as Version,
		changes: { value: changes, empty: persistence.isEmpty(changes) },
		events: [],
	});
}

describe("relationalPersistence: the statement order of the flush", () => {
	it("runs the root insert, then the child inserts in reference order, for an add", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const order = newOrder({ discounts: [tunaSpring] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "add", { current: order }),
		);

		expect(calls).toEqual([
			["insert", "orders"],
			["insert", "order_lines", [tunaRow, eelRow]],
			["insert", "order_line_discounts", [tunaSpringRow]],
			["insert", "order_notes", [greetingRow]],
		]);
	});

	it("raises DuplicateAggregateError and runs no child statement when the root insert finds the aggregate", async () => {
		const violation = new UniqueViolation("duplicate key");
		const { definition, calls } = recordingOrderPersistence({
			onStatement: (_statement, table) => {
				if (table === "orders") throw violation;
			},
		});

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "add", { current: newOrder() }),
			)
			.catch((error: unknown) => error);

		expect(rejection).toBeInstanceOf(DuplicateAggregateError);
		expect(rejection).toMatchObject({ cause: violation });
		expect(calls).toEqual([["insert", "orders"]]);
	});

	describe.each([
		{ intent: "add", orders: { current: newOrder() } },
		{
			intent: "update",
			orders: { loaded: loadedOrder(), current: loadedOrder() },
		},
		{
			intent: "remove",
			orders: { loaded: loadedOrder(), current: loadedOrder() },
		},
	] as const)(
		"the $intent of a change set that another model derived",
		({ intent, orders }) => {
			type ChangeSetValue = Record<string, Record<string, unknown> | undefined>;

			it.each([
				{ missing: "root", without: () => undefined },
				{
					missing: "root",
					without: (value: ChangeSetValue) => ({ ...value, root: undefined }),
				},
				{
					missing: "root",
					without: (value: ChangeSetValue) => ({ ...value, root: null }),
				},
				{
					missing: "children",
					without: (value: ChangeSetValue) => ({
						...value,
						children: undefined,
					}),
				},
				{
					missing: "children.order_lines",
					without: (value: ChangeSetValue) => ({
						...value,
						children: { ...value.children, order_lines: undefined },
					}),
				},
				{
					missing: "baselineChildren",
					without: (value: ChangeSetValue) => ({
						...value,
						baselineChildren: undefined,
					}),
				},
				{
					missing: "baselineChildren.order_notes",
					without: (value: ChangeSetValue) => ({
						...value,
						baselineChildren: { ...value.baselineChildren, order_notes: null },
					}),
				},
				{
					missing: "missingReferencedChildRows",
					without: (value: ChangeSetValue) => ({
						...value,
						missingReferencedChildRows: undefined,
					}),
				},
			])(
				"throws INVALID_RELATIONAL_CHANGE_SET for a change set without $missing, and runs no statement",
				async ({ missing, without }) => {
					const { definition, calls } = recordingOrderPersistence();
					const write = orderWrite(definition.persistence, intent, orders);
					const writeOfAnotherModel = {
						...write,
						changes: {
							...write.changes,
							value: without(write.changes.value as unknown as ChangeSetValue),
						},
					} as unknown as typeof write;

					const rejection = await definition
						.flush(transaction, writeOfAnotherModel)
						.catch((error: unknown) => error);

					expect(rejection).toBeInstanceOf(KitWiringError);
					expect(rejection).toMatchObject({
						code: "INVALID_RELATIONAL_CHANGE_SET",
						details: {
							identity: { aggregateType: "Order", aggregateId: orderId },
							intent,
							missing,
						},
					});
					expect(calls).toEqual([]);
				},
			);
		},
	);

	it("runs the root update for an update with an empty change set", async () => {
		const { definition, calls } = recordingOrderPersistence();

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", {
				loaded: loadedOrder(),
				current: loadedOrder(),
			}),
		);

		expect(calls).toEqual([["update", "orders"]]);
	});

	it("raises ConcurrencyConflictError and runs no child statement when the root update matches no row", async () => {
		const { definition, calls } = recordingOrderPersistence({ matchedRows: 0 });

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "update", {
					loaded: loadedOrder(),
					current: loadedOrder({ lines: [tuna, squid] }),
				}),
			)
			.catch((error: unknown) => error);

		expect(rejection).toBeInstanceOf(ConcurrencyConflictError);
		expect(rejection).toMatchObject({
			reason: "stale_version",
			expectedVersion: 1,
			actualVersion: 2,
		});
		expect(calls).toEqual([
			["update", "orders"],
			["currentVersion", "orders"],
		]);
	});

	it("runs the root update, the removes of the tables that no table references, the update and the insert of each table in reference order, then the removes of the referenced tables", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const loaded = loadedOrder({
			lines: [tuna, eel],
			discounts: [eelLoyal],
			notes: [greeting, farewell],
		});
		const current = loadedOrder({
			lines: [{ ...tuna, quantity: 5 }, squid],
			discounts: [squidLaunch],
			notes: [{ ...greeting, text: "Welcome" }, thanks],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", { loaded, current }),
		);

		expect(calls).toEqual([
			["update", "orders"],
			["remove", "order_notes", [farewellRow]],
			["remove", "order_line_discounts", [eelLoyalRow]],
			["update", "order_lines", [{ ...tunaRow, quantity: 5 }]],
			["insert", "order_lines", [squidRow]],
			["insert", "order_line_discounts", [squidLaunchRow]],
			["update", "order_notes", [{ ...greetingRow, text: "Welcome" }]],
			["insert", "order_notes", [thanksRow]],
			["remove", "order_lines", [eelRow]],
		]);
	});

	it("removes the rows of the referenced tables in reverse reference order, across a chain of three tables", async () => {
		const { definition, calls } = recordingChainPersistence();

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", {
				loaded: loadedOrder({ lines: [tuna, eel] }),
				current: loadedOrder({ lines: [{ ...tuna, quantity: 5 }, squid] }),
			}),
		);

		expect(calls).toEqual([
			["remove", "a_rows"],
			["update", "c_rows"],
			["insert", "c_rows"],
			["update", "b_rows"],
			["insert", "b_rows"],
			["update", "a_rows"],
			["insert", "a_rows"],
			["remove", "b_rows"],
			["remove", "c_rows"],
		]);
	});

	it("removes the baseline row and inserts the current row for a changed row of a table without an update statement", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const loaded = loadedOrder({ discounts: [tunaSpring, eelLoyal] });
		const current = loadedOrder({
			discounts: [{ ...tunaSpring, percent: 20 }, eelLoyal],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", { loaded, current }),
		);

		expect(calls).toEqual([
			["update", "orders"],
			["remove", "order_line_discounts", [tunaSpringRow]],
			["insert", "order_line_discounts", [{ ...tunaSpringRow, percent: 20 }]],
		]);
	});

	it("hands a table without an update statement its removed rows and its changed rows in one call of each statement", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const loaded = loadedOrder({ discounts: [tunaSpring, eelLoyal] });
		const current = loadedOrder({
			lines: [tuna, eel, squid],
			discounts: [{ ...tunaSpring, percent: 20 }, squidLaunch],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", { loaded, current }),
		);

		expect(calls).toEqual([
			["update", "orders"],
			["remove", "order_line_discounts", [eelLoyalRow, tunaSpringRow]],
			["insert", "order_lines", [squidRow]],
			[
				"insert",
				"order_line_discounts",
				[squidLaunchRow, { ...tunaSpringRow, percent: 20 }],
			],
		]);
	});

	it("hands a changed row of a table with an update statement to that statement only", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const current = loadedOrder({ lines: [tuna, { ...eel, quantity: 5 }] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", {
				loaded: loadedOrder(),
				current,
			}),
		);

		expect(calls).toEqual([
			["update", "orders"],
			["update", "order_lines", [{ ...eelRow, quantity: 5 }]],
		]);
	});

	it("calls no statement with an empty list", async () => {
		const { definition, calls } = recordingOrderPersistence();

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", {
				loaded: loadedOrder(),
				current: loadedOrder({ lines: [tuna, eel, squid] }),
			}),
		);

		expect(calls).toEqual([
			["update", "orders"],
			["insert", "order_lines", [squidRow]],
		]);
	});

	it("locks the root row, hands each table its baseline rows in reverse reference order, then runs the root remove, for a remove", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const order = loadedOrder({ discounts: [tunaSpring] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", {
				loaded: order,
				current: order,
			}),
		);

		expect(calls).toEqual([
			["lock", "orders"],
			["remove", "order_notes", [greetingRow]],
			["remove", "order_line_discounts", [tunaSpringRow]],
			["remove", "order_lines", [tunaRow, eelRow]],
			["remove", "orders"],
		]);
	});

	it("hands the remove statements the baseline rows of an aggregate that changed before the remove", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const loaded = loadedOrder({ discounts: [tunaSpring] });
		const current = loadedOrder({ lines: [squid], discounts: [], notes: [] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", { loaded, current }),
		);

		expect(calls).toEqual([
			["lock", "orders"],
			["remove", "order_notes", [greetingRow]],
			["remove", "order_line_discounts", [tunaSpringRow]],
			["remove", "order_lines", [tunaRow, eelRow]],
			["remove", "orders"],
		]);
	});

	it("runs only the root remove for an aggregate without child rows", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const order = loadedOrder({ lines: [], notes: [] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", {
				loaded: order,
				current: order,
			}),
		);

		expect(calls).toEqual([["remove", "orders"]]);
	});

	it("runs no remove statement of a table with the removalCascade schema", async () => {
		const { definition, calls } = recordingOrderPersistence({
			removalCascade: { order_line_discounts: "schema" },
		});
		const order = loadedOrder({ discounts: [tunaSpring] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", {
				loaded: order,
				current: order,
			}),
		);

		expect(calls).toEqual([
			["lock", "orders"],
			["remove", "order_notes", [greetingRow]],
			["remove", "order_lines", [tunaRow, eelRow]],
			["remove", "orders"],
		]);
	});

	it("removes the rows of a table with the removalCascade definition like the rows of a table without the option", async () => {
		const { definition, calls } = recordingOrderPersistence({
			removalCascade: { order_line_discounts: "definition" },
		});
		const order = loadedOrder({ discounts: [tunaSpring] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", {
				loaded: order,
				current: order,
			}),
		);

		expect(calls).toEqual([
			["lock", "orders"],
			["remove", "order_notes", [greetingRow]],
			["remove", "order_line_discounts", [tunaSpringRow]],
			["remove", "order_lines", [tunaRow, eelRow]],
			["remove", "orders"],
		]);
	});

	it("keeps the remove statement of a table with the removalCascade schema for an update", async () => {
		const { definition, calls } = recordingOrderPersistence({
			removalCascade: { order_line_discounts: "schema" },
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", {
				loaded: loadedOrder({ discounts: [tunaSpring] }),
				current: loadedOrder({ discounts: [] }),
			}),
		);

		expect(calls).toEqual([
			["update", "orders"],
			["remove", "order_line_discounts", [tunaSpringRow]],
		]);
	});

	it("raises ConcurrencyConflictError when the root remove matches no row", async () => {
		const { definition } = recordingOrderPersistence({ matchedRows: 0 });
		const order = loadedOrder();

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "remove", {
					loaded: order,
					current: order,
				}),
			)
			.catch((error: unknown) => error);

		expect(rejection).toBeInstanceOf(ConcurrencyConflictError);
		expect(rejection).toMatchObject({
			reason: "stale_version",
			expectedVersion: 1,
			actualVersion: 2,
		});
	});

	it("hands the lock statement the transaction and the write of the remove", async () => {
		const received: unknown[] = [];
		const { definition } = recordingOrderPersistence({
			lock: (...lockArguments) => {
				received.push(...lockArguments);
				return 1;
			},
		});
		const order = loadedOrder();
		const write = orderWrite(definition.persistence, "remove", {
			loaded: order,
			current: order,
		});

		await definition.flush(transaction, write);

		expect(received).toHaveLength(2);
		expect(received[0]).toBe(transaction);
		expect(received[1]).toBe(write);
	});

	it("runs no lock for a remove whose child rows all belong to tables with the removalCascade schema", async () => {
		const { definition, calls } = recordingOrderPersistence({
			removalCascade: { order_notes: "schema" },
		});
		const order = loadedOrder({ lines: [] });

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", {
				loaded: order,
				current: order,
			}),
		);

		expect(calls).toEqual([["remove", "orders"]]);
	});

	it("raises ConcurrencyConflictError and runs no child statement when the lock matches no row", async () => {
		const { definition, calls } = recordingOrderPersistence({ lock: () => 0 });
		const order = loadedOrder();

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "remove", {
					loaded: order,
					current: order,
				}),
			)
			.catch((error: unknown) => error);

		expect(rejection).toBeInstanceOf(ConcurrencyConflictError);
		expect(rejection).toMatchObject({
			reason: "stale_version",
			expectedVersion: 1,
			actualVersion: 2,
		});
		expect(calls).toEqual([
			["lock", "orders"],
			["currentVersion", "orders"],
		]);
	});

	it.each([
		{ returned: "no value", lock: () => undefined },
		{ returned: "a string", lock: () => "1" },
		{ returned: "a negative number", lock: () => -1 },
	])(
		"throws INVALID_FLUSH_STATEMENT for the lock statement, and runs no child statement, when the lock returns $returned",
		async ({ lock }) => {
			const { definition, calls } = recordingOrderPersistence({ lock });
			const order = loadedOrder();

			const rejection = await definition
				.flush(
					transaction,
					orderWrite(definition.persistence, "remove", {
						loaded: order,
						current: order,
					}),
				)
				.catch((error: unknown) => error);

			expect(rejection).toBeInstanceOf(KitWiringError);
			expect(rejection).toMatchObject({
				code: "INVALID_FLUSH_STATEMENT",
				details: {
					intent: "remove",
					reason: "no_row_count",
					statement: "lock",
				},
			});
			expect((rejection as Error).message).toMatch(/^The lock statement of /);
			expect(calls).toEqual([["lock", "orders"]]);
		},
	);

	it("throws INVALID_FLUSH_STATEMENT and runs no child statement for the remove of a definition without a root remove statement", async () => {
		const calls: string[] = [];
		const { persistence, flush } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
			root: noRootStatements,
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					remove: (_transaction, rows) => {
						calls.push("remove order_lines");
						return rows.length;
					},
				},
			},
		});
		const order = loadedOrder();

		const rejection = await flush(
			transaction,
			orderWrite(persistence, "remove", { loaded: order, current: order }),
		).catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "INVALID_FLUSH_STATEMENT",
			details: { intent: "remove", reason: "statement_absent" },
		});
		expect(calls).toEqual([]);
	});

	it("passes the error of a child statement to the caller unchanged", async () => {
		const outage = new Error("connection reset");
		const { definition } = recordingOrderPersistence({
			onStatement: (_statement, table) => {
				if (table === "order_lines") throw outage;
			},
		});

		const flushed = definition.flush(
			transaction,
			orderWrite(definition.persistence, "update", {
				loaded: loadedOrder(),
				current: loadedOrder({ lines: [tuna] }),
			}),
		);

		await expect(flushed).rejects.toBe(outage);
	});

	it("does not turn the unique violation of a child statement into DuplicateAggregateError", async () => {
		const violation = new UniqueViolation("duplicate key");
		const { definition } = recordingOrderPersistence({
			onStatement: (_statement, table) => {
				if (table === "order_lines") throw violation;
			},
		});

		const flushed = definition.flush(
			transaction,
			orderWrite(definition.persistence, "add", { current: newOrder() }),
		);

		await expect(flushed).rejects.toBe(violation);
	});

	it("reads each statement once, when the definition is built", async () => {
		const calls: string[] = [];
		const rootStatements = {
			insert: (): void => {
				calls.push("insert orders");
			},
			isDuplicateIdentity: () => false,
		};
		const linesTable = {
			key: (row: OrderLine) => row.lineId,
			insert: (): void => {
				calls.push("insert order_lines");
			},
			remove: matchEachRow,
		};
		const { persistence, flush } = relationalPersistence<Order, Transaction>()({
			rows: (order: Order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
			root: rootStatements,
			children: { order_lines: linesTable },
		});

		rootStatements.insert = () => {
			calls.push("replaced");
		};
		linesTable.insert = () => {
			calls.push("replaced");
		};
		await flush(
			transaction,
			orderWrite(persistence, "add", { current: newOrder() }),
		);

		expect(calls).toEqual(["insert orders", "insert order_lines"]);
	});

	it("reads the lock statement once, when the definition is built", async () => {
		const calls: string[] = [];
		const rootStatements = {
			...noRootStatements,
			remove: () => 1,
			lock: () => {
				calls.push("lock");
				return 1;
			},
			currentVersion: () => undefined,
		};
		const { persistence, flush } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
			root: rootStatements,
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					remove: matchEachRow,
				},
			},
		});
		const order = loadedOrder();

		rootStatements.lock = () => {
			calls.push("replaced");
			return 1;
		};
		await flush(
			transaction,
			orderWrite(persistence, "remove", { loaded: order, current: order }),
		);

		expect(calls).toEqual(["lock"]);
	});

	it("rejects a definition that removes child rows without a lock statement, when the definition is built", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						order_notes: [...order.notes],
					},
				}),
				root: {
					...noRootStatements,
					remove: () => 1,
					currentVersion: () => undefined,
				},
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						remove: matchEachRow,
						removalCascade: "schema",
					},
					order_notes: {
						key: (row) => [row.author, row.position],
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toThrow(
			new TypeError(
				'relationalPersistence: the root has a remove statement and no lock statement. A remove runs the remove statement of the child table "order_notes", and the lock statement must lock the root row first. Give the root a lock statement, or give each child table the removalCascade "schema".',
			),
		);
	});

	it("needs no lock statement and runs only the root remove when each child table has the removalCascade schema", async () => {
		const calls: string[] = [];
		const { persistence, flush } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
			root: {
				...noRootStatements,
				remove: () => {
					calls.push("remove orders");
					return 1;
				},
				currentVersion: () => undefined,
			},
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					remove: (_transaction, rows) => {
						calls.push("remove order_lines");
						return rows.length;
					},
					removalCascade: "schema",
				},
			},
		});
		const order = loadedOrder();

		await flush(
			transaction,
			orderWrite(persistence, "remove", { loaded: order, current: order }),
		);

		expect(calls).toEqual(["remove orders"]);
	});

	it("rejects a removalCascade that is no known value, when the definition is built", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						remove: matchEachRow,
						removalCascade: "database" as "schema",
					},
				},
			});

		expect(define).toThrow(
			new TypeError(
				'relationalPersistence: the removalCascade of the child table "order_lines" is "database". The value must be "definition" or "schema".',
			),
		);
	});
});

/** A value that a child statement returns, and how the error names it. */
const wrongRowCounts = [
	["a smaller count", 0, "0"],
	["a larger count", 3, "3"],
	["no value", undefined, undefined],
	["the count as a string", "1", "1 (string)"],
] as const;

describe("relationalPersistence: the row count of a child statement", () => {
	it.each(wrongRowCounts)(
		"throws CHILD_ROW_COUNT_MISMATCH and runs no later statement when the update statement of a child table returns %s",
		async (_name, value, received) => {
			const { definition, calls } = recordingOrderPersistence({
				returned: { statement: "update", table: "order_lines", value },
			});
			const current = loadedOrder({
				lines: [tuna, { ...eel, quantity: 5 }, squid],
			});

			const rejection = await definition
				.flush(
					transaction,
					orderWrite(definition.persistence, "update", {
						loaded: loadedOrder(),
						current,
					}),
				)
				.catch((error: unknown) => error);

			expect(rejection).toBeInstanceOf(KitWiringError);
			expect(rejection).toMatchObject({
				code: "CHILD_ROW_COUNT_MISMATCH",
				details: {
					identity: { aggregateType: "Order", aggregateId: orderId },
					intent: "update",
					table: "order_lines",
					statement: "update",
					expected: 1,
					received,
				},
			});
			expect(calls).toEqual([
				["update", "orders"],
				["update", "order_lines", [{ ...eelRow, quantity: 5 }]],
			]);
		},
	);

	it.each(wrongRowCounts)(
		"throws CHILD_ROW_COUNT_MISMATCH and runs no later statement when the remove statement of an update returns %s",
		async (_name, value, received) => {
			const { definition, calls } = recordingOrderPersistence({
				returned: { statement: "remove", table: "order_lines", value },
			});
			const current = loadedOrder({ lines: [{ ...tuna, quantity: 5 }] });

			const rejection = await definition
				.flush(
					transaction,
					orderWrite(definition.persistence, "update", {
						loaded: loadedOrder(),
						current,
					}),
				)
				.catch((error: unknown) => error);

			expect(rejection).toBeInstanceOf(KitWiringError);
			expect(rejection).toMatchObject({
				code: "CHILD_ROW_COUNT_MISMATCH",
				details: {
					intent: "update",
					table: "order_lines",
					statement: "remove",
					expected: 1,
					received,
				},
			});
			expect(calls).toEqual([
				["update", "orders"],
				["update", "order_lines", [{ ...tunaRow, quantity: 5 }]],
				["remove", "order_lines", [eelRow]],
			]);
		},
	);

	it("expects the remove statement of a table without an update statement to match its removed rows and its changed rows", async () => {
		const { definition, calls } = recordingOrderPersistence({
			returned: {
				statement: "remove",
				table: "order_line_discounts",
				value: 1,
			},
		});
		const loaded = loadedOrder({ discounts: [tunaSpring, eelLoyal] });
		const current = loadedOrder({
			discounts: [{ ...tunaSpring, percent: 20 }],
		});

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "update", { loaded, current }),
			)
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "CHILD_ROW_COUNT_MISMATCH",
			details: {
				table: "order_line_discounts",
				statement: "remove",
				expected: 2,
				received: "1",
			},
		});
		expect(calls).toEqual([
			["update", "orders"],
			["remove", "order_line_discounts", [eelLoyalRow, tunaSpringRow]],
		]);
	});

	it.each(wrongRowCounts)(
		"throws CHILD_ROW_COUNT_MISMATCH and does not remove the root row when the remove statement of a remove returns %s",
		async (_name, value, received) => {
			const { definition, calls } = recordingOrderPersistence({
				returned: { statement: "remove", table: "order_lines", value },
			});
			const order = loadedOrder();

			const rejection = await definition
				.flush(
					transaction,
					orderWrite(definition.persistence, "remove", {
						loaded: order,
						current: order,
					}),
				)
				.catch((error: unknown) => error);

			expect(rejection).toBeInstanceOf(KitWiringError);
			expect(rejection).toMatchObject({
				code: "CHILD_ROW_COUNT_MISMATCH",
				details: {
					intent: "remove",
					table: "order_lines",
					statement: "remove",
					expected: 2,
					received,
				},
			});
			expect(calls).toEqual([
				["lock", "orders"],
				["remove", "order_notes", [greetingRow]],
				["remove", "order_lines", [tunaRow, eelRow]],
			]);
		},
	);

	it("throws CHILD_ROW_COUNT_MISMATCH when the key of a table ignores the letter case and the predicate of its update statement does not", async () => {
		const storedNotes: readonly OrderNoteRow[] = [greetingRow];
		const { persistence, flush } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: {
					order_notes: order.notes.map((note) => ({
						orderId: order.id,
						...note,
					})),
				},
			}),
			root: { ...noRootStatements, update: () => 1, currentVersion: () => 1 },
			children: {
				order_notes: {
					key: (row) => [row.author.toLowerCase(), row.position],
					insert: noStatement,
					update: (_transaction, rows) =>
						rows.filter((row) =>
							storedNotes.some(
								(stored) =>
									stored.author === row.author &&
									stored.position === row.position,
							),
						).length,
					remove: matchEachRow,
				},
			},
		});
		const current = loadedOrder({ notes: [{ ...greeting, author: "Ada" }] });

		const rejection = await flush(
			transaction,
			orderWrite(persistence, "update", { loaded: loadedOrder(), current }),
		).catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "CHILD_ROW_COUNT_MISMATCH",
			details: {
				table: "order_notes",
				statement: "update",
				expected: 1,
				received: "0",
			},
		});
	});
});

/**
 * A definition whose child tables hold these references, by the name of the
 * table. Each table holds one row and has each statement. `inserted` holds
 * the names of the tables in the order of their insert statements.
 */
/** A reply to a note. `author` and `position` name the note. */
interface OrderNoteReplyRow {
	readonly replyId: number;
	readonly author: string;
	readonly position: number | string;
}

/**
 * A definition whose table "order_note_replies" references "order_notes",
 * a table with a key of two columns. `rows` gives `replies` for each order.
 */
function noteRepliesPersistence(replies: readonly OrderNoteReplyRow[]) {
	return relationalPersistence<Order, Transaction>()({
		rows: (order) => ({
			root: { orderId: order.id },
			children: {
				order_notes: [...order.notes],
				order_note_replies: [...replies],
			},
		}),
		root: noRootStatements,
		children: {
			order_notes: {
				key: (row) => [row.author, row.position],
				insert: noStatement,
				update: matchEachRow,
				remove: matchEachRow,
			},
			order_note_replies: {
				references: { order_notes: (row) => [row.author, row.position] },
				key: (row) => row.replyId,
				insert: noStatement,
				remove: matchEachRow,
			},
		},
	}).persistence;
}

describe("relationalPersistence: the missing referenced child rows of the change set", () => {
	it("gives no missing referenced child row when the aggregate holds each referenced row", () => {
		const { persistence } = recordingOrderPersistence().definition;
		const order = loadedOrder({ discounts: [tunaSpring, eelLoyal] });

		const changes = persistence.changes(
			persistence.capture(order),
			order,
			"loaded",
		);

		expect(changes.missingReferencedChildRows).toEqual([]);
	});

	it("names the row that references a row that the aggregate holds no more", () => {
		const { persistence } = recordingOrderPersistence().definition;
		const order = loadedOrder({ discounts: [tunaSpring, eelLoyal] });
		const baseline = persistence.capture(order);

		order.removeLine(eel.lineId);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes.missingReferencedChildRows).toEqual([
			{
				table: "order_line_discounts",
				key: [2, "LOYAL"],
				referencedTable: "order_lines",
				referencedKey: 2,
			},
		]);
	});

	it("names the row of a new aggregate that references a row that the aggregate does not hold", () => {
		const { persistence } = recordingOrderPersistence().definition;
		const order = newOrder({
			lines: [tuna],
			discounts: [tunaSpring, eelLoyal],
		});

		const changes = persistence.changes(undefined, order, "new");

		expect(changes.missingReferencedChildRows).toEqual([
			{
				table: "order_line_discounts",
				key: [2, "LOYAL"],
				referencedTable: "order_lines",
				referencedKey: 2,
			},
		]);
	});

	it("gives an empty change set for an aggregate that held the missing referenced child row at the baseline", () => {
		const { persistence } = recordingOrderPersistence().definition;
		const order = loadedOrder({ lines: [tuna], discounts: [eelLoyal] });

		const changes = persistence.changes(
			persistence.capture(order),
			order,
			"loaded",
		);

		expect(changes.missingReferencedChildRows).toHaveLength(1);
		expect(persistence.isEmpty(changes)).toBe(true);
	});

	it.each([null, undefined])(
		"gives no missing referenced child row for a row whose references function gives %s",
		(noKey) => {
			const { persistence } = recordingOrderPersistence({
				referencedLine: () => noKey,
			}).definition;
			const order = newOrder({ lines: [], discounts: [eelLoyal] });

			const changes = persistence.changes(undefined, order, "new");

			expect(changes.missingReferencedChildRows).toEqual([]);
		},
	);

	it("gives no missing referenced child row when a row moves its reference away from a row that the same update removes", () => {
		const { persistence } = recordingOrderPersistence({
			referencedLine: (row) =>
				row.code === "LOYAL" ? tuna.lineId : row.lineId,
		}).definition;
		const loaded = loadedOrder({ discounts: [tunaSpring] });
		const current = loadedOrder({ lines: [tuna], discounts: [eelLoyal] });

		const changes = persistence.changes(
			persistence.capture(loaded),
			current,
			"loaded",
		);

		expect(changes.children.order_lines.removed).toEqual([eelRow]);
		expect(changes.missingReferencedChildRows).toEqual([]);
	});

	it("finds a referenced row by each part of a tuple key", () => {
		const persistence = noteRepliesPersistence([
			{ replyId: 1, author: "ada", position: 1 },
			{ replyId: 2, author: "ada", position: 2 },
			{ replyId: 3, author: "bob", position: 1 },
		]);
		const order = newOrder({ notes: [greeting] });

		const changes = persistence.changes(undefined, order, "new");

		expect(changes.missingReferencedChildRows).toEqual([
			{
				table: "order_note_replies",
				key: 2,
				referencedTable: "order_notes",
				referencedKey: ["ada", 2],
			},
			{
				table: "order_note_replies",
				key: 3,
				referencedTable: "order_notes",
				referencedKey: ["bob", 1],
			},
		]);
	});

	it("does not find a referenced row whose key part has another type", () => {
		const persistence = noteRepliesPersistence([
			{ replyId: 1, author: "ada", position: "1" },
		]);
		const order = newOrder({ notes: [greeting] });

		const changes = persistence.changes(undefined, order, "new");

		expect(changes.missingReferencedChildRows).toEqual([
			{
				table: "order_note_replies",
				key: 1,
				referencedTable: "order_notes",
				referencedKey: ["ada", "1"],
			},
		]);
	});

	it("lists the missing referenced child rows of the tables in reference order", () => {
		interface IdRow {
			readonly id: number;
		}
		const statements = {
			key: (row: IdRow) => row.id,
			insert: noStatement,
			update: matchEachRow,
			remove: matchEachRow,
		};
		const { persistence } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: {
					a_rows: [{ id: 2 }],
					b_rows: [{ id: 1 }],
					c_rows: [] as IdRow[],
				},
			}),
			root: noRootStatements,
			children: {
				a_rows: { ...statements, references: { b_rows: (row) => row.id } },
				b_rows: { ...statements, references: { c_rows: (row) => row.id } },
				c_rows: statements,
			},
		});

		const changes = persistence.changes(undefined, newOrder(), "new");

		expect(changes.missingReferencedChildRows).toEqual([
			{ table: "b_rows", key: 1, referencedTable: "c_rows", referencedKey: 1 },
			{ table: "a_rows", key: 2, referencedTable: "b_rows", referencedKey: 2 },
		]);
	});

	it("lists the missing referenced child rows of one table by its current rows, then by the name of the referenced table", () => {
		interface IdRow {
			readonly id: number;
		}
		const statements = {
			key: (row: IdRow) => row.id,
			insert: noStatement,
			update: matchEachRow,
			remove: matchEachRow,
		};
		const { persistence } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: {
					a_rows: [] as IdRow[],
					b_rows: [] as IdRow[],
					c_rows: [{ id: 2 }, { id: 1 }],
				},
			}),
			root: noRootStatements,
			children: {
				a_rows: statements,
				b_rows: statements,
				c_rows: {
					...statements,
					references: {
						b_rows: (row) => row.id + 10,
						a_rows: (row) => row.id + 20,
					},
				},
			},
		});

		const changes = persistence.changes(undefined, newOrder(), "new");

		expect(changes.missingReferencedChildRows).toEqual([
			{ table: "c_rows", key: 2, referencedTable: "a_rows", referencedKey: 22 },
			{ table: "c_rows", key: 2, referencedTable: "b_rows", referencedKey: 12 },
			{ table: "c_rows", key: 1, referencedTable: "a_rows", referencedKey: 21 },
			{ table: "c_rows", key: 1, referencedTable: "b_rows", referencedKey: 11 },
		]);
	});

	it("returns a frozen list of frozen entries", () => {
		const { persistence } = recordingOrderPersistence().definition;
		const order = newOrder({ lines: [], discounts: [eelLoyal] });

		const changes = persistence.changes(undefined, order, "new");

		expect(changes.missingReferencedChildRows).toHaveLength(1);
		expect(Object.isFrozen(changes.missingReferencedChildRows)).toBe(true);
		expect(Object.isFrozen(changes.missingReferencedChildRows[0])).toBe(true);
	});

	it("calls no references function for a capture and for the equality of two captures", () => {
		let calls = 0;
		const { persistence } = recordingOrderPersistence({
			referencedLine: (row) => {
				calls += 1;
				return row.lineId;
			},
		}).definition;
		const order = loadedOrder({ lines: [], discounts: [eelLoyal] });

		const capture = persistence.capture(order);
		const equal = persistence.captureEquals?.(
			capture,
			persistence.capture(order),
		);

		expect(equal).toBe(true);
		expect(calls).toBe(0);
	});

	it.each([
		{ name: "an object", value: {}, received: "object" },
		{ name: "NaN", value: Number.NaN, received: "NaN (number)" },
		{ name: "a boolean", value: true, received: "true (boolean)" },
		{ name: "an empty tuple", value: [], received: "[]" },
		{
			name: "a tuple with a null part",
			value: ["a", null],
			received: '["a" (string), null]',
		},
	])(
		"throws INVALID_CHILD_ROW_KEY that names both tables when a references function gives $name",
		({ value, received }) => {
			const { persistence } = recordingOrderPersistence({
				referencedLine: () => value,
			}).definition;
			const order = newOrder({ discounts: [tunaSpring] });

			const derive = () => persistence.changes(undefined, order, "new");

			expect(derive).toThrow(
				expect.objectContaining({
					code: "INVALID_CHILD_ROW_KEY",
					category: "WIRING",
					details: {
						table: "order_line_discounts",
						referencedTable: "order_lines",
						received,
					},
				}),
			);
		},
	);

	it("states both tables and the received value in the message of an invalid key of a references function", () => {
		const { persistence } = recordingOrderPersistence({
			referencedLine: () => Number.NaN,
		}).definition;
		const order = newOrder({ discounts: [tunaSpring] });

		const derive = () => persistence.changes(undefined, order, "new");

		expect(derive).toThrow(/references function/);
		expect(derive).toThrow(/"order_line_discounts"/);
		expect(derive).toThrow(/"order_lines"/);
		expect(derive).toThrow(/NaN \(number\)/);
	});
});

describe("relationalPersistence: the flush of a missing referenced child row", () => {
	const eelLoyalWithoutLine = {
		identity: { aggregateType: "Order", aggregateId: orderId },
		table: "order_line_discounts",
		key: '[2 (number), "LOYAL" (string)]',
		referencedTable: "order_lines",
		referencedKey: "2 (number)",
	};

	it("throws MISSING_REFERENCED_CHILD_ROW for an update that removes a row that a current row references, and runs no statement", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const loaded = loadedOrder({ discounts: [tunaSpring, eelLoyal] });
		const current = loadedOrder({
			lines: [tuna],
			discounts: [tunaSpring, eelLoyal],
		});

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "update", { loaded, current }),
			)
			.catch((error: unknown) => error);

		expect(rejection).toBeInstanceOf(KitWiringError);
		expect(rejection).toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: { ...eelLoyalWithoutLine, intent: "update", count: 1 },
		});
		expect(calls).toEqual([]);
	});

	it("throws MISSING_REFERENCED_CHILD_ROW for an add of a row that references a row that the aggregate does not hold, and runs no statement", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const order = newOrder({
			lines: [tuna],
			discounts: [tunaSpring, eelLoyal],
		});

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "add", { current: order }),
			)
			.catch((error: unknown) => error);

		expect(rejection).toBeInstanceOf(KitWiringError);
		expect(rejection).toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: { ...eelLoyalWithoutLine, intent: "add", count: 1 },
		});
		expect(calls).toEqual([]);
	});

	it("names the first missing referenced child row and the count of all of them", async () => {
		const { definition } = recordingOrderPersistence();
		const order = newOrder({ lines: [], discounts: [eelLoyal, tunaSpring] });

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "add", { current: order }),
			)
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: { ...eelLoyalWithoutLine, intent: "add", count: 2 },
		});
	});

	it("states the count in the message as a count of references", async () => {
		const { definition } = recordingOrderPersistence();
		const order = newOrder({ lines: [], discounts: [eelLoyal, tunaSpring] });

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "add", { current: order }),
			)
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			message: expect.stringMatching(/\b2 such references\b/),
		});
	});

	it("throws MISSING_REFERENCED_CHILD_ROW for an update of an aggregate that held the fault at the baseline, and runs no statement", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const state = { lines: [tuna], discounts: [eelLoyal] };

		const rejection = await definition
			.flush(
				transaction,
				orderWrite(definition.persistence, "update", {
					loaded: loadedOrder(state),
					current: loadedOrder({ ...state, customer: "Grace" }),
				}),
			)
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: { ...eelLoyalWithoutLine, intent: "update", count: 1 },
		});
		expect(calls).toEqual([]);
	});

	it("removes an aggregate that holds a missing referenced child row", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const state = { lines: [tuna], discounts: [eelLoyal] };

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "remove", {
				loaded: loadedOrder(state),
				current: loadedOrder(state),
			}),
		);

		expect(calls).toEqual([
			["lock", "orders"],
			["remove", "order_notes", [greetingRow]],
			["remove", "order_line_discounts", [eelLoyalRow]],
			["remove", "order_lines", [tunaRow]],
			["remove", "orders"],
		]);
	});
});

function definitionWithReferences(
	references: Readonly<Record<string, readonly string[]>>,
) {
	const inserted: string[] = [];
	const names = Object.keys(references);
	const definition = relationalPersistence<Order, Transaction>()({
		rows: (order: Order) => ({
			root: { orderId: order.id },
			children: Object.fromEntries(names.map((name) => [name, [{ id: 1 }]])),
		}),
		root: noRootStatements,
		children: Object.fromEntries(
			Object.entries(references).map(([name, referenced]) => [
				name,
				{
					key: (row: { readonly id: number }) => row.id,
					insert: (): void => {
						inserted.push(name);
					},
					update: matchEachRow,
					remove: matchEachRow,
					// The names are not literal types, so the compiler cannot
					// check the references.
					references: Object.fromEntries(
						referenced.map((referencedName) => [
							referencedName,
							(row: { readonly id: number }) => row.id,
						]),
					) as Record<never, never>,
				},
			]),
		),
	});
	return { definition, inserted };
}

describe("relationalPersistence: the reference order", () => {
	it("places a table after each table that it references, across a chain of three tables", async () => {
		const { definition, inserted } = definitionWithReferences({
			a_rows: ["b_rows"],
			b_rows: ["c_rows"],
			c_rows: [],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "add", { current: newOrder() }),
		);

		expect(inserted).toEqual(["c_rows", "b_rows", "a_rows"]);
	});

	it("places a table after every table that it references", async () => {
		const { definition, inserted } = definitionWithReferences({
			a_rows: ["b_rows", "c_rows"],
			b_rows: [],
			c_rows: [],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "add", { current: newOrder() }),
		);

		expect(inserted).toEqual(["b_rows", "c_rows", "a_rows"]);
	});

	it("runs tables that do not reference each other in the order of the UTF-16 code units of their names", async () => {
		const { definition, inserted } = definitionWithReferences({
			a_rows: [],
			_rows: [],
			Z_rows: [],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "add", { current: newOrder() }),
		);

		expect(inserted).toEqual(["Z_rows", "_rows", "a_rows"]);
	});

	it("takes the table with the smallest name of the tables whose referenced tables have a place", async () => {
		const { definition, inserted } = definitionWithReferences({
			c_rows: [],
			b_rows: ["d_rows"],
			a_rows: ["d_rows"],
			d_rows: [],
		});

		await definition.flush(
			transaction,
			orderWrite(definition.persistence, "add", { current: newOrder() }),
		);

		expect(inserted).toEqual(["c_rows", "d_rows", "a_rows", "b_rows"]);
	});

	it("keeps the statement order when the properties of children stand in another order", async () => {
		const first = definitionWithReferences({
			a_rows: ["c_rows"],
			b_rows: [],
			c_rows: [],
		});
		const second = definitionWithReferences({
			c_rows: [],
			b_rows: [],
			a_rows: ["c_rows"],
		});

		for (const { definition } of [first, second]) {
			await definition.flush(
				transaction,
				orderWrite(definition.persistence, "add", { current: newOrder() }),
			);
		}

		expect(first.inserted).toEqual(["b_rows", "c_rows", "a_rows"]);
		expect(second.inserted).toEqual(first.inserted);
	});

	it("rejects a reference to a name that is no child table, when the definition is built", () => {
		const define = () =>
			definitionWithReferences({ a_rows: ["b_row"], b_rows: [] });

		expect(define).toThrow(
			new TypeError(
				'relationalPersistence: the child table "a_rows" references "b_row", which is no child table of the definition.',
			),
		);
	});

	it.each([
		[
			"two tables that reference each other",
			{ a_rows: ["b_rows"], b_rows: ["a_rows"] },
			'"a_rows" references "b_rows", which references "a_rows"',
		],
		[
			"a table that references itself",
			{ a_rows: ["a_rows"] },
			'"a_rows" references "a_rows"',
		],
		[
			"a cycle behind a table that is not in the cycle",
			{ a_rows: ["b_rows"], b_rows: ["c_rows"], c_rows: ["b_rows"] },
			'"b_rows" references "c_rows", which references "b_rows"',
		],
		[
			"a cycle of three tables beside a table that has a place",
			{
				a_rows: [],
				b_rows: ["a_rows", "d_rows"],
				c_rows: ["b_rows"],
				d_rows: ["a_rows", "c_rows"],
			},
			'"b_rows" references "d_rows", which references "c_rows", which references "b_rows"',
		],
	])(
		"rejects references that form a cycle, when the definition is built: %s",
		(_case, references, cycle) => {
			const define = () => definitionWithReferences(references);

			expect(define).toThrow(
				new TypeError(
					`relationalPersistence: the references of the child tables form a cycle: ${cycle}.`,
				),
			);
		},
	);

	it.each([
		["a list of table names", ["b_rows"], "an array"],
		["a text", "b_rows", 'a value of the type "string"'],
		["a function", () => 1, 'a value of the type "function"'],
		[
			"a Map",
			new Map([["b_rows", () => 1]]),
			"an object that is no plain object",
		],
		["a Date", new Date(0), "an object that is no plain object"],
		[
			"an instance of a class",
			new (class References {
				readonly b_rows = () => 1;
			})(),
			"an object that is no plain object",
		],
	])(
		"rejects references that is %s, when the definition is built",
		(_case, references, received) => {
			const define = () =>
				relationalPersistence<Order, Transaction>()({
					rows: (order: Order) => ({
						root: { orderId: order.id },
						children: { a_rows: [{ id: 1 }], b_rows: [{ id: 1 }] },
					}),
					root: noRootStatements,
					children: {
						a_rows: {
							// @ts-expect-error references is an object by table name
							references,
							key: (row) => row.id,
							insert: noStatement,
							remove: matchEachRow,
						},
						b_rows: {
							key: (row) => row.id,
							insert: noStatement,
							update: matchEachRow,
							remove: matchEachRow,
						},
					},
				});

			expect(define).toThrow(
				new TypeError(
					`relationalPersistence: the references of the child table "a_rows" is ${received}. It must be a plain object that holds one function for each referenced child table, by the name of that table.`,
				),
			);
		},
	);

	it("takes references that is an object without a prototype", () => {
		const references = Object.assign(Object.create(null), {
			b_rows: (row: { readonly id: number }) => row.id,
		});

		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order: Order) => ({
					root: { orderId: order.id },
					children: { a_rows: [{ id: 1 }], b_rows: [{ id: 1 }] },
				}),
				root: noRootStatements,
				children: {
					a_rows: {
						references,
						key: (row) => row.id,
						insert: noStatement,
						remove: matchEachRow,
					},
					b_rows: {
						key: (row) => row.id,
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
				},
			});

		expect(define).not.toThrow();
	});

	it.each([
		["a table name", "b_rows"],
		["undefined", undefined],
		["null", null],
	])(
		"rejects a references entry that is %s, when the definition is built",
		(_case, entry) => {
			const define = () =>
				relationalPersistence<Order, Transaction>()({
					rows: (order: Order) => ({
						root: { orderId: order.id },
						children: { a_rows: [{ id: 1 }], b_rows: [{ id: 1 }] },
					}),
					root: noRootStatements,
					children: {
						a_rows: {
							// @ts-expect-error an entry of references is a function
							references: { b_rows: entry },
							key: (row) => row.id,
							insert: noStatement,
							remove: matchEachRow,
						},
						b_rows: {
							key: (row) => row.id,
							insert: noStatement,
							update: matchEachRow,
							remove: matchEachRow,
						},
					},
				});

			expect(define).toThrow(
				new TypeError(
					'relationalPersistence: the references of the child table "a_rows" holds no function for "b_rows". The function gives the key of the referenced row. For a row that references no row, it gives null or undefined.',
				),
			);
		},
	);

	it("rejects a table that another table references and that has no update statement, when the definition is built", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: orderRows,
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						remove: matchEachRow,
					},
					order_line_discounts: {
						references: { order_lines: (row) => row.lineId },
						key: (row) => [row.lineId, row.code],
						insert: noStatement,
						remove: matchEachRow,
					},
					order_notes: {
						key: (row) => [row.author, row.position],
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toThrow(
			new TypeError(
				'relationalPersistence: the child table "order_line_discounts" references "order_lines", which has no update statement. Without an update statement, the flush removes a changed row of "order_lines" and inserts it again. A row of "order_line_discounts" can reference that row. Give "order_lines" an update statement.',
			),
		);
	});
});

describe("relationalPersistence: the types of the definition", () => {
	it("types the change set by table name with the row type of the table", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const changes = persistence.changes(
			persistence.capture(order),
			order,
			"loaded",
		);

		const customer: string = changes.root.customer;
		const quantity: number | undefined =
			changes.children.order_lines.updated[0]?.quantity;
		const text: string | undefined =
			changes.children.order_notes.removed[0]?.text;
		// @ts-expect-error a row of order_notes has no quantity
		void changes.children.order_notes.updated[0]?.quantity;
		// @ts-expect-error the definition has no table order_items
		void changes.children.order_items;

		expect([customer, quantity, text]).toEqual(["Ada", undefined, undefined]);
	});

	it("does not compile when children lacks a table that rows gives", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						order_notes: [...order.notes],
					},
				}),
				root: noRootStatements,
				// @ts-expect-error children lacks the table order_notes
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when children has a table that rows does not give", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						remove: matchEachRow,
					},
					// @ts-expect-error rows gives no table order_notes
					order_notes: {
						key: () => 1,
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a statement takes the rows of another table", () => {
		const insertNotes = (
			_transaction: Transaction,
			_rows: readonly OrderNote[],
		): void => {};

		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						// @ts-expect-error the rows of order_lines are no order notes
						insert: insertNotes,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a statement takes another transaction", () => {
		const insertInOtherTransaction = (
			_transaction: { readonly name: "other" },
			_rows: readonly OrderLine[],
		): void => {};

		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						// @ts-expect-error the statement does not take the transaction of the definition
						insert: insertInOtherTransaction,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when the update statement or the remove statement of a child table returns no row count", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						// @ts-expect-error an update statement returns the count of the rows that it matched
						update: noStatement,
						// @ts-expect-error a remove statement returns the count of the rows that it matched
						remove: noStatement,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a child table has no insert statement", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					// @ts-expect-error the table order_lines has no insert statement
					order_lines: {
						key: (row) => row.lineId,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a key is no scalar and no tuple of scalars", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						// @ts-expect-error an object is no child row key
						key: (row) => ({ lineId: row.lineId }),
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("types the rows of a child table whose functions declare their row type", () => {
		const lineKey = (row: OrderLine): number => row.lineId;
		const insertLines = (
			_transaction: Transaction,
			_rows: readonly OrderLine[],
		): void => {};
		const removeLines = (
			_transaction: Transaction,
			rows: readonly OrderLine[],
		): number => rows.length;
		const { persistence } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
			root: noRootStatements,
			children: {
				order_lines: {
					key: lineKey,
					insert: insertLines,
					remove: removeLines,
				},
			},
		});

		const changes = persistence.changes(undefined, loadedOrder(), "new");

		const sku: string | undefined =
			changes.children.order_lines.inserted[0]?.sku;
		expect(sku).toBe("tuna");
	});

	it("types the rows when children stands before a rows whose parameter has a declared type", () => {
		const { persistence } = relationalPersistence<Order, Transaction>()({
			root: noRootStatements,
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					remove: matchEachRow,
				},
			},
			rows: (order: Order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
		});

		const changes = persistence.changes(undefined, loadedOrder(), "new");

		const sku: string | undefined =
			changes.children.order_lines.inserted[0]?.sku;
		expect(sku).toBe("tuna");
	});

	it("does not compile when children stands before a rows whose parameter has no declared type", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				root: noRootStatements,
				children: {
					order_lines: {
						// @ts-expect-error the compiler types the child tables before it reads the row types
						key: (row) => row.lineId,
						insert: noStatement,
						remove: matchEachRow,
					},
				},
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
			});

		expect(define).toBeTypeOf("function");
	});

	it("types the change set of each root statement with the root row", async () => {
		const read: (string | boolean | undefined)[] = [];
		const { persistence, flush } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id, customer: order.customer },
				children: { order_lines: [...order.lines] },
			}),
			root: {
				insert: (_transaction, write) => {
					const customer: string = write.changes.value.root.customer;
					const rootChanged: boolean = write.changes.value.rootChanged;
					const sku: string | undefined =
						write.changes.value.children.order_lines.inserted[0]?.sku;
					const baselineSku: string | undefined =
						write.changes.value.baselineChildren.order_lines[0]?.sku;
					// @ts-expect-error the root row has no column total
					void write.changes.value.root.total;
					read.push(customer, rootChanged, sku, baselineSku);
				},
				isDuplicateIdentity: () => false,
				update: (_transaction, write) => {
					const customer: string = write.changes.value.root.customer;
					const rootChanged: boolean = write.changes.value.rootChanged;
					read.push(customer, rootChanged);
					return 1;
				},
				remove: () => 1,
				lock: (_transaction, write) => {
					const customer: string = write.changes.value.root.customer;
					const expectedVersion: Version = write.expectedVersion;
					read.push(customer, expectedVersion === 1);
					return 1;
				},
				currentVersion: () => undefined,
			},
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					remove: matchEachRow,
				},
			},
		});

		await flush(
			transaction,
			orderWrite(persistence, "add", { current: newOrder() }),
		);
		await flush(
			transaction,
			orderWrite(persistence, "update", {
				loaded: loadedOrder(),
				current: loadedOrder(),
			}),
		);

		await flush(
			transaction,
			orderWrite(persistence, "remove", {
				loaded: loadedOrder(),
				current: loadedOrder(),
			}),
		);

		expect(read).toEqual([
			"Ada",
			true,
			"tuna",
			undefined,
			"Ada",
			false,
			"Ada",
			true,
		]);
	});

	it("does not compile when a table references a name that is no child table", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						order_line_discounts: [...order.discounts],
					},
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
					order_line_discounts: {
						// @ts-expect-error the definition has no child table order_line
						references: { order_line: (row) => row.lineId },
						key: (row) => [row.lineId, row.code],
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a table references itself", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						// @ts-expect-error a table does not reference itself
						references: { order_lines: (row) => row.lineId },
						key: (row) => row.lineId,
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a references function reads a column that the row does not have", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						order_line_discounts: [...order.discounts],
					},
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
					order_line_discounts: {
						// @ts-expect-error a row of order_line_discounts has no sku
						references: { order_lines: (row) => row.sku },
						key: (row) => [row.lineId, row.code],
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when a references function returns a value that is no key", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						order_line_discounts: [...order.discounts],
					},
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
					order_line_discounts: {
						// @ts-expect-error an object is no key
						references: { order_lines: (row) => ({ id: row.lineId }) },
						key: (row) => [row.lineId, row.code],
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when references is a list of table names", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						order_line_discounts: [...order.discounts],
					},
				}),
				root: noRootStatements,
				children: {
					order_lines: {
						key: (row) => row.lineId,
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
					order_line_discounts: {
						// @ts-expect-error references is an object by table name
						references: ["order_lines"],
						key: (row) => [row.lineId, row.code],
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).toThrow(TypeError);
	});

	it("types a references function that gives a tuple key, and no key for a row that references no row", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_notes: [...order.notes],
						order_note_replies: order.notes.map((note) => ({
							replyId: note.position,
							author: note.position > 1 ? note.author : null,
							position: note.position,
						})),
					},
				}),
				root: noRootStatements,
				children: {
					order_notes: {
						key: (row) => [row.author, row.position],
						insert: noStatement,
						update: matchEachRow,
						remove: matchEachRow,
					},
					order_note_replies: {
						references: {
							order_notes: (row) =>
								row.author === null ? null : [row.author, row.position],
						},
						key: (row) => row.replyId,
						insert: noStatement,
						remove: matchEachRow,
					},
				},
			});

		expect(define).not.toThrow();
	});

	it("types the rows of a child table that a variable holds with its references", () => {
		const discountsTable = {
			references: { order_lines: (row: OrderLineDiscount) => row.lineId },
			key: (row: OrderLineDiscount) => [row.lineId, row.code],
			insert: noStatement,
			remove: matchEachRow,
		} as const;
		const { persistence } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: {
					order_lines: [...order.lines],
					order_line_discounts: [...order.discounts],
				},
			}),
			root: noRootStatements,
			children: {
				order_lines: {
					key: (row) => row.lineId,
					insert: noStatement,
					update: matchEachRow,
					remove: matchEachRow,
				},
				order_line_discounts: discountsTable,
			},
		});

		const changes = persistence.changes(
			undefined,
			newOrder({ discounts: [tunaSpring] }),
			"new",
		);

		const code: string | undefined =
			changes.children.order_line_discounts.inserted[0]?.code;
		expect(code).toBe("SPRING");
	});
});

class OrderStoreUnavailableError extends InfrastructureError<"ORDER_STORE_UNAVAILABLE"> {
	constructor(cause: unknown) {
		super({
			code: "ORDER_STORE_UNAVAILABLE",
			message: "The order store is unavailable",
			cause,
			retryable: true,
		});
	}
}

interface ForStoringOrders {
	findById(id: OrderId): Promise<Order | undefined>;
	add(order: Order): void;
	update(order: Order, expectation: WriteExpectation): void;
}

interface ForStoringRemovableOrders extends ForStoringOrders {
	remove(order: Order, expectation: WriteExpectation): void;
}

describe("relationalPersistence with the UnitOfWork", () => {
	const scope: TransactionScope<Transaction> = {
		transactional: (work) => work(transaction),
	};

	it("hands flush a frozen change set with exactly the child row that the use case changed", async () => {
		const persistence = orderPersistence();
		const writes: AggregatePersistenceWrite<
			Order,
			ReturnType<typeof persistence.changes>
		>[] = [];
		const unitOfWork = new UnitOfWork({
			scope,
			outbox: recordingOutbox<OrderEvent>(),
			repositories: {
				orders: defineRepository<ForStoringOrders>()({
					aggregate: Order,
					persistence,
					create: (_transaction: Transaction, tracking) => ({
						findById: async () => tracking.trackLoaded(loadedOrder()),
					}),
					flush: async (_transaction, write) => {
						writes.push(write);
					},
					mapError: (error) => new OrderStoreUnavailableError(error),
				}),
			},
		});

		await unitOfWork.run(async ({ repositories }) => {
			const order = await repositories.orders.findById(orderId);
			if (order === undefined) throw new Error("the order was not loaded");
			order.changeQuantity(eel.lineId, 5);
			repositories.orders.update(order, { expectedVersion: versionAtLoad });
		});

		expect(writes).toHaveLength(1);
		const changes = writes[0]?.changes;
		expect(changes).toEqual({
			empty: false,
			value: {
				root: { orderId, customer: "Ada" },
				rootChanged: false,
				children: {
					order_lines: {
						inserted: [],
						updated: [{ ...eelRow, quantity: 5 }],
						updatedBaseline: [eelRow],
						removed: [],
					},
					order_notes: noRowChanges,
				},
				baselineChildren: loadedChildRows,
				missingReferencedChildRows: [],
			},
		});
		expect(Object.isFrozen(changes?.value)).toBe(true);
		expect(Object.isFrozen(changes?.value.children.order_lines.updated)).toBe(
			true,
		);
	});

	it("hands mapError the error of a child statement unchanged", async () => {
		const outage = new Error("connection reset");
		const { definition } = recordingOrderPersistence({
			onStatement: (_statement, table) => {
				if (table === "order_lines") throw outage;
			},
		});
		const mapped: unknown[] = [];
		const unitOfWork = new UnitOfWork({
			scope,
			outbox: recordingOutbox<OrderEvent>(),
			repositories: {
				orders: defineRepository<ForStoringOrders>()({
					aggregate: Order,
					...definition,
					create: (_transaction: Transaction, tracking) => ({
						findById: async () => tracking.trackLoaded(loadedOrder()),
					}),
					mapError: (error) => {
						mapped.push(error);
						return new OrderStoreUnavailableError(error);
					},
				}),
			},
		});

		const rejection = await unitOfWork
			.run(async ({ repositories }) => {
				const order = await repositories.orders.findById(orderId);
				if (order === undefined) throw new Error("the order was not loaded");
				order.changeQuantity(eel.lineId, 5);
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
			})
			.catch((error: unknown) => error);

		expect(mapped).toHaveLength(1);
		expect(mapped[0]).toBe(outage);
		expect(rejection).toBeInstanceOf(OrderStoreUnavailableError);
	});

	it("does not hand mapError the row count mismatch of a child statement", async () => {
		const { definition } = recordingOrderPersistence({
			returned: { statement: "update", table: "order_lines", value: 0 },
		});
		const mapped: unknown[] = [];
		const unitOfWork = new UnitOfWork({
			scope,
			outbox: recordingOutbox<OrderEvent>(),
			repositories: {
				orders: defineRepository<ForStoringOrders>()({
					aggregate: Order,
					...definition,
					create: (_transaction: Transaction, tracking) => ({
						findById: async () => tracking.trackLoaded(loadedOrder()),
					}),
					mapError: (error) => {
						mapped.push(error);
						return new OrderStoreUnavailableError(error);
					},
				}),
			},
		});

		const rejection = await unitOfWork
			.run(async ({ repositories }) => {
				const order = await repositories.orders.findById(orderId);
				if (order === undefined) throw new Error("the order was not loaded");
				order.changeQuantity(eel.lineId, 5);
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
			})
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "CHILD_ROW_COUNT_MISMATCH",
			details: { intent: "update", table: "order_lines", statement: "update" },
		});
		expect(mapped).toEqual([]);
	});

	it("does not hand mapError the missing referenced child row of a change set", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const mapped: unknown[] = [];
		const unitOfWork = new UnitOfWork({
			scope,
			outbox: recordingOutbox<OrderEvent>(),
			repositories: {
				orders: defineRepository<ForStoringOrders>()({
					aggregate: Order,
					...definition,
					create: (_transaction: Transaction, tracking) => ({
						findById: async () =>
							tracking.trackLoaded(loadedOrder({ discounts: [eelLoyal] })),
					}),
					mapError: (error) => {
						mapped.push(error);
						return new OrderStoreUnavailableError(error);
					},
				}),
			},
		});

		const rejection = await unitOfWork
			.run(async ({ repositories }) => {
				const order = await repositories.orders.findById(orderId);
				if (order === undefined) throw new Error("the order was not loaded");
				order.removeLine(eel.lineId);
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
			})
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: {
				intent: "update",
				table: "order_line_discounts",
				referencedTable: "order_lines",
			},
		});
		expect(mapped).toEqual([]);
		expect(calls).toEqual([]);
	});

	it("does not hand mapError the wiring error of a definition that replaces the persistence", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const mapped: unknown[] = [];
		const unitOfWork = new UnitOfWork({
			scope,
			outbox: recordingOutbox<OrderEvent>(),
			repositories: {
				orders: defineRepository<ForStoringOrders>()({
					aggregate: Order,
					...definition,
					persistence: {
						capture: (order: Order) => order.customer,
						changes: (_baseline: string | undefined, order: Order) => ({
							customer: order.customer,
						}),
						isEmpty: () => false,
					},
					flush: definition.flush as unknown as (
						transaction: Transaction,
						write: AggregatePersistenceWrite<Order, { customer: string }>,
					) => Promise<void>,
					create: (_transaction: Transaction, tracking) => ({
						findById: async () => tracking.trackLoaded(loadedOrder()),
					}),
					mapError: (error) => {
						mapped.push(error);
						return new OrderStoreUnavailableError(error);
					},
				}),
			},
		});

		const rejection = await unitOfWork
			.run(async ({ repositories }) => {
				const order = await repositories.orders.findById(orderId);
				if (order === undefined) throw new Error("the order was not loaded");
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
			})
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "INVALID_RELATIONAL_CHANGE_SET",
			details: { intent: "update", missing: "root" },
		});
		expect(mapped).toEqual([]);
		expect(calls).toEqual([]);
	});

	it("hands the remove statements the rows that the repository loaded", async () => {
		const { definition, calls } = recordingOrderPersistence();
		const unitOfWork = new UnitOfWork({
			scope,
			outbox: recordingOutbox<OrderEvent>(),
			repositories: {
				orders: defineRepository<ForStoringRemovableOrders>()({
					aggregate: Order,
					...definition,
					physicalRemoval: true,
					create: (_transaction: Transaction, tracking) => ({
						findById: async () => tracking.trackLoaded(loadedOrder()),
					}),
					mapError: (error) => new OrderStoreUnavailableError(error),
				}),
			},
		});

		await unitOfWork.run(async ({ repositories }) => {
			const order = await repositories.orders.findById(orderId);
			if (order === undefined) throw new Error("the order was not loaded");
			repositories.orders.remove(order, { expectedVersion: versionAtLoad });
		});

		expect(calls).toEqual([
			["lock", "orders"],
			["remove", "order_notes", [greetingRow]],
			["remove", "order_lines", [tunaRow, eelRow]],
			["remove", "orders"],
		]);
	});

	it("does not compile in a repository whose port declares remove without physicalRemoval: true", () => {
		const { definition } = recordingOrderPersistence();

		const define = () =>
			// @ts-expect-error the port declares remove, so the definition must set physicalRemoval: true
			defineRepository<ForStoringRemovableOrders>()({
				aggregate: Order,
				...definition,
				create: (_transaction: Transaction, tracking) => ({
					findById: async () => tracking.trackLoaded(loadedOrder()),
				}),
				mapError: (error) => new OrderStoreUnavailableError(error),
			});

		expect(define).toBeTypeOf("function");
	});
});
