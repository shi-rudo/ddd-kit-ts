import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import type { Version } from "../../domain/aggregate/aggregate";
import { StateStoredAggregate } from "../../domain/aggregate/state-stored-aggregate";
import type { DomainEvent } from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import type { PersistenceModel } from "../../persistence/repository/persistence-model";
import type {
	AggregatePersistenceWrite,
	AggregateWriteIntent,
} from "./persistence-contract";
import { relationalPersistence } from "./relational-persistence";

type OrderId = Id<"OrderId">;
type OrderEvent = DomainEvent<"OrderPlaced", { readonly orderId: string }>;

interface LineDiscount {
	readonly code: string;
	readonly percent: number;
}

interface OrderShipment {
	readonly shipmentId: number;
	readonly carrier: string;
	readonly trackingCode: string;
}

interface OrderLine {
	readonly lineId: number;
	/** `null` for a line without a shipment. */
	readonly shipmentId: number | null;
	readonly quantity: number;
	readonly discounts: readonly LineDiscount[];
}

interface OrderNote {
	readonly noteId: number;
	readonly text: string;
}

/** The place of a note in `notes` is its position. */
interface OrderState {
	readonly customer: string;
	readonly shipments: readonly OrderShipment[];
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

	get contents(): OrderState {
		return this.state;
	}
}

interface OrderRow {
	readonly orderId: string;
	readonly customer: string;
}

interface StoredOrderRow extends OrderRow {
	readonly version: number;
}

interface OrderShipmentRow extends OrderShipment {
	readonly orderId: string;
}

interface OrderLineRow {
	readonly orderId: string;
	readonly lineId: number;
	readonly shipmentId: number | null;
	readonly quantity: number;
}

interface OrderLineDiscountRow extends LineDiscount {
	readonly orderId: string;
	readonly lineId: number;
}

interface OrderNoteRow extends OrderNote {
	readonly orderId: string;
	readonly position: number;
}

const orderId = "order-1" as OrderId;

const shipmentKey = (row: OrderShipmentRow): string =>
	`${row.orderId}/${row.shipmentId}`;
const lineKey = (row: OrderLineRow): string => `${row.orderId}/${row.lineId}`;
const discountKey = (row: OrderLineDiscountRow): string =>
	`${row.orderId}/${row.lineId}/${row.code}`;
const noteKey = (row: OrderNoteRow): string => `${row.orderId}/${row.noteId}`;

function sortedBy<TRow>(
	rows: readonly TRow[],
	keyOf: (row: TRow) => string,
): TRow[] {
	return [...rows].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
}

function childRowsOf(state: OrderState) {
	return {
		order_shipments: state.shipments.map(
			(shipment): OrderShipmentRow => ({ orderId, ...shipment }),
		),
		order_lines: state.lines.map(
			({ lineId, shipmentId, quantity }): OrderLineRow => ({
				orderId,
				lineId,
				shipmentId,
				quantity,
			}),
		),
		order_line_discounts: state.lines.flatMap(({ lineId, discounts }) =>
			discounts.map(
				(discount): OrderLineDiscountRow => ({ orderId, lineId, ...discount }),
			),
		),
		order_notes: state.notes.map(
			(note, index): OrderNoteRow => ({
				orderId,
				position: index + 1,
				...note,
			}),
		),
	};
}

/** The rows that the store holds for an order with this state and version. */
function storedRowsOf(state: OrderState, version: number) {
	const children = childRowsOf(state);
	return {
		orders: [{ orderId, customer: state.customer, version }],
		order_shipments: sortedBy(children.order_shipments, shipmentKey),
		order_lines: sortedBy(children.order_lines, lineKey),
		order_line_discounts: sortedBy(children.order_line_discounts, discountKey),
		order_notes: sortedBy(children.order_notes, noteKey),
	};
}

const noStoredRows = {
	orders: [],
	order_shipments: [],
	order_lines: [],
	order_line_discounts: [],
	order_notes: [],
};

