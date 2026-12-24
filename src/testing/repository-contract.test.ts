import { describe, expect, it } from "vite-plus/test";
import type {
	AggregatePersistenceWrite,
	RepositoryTracking,
} from "../application/unit-of-work/persistence-contract";
import {
	defineRepository,
	UnitOfWork,
} from "../application/unit-of-work/unit-of-work";
import { versionedFlush } from "../application/unit-of-work/versioned-flush";
import type { Version } from "../domain/aggregate/aggregate";
import { StateStoredAggregate } from "../domain/aggregate/state-stored-aggregate";
import type { DomainEvent } from "../domain/event/domain-event";
import type { Id } from "../domain/identity/id";
import { InfrastructureError } from "../errors/kit-errors";
import { deepEqual } from "../internal/structural/deep-equal";
import type {
	CommittedDomainEvent,
	EventCommitCandidate,
} from "../messaging/committed-event";
import type { Outbox } from "../messaging/outbox/ports";
import type { PersistenceModel } from "../persistence/repository/persistence-model";
import type { WriteExpectation } from "../persistence/repository/repository";
import type { TransactionScope } from "../persistence/repository/scope";
import { recordingOutbox } from "./recording-outbox";
import {
	type ContractRepository,
	createRepositoryContractTests,
	type RepositoryContractEnvironment,
	type RepositoryContractHarness,
} from "./repository-contract";
import { serializedCalls } from "./serialized-calls";

/**
 * The in-memory REFERENCE adapter: the example consumers copy when
 * wiring their own harness (linked from docs/guide/unit-of-work.md).
 * It follows every documented v3 repository pattern: identity-mapped loads,
 * adapter-owned baselines, explicit add/update/remove registration, exact
 * commit receipts, and real version predicates on update and removal (the
 * affected-rows-zero equivalent). The fake store provides genuine
 * transactional rollback through snapshot/restore of its own state.
 *
 * It is an EXAMPLE, not a proof: passing the suite in memory proves
 * the reference, not your adapter. SQL/ORM adapters must run the same
 * suite against a real database.
 */

type OrderId = Id<"ContractOrderId">;
type OrderState = {
	/** The business key. It is unique across all orders. */
	orderNumber: string;
	name: string;
	items: string[];
};
type OrderEvent =
	| DomainEvent<"OrderRenamed", { name: string }>
	| DomainEvent<"ItemAdded", { item: string }>;

class ContractOrder extends StateStoredAggregate<
	OrderState,
	OrderId,
	OrderEvent
