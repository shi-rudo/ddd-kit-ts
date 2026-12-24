import {
	type DomainEvent,
	defineRepository,
	type Id,
	InfrastructureError,
	type OutboxWriter,
	type RepositoryTracking,
	relationalPersistence,
	StateStoredAggregate,
	type TransactionScope,
	UnitOfWork,
	type Version,
	versionAtLoad,
	type WriteExpectation,
} from "@shirudo/ddd-kit";
import {
	type ContractRepository,
	createRepositoryContractTests,
	type RepositoryContractEnvironment,
} from "@shirudo/ddd-kit/testing";
import { describe, expect, it } from "vite-plus/test";
import { PgOutbox } from "../src/pg-outbox";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { openIsolatedSchema } from "./isolated-schema";

type OrderId = Id<"ContractOrderId">;

interface LineDiscount {
	readonly code: string;
	readonly percent: number;
}

interface OrderLine {
	readonly lineId: string;
	readonly sku: string;
	readonly quantity: number;
	readonly discounts: readonly LineDiscount[];
}

/** The place of a note in `notes` is its position. The lines have no order. */
interface OrderState {
	/** The business key. It is unique across all orders. */
	readonly orderNumber: string;
	readonly name: string;
	readonly remark: string | null;
	readonly lines: readonly OrderLine[];
	readonly notes: readonly string[];
}

type OrderEvent =
	| DomainEvent<"OrderRenamed", { name: string }>
	| DomainEvent<"RemarkChanged", { remark: string | null }>
	| DomainEvent<"LineAdded", { lineId: string }>
	| DomainEvent<"LineQuantityChanged", { lineId: string; quantity: number }>
	| DomainEvent<"LineRemoved", { lineId: string }>
	| DomainEvent<"NoteInserted", { index: number; text: string }>
	| DomainEvent<"NoteMoved", { from: number; to: number }>;

class ContractOrder extends StateStoredAggregate<
	OrderState,
	OrderId,
	OrderEvent
> {
	protected readonly aggregateType = "ContractOrder";

	static create(id: OrderId, orderNumber: string): ContractOrder {
		return new ContractOrder(id, {
			orderNumber,
			name: "initial",
			remark: null,
			lines: [],
			notes: [],
		});
	}

	static reconstitute(
		id: OrderId,
		state: OrderState,
		version: Version,
	): ContractOrder {
		const order = new ContractOrder(id, state);
		order.markReconstituted(version);
		return order;
	}

	get contents(): OrderState {
		return this.state;
	}

	rename(name: string): void {
		this.setState(
			{ ...this.state, name },
			this.createEvent("OrderRenamed", { name }),
		);
	}

	changeRemark(remark: string | null): void {
		this.setState(
			{ ...this.state, remark },
			this.createEvent("RemarkChanged", { remark }),
		);
	}

	addLine(line: OrderLine): void {
		this.setState(
			{ ...this.state, lines: [...this.state.lines, line] },
			this.createEvent("LineAdded", { lineId: line.lineId }),
		);
	}

	changeLineQuantity(lineId: string, quantity: number): void {
		const lines = this.state.lines.map((line) =>
			line.lineId === lineId ? { ...line, quantity } : line,
		);
		this.setState(
			{ ...this.state, lines },
			this.createEvent("LineQuantityChanged", { lineId, quantity }),
		);
	}

	removeLine(lineId: string): void {
		const lines = this.state.lines.filter((line) => line.lineId !== lineId);
		this.setState(
			{ ...this.state, lines },
			this.createEvent("LineRemoved", { lineId }),
		);
	}

	insertNote(index: number, text: string): void {
		const notes = [...this.state.notes];
		notes.splice(index, 0, text);
		this.setState(
			{ ...this.state, notes },
			this.createEvent("NoteInserted", { index, text }),
		);
	}

	moveNote(from: number, to: number): void {
		const notes = [...this.state.notes];
		notes.splice(to, 0, ...notes.splice(from, 1));
		this.setState(
			{ ...this.state, notes },
			this.createEvent("NoteMoved", { from, to }),
		);
	}

	/** Version-only change: deep-equal state, bumped version, no event. */
	touch(): void {
		this.setState({ ...this.state });
	}
}

/**
 * The foreign keys of "order_lines" and "order_line_discounts" have no
 * cascade. The foreign key of "order_notes" has `ON DELETE CASCADE`.
 */
