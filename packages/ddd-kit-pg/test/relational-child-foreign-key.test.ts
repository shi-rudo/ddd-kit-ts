import {
	type DomainEvent,
	defineRepository,
	type Id,
	InfrastructureError,
	type OutboxWriter,
	type Repository,
	type RepositoryTracking,
	relationalPersistence,
	StateStoredAggregate,
	type TransactionScope,
	UnitOfWork,
	type Version,
	versionAtLoad,
} from "@shirudo/ddd-kit";
import { describe, expect, it } from "vite-plus/test";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { openIsolatedSchema } from "./isolated-schema";

type OrderId = Id<"ShippedOrderId">;
type OrderEvent = DomainEvent<"OrderPlaced", { readonly orderId: string }>;

interface Shipment {
	readonly shipmentId: string;
	readonly trackingCode: string;
}

interface OrderLine {
	readonly lineId: string;
	/** `null` for a line that has no shipment. */
	readonly shipmentId: string | null;
}

interface OrderState {
	readonly shipments: readonly Shipment[];
	readonly lines: readonly OrderLine[];
}

class ShippedOrder extends StateStoredAggregate<
	OrderState,
	OrderId,
	OrderEvent
> {
	protected readonly aggregateType = "ShippedOrder";

	static place(id: OrderId, state: OrderState): ShippedOrder {
		return new ShippedOrder(id, state);
	}

	static reconstitute(
		id: OrderId,
		state: OrderState,
		version: Version,
	): ShippedOrder {
		const order = new ShippedOrder(id, state);
		order.markReconstituted(version);
		return order;
	}

	get contents(): OrderState {
		return this.state;
	}

	addShipment(shipment: Shipment): void {
		this.setState({
			...this.state,
			shipments: [...this.state.shipments, shipment],
		});
	}

	removeShipment(shipmentId: string): void {
		this.setState({
			...this.state,
			shipments: this.state.shipments.filter(
				(shipment) => shipment.shipmentId !== shipmentId,
			),
		});
	}

	moveLine(lineId: string, shipmentId: string | null): void {
		this.setState({
			...this.state,
			lines: this.state.lines.map((line) =>
				line.lineId === lineId ? { ...line, shipmentId } : line,
			),
		});
	}
}

type TrackingCodeConstraint =
	| "UNIQUE (tracking_code)"
	| "UNIQUE (tracking_code) DEFERRABLE INITIALLY DEFERRED";

type ShipmentForeignKey =
	| "REFERENCES order_shipments (shipment_id)"
	| "REFERENCES order_shipments (shipment_id) ON DELETE CASCADE";

interface OrderTableOptions {
	readonly trackingCodeConstraint: TrackingCodeConstraint;
	readonly shipmentForeignKey: ShipmentForeignKey;
}

/** No foreign key is deferrable, so each statement must keep each of them. */
const orderTables = ({
	trackingCodeConstraint,
	shipmentForeignKey,
}: OrderTableOptions): string => `
	CREATE TABLE orders (
		order_id text PRIMARY KEY,
		version integer NOT NULL
	);
	CREATE TABLE order_shipments (
		shipment_id text PRIMARY KEY,
		order_id text NOT NULL REFERENCES orders (order_id),
		tracking_code text NOT NULL,
		CONSTRAINT order_shipments_tracking_code_key
			${trackingCodeConstraint}
	);
	CREATE TABLE order_lines (
		line_id text PRIMARY KEY,
		order_id text NOT NULL REFERENCES orders (order_id),
		shipment_id text ${shipmentForeignKey}
	);
`;

/** SQLSTATE `unique_violation`. */
const UNIQUE_VIOLATION = "23505";
/** SQLSTATE `foreign_key_violation`. */
const FOREIGN_KEY_VIOLATION = "23503";

const isDuplicateOrderId = (error: unknown): boolean => {
	const { code, constraint } = error as {
		readonly code?: unknown;
		readonly constraint?: unknown;
	};
	return code === UNIQUE_VIOLATION && constraint === "orders_pkey";
};