> {
	protected readonly aggregateType = "ContractOrder";

	// Protected on purpose: the reference exercises the kit's aggregate
	// convention (static factories only), including the identity map's
	// protected-constructor support.
	protected constructor(id: OrderId, state: OrderState) {
		super(id, state);
	}

	static create(id: OrderId, orderNumber: string): ContractOrder {
		return new ContractOrder(id, { orderNumber, name: "initial", items: [] });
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

	get orderNumber(): string {
		return this.state.orderNumber;
	}

	get name(): string {
		return this.state.name;
	}

	get items(): readonly string[] {
		return [...this.state.items];
	}

	rename(name: string): void {
		this.setState(
			{ ...this.state, name },
			this.createEvent("OrderRenamed", { name }),
		);
	}

	addItem(item: string): void {
		this.setState(
			{ ...this.state, items: [...this.state.items, item] },
			this.createEvent("ItemAdded", { item }),
		);
	}

	/** Version-only change: deep-equal state, bumped version, no event. */
	touch(): void {
		this.setState({ ...this.state });
	}
}

type Row = { state: OrderState; version: number };
type RowChange = Readonly<Row> | undefined;

function rowFor(order: ContractOrder): Readonly<Row> {
	return Object.freeze({
		state: {
			orderNumber: order.orderNumber,
			name: order.name,
			items: [...order.items],
		},
		version: order.version,
	});
}

const orderPersistence: PersistenceModel<
	ContractOrder,
	Readonly<Row>,
	RowChange
> = {
	capture: rowFor,
	changes: (baseline, aggregate, lifecycle) => {
		const current = rowFor(aggregate);
		return lifecycle === "loaded" && deepEqual(baseline, current)
			? undefined
			: current;
	},
	isEmpty: (change) => change === undefined,
};

/**
 * In-memory storage with genuine transactional semantics via
 * snapshot/restore. NOTE: snapshot() clones the WHOLE store per
 * transaction: O(total rows). Fine for a contract-test store with a
 * handful of rows; do not copy this pattern for large long-lived
 * fakes.
 */
class InMemoryDb {
	rows = new Map<string, Row>();
	outbox: CommittedDomainEvent<OrderEvent>[] = [];
	sourceHeads = new Map<string, number>();
	commitPredecessors = new Map<string, number | null>();

	addToOutbox(events: ReadonlyArray<EventCommitCandidate<OrderEvent>>): void {
		for (const message of events) {
			const sourceKey = JSON.stringify([
				message.source.aggregateType,
				message.source.aggregateId,
			]);
			const commitKey = JSON.stringify([
				message.source.aggregateType,
				message.source.aggregateId,
				message.position.aggregateVersion,
			]);
			let previousEventfulAggregateVersion: number | null;
			if (this.commitPredecessors.has(commitKey)) {
				previousEventfulAggregateVersion =
					this.commitPredecessors.get(commitKey) ?? null;
			} else {
				previousEventfulAggregateVersion =
					this.sourceHeads.get(sourceKey) ?? null;
				this.commitPredecessors.set(
					commitKey,
					previousEventfulAggregateVersion,
				);
				this.sourceHeads.set(sourceKey, message.position.aggregateVersion);
			}
			this.outbox.push({
				...message,
				position: { ...message.position, previousEventfulAggregateVersion },
			});
		}
	}

	snapshot(): {
		rows: Map<string, Row>;
		outbox: CommittedDomainEvent<OrderEvent>[];
		sourceHeads: Map<string, number>;
		commitPredecessors: Map<string, number | null>;
	} {
		return {
			rows: new Map(
				[...this.rows].map(([id, row]) => [
					id,
					{ version: row.version, state: structuredClone(row.state) },
				]),
			),
			outbox: [...this.outbox],
			sourceHeads: new Map(this.sourceHeads),
			commitPredecessors: new Map(this.commitPredecessors),
		};
	}

	restore(snapshot: {
		rows: Map<string, Row>;
		outbox: CommittedDomainEvent<OrderEvent>[];
		sourceHeads: Map<string, number>;
		commitPredecessors: Map<string, number | null>;
	}): void {
		this.rows = snapshot.rows;
		this.outbox = snapshot.outbox;
		this.sourceHeads = snapshot.sourceHeads;
		this.commitPredecessors = snapshot.commitPredecessors;
	}
}

class InMemoryOrderRepository {
	constructor(
		protected readonly db: InMemoryDb,
		protected readonly tracking: RepositoryTracking<ContractOrder>,
	) {}

	async findById(id: OrderId): Promise<ContractOrder | undefined> {
		const cached = this.tracking.identityMap.get(ContractOrder, id);
		if (cached) return cached;
		if (this.tracking.identityMap.isDeleted(ContractOrder, id))
			return undefined;

		const row = this.db.rows.get(id);
		if (!row) return undefined;
		const order = ContractOrder.reconstitute(
			id,
			structuredClone(row.state),
			row.version as Version,
		);
		return this.tracking.trackLoaded(order);
	}
}

type OrderReadAdapter = Pick<ContractRepository<ContractOrder>, "findById">;
interface OrderRepositoryPort extends ContractRepository<ContractOrder> {
	update(aggregate: ContractOrder, expectation: WriteExpectation): void;
	remove(aggregate: ContractOrder, expectation: WriteExpectation): void;
}
type AppendOnlyOrderPort = Pick<
	ContractRepository<ContractOrder>,
	"findById" | "add"
>;
type RepoFactory = (
	db: InMemoryDb,
	tracking: RepositoryTracking<ContractOrder>,
) => OrderReadAdapter;

class ContractRepositoryPersistenceError extends InfrastructureError<"CONTRACT_REPOSITORY_PERSISTENCE"> {
	constructor(cause: unknown) {
		super({
			code: "CONTRACT_REPOSITORY_PERSISTENCE",
			message: "The contract repository failed",
			cause,
		});
	}
}

function mapRepositoryError(error: unknown): InfrastructureError {
	return error instanceof InfrastructureError
		? error
		: new ContractRepositoryPersistenceError(error);
}
type OrderFlush = (
	transaction: InMemoryTransaction,
	write: AggregatePersistenceWrite<ContractOrder, RowChange>,
) => void | Promise<void>;
type OrderFlushFor = (db: InMemoryDb) => OrderFlush;

interface InMemoryTransaction {
	readonly snapshot: ReturnType<InMemoryDb["snapshot"]>;
	mutated: boolean;
}

/**
 * The transaction scope and outbox of one `run` call. Each call gets its
 * own pair, so two overlapping calls never share a transaction.
 */
function createRunInfrastructure(
	db: InMemoryDb,
	takeOutboxFailure: () => Error | undefined,
): {
	scope: TransactionScope<InMemoryTransaction>;
	outbox: Outbox<OrderEvent>;
} {
	let activeTransaction: InMemoryTransaction | undefined;
	const scope: TransactionScope<InMemoryTransaction> = {
		transactional: async <T>(
			fn: (context: InMemoryTransaction) => Promise<T>,
		) => {
			const transaction: InMemoryTransaction = {
				snapshot: db.snapshot(),
				mutated: false,
			};
			activeTransaction = transaction;
			try {
				return await fn(transaction);
			} catch (error) {
				if (transaction.mutated) db.restore(transaction.snapshot);
				throw error;
			} finally {
				activeTransaction = undefined;
			}
		},
	};
	const outbox = recordingOutbox<OrderEvent>({
		add: async (events) => {
			if (!activeTransaction) {
				throw new Error("outbox write outside transaction");
			}
			activeTransaction.mutated = true;
			const failure = takeOutboxFailure();
			if (failure) throw failure;
			db.addToOutbox(events);
		},
	});
	return { scope, outbox };
}

function defineOrderRepository(
	db: InMemoryDb,
	repoFactory: RepoFactory,
	flushFor: OrderFlushFor,
) {
	return defineRepository<OrderRepositoryPort>()({
		aggregate: ContractOrder,
		persistence: orderPersistence,
		physicalRemoval: true,
		create: (_tx: InMemoryTransaction, tracking) => repoFactory(db, tracking),
		flush: flushFor(db),
		mapError: mapRepositoryError,
	});
}

function defineAppendOnlyOrderRepository(db: InMemoryDb) {
	return defineRepository<AppendOnlyOrderPort>()({
		aggregate: ContractOrder,
		persistence: orderPersistence,
		appendOnly: true,
		create: (_tx: InMemoryTransaction, tracking) =>
			new InMemoryOrderRepository(db, tracking),
		flush: flushOrder(db),
		mapError: mapRepositoryError,
	});
}

type OrdersDefinition =
	| ReturnType<typeof defineOrderRepository>
	| ReturnType<typeof defineAppendOnlyOrderRepository>;

/**
 * One fresh store per environment. Each `run` call gets its own transaction
 * scope and outbox over that store, so two overlapping calls never share a
 * transaction.
 */
function createInMemoryEnvironment(
	defineOrders: (db: InMemoryDb) => OrdersDefinition,
): RepositoryContractEnvironment<ContractOrder, OrderEvent> {
	const db = new InMemoryDb();
	const orders = defineOrders(db);
	let nextOutboxFailure: Error | undefined;
	const takeOutboxFailure = (): Error | undefined => {
		const failure = nextOutboxFailure;
		nextOutboxFailure = undefined;
		return failure;
	};
	return {
		run: (work) => {
			const { scope, outbox } = createRunInfrastructure(db, takeOutboxFailure);
			return new UnitOfWork({
				scope,
				outbox,
				repositories: { orders },
			}).run(({ repositories }) => work({ repository: repositories.orders }));
		},
		failNextOutboxWrite: (error) => {
			nextOutboxFailure = error;
		},
		committedOutboxEvents: async () => [...db.outbox],
	};
}

/**
 * The harness consumers copy. `repoFactory` is parameterized only so
 * the mutant test below can swap in a broken repository against the
 * SAME wiring; your harness hard-wires your real adapter.
 */
function createInMemoryHarness(
	repoFactory: RepoFactory = (db, session) =>
		new InMemoryOrderRepository(db, session),
	flushFor: OrderFlushFor = flushOrder,
): RepositoryContractHarness<ContractOrder, OrderEvent> {
	let mutationCounter = 0;
	let idCounter = 0;
	let orderNumberCounter = 0;
	const nextId = () => `contract-order-${idCounter++}` as OrderId;
	const nextOrderNumber = () => `number-${orderNumberCounter++}`;

	return {
		createEnvironment: async () =>
			createInMemoryEnvironment((db) =>
				defineOrderRepository(db, repoFactory, flushFor),
			),
		createAggregate: () => ContractOrder.create(nextId(), nextOrderNumber()),
		createAggregateWithId: (id) => ContractOrder.create(id, nextOrderNumber()),
		createAggregateWithBusinessKeyOf: (order) =>
			ContractOrder.create(nextId(), order.orderNumber),
		mutate: (order) => order.rename(`renamed-${mutationCounter++}`),
		mutateVersionOnly: (order) => order.touch(),
		mutateChildCollection: (order) =>
			order.addItem(`item-${mutationCounter++}`),
		snapshotState: (order) => ({
			orderNumber: order.orderNumber,
			name: order.name,
			items: [...order.items],
		}),
		removesAreSupported: true,
		removesAreVersionChecked: true,
		insertsAreDuplicateChecked: true, // explicit; true is also the default
	};
}

/**
 * The append-only reference: the same store, adapter, and flush over a port
 * without `update`, and a definition marked `appendOnly: true`. It proves
 * the proofs that remain when the suite skips every update proof.
 */
function createAppendOnlyInMemoryHarness(): RepositoryContractHarness<
	ContractOrder,
	OrderEvent
> {
	let mutationCounter = 0;
	let idCounter = 0;
	let orderNumberCounter = 0;
	const nextId = () => `append-only-order-${idCounter++}` as OrderId;
	const nextOrderNumber = () => `number-${orderNumberCounter++}`;

	return {
		createEnvironment: async () =>
			createInMemoryEnvironment(defineAppendOnlyOrderRepository),
		createAggregate: () => ContractOrder.create(nextId(), nextOrderNumber()),
		createAggregateWithId: (id) => ContractOrder.create(id, nextOrderNumber()),
		createAggregateWithBusinessKeyOf: (order) =>
			ContractOrder.create(nextId(), order.orderNumber),
		mutate: (order) => order.rename(`renamed-${mutationCounter++}`),
		snapshotState: (order) => ({
			orderNumber: order.orderNumber,
			name: order.name,
			items: [...order.items],
		}),
		updatesAreSupported: false,
	};
}

/** The store's unique-constraint signal, as a driver raises it. */
class UniqueViolation extends Error {
	constructor(readonly constraint: "orders_pkey" | "orders_order_number_key") {
		super(`duplicate key: ${constraint}`);
	}
}

const isDuplicateOrderId = (error: unknown): boolean =>
	error instanceof UniqueViolation && error.constraint === "orders_pkey";

type OrderVersionRead = (
	transaction: InMemoryTransaction,
	id: OrderId,
) => number | undefined;

/**
 * The reference flush: the store statements, with `versionedFlush` owning
 * the error branches of the OCC contract. `update` and `remove` report the
 * affected rows, like a SQL statement with a version predicate.
 * `currentVersion` and `isDuplicateIdentity` are parameters for the mutant
 * tests, which pass a defective one. A flush of your own states both in place.
 */
function flushOrder(
	db: InMemoryDb,
	currentVersion: OrderVersionRead = (_transaction, id) =>
		db.rows.get(id)?.version,
	isDuplicateIdentity: (error: unknown) => boolean = isDuplicateOrderId,
): OrderFlush {
	return versionedFlush({
		insert: (transaction: InMemoryTransaction, write) => {
			if (db.rows.has(write.aggregateIdentity.aggregateId)) {
				throw new UniqueViolation("orders_pkey");
			}
			const inserted = write.changes.value;
			if (!inserted) throw new Error("add produced an empty change set");
			const { orderNumber } = inserted.state;
			for (const { state } of db.rows.values()) {
				if (state.orderNumber === orderNumber) {
					throw new UniqueViolation("orders_order_number_key");
				}
			}
			transaction.mutated = true;
			db.rows.set(
				write.aggregateIdentity.aggregateId,
				structuredClone(inserted),
			);
		},
		isDuplicateIdentity,
		update: (transaction, write) => {
			if (
				db.rows.get(write.aggregateIdentity.aggregateId)?.version !==
				write.expectedVersion
			) {
				return 0;
			}
			transaction.mutated = true;
			if (!write.changes.empty && write.changes.value) {
				db.rows.set(
					write.aggregateIdentity.aggregateId,
					structuredClone(write.changes.value),
				);
			}
			return 1;
		},
		remove: (transaction, write) => {
			if (
				db.rows.get(write.aggregateIdentity.aggregateId)?.version !==
				write.expectedVersion
			) {
				return 0;
			}
			transaction.mutated = true;
			db.rows.delete(write.aggregateIdentity.aggregateId);
			return 1;
		},
		currentVersion,
	});
}

describe("repository contract test suite (in-memory reference adapter)", () => {
	const tests = createRepositoryContractTests(createInMemoryHarness());

	it("the full-capability reference harness has no skipped tests", () => {
		expect(tests.filter((t) => t.skipped)).toHaveLength(0);
	});

	it("puts the environment preflight first, so its named failure precedes every later proof", () => {
		expect(tests[0]?.name).toMatch(/^environment preflight/);
		expect(tests[0]?.skipped).toBeUndefined();
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("marks a test skipped when the harness does not prove a rule that applies - and a naive run() fails loud", async () => {
		const minimal = createInMemoryHarness();
		minimal.mutateVersionOnly = undefined;
		minimal.mutateChildCollection = undefined;
		minimal.createAggregateWithId = undefined;
		minimal.createAggregateWithBusinessKeyOf = undefined;
		minimal.snapshotState = undefined;
		minimal.removesAreVersionChecked = false;

		const minimalTests = createRepositoryContractTests(minimal);

		// A rule that applies to the repository stays in the suite: an
		// unproven guarantee surfaces as a skipped entry, never as a gap.
		expect(minimalTests).toHaveLength(tests.length);
		const skipped = minimalTests.filter((t) => t.skipped);
		expect(skipped.map((t) => t.skipped?.capability).sort()).toEqual([
			"createAggregateWithBusinessKeyOf",
			"createAggregateWithId",
			"mutateChildCollection",
			"mutateVersionOnly",
			"removesAreVersionChecked",
		]);
		// snapshotState widens the MANDATORY test, it does not gate one.

		// A binding that ignores `skipped` must fail loud, never pass as
		// a green no-op.
		await expect(skipped[0]?.run()).rejects.toThrow(
			/capability '.+' is not provided/,
		);
	});

	it("a deliberately upserting adapter opts out of the duplicate-insert test ALONE via insertsAreDuplicateChecked: false", () => {
		const upserting = createInMemoryHarness();
		upserting.insertsAreDuplicateChecked = false;

		const upsertingTests = createRepositoryContractTests(upserting);
		const skipped = upsertingTests.filter((t) => t.skipped);

		// Exactly one skip, named after the semantic capability.
		expect(skipped.map((t) => t.skipped?.capability)).toEqual([
			"insertsAreDuplicateChecked",
		]);
	});

	it("capabilities are captured at suite creation: mutating the harness afterwards does not flip tests", () => {
		const harness = createInMemoryHarness();
		const built = createRepositoryContractTests(harness);
		harness.mutateVersionOnly = undefined; // too late by design

		expect(built.filter((t) => t.skipped)).toHaveLength(0);
	});

	/**
	 * Mutant pinning: build the suite over the SAME wiring with a broken
	 * repository swapped in, and pin that the named test fails on the
	 * SPECIFIC assertion (not for any incidental reason).
	 */
	async function expectMutantFails(
		flushFor: OrderFlushFor,
		testNamePrefix: string,
		expectedFailure: RegExp,
	): Promise<void> {
		const mutantTest = createRepositoryContractTests(
			createInMemoryHarness(undefined, flushFor),
		).find((t) => t.name.startsWith(testNamePrefix));
		expect(mutantTest).toBeDefined();
		expect(mutantTest?.skipped).toBeUndefined();
		await expect(mutantTest?.run()).rejects.toThrow(expectedFailure);
	}

	const lastWriteWins: OrderFlushFor = (db) => (transaction, write) => {
		const change = write.changes.value;
		if (!change) return;
		transaction.mutated = true;
		db.rows.set(write.aggregateIdentity.aggregateId, structuredClone(change));
	};

	it("the suite EXPOSES a broken adapter: a repository without the version predicate fails the mandatory test", async () => {
		await expectMutantFails(
			lastWriteWins,
			"MANDATORY",
			/stale update must reject/,
		);
	});

	it("the suite EXPOSES an unpredicated delete: a stale delete that succeeds fails the stale-delete test", async () => {
		await expectMutantFails(
			(db) => {
				const reference = flushOrder(db);
				return (transaction, write) => {
					if (write.intent !== "remove") {
						return reference(transaction, write);
					}
					transaction.mutated = true;
					db.rows.delete(write.aggregateIdentity.aggregateId);
				};
			},
			"stale remove conflicts",
			/stale remove must reject/,
		);
	});

	/**
	 * Reads the version from the snapshot of the transaction, like a plain
	 * `SELECT` under MySQL `REPEATABLE READ`. The compare-and-set of `update`
	 * and `remove` still reads the current row.
	 */
	const versionReadFromSnapshot: OrderFlushFor = (db) =>
		flushOrder(
			db,
			(transaction, id) => transaction.snapshot.rows.get(id)?.version,
		);

	it.each(["MANDATORY stale update", "stale remove conflicts"])(
		"the suite EXPOSES a version read from the snapshot of the transaction: the %s proof names currentVersion",
		async (prefix) => {
			await expectMutantFails(
				versionReadFromSnapshot,
				prefix,
				/must have the reason stale_version, because another writer committed a new version; got version_unchanged\. currentVersion must read the current row, not the snapshot of the transaction/,
			);
		},
	);

	it("the suite EXPOSES a version read that reports another version than the stored one", async () => {
		await expectMutantFails(
			(db) =>
				flushOrder(
					db,
					(_transaction, id) => (db.rows.get(id)?.version ?? 0) + 10,
				),
			"MANDATORY",
			/the stale update conflict must name the version that the other writer committed in actualVersion \(expected 2, got 12\)/,
		);
	});

	it("the suite EXPOSES a stale update conflict behind an error that states retryable false", async () => {
		await expectMutantFails(
			(db) => {
				const reference = flushOrder(db);
				return async (transaction, write) => {
					try {
						await reference(transaction, write);
					} catch (error) {
						throw new ContractRepositoryPersistenceError(error);
					}
				};
			},
			"MANDATORY",
			/the stale update conflict must be retryable/,
		);
	});

	it("the suite EXPOSES a missing unique-violation mapping: an upserting insert fails the duplicate-insert test", async () => {
		await expectMutantFails(
			lastWriteWins,
			"duplicate add rejects",
			/duplicate add must reject/,
		);
	});

	const takenBusinessKeyProof = "an add with a taken business key rejects";

	it("the suite EXPOSES a classifier that takes each unique violation for a duplicate identity", async () => {
		await expectMutantFails(
			(db) =>
				flushOrder(db, undefined, (error) => error instanceof UniqueViolation),
			takenBusinessKeyProof,
			/must not reject with DuplicateAggregateError, because no aggregate with this identity exists; isDuplicateIdentity must check the constraint of the identity/,
		);
	});

	it("the suite EXPOSES a store without a unique constraint on the business key", async () => {
		await expectMutantFails(
			lastWriteWins,
			takenBusinessKeyProof,
			/the store needs a unique constraint on the business key/,
		);
	});

	/** An environment that serializes `run`, like a pool of one connection. */
	function serializing(
		harness: RepositoryContractHarness<ContractOrder, OrderEvent>,
		boundMs: number,
	): RepositoryContractHarness<ContractOrder, OrderEvent> {
		return {
			...harness,
			overlappingCallsBoundMs: boundMs,
			createEnvironment: async () => {
				const environment = await harness.createEnvironment();
				const enqueue = serializedCalls();
				return {
					...environment,
					run: (work) => enqueue(() => environment.run(work)),
				};
			},
		};
	}

	describe("against a serializing environment", () => {
		const boundMs = 50;
		const tests = createRepositoryContractTests(
			serializing(createInMemoryHarness(), boundMs),
		);
		const violation = new RegExp(
			`run must permit overlapping calls: a second run call did not complete within ${boundMs} ms`,
		);

		it("the environment preflight fails with the named requirement", async () => {
			await expect(tests[0]?.run()).rejects.toThrow(violation);
		});

		it.each(["MANDATORY stale update", "stale remove conflicts"])(
			"the %s proof fails with the same requirement instead of hanging",
			async (prefix) => {
				const proof = tests.find((t) => t.name.startsWith(prefix));
				expect(proof).toBeDefined();

				await expect(proof?.run()).rejects.toThrow(violation);
			},
		);
	});

	it("a stale-writer proof surfaces a load that fails before the writer holds, instead of hanging", async () => {
		const loadFails: RepoFactory = () => ({
			findById: () => Promise.reject(new Error("load failed")),
		});
		const proof = createRepositoryContractTests(
			createInMemoryHarness(loadFails),
		).find((t) => t.name.startsWith("MANDATORY stale update"));
		expect(proof).toBeDefined();

		await expect(proof?.run()).rejects.toThrow("load failed");
	});

	describe("append-only reference harness", () => {
		const appendOnlyTests = createRepositoryContractTests(
			createAppendOnlyInMemoryHarness(),
		);

		it("leaves out exactly the update proofs and the remove proofs, and skips nothing", () => {
			const appendOnlyNames = new Set(appendOnlyTests.map((t) => t.name));

			expect(
				tests.map((t) => t.name).filter((name) => !appendOnlyNames.has(name)),
			).toEqual([
				"MANDATORY stale update: writer B conflicts after writer A commits and persists nothing",
				"an unchanged explicit update is safe and emits no event",
				"version-only change still persists (skip-save must not desync the OCC baseline)",
				"nested collection changes survive the adapter change-set projection",
				"remove tombstones the identity and physically removes at commit",
				"stale remove conflicts and cannot delete a concurrent update",
			]);
			expect(appendOnlyTests).toHaveLength(tests.length - 6);
			expect(appendOnlyTests.filter((t) => t.skipped)).toEqual([]);
		});

		it("keeps the duplicate-add proof, the concurrency proof of an append-only port", () => {
			const duplicateAdd = appendOnlyTests.find((t) =>
				t.name.startsWith("duplicate add rejects"),
			);
			expect(duplicateAdd).toBeDefined();
			expect(duplicateAdd?.skipped).toBeUndefined();
		});

		it("fails instead of skipping the duplicate-add proof when the harness withholds createAggregateWithId", async () => {
			const harness = createAppendOnlyInMemoryHarness();
			harness.createAggregateWithId = undefined;
			const duplicateAdd = createRepositoryContractTests(harness).find((t) =>
				t.name.startsWith("duplicate add rejects"),
			);

			expect(duplicateAdd).toBeDefined();
			expect(duplicateAdd?.skipped).toBeUndefined();
			await expect(duplicateAdd?.run()).rejects.toThrow(
				/append-only harness must provide createAggregateWithId/,
			);
		});

		for (const test of appendOnlyTests) {
			(test.skipped ? it.skip : it)(test.name, test.run);
		}
	});
});

describe("the declaration check of a repository contract harness", () => {
	const DECLARATION_CHECK =
		"the harness declares the update and remove that the repository has";
	const declarationCheck = (
		harness: RepositoryContractHarness<ContractOrder, OrderEvent>,
	) =>
		createRepositoryContractTests(harness).find(
			(t) => t.name === DECLARATION_CHECK,
		);

	it("runs as the second test, right after the environment preflight", () => {
		const tests = createRepositoryContractTests(createInMemoryHarness());

		expect(tests[1]?.name).toBe(DECLARATION_CHECK);
	});

	it("fails when the harness declares no update for a repository with update", async () => {
		const harness = createInMemoryHarness();
		harness.updatesAreSupported = false;

		await expect(declarationCheck(harness)?.run()).rejects.toThrow(
			/updatesAreSupported/,
		);
	});

	it("fails when the harness declares update for a repository without update", async () => {
		const harness = createAppendOnlyInMemoryHarness();
		harness.updatesAreSupported = true;

		await expect(declarationCheck(harness)?.run()).rejects.toThrow(
			/updatesAreSupported/,
		);
	});

	it("fails when the harness declares no remove for a repository with remove", async () => {
		const harness = createInMemoryHarness();
		harness.removesAreSupported = false;

		await expect(declarationCheck(harness)?.run()).rejects.toThrow(
			/removesAreSupported/,
		);
	});

	it("fails when the harness declares remove for a repository without remove", async () => {
		const harness = createAppendOnlyInMemoryHarness();
		harness.removesAreSupported = true;

		await expect(declarationCheck(harness)?.run()).rejects.toThrow(
			/removesAreSupported/,
		);
	});
});