const orderTables = `
	CREATE TABLE orders (
		order_id text PRIMARY KEY,
		order_number text NOT NULL UNIQUE,
		name text NOT NULL,
		remark text,
		version integer NOT NULL
	);
	CREATE TABLE order_lines (
		line_id text PRIMARY KEY,
		order_id text NOT NULL REFERENCES orders (order_id),
		sku text NOT NULL,
		quantity integer NOT NULL
	);
	CREATE TABLE order_line_discounts (
		line_id text NOT NULL REFERENCES order_lines (line_id),
		code text NOT NULL,
		percent integer NOT NULL,
		PRIMARY KEY (line_id, code)
	);
	CREATE TABLE order_notes (
		order_id text NOT NULL REFERENCES orders (order_id) ON DELETE CASCADE,
		position integer NOT NULL,
		text text NOT NULL,
		PRIMARY KEY (order_id, position)
	);
`;

/** SQLSTATE `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

const isDuplicateOrderId = (error: unknown): boolean => {
	const { code, constraint } = error as {
		readonly code?: unknown;
		readonly constraint?: unknown;
	};
	return code === UNIQUE_VIOLATION && constraint === "orders_pkey";
};

class PgOrderReadAdapter {
	constructor(
		private readonly executor: PgQueryExecutor,
		private readonly tracking: RepositoryTracking<ContractOrder>,
	) {}

	async findById(id: OrderId): Promise<ContractOrder | undefined> {
		const { identityMap } = this.tracking;
		const tracked = identityMap.get(ContractOrder, id);
		if (tracked) return tracked;
		if (identityMap.isDeleted(ContractOrder, id)) return undefined;

		// The root row comes first. A writer that commits between two of these
		// statements then gives newer child rows with the older version, and the
		// version predicate of the next update rejects them.
		const {
			rows: [root],
		} = await this.executor.query<{
			orderNumber: string;
			name: string;
			remark: string | null;
			version: number;
		}>(
			`SELECT order_number AS "orderNumber", name, remark, version
			FROM orders WHERE order_id = $1`,
			[id],
		);
		if (!root) return undefined;
		const { rows: lines } = await this.executor.query<{
			lineId: string;
			sku: string;
			quantity: number;
		}>(
			`SELECT line_id AS "lineId", sku, quantity
			FROM order_lines WHERE order_id = $1 ORDER BY line_id`,
			[id],
		);
		const { rows: discounts } = await this.executor.query<{
			lineId: string;
			code: string;
			percent: number;
		}>(
			`SELECT line_id AS "lineId", code, percent
			FROM order_line_discounts JOIN order_lines USING (line_id)
			WHERE order_id = $1 ORDER BY code`,
			[id],
		);
		const { rows: notes } = await this.executor.query<{ text: string }>(
			`SELECT text FROM order_notes WHERE order_id = $1 ORDER BY position`,
			[id],
		);

		const order = ContractOrder.reconstitute(
			id,
			{
				orderNumber: root.orderNumber,
				name: root.name,
				remark: root.remark,
				lines: lines.map((line) => ({
					...line,
					discounts: discounts
						.filter((discount) => discount.lineId === line.lineId)
						.map(({ code, percent }) => ({ code, percent })),
				})),
				notes: notes.map(({ text }) => text),
			},
			root.version as Version,
		);
		return this.tracking.trackLoaded(order);
	}
}

interface ForStoringOrders extends ContractRepository<ContractOrder> {
	update(order: ContractOrder, expectation: WriteExpectation): void;
	remove(order: ContractOrder, expectation: WriteExpectation): void;
}

class ContractPersistenceError extends InfrastructureError<"CONTRACT_PERSISTENCE"> {
	constructor(cause: unknown) {
		super({
			code: "CONTRACT_PERSISTENCE",
			message: "The contract repository failed",
			cause,
		});
	}
}

function orderRepository({
	linesRemovedBy = "definition",
	beforeLineUpdate,
	beforeRemove,
}: {
	readonly linesRemovedBy?: "definition" | "schema";
	/** Runs in an update, after the root update and before the line update. */
	readonly beforeLineUpdate?: () => Promise<void>;
	/** Runs before the first statement of a remove that removes child rows. */
	readonly beforeRemove?: (executor: PgQueryExecutor) => Promise<void>;
} = {}) {
	return defineRepository<ForStoringOrders>()({
		aggregate: ContractOrder,
		...relationalPersistence<ContractOrder, PgQueryExecutor>()({
			rows: (order) => {
				const { orderNumber, name, remark, lines, notes } = order.contents;
				return {
					root: { orderNumber, name, remark },
					children: {
						order_lines: lines.map(({ lineId, sku, quantity }) => ({
							orderId: order.id,
							lineId,
							sku,
							quantity,
						})),
						order_line_discounts: lines.flatMap(({ lineId, discounts }) =>
							discounts.map((discount) => ({ lineId, ...discount })),
						),
						order_notes: notes.map((text, index) => ({
							orderId: order.id,
							position: index + 1,
							text,
						})),
					},
				};
			},
			root: {
				insert: async (executor, write) => {
					await executor.query(
						`INSERT INTO orders
							(order_id, order_number, name, remark, version)
						VALUES ($1, $2, $3, $4, $5)`,
						[
							write.aggregateIdentity.aggregateId,
							write.changes.value.root.orderNumber,
							write.changes.value.root.name,
							write.changes.value.root.remark,
							write.version,
						],
					);
				},
				isDuplicateIdentity: isDuplicateOrderId,
				update: async (executor, write) => {
					const { rows } = await executor.query(
						`UPDATE orders SET name = $1, remark = $2, version = $3
						WHERE order_id = $4 AND version = $5 RETURNING order_id`,
						[
							write.changes.value.root.name,
							write.changes.value.root.remark,
							write.version,
							write.aggregateIdentity.aggregateId,
							write.expectedVersion,
						],
					);
					return rows.length;
				},
				remove: async (executor, write) => {
					const { rows } = await executor.query(
						`DELETE FROM orders
						WHERE order_id = $1 AND version = $2 RETURNING order_id`,
						[write.aggregateIdentity.aggregateId, write.expectedVersion],
					);
					return rows.length;
				},
				lock: async (executor, write) => {
					await beforeRemove?.(executor);
					const { rows } = await executor.query(
						`SELECT order_id FROM orders
						WHERE order_id = $1 AND version = $2 FOR UPDATE`,
						[write.aggregateIdentity.aggregateId, write.expectedVersion],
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
				order_lines: {
					key: (row) => row.lineId,
					removalCascade: linesRemovedBy,
					insert: async (executor, rows) => {
						await executor.query(
							`INSERT INTO order_lines (line_id, order_id, sku, quantity)
							SELECT * FROM
								unnest($1::text[], $2::text[], $3::text[], $4::integer[])`,
							[
								rows.map((row) => row.lineId),
								rows.map((row) => row.orderId),
								rows.map((row) => row.sku),
								rows.map((row) => row.quantity),
							],
						);
					},
					update: async (executor, rows) => {
						await beforeLineUpdate?.();
						const matched = await executor.query(
							`UPDATE order_lines AS stored
							SET sku = changed.sku, quantity = changed.quantity
							FROM unnest($1::text[], $2::text[], $3::integer[])
								AS changed (line_id, sku, quantity)
							WHERE stored.line_id = changed.line_id
							RETURNING stored.line_id`,
							[
								rows.map((row) => row.lineId),
								rows.map((row) => row.sku),
								rows.map((row) => row.quantity),
							],
						);
						return matched.rows.length;
					},
					remove: async (executor, rows) => {
						const matched = await executor.query(
							`DELETE FROM order_lines WHERE line_id = ANY($1::text[])
							RETURNING line_id`,
							[rows.map((row) => row.lineId)],
						);
						return matched.rows.length;
					},
				},
				order_line_discounts: {
					references: { order_lines: (row) => row.lineId },
					key: (row) => [row.lineId, row.code],
					insert: async (executor, rows) => {
						await executor.query(
							`INSERT INTO order_line_discounts (line_id, code, percent)
							SELECT * FROM unnest($1::text[], $2::text[], $3::integer[])`,
							[
								rows.map((row) => row.lineId),
								rows.map((row) => row.code),
								rows.map((row) => row.percent),
							],
						);
					},
					remove: async (executor, rows) => {
						const matched = await executor.query(
							`DELETE FROM order_line_discounts WHERE (line_id, code) IN
								(SELECT * FROM unnest($1::text[], $2::text[]))
							RETURNING line_id`,
							[rows.map((row) => row.lineId), rows.map((row) => row.code)],
						);
						return matched.rows.length;
					},
				},
				order_notes: {
					key: (row) => row.position,
					removalCascade: "schema",
					insert: async (executor, rows) => {
						await executor.query(
							`INSERT INTO order_notes (order_id, position, text)
							SELECT * FROM unnest($1::text[], $2::integer[], $3::text[])`,
							[
								rows.map((row) => row.orderId),
								rows.map((row) => row.position),
								rows.map((row) => row.text),
							],
						);
					},
					remove: async (executor, rows) => {
						const matched = await executor.query(
							`DELETE FROM order_notes WHERE (order_id, position) IN
								(SELECT * FROM unnest($1::text[], $2::integer[]))
							RETURNING position`,
							[rows.map((row) => row.orderId), rows.map((row) => row.position)],
						);
						return matched.rows.length;
					},
				},
			},
		}),
		physicalRemoval: true,
		create: (executor: PgQueryExecutor, tracking) =>
			new PgOrderReadAdapter(executor, tracking),
		mapError: (error) =>
			error instanceof InfrastructureError
				? error
				: new ContractPersistenceError(error),
	});
}

type Environment = RepositoryContractEnvironment<ContractOrder, OrderEvent>;

interface OrderStore
	extends Pick<Environment, "committedOutboxEvents" | "failNextOutboxWrite"> {
	/** Runs the work in a Unit of Work and a transaction of its own. */
	run<TResult>(
		work: (orders: ForStoringOrders) => Promise<TResult>,
	): Promise<TResult>;
	/** The committed rows of each table, in the order of their keys. */
	storedRows(): Promise<{
		readonly orders: readonly unknown[];
		readonly order_lines: readonly unknown[];
		readonly order_line_discounts: readonly unknown[];
		readonly order_notes: readonly unknown[];
	}>;
	/** Resolves when the session with this process id waits for a lock. */
	untilSessionWaitsForLock(processId: number): Promise<void>;
	teardown(): Promise<void>;
}

async function openOrderStore(orders = orderRepository()): Promise<OrderStore> {
	const database = await openIsolatedSchema();
	await database.applySql("outbox.sql");
	await database.pool.query(orderTables);
	const pgOutbox = new PgOutbox<OrderEvent>({ pool: database.pool });
	const scope: TransactionScope<PgQueryExecutor> = new PgTransactionScope(
		database.pool,
	);
	let nextOutboxFailure: Error | undefined;
	const outbox: OutboxWriter<OrderEvent, PgQueryExecutor> = {
		add: async (candidates, executor) => {
			if (nextOutboxFailure !== undefined) {
				const failure = nextOutboxFailure;
				nextOutboxFailure = undefined;
				throw failure;
			}
			await pgOutbox.add(candidates, executor);
		},
		endEventSources: (sources, executor) =>
			pgOutbox.endEventSources(sources, executor),
	};
	const committedRows = async (select: string): Promise<unknown[]> =>
		(await database.pool.query(select)).rows;

	return {
		run: (work) =>
			new UnitOfWork({ scope, outbox, repositories: { orders } }).run(
				({ repositories }) => work(repositories.orders),
			),
		failNextOutboxWrite: (error) => {
			nextOutboxFailure = error;
		},
		committedOutboxEvents: () => pgOutbox.getPending(1_000),
		storedRows: async () => ({
			orders: await committedRows(
				`SELECT order_id AS "orderId", name, remark, version
				FROM orders ORDER BY order_id`,
			),
			order_lines: await committedRows(
				`SELECT order_id AS "orderId", line_id AS "lineId", sku, quantity
				FROM order_lines ORDER BY line_id`,
			),
			order_line_discounts: await committedRows(
				`SELECT line_id AS "lineId", code, percent
				FROM order_line_discounts ORDER BY line_id, code`,
			),
			order_notes: await committedRows(
				`SELECT order_id AS "orderId", position, text
				FROM order_notes ORDER BY order_id, position`,
			),
		}),
		untilSessionWaitsForLock: async (processId) => {
			for (;;) {
				const { rows } = await database.pool.query(
					"SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1",
					[processId],
				);
				if (rows[0]?.wait_event_type === "Lock") return;
			}
		},
		teardown: database.teardown,
	};
}

const byText = (first: string, second: string): number =>
	first < second ? -1 : first > second ? 1 : 0;

let createdOrders = 0;
let orderNumbers = 0;
let mutations = 0;

const nextOrderNumber = (): string => {
	orderNumbers += 1;
	return `number-${orderNumbers}`;
};

const tests = createRepositoryContractTests<ContractOrder, OrderEvent>({
	createEnvironment: async () => {
		const store = await openOrderStore();
		return {
			run: (work) => store.run((repository) => work({ repository })),
			failNextOutboxWrite: store.failNextOutboxWrite,
			committedOutboxEvents: store.committedOutboxEvents,
			teardown: store.teardown,
		};
	},
	createAggregate: () => {
		createdOrders += 1;
		return ContractOrder.create(
			`order-${createdOrders}` as OrderId,
			nextOrderNumber(),
		);
	},
	createAggregateWithId: (id) => ContractOrder.create(id, nextOrderNumber()),
	createAggregateWithBusinessKeyOf: (order) => {
		createdOrders += 1;
		return ContractOrder.create(
			`order-${createdOrders}` as OrderId,
			order.contents.orderNumber,
		);
	},
	mutate: (order) => {
		mutations += 1;
		order.rename(`renamed-${mutations}`);
	},
	mutateVersionOnly: (order) => order.touch(),
	mutateChildCollection: (order) => {
		mutations += 1;
		order.addLine({
			lineId: `line-${mutations}`,
			sku: "tea",
			quantity: 1,
			discounts: [{ code: "WELCOME", percent: 10 }],
		});
	},
	// The read adapter gives the lines in the order of their ids and the
	// discounts in the order of their codes.
	snapshotState: (order) => ({
		...order.contents,
		lines: order.contents.lines
			.map((line) => ({
				...line,
				discounts: [...line.discounts].sort((first, second) =>
					byText(first.code, second.code),
				),
			}))
			.sort((first, second) => byText(first.lineId, second.lineId)),
	}),
	removesAreSupported: true,
	removesAreVersionChecked: true,
});

const orderId = "order-1" as OrderId;
const otherOrderId = "order-2" as OrderId;

async function storeOrder(
	store: OrderStore,
	id: OrderId,
	arrange: (order: ContractOrder) => void,
): Promise<void> {
	const order = ContractOrder.create(id, nextOrderNumber());
	arrange(order);
	await store.run(async (orders) => orders.add(order));
}

async function loadOrder(
	orders: ForStoringOrders,
	id: OrderId,
): Promise<ContractOrder> {
	const order = await orders.findById(id);
	if (!order) throw new Error(`The store holds no order "${id}"`);
	return order;
}

async function changeOrder(
	store: OrderStore,
	id: OrderId,
	change: (order: ContractOrder) => void,
): Promise<void> {
	await store.run(async (orders) => {
		const order = await loadOrder(orders, id);
		change(order);
		orders.update(order, { expectedVersion: versionAtLoad });
	});
}

function gate(): { readonly opened: Promise<void>; open(): void } {
	let open = (): void => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

describe("relationalPersistence behind a PostgreSQL repository", () => {
	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});

	it("rejects an add with a taken id as a duplicate aggregate", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, () => {});

		const rejection = await store
			.run(async (orders) =>
				orders.add(ContractOrder.create(orderId, nextOrderNumber())),
			)
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "DUPLICATE_AGGREGATE",
			identity: { aggregateType: "ContractOrder", aggregateId: orderId },
			cause: { code: "23505", constraint: "orders_pkey" },
		});
		await store.teardown();
	});

	it("passes the driver error of an add with a taken order number to mapError", async () => {
		const store = await openOrderStore();
		await store.run(async (orders) =>
			orders.add(ContractOrder.create(orderId, "taken")),
		);

		const rejection = await store
			.run(async (orders) =>
				orders.add(ContractOrder.create(otherOrderId, "taken")),
			)
			.catch((error: unknown) => error);

		expect(rejection).toMatchObject({
			code: "CONTRACT_PERSISTENCE",
			cause: { code: "23505", constraint: "orders_order_number_key" },
		});
		await store.teardown();
	});

	it("stores a root column that changes to NULL", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) => order.changeRemark("fragile"));

		await changeOrder(store, orderId, (order) => order.changeRemark(null));

		const { orders } = await store.storedRows();
		expect(orders).toEqual([
			{ orderId, name: "initial", remark: null, version: 2 },
		]);
		await store.teardown();
	});

	it("stores a note that goes into the middle of the ordered list", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) => {
			order.insertNote(0, "first");
			order.insertNote(1, "third");
		});

		await changeOrder(store, orderId, (order) => order.insertNote(1, "second"));

		const { order_notes } = await store.storedRows();
		expect(order_notes).toEqual([
			{ orderId, position: 1, text: "first" },
			{ orderId, position: 2, text: "second" },
			{ orderId, position: 3, text: "third" },
		]);
		await store.teardown();
	});

	it("swaps the positions of two notes without a unique violation", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) => {
			order.insertNote(0, "first");
			order.insertNote(1, "second");
			order.insertNote(2, "third");
		});

		await changeOrder(store, orderId, (order) => order.moveNote(0, 1));

		const { order_notes } = await store.storedRows();
		expect(order_notes).toEqual([
			{ orderId, position: 1, text: "second" },
			{ orderId, position: 2, text: "first" },
			{ orderId, position: 3, text: "third" },
		]);
		await store.teardown();
	});

	it("updates a line in place while a discount references it", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) =>
			order.addLine({
				lineId: "line-1",
				sku: "tea",
				quantity: 1,
				discounts: [{ code: "WELCOME", percent: 10 }],
			}),
		);

		await changeOrder(store, orderId, (order) =>
			order.changeLineQuantity("line-1", 4),
		);

		const { order_lines, order_line_discounts } = await store.storedRows();
		expect(order_lines).toEqual([
			{ orderId, lineId: "line-1", sku: "tea", quantity: 4 },
		]);
		expect(order_line_discounts).toEqual([
			{ lineId: "line-1", code: "WELCOME", percent: 10 },
		]);
		await store.teardown();
	});

	it("removes a line together with the discounts that reference it in one update", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) => {
			order.addLine({
				lineId: "line-1",
				sku: "tea",
				quantity: 1,
				discounts: [
					{ code: "BULK", percent: 5 },
					{ code: "WELCOME", percent: 10 },
				],
			});
			order.addLine({
				lineId: "line-2",
				sku: "rice",
				quantity: 2,
				discounts: [{ code: "WELCOME", percent: 10 }],
			});
		});

		await changeOrder(store, orderId, (order) => order.removeLine("line-1"));

		const { order_lines, order_line_discounts } = await store.storedRows();
		expect(order_lines).toEqual([
			{ orderId, lineId: "line-2", sku: "rice", quantity: 2 },
		]);
		expect(order_line_discounts).toEqual([
			{ lineId: "line-2", code: "WELCOME", percent: 10 },
		]);
		await store.teardown();
	});

	it("keeps the child rows of the first writer when a stale update fails", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) => {
			order.addLine({
				lineId: "line-1",
				sku: "tea",
				quantity: 1,
				discounts: [{ code: "WELCOME", percent: 10 }],
			});
			order.insertNote(0, "first");
		});
		const staleWriterLoaded = gate();
		const firstWriterCommitted = gate();
		const staleWriter = store.run(async (orders) => {
			const order = await loadOrder(orders, orderId);
			staleWriterLoaded.open();
			await firstWriterCommitted.opened;
			order.removeLine("line-1");
			order.insertNote(0, "stale");
			orders.update(order, { expectedVersion: versionAtLoad });
		});
		await Promise.race([staleWriterLoaded.opened, staleWriter]);
		await changeOrder(store, orderId, (order) => {
			order.addLine({
				lineId: "line-2",
				sku: "rice",
				quantity: 2,
				discounts: [{ code: "BULK", percent: 5 }],
			});
			order.insertNote(1, "second");
		});

		firstWriterCommitted.open();

		await expect(staleWriter).rejects.toMatchObject({
			code: "CONCURRENCY_CONFLICT",
		});
		const { order_lines, order_line_discounts, order_notes } =
			await store.storedRows();
		expect(order_lines).toEqual([
			{ orderId, lineId: "line-1", sku: "tea", quantity: 1 },
			{ orderId, lineId: "line-2", sku: "rice", quantity: 2 },
		]);
		expect(order_line_discounts).toEqual([
			{ lineId: "line-1", code: "WELCOME", percent: 10 },
			{ lineId: "line-2", code: "BULK", percent: 5 },
		]);
		expect(order_notes).toEqual([
			{ orderId, position: 1, text: "first" },
			{ orderId, position: 2, text: "second" },
		]);
		await store.teardown();
	});

	it("removes the rows of the aggregate from each table and keeps the rows of another aggregate", async () => {
		const store = await openOrderStore();
		await storeOrder(store, orderId, (order) => {
			order.addLine({
				lineId: "line-1",
				sku: "tea",
				quantity: 1,
				discounts: [{ code: "WELCOME", percent: 10 }],
			});
			order.insertNote(0, "first");
		});
		await storeOrder(store, otherOrderId, (order) => {
			order.addLine({
				lineId: "line-2",
				sku: "rice",
				quantity: 2,
				discounts: [{ code: "BULK", percent: 5 }],
			});
			order.insertNote(0, "other");
		});

		await store.run(async (orders) => {
			const order = await loadOrder(orders, orderId);
			orders.remove(order, { expectedVersion: versionAtLoad });
		});

		expect(await store.storedRows()).toEqual({
			orders: [
				{ orderId: otherOrderId, name: "initial", remark: null, version: 2 },
			],
			order_lines: [
				{ orderId: otherOrderId, lineId: "line-2", sku: "rice", quantity: 2 },
			],
			order_line_discounts: [{ lineId: "line-2", code: "BULK", percent: 5 }],
			order_notes: [{ orderId: otherOrderId, position: 1, text: "other" }],
		});
		await store.teardown();
	});

	it("ends a concurrent update and remove of one order with one success and one concurrency conflict", async () => {
		const rootUpdated = gate();
		const removalWaits = gate();
		let reportRemovalSession = (_processId: number): void => {};
		const removalSession = new Promise<number>((resolve) => {
			reportRemovalSession = resolve;
		});
		const store = await openOrderStore(
			orderRepository({
				beforeLineUpdate: async () => {
					rootUpdated.open();
					await removalWaits.opened;
				},
				beforeRemove: async (executor) => {
					const { rows } = await executor.query<{ pid: number }>(
						"SELECT pg_backend_pid() AS pid",
					);
					if (rows[0] !== undefined) reportRemovalSession(rows[0].pid);
				},
			}),
		);
		await storeOrder(store, orderId, (order) =>
			order.addLine({
				lineId: "line-1",
				sku: "tea",
				quantity: 1,
				discounts: [{ code: "WELCOME", percent: 10 }],
			}),
		);
		const update = changeOrder(store, orderId, (order) =>
			order.changeLineQuantity("line-1", 4),
		);
		await Promise.race([rootUpdated.opened, update]);
		const removal = store.run(async (orders) => {
			const order = await loadOrder(orders, orderId);
			orders.remove(order, { expectedVersion: versionAtLoad });
		});
		const outcomes = Promise.allSettled([update, removal]);
		await store.untilSessionWaitsForLock(await removalSession);

		removalWaits.open();

		const [updateOutcome, removalOutcome] = await outcomes;
		expect(updateOutcome).toMatchObject({ status: "fulfilled" });
		expect(removalOutcome).toMatchObject({
			status: "rejected",
			reason: { code: "CONCURRENCY_CONFLICT" },
		});
		const { order_lines, order_line_discounts } = await store.storedRows();
		expect(order_lines).toEqual([
			{ orderId, lineId: "line-1", sku: "tea", quantity: 4 },
		]);
		expect(order_line_discounts).toEqual([
			{ lineId: "line-1", code: "WELCOME", percent: 10 },
		]);
		await store.teardown();
	});

	it("passes the foreign key violation to mapError when a table with removalCascade schema has a foreign key without a cascade", async () => {
		const store = await openOrderStore(
			orderRepository({ linesRemovedBy: "schema" }),
		);
		await storeOrder(store, orderId, (order) =>
			order.addLine({
				lineId: "line-1",
				sku: "tea",
				quantity: 1,
				discounts: [],
			}),
		);

		const removal = store.run(async (orders) => {
			const order = await loadOrder(orders, orderId);
			orders.remove(order, { expectedVersion: versionAtLoad });
		});

		await expect(removal).rejects.toMatchObject({
			code: "CONTRACT_PERSISTENCE",
			cause: { code: "23503", constraint: "order_lines_order_id_fkey" },
		});
		const { order_lines } = await store.storedRows();
		expect(order_lines).toEqual([
			{ orderId, lineId: "line-1", sku: "tea", quantity: 1 },
		]);
		await store.teardown();
	});
});