class PgShippedOrderReadAdapter {
	constructor(
		private readonly executor: PgQueryExecutor,
		private readonly tracking: RepositoryTracking<ShippedOrder>,
	) {}

	async findById(id: OrderId): Promise<ShippedOrder | undefined> {
		const { identityMap } = this.tracking;
		const tracked = identityMap.get(ShippedOrder, id);
		if (tracked) return tracked;

		const {
			rows: [root],
		} = await this.executor.query<{ version: number }>(
			`SELECT version FROM orders WHERE order_id = $1`,
			[id],
		);
		if (!root) return undefined;
		const { rows: shipments } = await this.executor.query<Shipment>(
			`SELECT shipment_id AS "shipmentId", tracking_code AS "trackingCode"
			FROM order_shipments WHERE order_id = $1 ORDER BY shipment_id`,
			[id],
		);
		const { rows: lines } = await this.executor.query<OrderLine>(
			`SELECT line_id AS "lineId", shipment_id AS "shipmentId"
			FROM order_lines WHERE order_id = $1 ORDER BY line_id`,
			[id],
		);

		const order = ShippedOrder.reconstitute(
			id,
			{ shipments, lines },
			root.version as Version,
		);
		return this.tracking.trackLoaded(order);
	}
}

interface ForStoringShippedOrders
	extends Pick<
		Repository<ShippedOrder, OrderId>,
		"findById" | "add" | "update"
	> {}

class ShippedOrderStoreError extends InfrastructureError<"SHIPPED_ORDER_STORE_FAILED"> {
	constructor(cause: unknown) {
		super({
			code: "SHIPPED_ORDER_STORE_FAILED",
			message: "The store of the shipped orders failed",
			cause,
		});
	}
}

interface OrderLineRow extends OrderLine {
	readonly orderId: OrderId;
}

/** The table "order_lines" references the table "order_shipments". */
const shippedOrdersWith = (
	referencedShipment: (row: OrderLineRow) => string | null | undefined,
) =>
	defineRepository<ForStoringShippedOrders>()({
		aggregate: ShippedOrder,
		...relationalPersistence<ShippedOrder, PgQueryExecutor>()({
			rows: (order) => ({
				root: { orderId: order.id },
				children: {
					order_shipments: order.contents.shipments.map((shipment) => ({
						orderId: order.id,
						...shipment,
					})),
					order_lines: order.contents.lines.map((line) => ({
						orderId: order.id,
						...line,
					})),
				},
			}),
			root: {
				insert: async (executor, write) => {
					await executor.query(
						`INSERT INTO orders (order_id, version) VALUES ($1, $2)`,
						[write.aggregateIdentity.aggregateId, write.version],
					);
				},
				isDuplicateIdentity: isDuplicateOrderId,
				update: async (executor, write) => {
					const { rows } = await executor.query(
						`UPDATE orders SET version = $1
					WHERE order_id = $2 AND version = $3 RETURNING order_id`,
						[
							write.version,
							write.aggregateIdentity.aggregateId,
							write.expectedVersion,
						],
					);
					return rows.length;
				},
				currentVersion: async (executor, orderId) => {
					const {
						rows: [stored],
					} = await executor.query<{ version: number }>(
						`SELECT version FROM orders WHERE order_id = $1`,
						[orderId],
					);
					return stored?.version;
				},
			},
			children: {
				order_shipments: {
					key: (row) => row.shipmentId,
					insert: async (executor, rows) => {
						await executor.query(
							`INSERT INTO order_shipments (shipment_id, order_id, tracking_code)
						SELECT * FROM unnest($1::text[], $2::text[], $3::text[])`,
							[
								rows.map((row) => row.shipmentId),
								rows.map((row) => row.orderId),
								rows.map((row) => row.trackingCode),
							],
						);
					},
					update: async (executor, rows) => {
						const matched = await executor.query(
							`UPDATE order_shipments AS stored
						SET tracking_code = changed.tracking_code
						FROM unnest($1::text[], $2::text[])
							AS changed (shipment_id, tracking_code)
						WHERE stored.shipment_id = changed.shipment_id
						RETURNING stored.shipment_id`,
							[
								rows.map((row) => row.shipmentId),
								rows.map((row) => row.trackingCode),
							],
						);
						return matched.rows.length;
					},
					remove: async (executor, rows) => {
						const matched = await executor.query(
							`DELETE FROM order_shipments
						WHERE shipment_id = ANY($1::text[]) RETURNING shipment_id`,
							[rows.map((row) => row.shipmentId)],
						);
						return matched.rows.length;
					},
				},
				order_lines: {
					references: { order_shipments: referencedShipment },
					key: (row) => row.lineId,
					insert: async (executor, rows) => {
						await executor.query(
							`INSERT INTO order_lines (line_id, order_id, shipment_id)
						SELECT * FROM unnest($1::text[], $2::text[], $3::text[])`,
							[
								rows.map((row) => row.lineId),
								rows.map((row) => row.orderId),
								rows.map((row) => row.shipmentId),
							],
						);
					},
					update: async (executor, rows) => {
						const matched = await executor.query(
							`UPDATE order_lines AS stored
						SET shipment_id = changed.shipment_id
						FROM unnest($1::text[], $2::text[])
							AS changed (line_id, shipment_id)
						WHERE stored.line_id = changed.line_id
						RETURNING stored.line_id`,
							[
								rows.map((row) => row.lineId),
								rows.map((row) => row.shipmentId),
							],
						);
						return matched.rows.length;
					},
					remove: async (executor, rows) => {
						const matched = await executor.query(
							`DELETE FROM order_lines
						WHERE line_id = ANY($1::text[]) RETURNING line_id`,
							[rows.map((row) => row.lineId)],
						);
						return matched.rows.length;
					},
				},
			},
		}),
		create: (executor: PgQueryExecutor, tracking) =>
			new PgShippedOrderReadAdapter(executor, tracking),
		mapError: (error) =>
			error instanceof InfrastructureError
				? error
				: new ShippedOrderStoreError(error),
	});