type Constraint =
	| "orders_pkey"
	| "child_row_pkey"
	| "child_row_order_fkey"
	| "order_lines_shipment_fkey"
	| "order_line_discounts_line_fkey"
	| "order_shipments_tracking_code_key"
	| "order_notes_position_key";

class ConstraintViolation extends Error {
	constructor(readonly constraint: Constraint) {
		super(`The statement breaks the constraint ${constraint}.`);
	}
}

/**
 * One table of the model store. It runs a statement row by row, as a
 * statement for each row does, and it checks the constraints of the store
 * after each row.
 */
class ModelTable<TRow> {
	private readonly rowsByKey = new Map<string, TRow>();

	constructor(
		private readonly keyOf: (row: TRow) => string,
		private readonly assertConstraints: () => void,
	) {}

	get rows(): TRow[] {
		return sortedBy([...this.rowsByKey.values()], this.keyOf);
	}

	has(key: string): boolean {
		return this.rowsByKey.has(key);
	}

	insert(rows: readonly TRow[]): void {
		for (const row of rows) {
			const key = this.keyOf(row);
			if (this.rowsByKey.has(key)) {
				throw new ConstraintViolation("child_row_pkey");
			}
			this.rowsByKey.set(key, row);
			this.assertConstraints();
		}
	}

	/** Returns the count of the rows that it matched. */
	update(rows: readonly TRow[]): number {
		return this.matched(rows, (key, row) => this.rowsByKey.set(key, row));
	}

	/** Returns the count of the rows that it matched. */
	remove(rows: readonly TRow[]): number {
		return this.matched(rows, (key) => this.rowsByKey.delete(key));
	}

	// As a real statement does, the table writes nothing for a row that it
	// does not hold. The count that it returns makes that row visible.
	private matched(
		rows: readonly TRow[],
		write: (key: string, row: TRow) => void,
	): number {
		let matched = 0;
		for (const row of rows) {
			const key = this.keyOf(row);
			if (!this.rowsByKey.has(key)) continue;
			write(key, row);
			this.assertConstraints();
			matched += 1;
		}
		return matched;
	}
}

/**
 * A store with the constraints of a relational schema. Each child row
 * references its order. Each line row references its shipment, or none.
 * Each discount row references its line. No two shipments of one order have
 * the same tracking code. No two notes of one order have the same position.
 */
class ModelOrderStore {
	readonly orders = new Map<string, StoredOrderRow>();
	readonly shipments = new ModelTable<OrderShipmentRow>(shipmentKey, () =>
		this.assertConstraints(),
	);
	readonly lines = new ModelTable<OrderLineRow>(lineKey, () =>
		this.assertConstraints(),
	);
	readonly discounts = new ModelTable<OrderLineDiscountRow>(discountKey, () =>
		this.assertConstraints(),
	);
	readonly notes = new ModelTable<OrderNoteRow>(noteKey, () =>
		this.assertConstraints(),
	);

	get rows() {
		return {
			orders: [...this.orders.values()],
			order_shipments: this.shipments.rows,
			order_lines: this.lines.rows,
			order_line_discounts: this.discounts.rows,
			order_notes: this.notes.rows,
		};
	}

	assertConstraints(): void {
		const { order_shipments, order_lines, order_line_discounts, order_notes } =
			this.rows;
		for (const row of [
			...order_shipments,
			...order_lines,
			...order_line_discounts,
			...order_notes,
		]) {
			if (!this.orders.has(row.orderId)) {
				throw new ConstraintViolation("child_row_order_fkey");
			}
		}
		for (const { orderId: order, shipmentId } of order_lines) {
			if (
				shipmentId !== null &&
				!this.shipments.has(`${order}/${shipmentId}`)
			) {
				throw new ConstraintViolation("order_lines_shipment_fkey");
			}
		}
		const trackingCodes = new Set(
			order_shipments.map((row) => `${row.orderId}/${row.trackingCode}`),
		);
		if (trackingCodes.size !== order_shipments.length) {
			throw new ConstraintViolation("order_shipments_tracking_code_key");
		}
		for (const { orderId: order, lineId } of order_line_discounts) {
			if (!this.lines.has(`${order}/${lineId}`)) {
				throw new ConstraintViolation("order_line_discounts_line_fkey");
			}
		}
		const positions = new Set(
			order_notes.map((row) => `${row.orderId}/${row.position}`),
		);
		if (positions.size !== order_notes.length) {
			throw new ConstraintViolation("order_notes_position_key");
		}
	}
}

