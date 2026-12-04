import { describe, expect, it } from "vite-plus/test";
import type { Version } from "../../domain/aggregate/aggregate";
import { StateStoredAggregate } from "../../domain/aggregate/state-stored-aggregate";
import type { DomainEvent } from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import { InfrastructureError } from "../../errors/kit-errors";
import {
	versionAtLoad,
	type WriteExpectation,
} from "../../persistence/repository/repository";
import type { TransactionScope } from "../../persistence/repository/scope";
import { recordingOutbox } from "../../testing/recording-outbox";
import type { AggregatePersistenceWrite } from "./persistence-contract";
import { relationalPersistence } from "./relational-persistence";
import { defineRepository, UnitOfWork } from "./unit-of-work";

type OrderId = Id<"OrderId">;
type OrderEvent = DomainEvent<"OrderPlaced", { readonly orderId: string }>;

interface OrderLine {
	readonly lineId: number;
	readonly sku: string;
	readonly quantity: number;
}

interface OrderNote {
	readonly author: string;
	readonly position: number;
	readonly text: string;
}

interface OrderState {
	readonly customer: string;
	readonly lines: readonly OrderLine[];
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

interface OrderRow {
	readonly orderId: string;
	readonly customer: string;
}

interface OrderLineRow extends OrderLine {
	readonly orderId: string;
}

interface OrderNoteRow extends OrderNote {
	readonly orderId: string;
}

interface Transaction {
	readonly name: "transaction";
}

const orderId = "order-1" as OrderId;

const tuna: OrderLine = { lineId: 1, sku: "tuna", quantity: 1 };
const eel: OrderLine = { lineId: 2, sku: "eel", quantity: 2 };
const greeting: OrderNote = { author: "ada", position: 1, text: "Hello" };

const tunaRow: OrderLineRow = { orderId, ...tuna };
const eelRow: OrderLineRow = { orderId, ...eel };
const greetingRow: OrderNoteRow = { orderId, ...greeting };

function loadedOrder(state: Partial<OrderState> = {}): Order {
	return Order.reconstitute(
		orderId,
		{ customer: "Ada", lines: [tuna, eel], notes: [greeting], ...state },
		1 as Version,
	);
}

const noStatement = (): void => {};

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
		children: [
			{
				name: "order_lines",
				key: (row) => row.lineId,
				insert: noStatement,
				update: noStatement,
				remove: noStatement,
			},
			{
				name: "order_notes",
				key: (row) => [row.author, row.position],
				equals: (baselineRow, currentRow) =>
					baselineRow.text.toLowerCase() === currentRow.text.toLowerCase(),
				insert: noStatement,
				remove: noStatement,
			},
		],
	}).persistence;
}