const shippedOrders = shippedOrdersWith((row) => row.shipmentId);
/** The reference gives the reference order only. */
const shippedOrdersWithoutReferencedKey = shippedOrdersWith(() => undefined);

// The aggregate records no event, so the Unit of Work writes no outbox record.
const outbox: OutboxWriter<OrderEvent, PgQueryExecutor> = {
	add: async () => {},
	endEventSources: async () => {},
};

interface ShippedOrderStore {
	/** Stores a new order with this state. */
	place(state: OrderState): Promise<void>;
	/** Loads the order, changes it, and updates it, in one Unit of Work. */
	change(change: (order: ShippedOrder) => void): Promise<void>;
	/** The state of the order that the repository loads. */
	loadedState(): Promise<OrderState>;
	/** The committed child rows, in the order of their keys. */
	storedRows(): Promise<{
		readonly order_shipments: readonly unknown[];
		readonly order_lines: readonly unknown[];
	}>;
	teardown(): Promise<void>;
}

const orderId = "order-1" as OrderId;

interface ShippedOrderStoreOptions {
	readonly trackingCodeConstraint?: TrackingCodeConstraint;
	readonly shipmentForeignKey?: ShipmentForeignKey;
	readonly repository?: typeof shippedOrders;
}

async function openShippedOrderStore({
	trackingCodeConstraint = "UNIQUE (tracking_code)",
	shipmentForeignKey = "REFERENCES order_shipments (shipment_id)",
	repository = shippedOrders,
}: ShippedOrderStoreOptions = {}): Promise<ShippedOrderStore> {
	const database = await openIsolatedSchema();
	await database.pool.query(
		orderTables({ trackingCodeConstraint, shipmentForeignKey }),
	);
	const scope: TransactionScope<PgQueryExecutor> = new PgTransactionScope(
		database.pool,
	);
	const run = (
		work: (orders: ForStoringShippedOrders) => Promise<void>,
	): Promise<void> =>
		new UnitOfWork({
			scope,
			outbox,
			repositories: { orders: repository },
		}).run(({ repositories }) => work(repositories.orders));
	const committedRows = async (select: string): Promise<unknown[]> =>
		(await database.pool.query(select)).rows;
	const loadedOrder = async (
		orders: ForStoringShippedOrders,
	): Promise<ShippedOrder> => {
		const order = await orders.findById(orderId);
		if (!order) throw new Error(`The store holds no order "${orderId}"`);
		return order;
	};

	return {
		place: (state) =>
			run(async (orders) => orders.add(ShippedOrder.place(orderId, state))),
		change: (change) =>
			run(async (orders) => {
				const order = await loadedOrder(orders);
				change(order);
				orders.update(order, { expectedVersion: versionAtLoad });
			}),
		loadedState: async () => {
			let state: OrderState | undefined;
			await run(async (orders) => {
				state = (await loadedOrder(orders)).contents;
			});
			return state as OrderState;
		},
		storedRows: async () => ({
			order_shipments: await committedRows(
				`SELECT shipment_id AS "shipmentId", tracking_code AS "trackingCode"
				FROM order_shipments ORDER BY shipment_id`,
			),
			order_lines: await committedRows(
				`SELECT line_id AS "lineId", shipment_id AS "shipmentId"
				FROM order_lines ORDER BY line_id`,
			),
		}),
		teardown: database.teardown,
	};
}