const updateNotes = (
	store: ModelOrderStore,
	rows: readonly OrderNoteRow[],
): number => store.notes.update(rows);

interface OrderPersistenceOptions {
	/** Whether "order_line_discounts" names its foreign key to "order_lines". */
	readonly namesForeignKey?: boolean;
	/** Whether "order_notes" has an update statement. */
	readonly updatesNotes?: boolean;
}

/**
 * By default the definition fits the store: "order_lines" references
 * "order_shipments", "order_line_discounts" references "order_lines", and
 * "order_notes", the table with the unique position, has no update
 * statement.
 */
function orderPersistence({
	namesForeignKey = true,
	updatesNotes = false,
}: OrderPersistenceOptions = {}) {
	return relationalPersistence<Order, ModelOrderStore>()({
		rows: (order: Order) => ({
			root: { orderId: order.id as string, customer: order.contents.customer },
			children: childRowsOf(order.contents),
		}),
		root: {
			insert: (store, write) => {
				const { root } = write.changes.value;
				if (store.orders.has(root.orderId)) {
					throw new ConstraintViolation("orders_pkey");
				}
				store.orders.set(root.orderId, { ...root, version: write.version });
			},
			isDuplicateIdentity: (error) =>
				error instanceof ConstraintViolation &&
				error.constraint === "orders_pkey",
			update: (store, write) => {
				const { aggregateId } = write.aggregateIdentity;
				const stored = store.orders.get(aggregateId);
				if (stored?.version !== write.expectedVersion) return 0;
				store.orders.set(aggregateId, {
					...stored,
					...write.changes.value.root,
					version: write.version,
				});
				return 1;
			},
			remove: (store, write) => {
				const { aggregateId } = write.aggregateIdentity;
				if (store.orders.get(aggregateId)?.version !== write.expectedVersion) {
					return 0;
				}
				store.orders.delete(aggregateId);
				store.assertConstraints();
				return 1;
			},
			lock: (store, write) => {
				const stored = store.orders.get(write.aggregateIdentity.aggregateId);
				return stored?.version === write.expectedVersion ? 1 : 0;
			},
			currentVersion: (store, aggregateId) =>
				store.orders.get(aggregateId)?.version,
		},
		children: {
			order_shipments: {
				key: (row) => row.shipmentId,
				insert: (store, rows) => store.shipments.insert(rows),
				update: (store, rows) => store.shipments.update(rows),
				remove: (store, rows) => store.shipments.remove(rows),
			},
			order_lines: {
				references: { order_shipments: (row) => row.shipmentId },
				key: (row) => row.lineId,
				insert: (store, rows) => store.lines.insert(rows),
				update: (store, rows) => store.lines.update(rows),
				remove: (store, rows) => store.lines.remove(rows),
			},
			order_line_discounts: {
				...(namesForeignKey
					? {
							references: {
								order_lines: (row: OrderLineDiscountRow) => row.lineId,
							},
						}
					: {}),
				key: (row) => [row.lineId, row.code],
				insert: (store, rows) => store.discounts.insert(rows),
				update: (store, rows) => store.discounts.update(rows),
				remove: (store, rows) => store.discounts.remove(rows),
			},
			order_notes: {
				key: (row) => row.noteId,
				insert: (store, rows) => store.notes.insert(rows),
				...(updatesNotes ? { update: updateNotes } : {}),
				remove: (store, rows) => store.notes.remove(rows),
			},
		},
	});
}