const noRowChanges = { inserted: [], updated: [], removed: [] };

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
			notes: [greeting],
		});

		const changes = persistence.changes(undefined, order, "new");

		expect(changes).toEqual({
			root: { orderId, customer: "Ada" },
			children: {
				order_lines: { inserted: [tunaRow, eelRow], updated: [], removed: [] },
				order_notes: { inserted: [greetingRow], updated: [], removed: [] },
			},
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives an empty change set for a loaded aggregate without a change", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes).toEqual({
			root: undefined,
			children: { order_lines: noRowChanges, order_notes: noRowChanges },
		});
		expect(persistence.isEmpty(changes)).toBe(true);
	});

	it("gives only the root row when only the root row changed", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);

		order.changeCustomer("Grace");
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes).toEqual({
			root: { orderId, customer: "Grace" },
			children: { order_lines: noRowChanges, order_notes: noRowChanges },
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
			root: undefined,
			children: {
				order_lines: {
					inserted: [],
					updated: [{ ...eelRow, quantity: 5 }],
					removed: [],
				},
				order_notes: noRowChanges,
			},
		});
		expect(persistence.isEmpty(changes)).toBe(false);
	});

	it("gives a change set that is not empty when one child row was inserted", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const baseline = persistence.capture(order);
		const squid: OrderLine = { lineId: 3, sku: "squid", quantity: 1 };

		order.addLine(squid);
		const changes = persistence.changes(baseline, order, "loaded");

		expect(changes.children.order_lines).toEqual({
			inserted: [{ orderId, ...squid }],
			updated: [],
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
			removed: [],
		});
	});

	it("throws DUPLICATE_CHILD_ROW_KEY with the table and the key when two rows of one child table have the same key", () => {
		const persistence = orderPersistence();
		const order = Order.place(orderId, {
			customer: "Ada",
			lines: [tuna],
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

	it("rejects a child table name that occurs two times when the definition is built", () => {
		const build = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				children: [
					{
						name: "order_lines",
						key: (row) => row.lineId,
						insert: noStatement,
						remove: noStatement,
					},
					{
						name: "order_lines",
						key: (row) => row.lineId,
						insert: noStatement,
						remove: noStatement,
					},
				],
			});

		expect(build).toThrow(
			new TypeError(
				'relationalPersistence: the child table "order_lines" occurs two ' +
					"times in children. Each child table has one entry.",
			),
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
		expect(Object.isFrozen(changes.children.order_lines.removed)).toBe(true);
	});

	it("reads the rows and the child tables once, when the definition is built", () => {
		const linesTable = {
			name: "order_lines" as const,
			key: (row: OrderLine) => row.lineId,
			insert: noStatement,
			remove: noStatement,
		};
		const definition = {
			rows: (order: Order) => ({
				root: { orderId: order.id, customer: order.customer },
				children: { order_lines: [...order.lines] },
			}),
			children: [linesTable],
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
			root: undefined,
			children: {
				order_lines: { inserted: [eel], updated: [], removed: [] },
			},
		});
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

describe("relationalPersistence: the types of the definition", () => {
	it("types the change set by table name with the row type of the table", () => {
		const persistence = orderPersistence();
		const order = loadedOrder();
		const changes = persistence.changes(
			persistence.capture(order),
			order,
			"loaded",
		);

		const customer: string | undefined = changes.root?.customer;
		const quantity: number | undefined =
			changes.children.order_lines.updated[0]?.quantity;
		const text: string | undefined =
			changes.children.order_notes.removed[0]?.text;
		// @ts-expect-error a row of order_notes has no quantity
		void changes.children.order_notes.updated[0]?.quantity;
		// @ts-expect-error the definition lists no table order_items
		void changes.children.order_items;

		expect([customer, quantity, text]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
	});

	it("does not compile when rows gives a table that the list does not hold", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: {
						order_lines: [...order.lines],
						// @ts-expect-error the list does not hold the table order_notes
						order_notes: [...order.notes],
					},
				}),
				children: [
					{
						name: "order_lines",
						key: (row) => row.lineId,
						insert: noStatement,
						remove: noStatement,
					},
				],
			});

		expect(define).toBeTypeOf("function");
	});

	it("does not compile when the list holds a table that rows does not give", () => {
		const define = () =>
			relationalPersistence<Order, Transaction>()({
				rows: (order) => ({
					root: { orderId: order.id },
					children: { order_lines: [...order.lines] },
				}),
				children: [
					{
						name: "order_lines",
						key: (row) => row.lineId,
						insert: noStatement,
						remove: noStatement,
					},
					{
						// @ts-expect-error rows gives no table order_notes
						name: "order_notes",
						key: () => 1,
						insert: noStatement,
						remove: noStatement,
					},
				],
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
				children: [
					{
						name: "order_lines",
						key: (row) => row.lineId,
						// @ts-expect-error the rows of order_lines are no order notes
						insert: insertNotes,
						remove: noStatement,
					},
				],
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
					// @ts-expect-error the compiler does not read the row types when a child table has an error
					children: { order_lines: [...order.lines] },
				}),
				children: [
					{
						name: "order_lines",
						key: (row) => row.lineId,
						// @ts-expect-error the statement does not take the transaction of the definition
						insert: insertInOtherTransaction,
						remove: noStatement,
					},
				],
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
				children: [
					{
						name: "order_lines",
						// @ts-expect-error an object is no child row key
						key: (row) => ({ lineId: row.lineId }),
						insert: noStatement,
						remove: noStatement,
					},
				],
			});

		expect(define).toBeTypeOf("function");
	});

	it("types the rows of a child table whose functions declare their row type", () => {
		const lineKey = (row: OrderLine): number => row.lineId;
		const writeLines = (
			_transaction: Transaction,
			_rows: readonly OrderLine[],
		): void => {};
		const { persistence } = relationalPersistence<Order, Transaction>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: { order_lines: [...order.lines] },
			}),
			children: [
				{
					name: "order_lines",
					key: lineKey,
					insert: writeLines,
					remove: writeLines,
				},
			],
		});

		const changes = persistence.changes(undefined, loadedOrder(), "new");

		const sku: string | undefined =
			changes.children.order_lines.inserted[0]?.sku;
		expect(sku).toBe("tuna");
	});

	it("types the rows when children stands before a rows whose parameter has a declared type", () => {
		const { persistence } = relationalPersistence<Order, Transaction>()({
			children: [
				{
					name: "order_lines",
					key: (row) => row.lineId,
					insert: noStatement,
					remove: noStatement,
				},
			],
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
				children: [
					{
						name: "order_lines",
						key: (row) => row.lineId,
						insert: noStatement,
						remove: noStatement,
					},
				],
				rows: (order) => ({
					root: { orderId: order.id },
					// @ts-expect-error the compiler types the child tables before it reads the row types
					children: { order_lines: [...order.lines] },
				}),
			});

		expect(define).toBeTypeOf("function");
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

describe("relationalPersistence with the UnitOfWork", () => {
	it("hands flush a frozen change set with exactly the child row that the use case changed", async () => {
		const persistence = orderPersistence();
		const writes: AggregatePersistenceWrite<
			Order,
			ReturnType<typeof persistence.changes>
		>[] = [];
		const transaction: Transaction = { name: "transaction" };
		const scope: TransactionScope<Transaction> = {
			transactional: (work) => work(transaction),
		};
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
				root: undefined,
				children: {
					order_lines: {
						inserted: [],
						updated: [{ ...eelRow, quantity: 5 }],
						removed: [],
					},
					order_notes: noRowChanges,
				},
			},
		});
		expect(Object.isFrozen(changes?.value)).toBe(true);
		expect(Object.isFrozen(changes?.value.children.order_lines.updated)).toBe(
			true,
		);
	});
});