const firstShipment: Shipment = {
	shipmentId: "shipment-1",
	trackingCode: "track-1",
};
const secondShipment: Shipment = {
	shipmentId: "shipment-2",
	trackingCode: "track-2",
};

describe("relationalPersistence: a foreign key between two child tables on PostgreSQL", () => {
	it("moves a line to a shipment that the same update inserts", async () => {
		const store = await openShippedOrderStore();
		await store.place({
			shipments: [firstShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		});

		await store.change((order) => {
			order.addShipment(secondShipment);
			order.moveLine("line-1", "shipment-2");
		});

		expect(await store.storedRows()).toEqual({
			order_shipments: [firstShipment, secondShipment],
			order_lines: [{ lineId: "line-1", shipmentId: "shipment-2" }],
		});
		await store.teardown();
	});

	it("moves a line away from a shipment that the same update removes", async () => {
		const store = await openShippedOrderStore();
		await store.place({
			shipments: [firstShipment, secondShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		});

		await store.change((order) => {
			order.removeShipment("shipment-1");
			order.moveLine("line-1", "shipment-2");
		});

		expect(await store.storedRows()).toEqual({
			order_shipments: [secondShipment],
			order_lines: [{ lineId: "line-1", shipmentId: "shipment-2" }],
		});
		await store.teardown();
	});

	it("rejects an update that removes a shipment that a line references with MISSING_REFERENCED_CHILD_ROW, and changes no stored row", async () => {
		const store = await openShippedOrderStore();
		const stored = {
			shipments: [firstShipment, secondShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		};
		await store.place(stored);

		const change = store.change((order) => order.removeShipment("shipment-1"));

		await expect(change).rejects.toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: {
				intent: "update",
				table: "order_lines",
				key: '"line-1" (string)',
				referencedTable: "order_shipments",
				referencedKey: '"shipment-1" (string)',
				count: 1,
			},
		});
		expect(await store.storedRows()).toEqual({
			order_shipments: stored.shipments,
			order_lines: stored.lines,
		});
		await store.teardown();
	});

	it("rejects an update that removes a referenced shipment with MISSING_REFERENCED_CHILD_ROW when the foreign key has ON DELETE CASCADE, and changes no stored row", async () => {
		const store = await openShippedOrderStore({
			shipmentForeignKey:
				"REFERENCES order_shipments (shipment_id) ON DELETE CASCADE",
		});
		const stored = {
			shipments: [firstShipment, secondShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		};
		await store.place(stored);

		const change = store.change((order) => order.removeShipment("shipment-1"));

		await expect(change).rejects.toMatchObject({
			code: "MISSING_REFERENCED_CHILD_ROW",
			details: {
				intent: "update",
				table: "order_lines",
				key: '"line-1" (string)',
				referencedTable: "order_shipments",
				referencedKey: '"shipment-1" (string)',
				count: 1,
			},
		});
		expect(await store.storedRows()).toEqual({
			order_shipments: stored.shipments,
			order_lines: stored.lines,
		});
		await store.teardown();
	});

	it("passes the foreign key violation of a removed shipment to mapError when the function of references gives no key", async () => {
		const store = await openShippedOrderStore({
			repository: shippedOrdersWithoutReferencedKey,
		});
		const stored = {
			shipments: [firstShipment, secondShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		};
		await store.place(stored);

		const change = store.change((order) => order.removeShipment("shipment-1"));

		await expect(change).rejects.toMatchObject({
			code: "SHIPPED_ORDER_STORE_FAILED",
			cause: {
				code: FOREIGN_KEY_VIOLATION,
				constraint: "order_lines_shipment_id_fkey",
			},
		});
		expect(await store.storedRows()).toEqual({
			order_shipments: stored.shipments,
			order_lines: stored.lines,
		});
		await store.teardown();
	});

	it("loses the line of a removed shipment to ON DELETE CASCADE when the function of references gives no key", async () => {
		const store = await openShippedOrderStore({
			shipmentForeignKey:
				"REFERENCES order_shipments (shipment_id) ON DELETE CASCADE",
			repository: shippedOrdersWithoutReferencedKey,
		});
		await store.place({
			shipments: [firstShipment, secondShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		});

		await store.change((order) => order.removeShipment("shipment-1"));

		expect(await store.storedRows()).toEqual({
			order_shipments: [secondShipment],
			order_lines: [],
		});
		await store.teardown();
	});

	it("stores and loads a line that has no shipment", async () => {
		const store = await openShippedOrderStore();
		const stored = {
			shipments: [firstShipment],
			lines: [{ lineId: "line-1", shipmentId: null }],
		};

		await store.place(stored);

		expect(await store.loadedState()).toEqual(stored);
		await store.teardown();
	});

	it("removes a shipment when the same update takes the shipment from its line", async () => {
		const store = await openShippedOrderStore();
		await store.place({
			shipments: [firstShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		});

		await store.change((order) => {
			order.removeShipment("shipment-1");
			order.moveLine("line-1", null);
		});

		expect(await store.storedRows()).toEqual({
			order_shipments: [],
			order_lines: [{ lineId: "line-1", shipmentId: null }],
		});
		await store.teardown();
	});

	it("passes the unique violation to mapError when a new shipment takes the tracking code of a removed shipment", async () => {
		const store = await openShippedOrderStore();
		const stored = {
			shipments: [firstShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		};
		await store.place(stored);

		const change = store.change((order) => {
			order.removeShipment("shipment-1");
			order.addShipment({ shipmentId: "shipment-2", trackingCode: "track-1" });
			order.moveLine("line-1", "shipment-2");
		});

		await expect(change).rejects.toMatchObject({
			code: "SHIPPED_ORDER_STORE_FAILED",
			cause: {
				code: UNIQUE_VIOLATION,
				constraint: "order_shipments_tracking_code_key",
			},
		});
		expect(await store.storedRows()).toEqual({
			order_shipments: stored.shipments,
			order_lines: stored.lines,
		});
		await store.teardown();
	});

	it("gives a new shipment the tracking code of a removed shipment when the unique constraint is deferred", async () => {
		const store = await openShippedOrderStore({
			trackingCodeConstraint:
				"UNIQUE (tracking_code) DEFERRABLE INITIALLY DEFERRED",
		});
		await store.place({
			shipments: [firstShipment],
			lines: [{ lineId: "line-1", shipmentId: "shipment-1" }],
		});

		await store.change((order) => {
			order.removeShipment("shipment-1");
			order.addShipment({ shipmentId: "shipment-2", trackingCode: "track-1" });
			order.moveLine("line-1", "shipment-2");
		});

		expect(await store.storedRows()).toEqual({
			order_shipments: [{ shipmentId: "shipment-2", trackingCode: "track-1" }],
			order_lines: [{ lineId: "line-1", shipmentId: "shipment-2" }],
		});
		await store.teardown();
	});
});