function loadedOrder(state: OrderState): Order {
	return Order.reconstitute(orderId, state, 1 as Version);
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

const trackingCodeOf = (shipmentId: number): string => `track-${shipmentId}`;

// Small id ranges make two states share keys often, so one flush holds
// inserted, updated, and removed rows together. The order of the notes is
// free, so two states often give one note two different positions. A line
// picks one of the shipments of its state, so two states often give one
// line two different shipments. The tracking code follows from the id of
// the shipment, so no two shipments of two states share a code.
const stateArb: fc.Arbitrary<OrderState> = fc
	.record({
		customer: fc.constantFrom("Ada", "Grace"),
		shipments: fc.uniqueArray(
			fc.record({
				shipmentId: fc.integer({ min: 1, max: 3 }),
				carrier: fc.constantFrom("DHL", "UPS"),
			}),
			{ selector: (shipment) => shipment.shipmentId },
		),
		lines: fc.uniqueArray(
			fc.record({
				lineId: fc.integer({ min: 1, max: 4 }),
				// 0 is a line without a shipment.
				shipmentPick: fc.nat({ max: 3 }),
				quantity: fc.integer({ min: 1, max: 3 }),
				discounts: fc.uniqueArray(
					fc.record({
						code: fc.constantFrom("SPRING", "LOYAL"),
						percent: fc.integer({ min: 5, max: 7 }),
					}),
					{ selector: (discount) => discount.code },
				),
			}),
			{ selector: (line) => line.lineId },
		),
		notes: fc.uniqueArray(
			fc.record({
				noteId: fc.integer({ min: 1, max: 5 }),
				text: fc.constantFrom("Hello", "Goodbye"),
			}),
			{ selector: (note) => note.noteId },
		),
	})
	.map(({ shipments, lines, ...state }) => ({
		...state,
		shipments: shipments.map((shipment) => ({
			...shipment,
			trackingCode: trackingCodeOf(shipment.shipmentId),
		})),
		lines: lines.map(({ shipmentPick, ...line }) => ({
			...line,
			shipmentId:
				shipmentPick === 0 || shipments.length === 0
					? null
					: (shipments[(shipmentPick - 1) % shipments.length]?.shipmentId ??
						null),
		})),
	}));

// A line names a shipment whether or not the state holds the shipment.
const stateWithAnyShipmentOfALineArb: fc.Arbitrary<OrderState> = fc
	.tuple(
		stateArb,
		fc.array(fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }), {
			minLength: 4,
			maxLength: 4,
		}),
	)
	.map(([state, shipmentIdByLine]) => ({
		...state,
		lines: state.lines.map((line) => ({
			...line,
			shipmentId: shipmentIdByLine[line.lineId - 1] ?? null,
		})),
	}));

/** The lines of `state` in a shipment that `state` does not hold. */
const linesWithoutTheirShipment = (state: OrderState): readonly OrderLine[] =>
	state.lines.filter(
		(line) =>
			line.shipmentId !== null &&
			!state.shipments.some(
				(shipment) => shipment.shipmentId === line.shipmentId,
			),
	);

const hello: OrderNote = { noteId: 1, text: "Hello" };
const goodbye: OrderNote = { noteId: 2, text: "Goodbye" };
const thanks: OrderNote = { noteId: 3, text: "Thanks" };

const withNotes = (notes: readonly OrderNote[]): OrderState => ({
	customer: "Ada",
	shipments: [],
	lines: [],
	notes,
});

const shipment = (shipmentId: number): OrderShipment => ({
	shipmentId,
	carrier: "DHL",
	trackingCode: trackingCodeOf(shipmentId),
});

/** An order whose one line, the line 1, is in the shipment `shipmentId`. */
const withLineInShipment = (
	shipmentId: number,
	shipments: readonly OrderShipment[],
): OrderState => ({
	customer: "Ada",
	shipments,
	lines: [{ lineId: 1, shipmentId, quantity: 1, discounts: [] }],
	notes: [],
});

