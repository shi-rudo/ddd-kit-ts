import {
	type AggregateConfig,
	type AggregateIdentity,
	AggregateNotFoundError,
	type DomainEvent,
	defineRepository,
	EventSourcedAggregate,
	type Id,
	InfrastructureError,
	type PersistenceModel,
	Projector,
	type Repository,
	type RepositoryTracking,
	readStreamPages,
	reconstituteAggregateFromStreamPages,
	toVersion,
	UnitOfWork,
	type UnstampedDomainEventOf,
	versionAtLoad,
} from "@shirudo/ddd-kit";
import { InMemoryProjectionCheckpointStore } from "@shirudo/ddd-kit/testing";
import { describe, expect, it } from "vite-plus/test";
import { PgEventStore } from "../src/pg-event-store";
import { PgOutbox } from "../src/pg-outbox";
import { fromPgPool } from "../src/pg-pool-executor";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { fromPg } from "../src/pg-query-executor";
import { PgSnapshotStore } from "../src/pg-snapshot-store";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { openIsolatedSchema } from "./isolated-schema";

type CustomerId = Id<"CustomerId">;
type CustomerEvent =
	| DomainEvent<"CustomerRegistered", { name: string }>
	| DomainEvent<"CustomerErased", Record<string, never>>;
type CustomerState = { readonly name: string };

const customerStream = (id: CustomerId): AggregateIdentity<CustomerId> => ({
	aggregateType: "Customer",
	aggregateId: id,
});

class Customer extends EventSourcedAggregate<
	CustomerState,
	CustomerId,
	CustomerEvent
> {
	protected readonly aggregateType = "Customer";

	protected constructor(
		id: CustomerId,
		state: CustomerState = { name: "" },
		config?: AggregateConfig<CustomerState>,
	) {
		super(id, state, config);
	}

	static register(id: CustomerId, name: string): Customer {
		const customer = new Customer(id);
		customer.apply(customer.createEvent("CustomerRegistered", { name }));
		return customer;
	}

	static bare(id: CustomerId): Customer {
		return new Customer(id);
	}

	recordErasure(): void {
		this.apply(this.createEvent("CustomerErased", {}));
	}

	protected readonly folds = {
		CustomerRegistered: (
			_state: CustomerState,
			event: UnstampedDomainEventOf<
				Extract<CustomerEvent, { type: "CustomerRegistered" }>
			>,
		): CustomerState => ({ name: event.payload.name }),
		CustomerErased: (): CustomerState => ({ name: "" }),
	};
}

const persistence: PersistenceModel<Customer, number, number | undefined> = {
	capture: (customer) => customer.version,
	changes: (baseline, customer, lifecycle) =>
		lifecycle === "loaded" && baseline === customer.version
			? undefined
			: customer.version,
	isEmpty: (change) => change === undefined,
};

class ErasureTestError extends InfrastructureError<"ERASURE_TEST"> {
	constructor(cause: unknown) {
		super({ code: "ERASURE_TEST", message: "The store failed", cause });
	}
}

class PgCustomerReadAdapter {
	constructor(
		private readonly store: PgEventStore<CustomerEvent>,
		private readonly tracking: RepositoryTracking<Customer>,
	) {}

	async findById(id: CustomerId): Promise<Customer | undefined> {
		const read = await readStreamPages(this.store, customerStream(id), {
			limit: 10,
		});
		if (!read.reachable) return undefined;
		const loaded = await reconstituteAggregateFromStreamPages(
			() => Customer.bare(id),
			read,
		);
		if (loaded.isErr()) throw loaded.error;
		return this.tracking.trackLoaded(loaded.value);
	}

	async getById(id: CustomerId): Promise<Customer> {
		const customer = await this.findById(id);
		if (customer === undefined) {
			throw new AggregateNotFoundError({ identity: customerStream(id) });
		}
		return customer;
	}
}

