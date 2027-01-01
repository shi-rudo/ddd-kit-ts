import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Version } from "../../domain/aggregate/aggregate";
import { StateStoredAggregate } from "../../domain/aggregate/state-stored-aggregate";
import {
	createDomainEvent,
	type DomainEvent,
} from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import { InfrastructureError } from "../../errors/kit-errors";
import { InMemoryOutbox } from "../../messaging/outbox/outbox";
import { InMemoryTransactionScope } from "../../persistence/repository/adapters/in-memory-transaction-scope";
import type { InMemoryTransactionParticipant } from "../../persistence/repository/in-memory-transaction";
import {
	versionAtLoad,
	type WriteExpectation,
} from "../../persistence/repository/repository";
import { RetryingTransactionScope } from "../../persistence/repository/retrying-scope";
import type { TransactionScope } from "../../persistence/repository/scope";
import { toPublicErrorView } from "../../presentation/errors";
import { InMemoryIdempotencyStore } from "../idempotency/adapters/in-memory-idempotency-store";
import { InMemoryLeasedIdempotencyStore } from "../idempotency/adapters/in-memory-leased-idempotency-store";
import type {
	IdempotencyReconciliation,
	IdempotentExecution,
} from "../idempotency/idempotency";
import { IdempotentUnitOfWork } from "./idempotent-unit-of-work";
import type { RepositoryTracking } from "./persistence-contract";
import { defineRepository } from "./unit-of-work";

type OrderId = Id<"OrderId">;
type OrderEvent =
	| DomainEvent<"OrderPlaced", { readonly orderId: string }>
	| DomainEvent<"OrderRenamed", { readonly name: string }>;

class Order extends StateStoredAggregate<
	{ readonly name: string },
	OrderId,
	OrderEvent
> {
	protected readonly aggregateType = "Order";

	private constructor(id: OrderId, name: string) {
		super(id, { name });
	}

	static place(id: OrderId): Order {
		const order = new Order(id, "new");
		order.setState(
			order.state,
			createDomainEvent(
				"OrderPlaced",
				{ orderId: id },
				{ aggregateId: id, aggregateType: "Order" },
			),
		);
		return order;
	}

	static reconstitute(id: OrderId, name: string, version: Version): Order {
		const order = new Order(id, name);
		order.markReconstituted(version);
		return order;
	}

	rename(name: string): void {
		this.setState(
			{ name },
			createDomainEvent(
				"OrderRenamed",
				{ name },
				{ aggregateId: this.id, aggregateType: "Order" },
			),
		);
	}

	get name(): string {
		return this.state.name;
	}
}

type OrderRow = { readonly name: string; readonly version: Version };

/** The order table of the tests. A rollback of its scope restores its rows. */
class OrderTable implements InMemoryTransactionParticipant {
	readonly rows = new Map<string, OrderRow>();
	repositoriesBuilt = 0;

	beginTransaction() {
		const recorded = [...this.rows];
		return {
			commit: () => {},
			rollback: () => {
				this.rows.clear();
				for (const [id, row] of recorded) this.rows.set(id, row);
			},
		};
	}
}

class OrderStoreUnavailableError extends InfrastructureError<"ORDER_STORE_UNAVAILABLE"> {
	constructor(cause: unknown) {
		super({
			code: "ORDER_STORE_UNAVAILABLE",
			message: "The order store is unavailable",
			cause,
		});
	}
}

interface ForStoringOrders {
	getById(id: OrderId): Promise<Order>;
	add(order: Order): void;
	update(order: Order, expectation: WriteExpectation): void;
}

function ordersIn(table: OrderTable) {
	return defineRepository<ForStoringOrders>()({
		aggregate: Order,
		persistence: {
			capture: (order: Order): OrderRow => ({
				name: order.name,
				version: order.version,
			}),
			changes: (baseline: OrderRow | undefined, order: Order) =>
				baseline !== undefined &&
				baseline.name === order.name &&
				baseline.version === order.version
					? undefined
					: { name: order.name, version: order.version },
			isEmpty: (change: OrderRow | undefined) => change === undefined,
		},
		create: (_transaction: undefined, tracking: RepositoryTracking<Order>) => {
			table.repositoriesBuilt += 1;
			return {
				async getById(id: OrderId): Promise<Order> {
					const row = table.rows.get(id);
					if (!row) throw new Error(`no order ${id}`);
					return tracking.trackLoaded(
						Order.reconstitute(id, row.name, row.version),
					);
				},
			};
		},
		flush: async (_transaction: undefined, write) => {
			const id = write.aggregateIdentity.aggregateId;
			table.rows.set(id, {
				name: write.changes.value?.name ?? table.rows.get(id)?.name ?? "",
				version: write.version,
			});
		},
		mapError: (error) =>
			error instanceof InfrastructureError
				? error
				: new OrderStoreUnavailableError(error),
	});
}