/**
 * The rows of the store after the add of `loadedState` and the update to
 * `currentState`.
 */
async function rowsAfterUpdate(
	loadedState: OrderState,
	currentState: OrderState,
) {
	const { persistence, flush } = orderPersistence();
	const store = new ModelOrderStore();
	await flush(
		store,
		orderWrite(persistence, "add", {
			current: Order.place(orderId, loadedState),
		}),
	);
	await flush(
		store,
		orderWrite(persistence, "update", {
			loaded: loadedOrder(loadedState),
			current: loadedOrder(currentState),
		}),
	);
	return store.rows;
}

const statePairExamples: [OrderState, OrderState][] = [
	// A note goes into the middle of the list: the note behind it moves.
	[withNotes([hello, goodbye]), withNotes([hello, thanks, goodbye])],
	// Two notes swap their positions.
	[withNotes([hello, goodbye]), withNotes([goodbye, hello])],
];

describe("relationalPersistence: the flush against a store with constraints", () => {
	it("leaves exactly the rows of the current state and breaks no constraint, for each pair of states", async () => {
		await fc.assert(
			fc.asyncProperty(
				stateArb,
				stateArb,
				async (loadedState, currentState) => {
					const { persistence, flush } = orderPersistence();
					const store = new ModelOrderStore();
					await flush(
						store,
						orderWrite(persistence, "add", {
							current: Order.place(orderId, loadedState),
						}),
					);

					await flush(
						store,
						orderWrite(persistence, "update", {
							loaded: loadedOrder(loadedState),
							current: loadedOrder(currentState),
						}),
					);

					expect(store.rows).toEqual(storedRowsOf(currentState, 2));
				},
			),
			{ examples: statePairExamples, numRuns: 1000 },
		);
	});

	it("moves a line to a shipment that the same write inserts", async () => {
		const loadedState = withLineInShipment(1, [shipment(1)]);
		const currentState = withLineInShipment(2, [shipment(1), shipment(2)]);

		const rows = await rowsAfterUpdate(loadedState, currentState);

		expect(rows).toEqual(storedRowsOf(currentState, 2));
	});

	it("moves a line away from a shipment that the same write removes", async () => {
		const loadedState = withLineInShipment(1, [shipment(1), shipment(3)]);
		const currentState = withLineInShipment(3, [shipment(3)]);

		const rows = await rowsAfterUpdate(loadedState, currentState);

		expect(rows).toEqual(storedRowsOf(currentState, 2));
	});

	it("leaves the rows of the state after an add, for each state", async () => {
		await fc.assert(
			fc.asyncProperty(stateArb, async (state) => {
				const { persistence, flush } = orderPersistence();
				const store = new ModelOrderStore();

				await flush(
					store,
					orderWrite(persistence, "add", {
						current: Order.place(orderId, state),
					}),
				);

				expect(store.rows).toEqual(storedRowsOf(state, 1));
			}),
		);
	});

	it("leaves no row after a remove, for each state at the baseline and each current state", async () => {
		await fc.assert(
			fc.asyncProperty(
				stateArb,
				stateArb,
				async (loadedState, currentState) => {
					const { persistence, flush } = orderPersistence();
					const store = new ModelOrderStore();
					await flush(
						store,
						orderWrite(persistence, "add", {
							current: Order.place(orderId, loadedState),
						}),
					);

					await flush(
						store,
						orderWrite(persistence, "remove", {
							loaded: loadedOrder(loadedState),
							current: loadedOrder(currentState),
						}),
					);

					expect(store.rows).toEqual(noStoredRows);
				},
			),
			{ numRuns: 500 },
		);
	});
});

