/**
 * The options of a kit function can be a class instance. Each function on them
 * then needs the instance as `this`. A lost `this` is often silent, because
 * the kit guards observers and classifiers against a throw.
 */
import { err } from "@shirudo/result";
import { describe, expect, it } from "vite-plus/test";
import {
	type AnyDomainEvent,
	CommandBus,
	childRowChanges,
	createDomainEvent,
	createDomainEventFactory,
	DeadlineProcessor,
	type DomainEvent,
	defineRepository,
	type EventBus,
	type Id,
	InfrastructureError,
	OutboxDispatcher,
	projectionFromHandlers,
	QueryBus,
	relationalPersistence,
	StateStoredAggregate,
	UnitOfWork,
	type Version,
	versionedFlush,
	withCommit,
	withIdempotentCommit,
} from "../../src";
import { versionedLock } from "../../src/application/unit-of-work/versioned-flush";
import { createMoneyFactory } from "../../src/domain/value-object/money/factory";
import {
	InMemoryDeadlineStore,
	InMemoryIdempotencyStore,
	InMemoryLeasedIdempotencyStore,
	InMemoryOutbox,
	InMemorySnapshotStore,
	InMemoryTransactionScope,
} from "../../src/testing";

type OrderId = Id<"OrderId">;
type OrderPlaced = DomainEvent<"OrderPlaced", { readonly orderId: string }>;

class Order extends StateStoredAggregate<
	{ readonly name: string },
	OrderId,
	OrderPlaced
> {
	protected readonly aggregateType = "Order";

	static place(): Order {
		const order = new Order("order-1" as OrderId, { name: "new" });
		order.setState({ name: "placed" }, orderPlaced());
		return order;
	}
}

function orderPlaced(): OrderPlaced {
	return createDomainEvent(
		"OrderPlaced",
		{ orderId: "order-1" },
		{ aggregateId: "order-1", aggregateType: "Order" },
	);
}

const NOW = new Date("2026-03-01T10:00:00.000Z");
const silentObservers = {
	onDispatchError: () => {},
	onDeliveryError: () => {},
	onPollError: () => {},
	onDeadLetter: () => {},
};

function rejectingBus(): EventBus<AnyDomainEvent> {
	return {
		publish: async () => {
			throw new Error("the bus is down");
		},
	} as unknown as EventBus<AnyDomainEvent>;
}

/** The commit dependencies as a class instance with methods as observers. */
class ObservedCommitDeps {
	readonly signals: string[] = [];
	readonly outbox = new InMemoryOutbox<AnyDomainEvent>();
	readonly idempotency = new InMemoryIdempotencyStore<undefined>();
	readonly scope = new InMemoryTransactionScope([
		this.outbox,
		this.idempotency,
	]);
	readonly bus = rejectingBus();

	onPersisted(): void {
		this.signals.push("persisted");
		throw new Error("the observer failed");
	}

	onPersistError(): void {
		this.signals.push("persist error");
	}

	onPublishError(): void {
		this.signals.push("publish error");
	}
}

const allCommitSignals = ["persisted", "persist error", "publish error"];

class OrderStoreError extends InfrastructureError<"ORDER_STORE_FAILED"> {
	constructor(cause: unknown) {
		super({
			code: "ORDER_STORE_FAILED",
			message: "The order store failed",
			cause,
		});
	}
}