/** Fails each attempt after its work, inside the transaction, until `failures` ran out. */
function failsBeforeCommit(
	inner: TransactionScope<undefined>,
	failures: number,
): TransactionScope<undefined> {
	let failed = 0;
	return {
		transactional: (fn, options) =>
			inner.transactional(async (context) => {
				const result = await fn(context);
				if (failed < failures) {
					failed += 1;
					options?.onNotCommitted?.({ callback: fn, result });
					throw Object.assign(new Error("serialization failure"), {
						retryable: true,
						commitOutcome: "not-committed",
					});
				}
				return result;
			}, options),
	};
}

/** Commits the first transaction, then rejects: its caller cannot know that the commit succeeded. */
function rejectsAfterFirstCommit(
	inner: TransactionScope<undefined>,
): TransactionScope<undefined> {
	let rejected = false;
	return {
		transactional: async (fn, options) => {
			const result = await inner.transactional(fn, options);
			if (!rejected) {
				rejected = true;
				throw new Error("connection lost after commit");
			}
			return result;
		},
	};
}

const orderId = "o-1" as OrderId;
const request = { key: "req-1", fingerprint: "fp-1" };

describe("IdempotentUnitOfWork with a transactional store", () => {
	function createFixture(
		decorate: (
			scope: TransactionScope<undefined>,
		) => TransactionScope<undefined> = (scope) => scope,
	) {
		const table = new OrderTable();
		const outbox = new InMemoryOutbox<OrderEvent>();
		const idempotency = new InMemoryIdempotencyStore<undefined>();
		const scope = new InMemoryTransactionScope([table, outbox, idempotency]);
		const uow = new IdempotentUnitOfWork({
			scope: decorate(scope),
			outbox,
			idempotency,
			repositories: { orders: ordersIn(table) },
		});
		return { table, outbox, idempotency, uow };
	}

	it("commits the aggregate, its event and the outcome of a fresh run", async () => {
		const { table, outbox, uow } = createFixture();

		const outcome = await uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			return { orderId };
		});

		expect(outcome).toEqual({ replayed: false, result: { orderId: "o-1" } });
		expect(table.rows.get(orderId)).toEqual({ name: "new", version: 1 });
		expect((await outbox.getPending()).map(({ event }) => event.type)).toEqual([
			"OrderPlaced",
		]);
	});

	it("replays the outcome of a completed key and runs neither the work nor a repository factory", async () => {
		const { table, outbox, uow } = createFixture();
		let executions = 0;
		const work = async ({
			repositories,
		}: {
			repositories: { orders: ForStoringOrders };
		}) => {
			executions += 1;
			repositories.orders.add(Order.place(orderId));
			return { orderId };
		};
		await uow.run(request, work);
		const builtByFirstRun = table.repositoriesBuilt;

		const replayed = await uow.run(request, work);

		expect(replayed).toEqual({ replayed: true, result: { orderId: "o-1" } });
		expect(executions).toBe(1);
		expect(table.repositoriesBuilt).toBe(builtByFirstRun);
		expect(await outbox.getPending()).toHaveLength(1);
	});

	it("rejects a completed key that arrives with another fingerprint", async () => {
		const { uow } = createFixture();
		await uow.run(request, async () => "first");

		const second = uow.run(
			{ key: request.key, fingerprint: "fp-other" },
			async () => "second",
		);

		await expect(second).rejects.toMatchObject({
			code: "IDEMPOTENCY_KEY_REUSE",
		});
	});

	it("releases the claim when the work fails, so the next run is fresh", async () => {
		const { table, uow } = createFixture();
		const failure = new Error("payment declined");

		const failed = uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			throw failure;
		});

		await expect(failed).rejects.toBe(failure);
		expect(table.rows.size).toBe(0);
		await expect(uow.run(request, async () => "second")).resolves.toEqual({
			replayed: false,
			result: "second",
		});
	});

	it("rolls the aggregate write back when the store rejects the outcome", async () => {
		const { table, outbox, idempotency, uow } = createFixture();
		const rejection = new TypeError("the outcome is not a JSON value");
		const complete = idempotency.complete.bind(idempotency);
		idempotency.complete = async () => {
			throw rejection;
		};

		const failed = uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			return { placedAt: new Date() };
		});

		await expect(failed).rejects.toBe(rejection);
		expect(table.rows.size).toBe(0);
		expect(await outbox.getPending()).toHaveLength(0);
		idempotency.complete = complete;
		await expect(uow.run(request, async () => "second")).resolves.toEqual({
			replayed: false,
			result: "second",
		});
	});

	it("gives the work the request and the claim token of its execution", async () => {
		const { uow } = createFixture();
		let execution: IdempotentExecution | undefined;

		await uow.run(request, async (_context, received) => {
			execution = received;
		});

		expect(execution).toEqual({
			key: "req-1",
			fingerprint: "fp-1",
			claimToken: expect.any(String),
		});
	});

	it("claims the key again on each attempt of a retrying scope", async () => {
		const { table, outbox, idempotency, uow } = createFixture(
			(scope) =>
				new RetryingTransactionScope(failsBeforeCommit(scope, 1), {
					sleep: async () => {},
				}),
		);
		const claim = vi.spyOn(idempotency, "claim");
		let executions = 0;

		const outcome = await uow.run(request, async ({ repositories }) => {
			executions += 1;
			repositories.orders.add(Order.place(orderId));
			return executions;
		});

		expect(outcome).toEqual({ replayed: false, result: 2 });
		expect(claim).toHaveBeenCalledTimes(2);
		expect(table.rows.get(orderId)).toEqual({ name: "new", version: 1 });
		expect(await outbox.getPending()).toHaveLength(1);
	});

	it("reports a failure before the commit as a commit error and keeps the key free", async () => {
		const { table, uow } = createFixture((scope) =>
			failsBeforeCommit(scope, 1),
		);

		const failed = uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			return "first";
		});

		await expect(failed).rejects.toMatchObject({
			code: "COMMIT_FAILED",
			commitOutcome: "not-committed",
		});
		expect(table.rows.size).toBe(0);
		await expect(uow.run(request, async () => "second")).resolves.toEqual({
			replayed: false,
			result: "second",
		});
	});

	it("rejects a run on an instance that already runs", async () => {
		const { table, uow } = createFixture();

		const outer = uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			await uow.run({ key: "req-2", fingerprint: "fp-2" }, async () => "x");
		});

		await expect(outer).rejects.toMatchObject({ code: "NESTED_UNIT_OF_WORK" });
		expect(table.rows.size).toBe(0);
	});

	it("does not repeat a nested run on a second instance when the outer run is retried", async () => {
		const outer = createFixture((scope) => failsBeforeCommit(scope, 1));
		const inner = createFixture();
		let innerExecutions = 0;
		const attempt = () =>
			outer.uow.run(request, async () =>
				inner.uow.run(
					{ key: "req-1:audit", fingerprint: "fp-1" },
					async ({ repositories }) => {
						innerExecutions += 1;
						repositories.orders.add(Order.place(orderId));
						return "written";
					},
				),
			);

		await expect(attempt()).rejects.toMatchObject({ code: "COMMIT_FAILED" });
		const rowsAfterOuterFailure = inner.table.rows.size;
		const retried = await attempt();

		expect(rowsAfterOuterFailure).toBe(1);
		expect(retried).toEqual({
			replayed: false,
			result: { replayed: true, result: "written" },
		});
		expect(innerExecutions).toBe(1);
	});

	it("rejects with the reason of an aborted signal and does not claim the key", async () => {
		const { idempotency, uow } = createFixture();
		const claim = vi.spyOn(idempotency, "claim");
		const controller = new AbortController();
		const reason = new Error("request cancelled");
		controller.abort(reason);

		const aborted = uow.run(request, async () => "x", {
			signal: controller.signal,
		});

		await expect(aborted).rejects.toBe(reason);
		expect(claim).not.toHaveBeenCalled();
	});

	it("loads and updates an aggregate under a key of its own", async () => {
		const { table, outbox, uow } = createFixture();
		await uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
		});

		const outcome = await uow.run(
			{ key: "req-2", fingerprint: "fp-2" },
			async ({ repositories }) => {
				const order = await repositories.orders.getById(orderId);
				order.rename("gift");
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
				return order.name;
			},
		);

		expect(outcome).toEqual({ replayed: false, result: "gift" });
		expect(table.rows.get(orderId)).toEqual({ name: "gift", version: 2 });
		expect((await outbox.getPending()).map(({ event }) => event.type)).toEqual([
			"OrderPlaced",
			"OrderRenamed",
		]);
	});
});