describe("the erasure of an event-sourced aggregate on PostgreSQL", () => {
	it("deletes the stream, the snapshot, and every outbox record of the aggregate, and a projector receives the erasure event without a gap", async () => {
		const database = await openIsolatedSchema();
		await database.applySql("event-stream.sql");
		await database.applySql("outbox.sql");
		await database.applySql("snapshot.sql");
		const outbox = new PgOutbox<CustomerEvent>({ pool: database.pool });
		const projected: string[] = [];
		const projector = new Projector<CustomerEvent, undefined>({
			scope: { transactional: (fn) => fn(undefined) },
			checkpoints: new InMemoryProjectionCheckpointStore(),
			projection: {
				name: "customer-list",
				apply: async (_ctx, event) => {
					projected.push(event.type);
				},
				truncate: async () => {
					projected.length = 0;
				},
			},
		});
		const unitOfWork = () =>
			new UnitOfWork({
				scope: new PgTransactionScope(database.pool),
				outbox,
				repositories: {
					customers: defineRepository<Repository<Customer, CustomerId>>()({
						aggregate: Customer,
						persistence,
						physicalRemoval: true,
						create: (executor: PgQueryExecutor, tracking) =>
							new PgCustomerReadAdapter(
								new PgEventStore<CustomerEvent>(executor),
								tracking,
							),
						flush: async (executor: PgQueryExecutor, write) => {
							const store = new PgEventStore<CustomerEvent>(executor);
							const expectedVersion = write.expectedVersion ?? 0;
							if (write.intent === "remove") {
								await new PgSnapshotStore(executor).endSnapshots(
									write.aggregateIdentity,
								);
								return store.removeStream(write.aggregateIdentity, {
									expectedVersion,
								});
							}
							return store.append(
								write.aggregateIdentity,
								write.events as ReadonlyArray<CustomerEvent>,
								{ expectedVersion },
							);
						},
						mapError: (error) =>
							error instanceof InfrastructureError
								? error
								: new ErasureTestError(error),
					}),
				},
			});
		const id = "customer-1" as CustomerId;
		await unitOfWork().run(async ({ repositories }) => {
			repositories.customers.add(Customer.register(id, "Ada"));
		});
		const snapshots = new PgSnapshotStore<CustomerState>(
			fromPgPool(database.pool),
		);
		const saveSnapshot = () =>
			snapshots.save(customerStream(id), {
				state: { name: "Ada" },
				version: toVersion(1),
				snapshotAt: new Date("2026-01-05T10:20:30.456Z"),
			});
		await saveSnapshot();
		const registered = await outbox.getPending(10);
		await projector.project(registered);
		await outbox.markDispatched(registered.map((record) => record.dispatchId));

		await unitOfWork().run(async ({ repositories }) => {
			const customer = await repositories.customers.getById(id);
			customer.recordErasure();
			repositories.customers.remove(customer, {
				expectedVersion: versionAtLoad,
			});
		});
		await saveSnapshot();
		const erased = await outbox.getPending(10);
		await projector.project(erased);
		await outbox.markDispatched(erased.map((record) => record.dispatchId));

		const client = await database.pool.connect();
		const read = await new PgEventStore<CustomerEvent>(
			fromPg(client),
		).readStream(customerStream(id), { limit: 10 });
		client.release();
		expect(read.exists).toBe(false);
		expect(projected).toEqual(["CustomerRegistered", "CustomerErased"]);
		const stored = await database.pool.query(
			`SELECT
				(SELECT count(*)::int FROM ddd_kit_event_stream) AS events,
				(SELECT count(*)::int FROM ddd_kit_outbox) AS records,
				(SELECT count(state)::int FROM ddd_kit_snapshot) AS snapshots,
				(SELECT bool_and(ended) FROM ddd_kit_outbox_source_head) AS ended`,
		);
		expect(stored.rows[0]).toEqual({
			events: 0,
			records: 0,
			snapshots: 0,
			ended: true,
		});
		await database.teardown();
	});
});