describe("relationalPersistence: the flush of a state with a missing referenced child row", () => {
	it("rejects exactly the update to a state with a line in a shipment that the state does not hold, and then changes no row", async () => {
		await fc.assert(
			fc.asyncProperty(
				stateArb,
				stateWithAnyShipmentOfALineArb,
				async (loadedState, currentState) => {
					const { persistence, flush } = orderPersistence();
					const store = new ModelOrderStore();
					await flush(
						store,
						orderWrite(persistence, "add", {
							current: Order.place(orderId, loadedState),
						}),
					);

					const rejection = await flush(
						store,
						orderWrite(persistence, "update", {
							loaded: loadedOrder(loadedState),
							current: loadedOrder(currentState),
						}),
					).then(
						() => undefined,
						(error: unknown) => error,
					);

					const missing = linesWithoutTheirShipment(currentState);
					if (missing.length === 0) {
						expect(rejection).toBeUndefined();
						expect(store.rows).toEqual(storedRowsOf(currentState, 2));
					} else {
						expect(rejection).toMatchObject({
							code: "MISSING_REFERENCED_CHILD_ROW",
							details: {
								table: "order_lines",
								referencedTable: "order_shipments",
								count: missing.length,
							},
						});
						expect(store.rows).toEqual(storedRowsOf(loadedState, 1));
					}
				},
			),
			{ numRuns: 1000 },
		);
	});

	it("rejects exactly the add of a state with a line in a shipment that the state does not hold, and then stores no row", async () => {
		await fc.assert(
			fc.asyncProperty(stateWithAnyShipmentOfALineArb, async (state) => {
				const { persistence, flush } = orderPersistence();
				const store = new ModelOrderStore();

				const rejection = await flush(
					store,
					orderWrite(persistence, "add", {
						current: Order.place(orderId, state),
					}),
				).then(
					() => undefined,
					(error: unknown) => error,
				);

				const missing = linesWithoutTheirShipment(state);
				if (missing.length === 0) {
					expect(rejection).toBeUndefined();
					expect(store.rows).toEqual(storedRowsOf(state, 1));
				} else {
					expect(rejection).toMatchObject({
						code: "MISSING_REFERENCED_CHILD_ROW",
						details: {
							table: "order_lines",
							referencedTable: "order_shipments",
							count: missing.length,
						},
					});
					expect(store.rows).toEqual(noStoredRows);
				}
			}),
			{ numRuns: 500 },
		);
	});
});

describe("relationalPersistence: what the store with constraints rejects", () => {
	it("rejects the statement order of a definition that does not name the foreign key between two child tables", async () => {
		const { persistence, flush } = orderPersistence({ namesForeignKey: false });
		const store = new ModelOrderStore();
		const order = Order.place(orderId, {
			customer: "Ada",
			shipments: [],
			lines: [
				{
					lineId: 1,
					shipmentId: null,
					quantity: 1,
					discounts: [{ code: "SPRING", percent: 5 }],
				},
			],
			notes: [],
		});

		const flushed = flush(
			store,
			orderWrite(persistence, "add", { current: order }),
		);

		await expect(flushed).rejects.toMatchObject({
			constraint: "order_line_discounts_line_fkey",
		});
	});

	it("rejects a new row that takes the unique value of a removed row of a referenced table", async () => {
		const loadedState = withLineInShipment(1, [shipment(1)]);
		const currentState = withLineInShipment(2, [
			{ ...shipment(2), trackingCode: shipment(1).trackingCode },
		]);

		const rows = rowsAfterUpdate(loadedState, currentState);

		await expect(rows).rejects.toMatchObject({
			constraint: "order_shipments_tracking_code_key",
		});
	});

	it("rejects the swap of a unique value between two rows of a table with an update statement", async () => {
		const { persistence, flush } = orderPersistence({ updatesNotes: true });
		const store = new ModelOrderStore();
		const loadedState = withNotes([hello, goodbye]);
		await flush(
			store,
			orderWrite(persistence, "add", {
				current: Order.place(orderId, loadedState),
			}),
		);

		const flushed = flush(
			store,
			orderWrite(persistence, "update", {
				loaded: loadedOrder(loadedState),
				current: loadedOrder(withNotes([goodbye, hello])),
			}),
		);

		await expect(flushed).rejects.toMatchObject({
			constraint: "order_notes_position_key",
		});
	});
});