describe("IdempotentUnitOfWork with a leased store", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function createFixture(
		options: {
			idempotency?: InMemoryLeasedIdempotencyStore<undefined>;
			decorate?: (
				scope: TransactionScope<undefined>,
			) => TransactionScope<undefined>;
			reconcileIdempotency?: (
				reconciliation: IdempotencyReconciliation,
			) => Promise<"committed" | "not-committed" | "unknown">;
		} = {},
	) {
		const table = new OrderTable();
		const outbox = new InMemoryOutbox<OrderEvent>();
		const idempotency =
			options.idempotency ?? new InMemoryLeasedIdempotencyStore<undefined>();
		const scope = new InMemoryTransactionScope([table, outbox, idempotency]);
		const uow = new IdempotentUnitOfWork({
			scope: options.decorate?.(scope) ?? scope,
			outbox,
			idempotency,
			reconcileIdempotency:
				options.reconcileIdempotency ?? (async () => "unknown" as const),
			repositories: { orders: ordersIn(table) },
		});
		return { table, outbox, idempotency, uow };
	}

	it("requires reconcileIdempotency by type", () => {
		const table = new OrderTable();
		const outbox = new InMemoryOutbox<OrderEvent>();
		const idempotency = new InMemoryLeasedIdempotencyStore<undefined>();

		// @ts-expect-error A leased store needs a reconciliation decision.
		new IdempotentUnitOfWork({
			scope: new InMemoryTransactionScope([table, outbox, idempotency]),
			outbox,
			idempotency,
			repositories: { orders: ordersIn(table) },
		});
	});

	it("confirms the claim after the commit, so the next run replays the outcome", async () => {
		const { table, idempotency, uow } = createFixture();
		const confirm = vi.spyOn(idempotency, "confirm");
		const work = async ({
			repositories,
		}: {
			repositories: { orders: ForStoringOrders };
		}) => {
			repositories.orders.add(Order.place(orderId));
			return { orderId };
		};

		const first = await uow.run(request, work);
		const second = await uow.run(request, work);

		expect(first).toEqual({ replayed: false, result: { orderId: "o-1" } });
		expect(second).toEqual({ replayed: true, result: { orderId: "o-1" } });
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(table.rows.get(orderId)).toEqual({ name: "new", version: 1 });
	});

	it("abandons the claim when the work fails, so the next run is fresh", async () => {
		const { table, idempotency, uow } = createFixture();
		const abandon = vi.spyOn(idempotency, "abandon");
		const failure = new Error("payment declined");

		const failed = uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			throw failure;
		});

		await expect(failed).rejects.toBe(failure);
		expect(abandon).toHaveBeenCalledTimes(1);
		expect(table.rows.size).toBe(0);
		await expect(uow.run(request, async () => "second")).resolves.toEqual({
			replayed: false,
			result: "second",
		});
	});

	it("keeps the claim when the scope rejects after the commit, so the next run does not run the work again", async () => {
		const { table, idempotency, uow } = createFixture({
			decorate: rejectsAfterFirstCommit,
		});
		const abandon = vi.spyOn(idempotency, "abandon");
		let executions = 0;
		const run = () =>
			uow.run(request, async ({ repositories }) => {
				executions += 1;
				repositories.orders.add(Order.place(orderId));
				return executions;
			});

		const first = run();

		await expect(first).rejects.toMatchObject({
			code: "COMMIT_FAILED",
			commitOutcome: "unknown",
		});
		expect(abandon).not.toHaveBeenCalled();
		expect(table.rows.get(orderId)).toEqual({ name: "new", version: 1 });
		await expect(run()).rejects.toMatchObject({
			code: "IDEMPOTENCY_IN_FLIGHT",
		});
		expect(executions).toBe(1);
	});

	it("replays a staged outcome that the reconcile decision calls committed", async () => {
		let nowMs = 0;
		const idempotency = new InMemoryLeasedIdempotencyStore<undefined>({
			clock: () => new Date(nowMs),
			leaseDurationMs: 100,
		});
		const reconciled: IdempotencyReconciliation[] = [];
		const { uow } = createFixture({
			idempotency,
			decorate: rejectsAfterFirstCommit,
			reconcileIdempotency: async (reconciliation) => {
				reconciled.push(reconciliation);
				return "committed";
			},
		});
		let executions = 0;
		const run = () =>
			uow.run(request, async ({ repositories }) => {
				executions += 1;
				repositories.orders.add(Order.place(orderId));
				return { orderId };
			});
		await expect(run()).rejects.toMatchObject({ code: "COMMIT_FAILED" });
		nowMs = 101;

		const settled = await run();

		expect(settled).toEqual({ replayed: true, result: { orderId: "o-1" } });
		expect(reconciled).toHaveLength(1);
		expect(executions).toBe(1);
	});

	it("gives the caller the failure of the lease renewal unchanged, and releases the claim", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-14T10:00:00.000Z"));
		const idempotency = new InMemoryLeasedIdempotencyStore<undefined>({
			leaseDurationMs: 100,
			renewAfterMs: 40,
		});
		const renewalFailure = new Error("lease store unavailable");
		idempotency.renew = async () => {
			throw renewalFailure;
		};
		const { table, outbox, uow } = createFixture({ idempotency });
		let entered!: () => void;
		const workEntered = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});

		const execution = uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			entered();
			await blocked;
			return "must roll back";
		});
		await workEntered;
		await vi.advanceTimersByTimeAsync(40);
		release();

		await expect(execution).rejects.toBe(renewalFailure);
		expect(table.rows.size).toBe(0);
		expect(await outbox.getPending()).toHaveLength(0);
		await expect(
			idempotency.claim(undefined, request.key, request.fingerprint),
		).resolves.toMatchObject({ status: "claimed" });
	});

	/** A run whose lease expires after `complete`, while the transaction is open. */
	function runThatLosesItsLeaseAfterComplete(
		decorate?: (
			scope: TransactionScope<undefined>,
		) => TransactionScope<undefined>,
	) {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-14T10:00:00.000Z"));
		const idempotency = new InMemoryLeasedIdempotencyStore<undefined>({
			leaseDurationMs: 100,
			renewAfterMs: 40,
		});
		const complete = idempotency.complete.bind(idempotency);
		idempotency.complete = async (...args) => {
			await complete(...args);
			vi.setSystemTime(Date.now() + 1_000);
			await vi.advanceTimersByTimeAsync(40);
		};
		const fixture = createFixture({ idempotency, decorate });
		const execution = fixture.uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			return "must roll back";
		});
		return { ...fixture, execution };
	}

	it("tells the client to retry with the same key when the lease expired before the commit", async () => {
		const { table, outbox, execution } = runThatLosesItsLeaseAfterComplete();

		const error = await execution.catch((rejection: unknown) => rejection);

		expect(error).toMatchObject({ code: "IDEMPOTENCY_CLAIM_LOST" });
		expect(toPublicErrorView(error)).toMatchObject({
			code: "IDEMPOTENCY_CLAIM_LOST",
			retryable: true,
		});
		expect(table.rows.size).toBe(0);
		expect(await outbox.getPending()).toHaveLength(0);
	});

	it("reports a rollback that failed after a lost lease", async () => {
		const rollbackFailure = new Error("connection lost during rollback");
		const { execution } = runThatLosesItsLeaseAfterComplete((scope) => ({
			transactional: (work, options) =>
				scope.transactional(work, options).catch(() => {
					throw rollbackFailure;
				}),
		}));

		await expect(execution).rejects.toMatchObject({
			code: "ROLLBACK_FAILED",
			cause: { code: "IDEMPOTENCY_CLAIM_LOST" },
		});
	});

	it("reports a failed confirmation to the observer and resolves the committed run", async () => {
		const table = new OrderTable();
		const outbox = new InMemoryOutbox<OrderEvent>();
		const idempotency = new InMemoryLeasedIdempotencyStore<undefined>();
		const confirmFailure = new Error("confirm unavailable");
		idempotency.confirm = async () => {
			throw confirmFailure;
		};
		const reported: Array<{ error: unknown; operation: string }> = [];
		const uow = new IdempotentUnitOfWork({
			scope: new InMemoryTransactionScope([table, outbox, idempotency]),
			outbox,
			idempotency,
			reconcileIdempotency: async () => "unknown" as const,
			onIdempotencyError: (error, { operation }) => {
				reported.push({ error, operation });
			},
			repositories: { orders: ordersIn(table) },
		});

		const outcome = await uow.run(request, async ({ repositories }) => {
			repositories.orders.add(Order.place(orderId));
			return "committed";
		});

		expect(outcome).toEqual({ replayed: false, result: "committed" });
		expect(reported).toEqual([{ error: confirmFailure, operation: "confirm" }]);
		expect(table.rows.get(orderId)).toEqual({ name: "new", version: 1 });
	});
});