describe("a class instance as options keeps its `this`", () => {
	it("in the observers of withCommit", async () => {
		const deps = new ObservedCommitDeps();

		await withCommit(deps, async (_tx, registration) => {
			registration.registerSaved(Order.place());
		});

		expect(deps.signals).toEqual(allCommitSignals);
	});

	it("in the observers of withIdempotentCommit", async () => {
		const deps = new ObservedCommitDeps();

		await withIdempotentCommit(
			deps,
			{ key: "place", fingerprint: "order-1" },
			async (_tx, registration) => {
				registration.registerSaved(Order.place());
				return "placed";
			},
		);

		expect(deps.signals).toEqual(allCommitSignals);
	});

	it("in the observers of UnitOfWork", async () => {
		class OrderDeps extends ObservedCommitDeps {
			readonly repositories = {
				orders: defineRepository<{ add(order: Order): void }>()({
					aggregate: Order,
					appendOnly: true,
					persistence: {
						capture: (order: Order) => order.version,
						changes: (_baseline: Version | undefined, order: Order) =>
							order.version,
						isEmpty: () => false,
					},
					create: (_tx: undefined) => ({}),
					flush: async () => {},
					mapError: (error) => new OrderStoreError(error),
				}),
			};
		}
		const deps = new OrderDeps();

		await new UnitOfWork(deps).run(async ({ repositories }) => {
			repositories.orders.add(Order.place());
		});

		expect(deps.signals).toEqual(allCommitSignals);
	});

	it.each([
		["CommandBus", CommandBus],
		["QueryBus", QueryBus],
	])("in the expected-error mapper of %s", async (_name, Bus) => {
		class MapperOptions {
			private readonly expected = "SOLD_OUT";
			mapExpectedError(thrown: unknown): { error: string } | undefined {
				return (thrown as Error).message === this.expected
					? { error: this.expected }
					: undefined;
			}
		}
		const bus = new Bus(new MapperOptions());
		bus.register("Buy", async () => {
			throw new Error("SOLD_OUT");
		});

		await expect(bus.execute({ type: "Buy" })).resolves.toEqual(
			err("SOLD_OUT"),
		);
	});

	it("in the classifier and the jitter of OutboxDispatcher", async () => {
		const outbox = new InMemoryOutbox<AnyDomainEvent>();
		await outbox.add([
			{
				event: orderPlaced(),
				source: { aggregateId: "order-1", aggregateType: "Order" },
				position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
			},
		]);
		class DispatcherOptions {
			readonly outbox = outbox;
			readonly sink = {
				publish: async () => {
					throw new Error("the broker is down");
				},
			};
			readonly observers = silentObservers;
			readonly calls: string[] = [];
			classifyFailure(): "unknown" {
				this.calls.push("classifyFailure");
				return "unknown";
			}
			random(): number {
				this.calls.push("random");
				return 0.5;
			}
		}
		const options = new DispatcherOptions();

		await new OutboxDispatcher(options).drainOnce();

		expect(new Set(options.calls)).toEqual(
			new Set(["classifyFailure", "random"]),
		);
	});

	it("in the jitter of a poll loop that backs off", async () => {
		const stop = new AbortController();
		class LoopOptions {
			readonly outbox = Object.assign(new InMemoryOutbox<AnyDomainEvent>(), {
				getPending: async () => {
					throw new Error("the store is down");
				},
			});
			readonly sink = { publish: async () => {} };
			readonly observers = silentObservers;
			readonly baseDelayMs = 1;
			jitterDraws = 0;
			random(): number {
				this.jitterDraws += 1;
				stop.abort();
				return 0.5;
			}
		}
		const options = new LoopOptions();

		await new OutboxDispatcher(options).run(stop.signal);

		expect(options.jitterDraws).toBe(1);
	});

	it("in the handler, the clock, and the classifier of DeadlineProcessor", async () => {
		const store = new InMemoryDeadlineStore<string>();
		await store.schedule({
			processName: "s",
			key: "k",
			dueAt: NOW,
			payload: "p",
		});
		class ProcessorOptions {
			readonly store = store;
			readonly observers = silentObservers;
			readonly calls: string[] = [];
			clock(): Date {
				this.calls.push("clock");
				return NOW;
			}
			handler(): void {
				this.calls.push("handler");
				throw new Error("the handler failed");
			}
			classifyFailure(): "permanent" {
				this.calls.push("classifyFailure");
				return "permanent";
			}
		}
		const options = new ProcessorOptions();

		await new DeadlineProcessor(options).drainOnce();

		expect(new Set(options.calls)).toEqual(
			new Set(["clock", "handler", "classifyFailure"]),
		);
	});

	it("in the clock of InMemoryOutbox", async () => {
		class ClockOptions {
			readings = 0;
			clock(): Date {
				this.readings += 1;
				return NOW;
			}
		}
		const options = new ClockOptions();
		const outbox = new InMemoryOutbox<AnyDomainEvent>(options);
		await outbox.add([
			{
				event: orderPlaced(),
				source: { aggregateId: "order-1", aggregateType: "Order" },
				position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
			},
		]);
		const [record] = await outbox.getPending(1);
		if (record === undefined) throw new Error("no pending record");

		await outbox.markFailed(record, {
			error: new Error("the broker is down"),
			redeliveryDelayMs: 1000,
		});

		expect(options.readings).toBeGreaterThan(0);
	});

	it("in the clock of InMemorySnapshotStore", async () => {
		class ClockOptions {
			readonly ttlMs = 1000;
			readings = 0;
			clock(): Date {
				this.readings += 1;
				return NOW;
			}
		}
		const options = new ClockOptions();

		await new InMemorySnapshotStore(options).load({
			aggregateType: "Order",
			aggregateId: "order-1",
		});
		await new InMemorySnapshotStore<{ name: string }>(options).save(
			{ aggregateType: "Order", aggregateId: "order-1" },
			{
				state: { name: "placed" },
				version: 1 as Version,
				schemaVersion: 1,
				snapshotAt: NOW,
			},
		);

		expect(options.readings).toBeGreaterThan(0);
	});

	it("in the clock and the token factory of InMemoryLeasedIdempotencyStore", async () => {
		class LeaseOptions {
			readonly calls: string[] = [];
			clock(): Date {
				this.calls.push("clock");
				return NOW;
			}
			claimTokenFactory(): string {
				this.calls.push("claimTokenFactory");
				return "token";
			}
		}
		const options = new LeaseOptions();

		await new InMemoryLeasedIdempotencyStore(options).claim(
			undefined,
			"k",
			"f",
		);

		expect(new Set(options.calls)).toEqual(
			new Set(["clock", "claimTokenFactory"]),
		);
	});

	it("in the id factory and the clock of createDomainEventFactory", () => {
		class FactoryOptions {
			private readonly id = "evt-1";
			private readonly now = NOW;
			eventIdFactory(): string {
				return this.id;
			}
			clock(): Date {
				return this.now;
			}
		}

		const stamp = createDomainEventFactory(new FactoryOptions()).createStamp();

		expect(stamp).toMatchObject({ eventId: "evt-1", occurredAt: NOW });
	});

	it("in the resolver of createMoneyFactory", () => {
		class ScaleOptions {
			private readonly scale = 2;
			scaleFor(): number {
				return this.scale;
			}
		}

		expect(createMoneyFactory(new ScaleOptions()).scaleOf("EUR")).toBe(2);
	});

	it("in truncate and the handlers of projectionFromHandlers", async () => {
		class ProjectionOptions {
			readonly name = "orders";
			readonly calls: string[] = [];
			readonly handlers = {
				placed: 0,
				async OrderPlaced(): Promise<void> {
					this.placed += 1;
				},
			};
			async truncate(): Promise<void> {
				this.calls.push("truncate");
			}
		}
		const options = new ProjectionOptions();
		const projection = projectionFromHandlers<OrderPlaced, undefined>(options);

		await projection.truncate?.(undefined);
		await projection.apply(undefined, orderPlaced());

		expect(options.calls).toEqual(["truncate"]);
		expect(options.handlers.placed).toBe(1);
	});

	it("in the row equality of childRowChanges", () => {
		class NoteTable {
			readonly table = "notes";
			readonly baseline = [{ id: 1, text: "Hello" }];
			readonly current = [{ id: 1, text: "HELLO" }];
			private readonly locale = "en";
			key(row: { readonly id: number }): number {
				return row.id;
			}
			equals(a: { readonly text: string }, b: { readonly text: string }) {
				return (
					a.text.toLocaleLowerCase(this.locale) ===
					b.text.toLocaleLowerCase(this.locale)
				);
			}
		}

		expect(childRowChanges(new NoteTable()).updated).toEqual([]);
	});

	describe("in the statements of a flush", () => {
		const identity = {
			aggregateType: "Order",
			aggregateId: "order-1" as OrderId,
		};
		const stale = {
			aggregateIdentity: identity,
			expectedVersion: 1 as Version,
			version: 2 as Version,
			changes: { value: undefined, empty: false },
			events: [],
		};
		const add = {
			...stale,
			intent: "add",
			expectedVersion: undefined,
		} as const;
		const update = { ...stale, intent: "update" } as const;
		const remove = { ...stale, intent: "remove" } as const;

		class OrderStatements {
			readonly calls: string[] = [];
			insert(): void {
				this.calls.push("insert");
				throw new Error("duplicate key");
			}
			isDuplicateIdentity(): boolean {
				this.calls.push("isDuplicateIdentity");
				return true;
			}
			update(): number {
				this.calls.push("update");
				return 0;
			}
			remove(): number {
				this.calls.push("remove");
				return 0;
			}
			lock(): number {
				this.calls.push("lock");
				return 0;
			}
			currentVersion(): number {
				this.calls.push("currentVersion");
				return 5;
			}
		}

		it("built by versionedFlush", async () => {
			const statements = new OrderStatements();
			const flush = versionedFlush<undefined, Order, undefined>(statements);

			await expect(flush(undefined, add)).rejects.toMatchObject({
				code: "DUPLICATE_AGGREGATE",
			});
			await expect(flush(undefined, update)).rejects.toMatchObject({
				code: "CONCURRENCY_CONFLICT",
			});
			await expect(flush(undefined, remove)).rejects.toMatchObject({
				code: "CONCURRENCY_CONFLICT",
			});

			expect(statements.calls).toEqual([
				"insert",
				"isDuplicateIdentity",
				"update",
				"currentVersion",
				"remove",
				"currentVersion",
			]);
		});

		it("built by versionedLock", async () => {
			const statements = new OrderStatements();
			const lock = versionedLock<undefined, Order, undefined>(statements);

			await expect(lock(undefined, remove)).rejects.toMatchObject({
				code: "CONCURRENCY_CONFLICT",
			});

			expect(statements.calls).toEqual(["lock", "currentVersion"]);
		});

		it("built by relationalPersistence", async () => {
			type LineRow = { readonly id: number; readonly text: string };
			class LineTable {
				readonly calls = new Set<string>();
				key(row: LineRow): number {
					this.calls.add("key");
					return row.id;
				}
				equals(a: LineRow, b: LineRow): boolean {
					this.calls.add("equals");
					return a.text === b.text;
				}
				insert(): void {
					this.calls.add("insert");
				}
				update(_tx: undefined, rows: readonly LineRow[]): number {
					this.calls.add("update");
					return rows.length;
				}
				remove(_tx: undefined, rows: readonly LineRow[]): number {
					this.calls.add("remove");
					return rows.length;
				}
			}
			class RootStatements {
				readonly calls: string[] = [];
				insert(): void {}
				isDuplicateIdentity(): boolean {
					return false;
				}
				update(): number {
					return 1;
				}
				remove(): number {
					return 1;
				}
				lock(): number {
					this.calls.push("lock");
					return 1;
				}
				currentVersion(): number {
					return 1;
				}
			}
			class OrderTables {
				lineRows: LineRow[] = [
					{ id: 1, text: "tuna" },
					{ id: 2, text: "eel" },
				];
				readonly root = new RootStatements();
				readonly children = { lines: new LineTable() };
				rows(order: Order) {
					return {
						root: { id: order.id },
						children: { lines: [...this.lineRows] },
					};
				}
			}
			const tables = new OrderTables();
			const { persistence, flush } = relationalPersistence<Order, undefined>()(
				tables,
			);
			const order = Order.place();
			const baseline = persistence.capture(order);
			tables.lineRows = [
				{ id: 2, text: "squid" },
				{ id: 3, text: "crab" },
			];
			const value = persistence.changes(baseline, order, "loaded");

			await flush(undefined, { ...update, changes: { value, empty: false } });
			await flush(undefined, { ...remove, changes: { value, empty: false } });

			expect(tables.children.lines.calls).toEqual(
				new Set(["key", "equals", "insert", "update", "remove"]),
			);
			expect(tables.root.calls).toEqual(["lock"]);
		});
	});
});
