// @ts-expect-error Node's util exists in the test runtime; the package stays Node-type-free.
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vite-plus/test";
import type { Aggregate, Version } from "../../domain/aggregate/aggregate";
import { pendingEventLifecycleReadViewFor } from "../../domain/aggregate/pending-event-lifecycle";
import { StateStoredAggregate } from "../../domain/aggregate/state-stored-aggregate";
import {
	type AnyDomainEvent,
	buildUnstampedDomainEvent,
	createDomainEvent,
	createDomainEventFactory,
	type DomainEvent,
} from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import {
	ConcurrencyConflictError,
	ExpectedVersionMismatchError,
	InfrastructureError,
	type KitWiringError,
} from "../../errors/kit-errors";
import type { EventCommitCandidate } from "../../messaging/committed-event";
import type {
	EventBus,
	PublishChain,
	PublishOptions,
} from "../../messaging/event-bus/ports";
import { InMemoryOutbox } from "../../messaging/outbox/outbox";
import type { Outbox } from "../../messaging/outbox/ports";
import type { AggregateClass } from "../../persistence/repository/identity-map";
import type { PersistenceModel } from "../../persistence/repository/persistence-model";
import { versionAtLoad } from "../../persistence/repository/repository";
import { RetryingTransactionScope } from "../../persistence/repository/retrying-scope";
import type { TransactionScope } from "../../persistence/repository/scope";
import { recordingOutbox } from "../../testing/recording-outbox";
import { unattributedAggregate } from "../../testing/unattributed-aggregate";
import {
	type AggregateTrackingReason,
	CommitError,
	invalidFlushStatementError,
	RollbackError,
} from "./errors";
import type {
	AggregatePersistenceWrite,
	RepositoryTracking,
} from "./persistence-contract";
import {
	type AggregateWriteRegistration,
	defineRepository as defineExplicitRepository,
	type PhysicalRemovalRegistration,
	type RepositoryDefinition,
	type RepositoryDefinitionOptions,
	UnitOfWork,
} from "./unit-of-work";

type TestEvent = DomainEvent<"OrderCreated", { orderId: string }>;
type TestId = Id<"TestId">;

/** The version the kit acknowledged as persisted; undefined until a commit. */
function persistedVersionOf(aggregate: object): Version | undefined {
	return pendingEventLifecycleReadViewFor(aggregate)?.persistedVersion();
}

class MockAggregate extends StateStoredAggregate<
	Readonly<Record<string, never>>,
	TestId,
	TestEvent
> {
	protected readonly aggregateType = "MockOrder";

	constructor(id: string, events: TestEvent[]) {
		super(id as TestId, {});
		this.setVersion(1 as Version);
		for (const event of events) this.addDomainEvent(event);
	}

	public change(event?: TestEvent): void {
		this.setState(this.state, event);
	}

	/** Records a decision the shell has NOT yet stamped via stampPendingEvents. */
	public changeWithUnstampedEvent(orderId: string): void {
		this.setState(this.state, this.createEvent("OrderCreated", { orderId }));
	}
}

function createMockAggregate(
	id: string,
	events: TestEvent[] = [],
): MockAggregate {
	return new MockAggregate(id, events);
}

/** A MockOrder as an instance from another package copy. */
function unstampedOrder(events: TestEvent[]): MockAggregate {
	return unattributedAggregate(
		"x" as TestId,
		"MockOrder",
		events,
	) as unknown as MockAggregate;
}

function testEvent(orderId: string): TestEvent {
	return createDomainEvent(
		"OrderCreated",
		{ orderId },
		{ aggregateId: orderId, aggregateType: "MockOrder" },
	);
}

function createMockScope(): TransactionScope<undefined> {
	return {
		transactional: <T>(fn: (_ctx: undefined) => Promise<T>) => fn(undefined),
	};
}

function createMockBus(): EventBus<TestEvent> & { published: TestEvent[][] } {
	const published: TestEvent[][] = [];
	return {
		published,
		publish: async (events) => {
			published.push([...events]);
		},
		subscribe: () => () => {},
		subscribeAll: () => () => {},
		subscribeMany: () => () => {},
		once: () => new Promise(() => {}),
		close: () => {},
	};
}

/** Minimal UoW-style repository: writes only register lifecycle intent. */
class FakeOrderRepository {
	constructor(
		public readonly tx: unknown,
		private readonly tracking: RepositoryTracking<MockAggregate>,
	) {}

	trackLoaded(aggregate: MockAggregate): MockAggregate {
		return this.tracking.trackLoaded(aggregate);
	}
}

function versionPersistenceModel<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
>(): PersistenceModel<TAggregate, Version, Version | undefined> {
	return {
		capture: (aggregate) => aggregate.version,
		changes: (baseline, aggregate) =>
			baseline === aggregate.version ? undefined : aggregate.version,
		isEmpty: (change) => change === undefined,
	};
}

class TestRepositoryError extends InfrastructureError<"TEST_REPOSITORY_ERROR"> {
	constructor(cause: unknown) {
		super({
			code: "TEST_REPOSITORY_ERROR",
			message: "The test repository failed",
			cause,
		});
	}
}

function mapTestRepositoryError(error: unknown): InfrastructureError {
	return error instanceof InfrastructureError
		? error
		: new TestRepositoryError(error);
}

type TestRepositoryPort<
	TRepository extends object,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TRemoval extends boolean,
> = Omit<TRepository, "add" | "update" | "remove"> &
	AggregateWriteRegistration<TAggregate> &
	(TRemoval extends true ? PhysicalRemovalRegistration<TAggregate> : object);

type TestRepositoryDefinitionOptions<
	TCtx,
	TRepository extends object,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TBaseline,
	TChangeSet,
	TRemoval extends boolean,
> = Omit<
	RepositoryDefinitionOptions<
		TCtx,
		TestRepositoryPort<TRepository, TAggregate, TRemoval>,
		TAggregate,
		TBaseline,
		TChangeSet,
		TRemoval
	>,
	"mapError"
> & {
	readonly mapError?: RepositoryDefinitionOptions<
		TCtx,
		TestRepositoryPort<TRepository, TAggregate, TRemoval>,
		TAggregate,
		TBaseline,
		TChangeSet,
		TRemoval
	>["mapError"];
	readonly create: (
		transaction: TCtx,
		tracking: RepositoryTracking<TAggregate>,
	) => TRepository;
};

/** Keeps behavior-focused fixtures terse; the public port contract has its own tests. */
function defineTestRepository<
	TCtx,
	TRepository extends object,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TBaseline,
	TChangeSet,
	TRemoval extends boolean = false,
>(
	definition: TestRepositoryDefinitionOptions<
		TCtx,
		TRepository,
		TAggregate,
		TBaseline,
		TChangeSet,
		TRemoval
	>,
): RepositoryDefinition<
	TCtx,
	TestRepositoryPort<TRepository, TAggregate, TRemoval>,
	TAggregate,
	TBaseline,
	TChangeSet,
	TRemoval
> {
	const build = defineExplicitRepository<
		TestRepositoryPort<TRepository, TAggregate, TRemoval>
	>() as unknown as (
		options: RepositoryDefinitionOptions<
			TCtx,
			TestRepositoryPort<TRepository, TAggregate, TRemoval>,
			TAggregate,
			TBaseline,
			TChangeSet,
			TRemoval
		>,
	) => RepositoryDefinition<
		TCtx,
		TestRepositoryPort<TRepository, TAggregate, TRemoval>,
		TAggregate,
		TBaseline,
		TChangeSet,
		TRemoval
	>;
	return build({
		...definition,
		mapError: definition.mapError ?? mapTestRepositoryError,
	});
}

function createUow(overrides?: {
	scope?: TransactionScope<undefined>;
	outbox?: Outbox<TestEvent>;
	bus?: EventBus<TestEvent>;
	flush?: (
		transaction: undefined,
		write: AggregatePersistenceWrite<MockAggregate, Version | undefined>,
	) => Promise<void>;
	onTracking?: (tracking: RepositoryTracking<MockAggregate>) => void;
	onPersisted?: (aggregate: Aggregate<Id<string>, TestEvent>) => Promise<void>;
}) {
	const outbox = overrides?.outbox ?? recordingOutbox<TestEvent>();
	const bus = overrides?.bus ?? createMockBus();
	const scope = overrides?.scope ?? createMockScope();
	const uow = new UnitOfWork({
		scope,
		outbox,
		bus,
		onPersisted: overrides?.onPersisted,
		repositories: {
			orders: defineTestRepository({
				aggregate: MockAggregate,
				persistence: versionPersistenceModel<MockAggregate>(),
				physicalRemoval: true,
				flush: async (tx: undefined, write) => {
					await overrides?.flush?.(tx, write);
				},
				create: (tx: undefined, tracking) => {
					overrides?.onTracking?.(tracking);
					return new FakeOrderRepository(tx, tracking);
				},
			}),
		},
	});
	return { uow, outbox, bus, scope };
}

/** Expected persistence envelope for one collected event. */
function stamped(
	event: TestEvent,
	aggregateVersion = 1,
	commitSequence = 0,
): EventCommitCandidate<TestEvent> {
	return {
		event,
		source: {
			aggregateId: event.aggregateId ?? event.payload.orderId,
			aggregateType: event.aggregateType ?? "MockOrder",
		},
		position: {
			aggregateVersion,
			commitSequence,
			commitSize: 1,
		},
	};
}

async function expectTrackingFailure(
	execution: Promise<unknown>,
	reason: AggregateTrackingReason,
): Promise<void> {
	const rejection = await execution.then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
	expect(rejection).toMatchObject({
		code: "AGGREGATE_TRACKING",
		category: "WIRING",
		retryable: false,
		details: {
			reason,
			identity: {
				aggregateType: expect.any(String),
				aggregateId: expect.any(String),
			},
		},
	});
}

describe("UnitOfWork", () => {
	describe("v3 aggregate tracking", () => {
		it("derives adapter changes at flush while preserving event-only commits", async () => {
			type State = Readonly<{ value: number }>;
			class ProjectedAggregate extends StateStoredAggregate<
				State,
				TestId,
				TestEvent
			> {
				protected readonly aggregateType = "ProjectedAggregate";

				constructor(id: TestId, value: number) {
					super(id, { value });
					this.setVersion(1 as Version);
				}

				get persistenceValue(): number {
					return this.state.value;
				}

				changeValue(value: number): void {
					this.setState({ value });
				}

				changePersistenceOnly(value: number): void {
					this.setStateWithoutVersionBump({ value });
				}

				announce(event: TestEvent): void {
					this.setState(this.state, event);
				}
			}

			type Change = number | undefined;
			const derived: Change[] = [];
			const writes: AggregatePersistenceWrite<ProjectedAggregate, Change>[] =
				[];
			const model: PersistenceModel<ProjectedAggregate, number, Change> = {
				capture: (aggregate) => aggregate.persistenceValue,
				changes: (baseline, aggregate) => {
					const change =
						baseline === aggregate.persistenceValue
							? undefined
							: aggregate.persistenceValue;
					derived.push(change);
					return change;
				},
				isEmpty: (change) => change === undefined,
			};
			const stateOnly = new ProjectedAggregate("state" as TestId, 1);
			const eventOnly = new ProjectedAggregate("event" as TestId, 1);
			const unregisteredState = new ProjectedAggregate(
				"unregistered" as TestId,
				1,
			);
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "event" },
				{ aggregateId: "event", aggregateType: "ProjectedAggregate" },
			);
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					projected: defineTestRepository({
						aggregate: ProjectedAggregate,
						persistence: model,
						flush: async (_tx: undefined, write) => {
							writes.push(write);
						},
						create: (_tx: undefined, tracking) => ({
							load: (aggregate: ProjectedAggregate) =>
								tracking.trackLoaded(aggregate),
						}),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				repositories.projected.load(stateOnly);
				stateOnly.changeValue(2);
				repositories.projected.update(stateOnly, {
					expectedVersion: versionAtLoad,
				});

				repositories.projected.load(eventOnly);
				eventOnly.announce(event);
				repositories.projected.update(eventOnly, {
					expectedVersion: versionAtLoad,
				});
			});

			expect(derived).toContain(2);
			expect(derived).toContain(undefined);
			expect(writes).toHaveLength(2);
			expect(writes[0]).toMatchObject({
				intent: "update",
				aggregateIdentity: { aggregateId: "state" },
				expectedVersion: 1,
				version: 2,
				changes: { value: 2, empty: false },
				events: [],
			});
			expect(writes[1]).toMatchObject({
				intent: "update",
				aggregateIdentity: { aggregateId: "event" },
				expectedVersion: 1,
				version: 2,
				changes: { value: undefined, empty: true },
				events: [event],
			});
			expect(Object.isFrozen(writes[0])).toBe(true);
			expect(Object.isFrozen(writes[0]?.events)).toBe(true);
			expect(outbox.added).toEqual([[stamped(event, 2)]]);

			const unregistered = await uow
				.run(async ({ repositories }) => {
					repositories.projected.load(unregisteredState);
					unregisteredState.changePersistenceOnly(2);
				})
				.catch((error: unknown) => error);
			expect(unregistered).toMatchObject({ code: "UNREGISTERED_CHANGES" });
			expect(unregistered).toMatchObject({
				details: { identity: unregisteredState.aggregateIdentity },
			});
		});

		it("flushes writes in registration order rather than load order", async () => {
			const firstLoaded = createMockAggregate("first-loaded");
			const secondLoaded = createMockAggregate("second-loaded");
			const flushed: string[] = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						create: (_tx: undefined, tracking) =>
							new FakeOrderRepository(undefined, tracking),
						flush: async (_tx: undefined, write) => {
							flushed.push(write.aggregateIdentity.aggregateId);
						},
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(firstLoaded);
				repositories.orders.trackLoaded(secondLoaded);
				secondLoaded.change();
				repositories.orders.update(secondLoaded, {
					expectedVersion: versionAtLoad,
				});
				firstLoaded.change();
				repositories.orders.update(firstLoaded, {
					expectedVersion: versionAtLoad,
				});
			});

			expect(flushed).toEqual(["second-loaded", "first-loaded"]);
		});

		it("flushes no write when a loaded aggregate changed without a write intent", async () => {
			const registered = createMockAggregate("registered");
			const forgotten = createMockAggregate("forgotten");
			const flushed: string[] = [];
			const { uow } = createUow({
				flush: async (_tx, write) => {
					flushed.push(write.aggregateIdentity.aggregateId);
				},
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(registered);
					repositories.orders.trackLoaded(forgotten);
					registered.change();
					repositories.orders.update(registered, {
						expectedVersion: versionAtLoad,
					});
					forgotten.change();
				})
				.catch((error: unknown) => error);

			expect(rejection).toMatchObject({
				code: "UNREGISTERED_CHANGES",
				details: { identity: forgotten.aggregateIdentity },
			});
			expect(flushed).toEqual([]);
		});

		it("reports the unregistered change, not the failure of a flush", async () => {
			const registered = createMockAggregate("registered");
			const forgotten = createMockAggregate("forgotten");
			const { uow } = createUow({
				flush: async () => {
					throw new Error("the flush failed");
				},
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(registered);
					repositories.orders.trackLoaded(forgotten);
					registered.change();
					repositories.orders.update(registered, {
						expectedVersion: versionAtLoad,
					});
					forgotten.change();
				})
				.catch((error: unknown) => error);

			expect(rejection).toMatchObject({ code: "UNREGISTERED_CHANGES" });
		});

		it("flushes no write of any aggregate when one changed after its registration", async () => {
			const unchanged = createMockAggregate("unchanged");
			const changedLate = createMockAggregate("changed-late");
			const flushed: string[] = [];
			const { uow } = createUow({
				flush: async (_tx, write) => {
					flushed.push(write.aggregateIdentity.aggregateId);
				},
			});

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(unchanged);
					repositories.orders.trackLoaded(changedLate);
					unchanged.change();
					repositories.orders.update(unchanged, {
						expectedVersion: versionAtLoad,
					});
					changedLate.change();
					repositories.orders.update(changedLate, {
						expectedVersion: versionAtLoad,
					});
					changedLate.change();
				}),
				"mutated_after_registration",
			);
			expect(flushed).toEqual([]);
		});

		it("rolls back when an aggregate changes while its flush is in flight", async () => {
			const aggregate = createMockAggregate("order-1");
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						create: (_tx: undefined, tracking) =>
							new FakeOrderRepository(undefined, tracking),
						flush: async () => {
							aggregate.change(testEvent("order-1"));
						},
					}),
				},
			});

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(aggregate);
				}),
				"mutated_after_registration",
			);
			expect(outbox.added).toHaveLength(0);
			expect(persistedVersionOf(aggregate)).toBeUndefined();
		});

		it("captures the expected version when an aggregate is loaded", async () => {
			const { uow } = createUow();
			const aggregate = createMockAggregate("o-1");

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					return undefined;
				}),
			).rejects.toMatchObject({ code: "UNREGISTERED_CHANGES" });
		});

		it("registers add and update intent without performing durable I/O", async () => {
			const { uow } = createUow();
			const fresh = createMockAggregate("new-1");
			const loaded = createMockAggregate("loaded-1");

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(fresh);
					repositories.orders.trackLoaded(loaded);
					loaded.change();
					repositories.orders.update(loaded, {
						expectedVersion: versionAtLoad,
					});
					return "registered";
				}),
			).resolves.toBe("registered");
		});

		it.each(["add", "update", "remove"] as const)(
			"rejects an adapter that defines its own %s",
			async (operation) => {
				const uow = new UnitOfWork({
					scope: createMockScope(),
					outbox: recordingOutbox<TestEvent>(),
					repositories: {
						orders: defineTestRepository({
							aggregate: MockAggregate,
							persistence: versionPersistenceModel<MockAggregate>(),
							physicalRemoval: true,
							flush: async () => {},
							// Typed as a bare object to reach the runtime check that
							// guards JavaScript adapters.
							create: (): object => ({ [operation]: () => undefined }),
						}),
					},
				});

				const rejection = await uow
					.run(async () => undefined)
					.then(
						() => "ran",
						(error: unknown) => error,
					);

				expect(rejection).toMatchObject({ code: "INVALID_REPOSITORY_ADAPTER" });
				expect(rejection).toMatchObject({
					code: "INVALID_REPOSITORY_ADAPTER",
					details: {
						repository: "orders",
						reason: "defines_lifecycle_operation",
						operation,
					},
				});
			},
		);

		it("rejects an adapter that inherits update from its class", async () => {
			class UpdatingAdapter {
				update(): void {}
			}
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (): object => new UpdatingAdapter(),
					}),
				},
			});

			await expect(uow.run(async () => undefined)).rejects.toMatchObject({
				details: { reason: "defines_lifecycle_operation", operation: "update" },
			});
		});

		it("installs no remove without physical removal", async () => {
			const event = testEvent("o-1");
			const aggregate = createMockAggregate("o-1", [event]);
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => ({}),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				const registration: void = repositories.orders.add(aggregate);
				expect(registration).toBeUndefined();
				expect("remove" in repositories.orders).toBe(false);
				// @ts-expect-error physical removal stays absent without an explicit opt-in
				expect(repositories.orders.remove).toBeUndefined();
			});

			expect(outbox.added).toEqual([[stamped(event)]]);
			expect(persistedVersionOf(aggregate)).toBe(aggregate.version);
		});

		it("installs no update for an append-only definition", async () => {
			const event = testEvent("o-1");
			const aggregate = createMockAggregate("o-1", [event]);
			const outbox = recordingOutbox<TestEvent>();
			const flushedIntents: string[] = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					receipts: defineExplicitRepository<{
						add(aggregate: MockAggregate): void;
					}>()({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						appendOnly: true,
						create: () => ({}),
						flush: async (_transaction: undefined, write) => {
							flushedIntents.push(write.intent);
						},
						mapError: mapTestRepositoryError,
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				repositories.receipts.add(aggregate);
				expect("update" in repositories.receipts).toBe(false);
				expect("remove" in repositories.receipts).toBe(false);
				// @ts-expect-error an append-only facade declares no update
				expect(repositories.receipts.update).toBeUndefined();
			});

			expect(flushedIntents).toEqual(["add"]);
			expect(outbox.added).toEqual([[stamped(event)]]);
		});

		describe("a loaded append-only aggregate", () => {
			function createAppendOnlyUow() {
				return new UnitOfWork({
					scope: createMockScope(),
					outbox: recordingOutbox<TestEvent>(),
					repositories: {
						receipts: defineExplicitRepository<{
							trackLoaded(aggregate: MockAggregate): MockAggregate;
							add(aggregate: MockAggregate): void;
						}>()({
							aggregate: MockAggregate,
							persistence: versionPersistenceModel<MockAggregate>(),
							appendOnly: true,
							create: (tx: undefined, tracking) =>
								new FakeOrderRepository(tx, tracking),
							flush: async () => {},
							mapError: mapTestRepositoryError,
						}),
					},
				});
			}

			it("names the append-only rule instead of update when it changes", async () => {
				const aggregate = createMockAggregate("o-1");

				const rejection = await createAppendOnlyUow()
					.run(async ({ repositories }) => {
						repositories.receipts.trackLoaded(aggregate);
						aggregate.change();
					})
					.then(
						() => undefined,
						(error: unknown) => error,
					);

				expect(rejection).toMatchObject({ code: "UNREGISTERED_CHANGES" });
				expect((rejection as Error).message).toContain("append-only");
				expect((rejection as Error).message).not.toContain("repository.update");
			});

			it("names the append-only rule instead of update when it is added again", async () => {
				const aggregate = createMockAggregate("o-1");

				const rejection = await createAppendOnlyUow()
					.run(async ({ repositories }) => {
						repositories.receipts.trackLoaded(aggregate);
						repositories.receipts.add(aggregate);
					})
					.then(
						() => undefined,
						(error: unknown) => error,
					);

				expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
				expect(rejection).toMatchObject({
					details: { reason: "loaded_as_new" },
				});
				expect((rejection as Error).message).toContain("append-only");
				expect((rejection as Error).message).not.toContain("Use update");
			});
		});

		it("does not flush when commit registration rejects and the caller catches it", async () => {
			const lookalike = {
				id: "lookalike-1" as TestId,
				version: 1 as Version,
				pendingEvents: [],
			} as unknown as MockAggregate;
			let flushCalls = 0;
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						create: () => ({}),
						flush: async () => {
							flushCalls += 1;
						},
					}),
				},
			});

			await expect(
				uow.run(async ({ repositories }) => {
					expect(() => repositories.orders.add(lookalike)).toThrow(
						expect.objectContaining({ code: "UNMANAGED_INSTANCE" }),
					);
					return "continued";
				}),
			).resolves.toBe("continued");

			expect(flushCalls).toBe(0);
		});

		it("rejects update for an aggregate that was not loaded", async () => {
			const { uow } = createUow();

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.update(createMockAggregate("o-1"), {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
				"not_loaded",
			);
		});

		it("rejects add for an aggregate that was loaded", async () => {
			const { uow } = createUow();
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.add(aggregate);
					return undefined;
				}),
				"loaded_as_new",
			);
		});

		it("rejects add of a second instance with the identity of a loaded aggregate", async () => {
			const { uow } = createUow();

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(createMockAggregate("o-1"));
					repositories.orders.add(createMockAggregate("o-1"));
					return undefined;
				}),
				"identity_already_tracked",
			);
		});

		it("rejects add of a second new instance with the same identity", async () => {
			const { uow } = createUow();

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(createMockAggregate("o-1"));
					repositories.orders.add(createMockAggregate("o-1"));
					return undefined;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: {
					operation: "add",
					reason: "identity_already_tracked",
					registeredIntent: "add",
				},
			});
		});

		it("rejects adding one aggregate instance through two repository definitions", async () => {
			const aggregate = createMockAggregate("o-1");
			let flushCalls = 0;
			const definition = () =>
				defineTestRepository({
					aggregate: MockAggregate,
					persistence: versionPersistenceModel<MockAggregate>(),
					create: () => ({}),
					flush: async () => {
						flushCalls += 1;
					},
				});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					primary: definition(),
					secondary: definition(),
				},
			});

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.primary.add(aggregate);
					repositories.secondary.add(aggregate);
				}),
				"different_repository",
			);
			expect(flushCalls).toBe(0);
		});

		it("rejects loading one instance through two repository definitions as different_repository", async () => {
			const aggregate = createMockAggregate("o-1");
			const definition = () =>
				defineTestRepository({
					aggregate: MockAggregate,
					persistence: versionPersistenceModel<MockAggregate>(),
					create: (_tx: undefined, tracking) => ({
						trackLoaded: (loaded: MockAggregate) =>
							tracking.trackLoaded(loaded),
					}),
					flush: async () => {},
				});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					primary: definition(),
					secondary: definition(),
				},
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.primary.trackLoaded(aggregate);
					repositories.secondary.trackLoaded(aggregate);
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			// The violation is repository ownership during a LOAD, not a
			// write registration of an unloaded aggregate.
			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: { reason: "different_repository", operation: "load" },
			});
		});

		it("a failed add leaves no phantom in the identity map", async () => {
			const rejected = createMockAggregate("o-1");
			const captureFailure = new Error("capture failed");
			let tracking!: RepositoryTracking<MockAggregate>;
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						// The capture runs after the identity map registered the instance.
						persistence: {
							...versionPersistenceModel<MockAggregate>(),
							capture: (order) => {
								if (order === rejected) throw captureFailure;
								return order.version;
							},
						},
						physicalRemoval: true,
						flush: async () => {},
						create: (tx: undefined, captured) => {
							tracking = captured;
							return new FakeOrderRepository(tx, captured);
						},
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				expect(() => repositories.orders.add(rejected)).toThrow(captureFailure);
				// Rolled back: findById must not serve the failed instance.
				expect(
					tracking.identityMap.get(MockAggregate, "o-1" as TestId),
				).toBeUndefined();
				// No tombstone either: the id stays usable for a real aggregate.
				repositories.orders.add(createMockAggregate("o-1"));
				return undefined;
			});
		});

		it.each(["trackLoaded", "update", "remove"] as const)(
			"%s rejects an instance the kit does not manage before it tracks it",
			async (operation) => {
				let tracking!: RepositoryTracking<MockAggregate>;
				const { uow } = createUow({
					onTracking: (captured) => {
						tracking = captured;
					},
				});
				const impostor = {
					id: "o-1",
					version: 1,
					pendingEvents: [],
				} as unknown as MockAggregate;

				await uow.run(async ({ repositories }) => {
					expect(() =>
						repositories.orders[operation](impostor, {
							expectedVersion: versionAtLoad,
						}),
					).toThrow(expect.objectContaining({ code: "UNMANAGED_INSTANCE" }));
					expect(
						tracking.identityMap.get(MockAggregate, "o-1" as TestId),
					).toBeUndefined();
					return undefined;
				});
			},
		);

		it("hands adapters a frozen read-only identity-map view", async () => {
			let tracking!: RepositoryTracking<MockAggregate>;
			const { uow } = createUow({
				onTracking: (captured) => {
					tracking = captured;
				},
			});
			const aggregate = createMockAggregate("o-1");

			await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(aggregate);
				const view = tracking.identityMap as unknown as Record<string, unknown>;
				expect(view.set).toBeUndefined();
				expect(view.delete).toBeUndefined();
				expect(view.clear).toBeUndefined();
				expect(Object.isFrozen(tracking.identityMap)).toBe(true);
				expect(tracking.identityMap.get(MockAggregate, "o-1" as TestId)).toBe(
					aggregate,
				);
				return undefined;
			});
		});

		it("reports cross-definition update as different_repository", async () => {
			const aggregate = createMockAggregate("o-1");
			const definition = () =>
				defineTestRepository({
					aggregate: MockAggregate,
					persistence: versionPersistenceModel<MockAggregate>(),
					create: (_tx: undefined, tracking) => ({
						trackLoaded: (loaded: MockAggregate) =>
							tracking.trackLoaded(loaded),
					}),
					flush: async () => {},
				});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					primary: definition(),
					secondary: definition(),
				},
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.primary.trackLoaded(aggregate);
					aggregate.change(testEvent("o-1"));
					repositories.secondary.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: { reason: "different_repository", operation: "update" },
			});
		});

		it("reports add-then-update as conflicting intent, not not_loaded", async () => {
			const { uow } = createUow();
			const aggregate = createMockAggregate("o-1");

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			// The aggregate IS registered (via add); "load it through the
			// repository" would be impossible advice for a row that does not
			// exist yet.
			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: {
					reason: "conflicting_intent",
					operation: "update",
					registeredIntent: "add",
				},
			});
		});

		it("rejects conflicting write intents", async () => {
			const { uow } = createUow();
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					repositories.orders.remove(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
				"conflicting_intent",
			);
		});

		it("stamps the pending events at write registration, before the flush receives them", async () => {
			let flushedEventIds: ReadonlyArray<string> = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				eventStampFactory: createDomainEventFactory({
					eventIdFactory: () => "evt-1",
				}),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async (_tx: undefined, write) => {
							flushedEventIds = write.events.map((event) =>
								"eventId" in event ? event.eventId : "unstamped",
							);
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(aggregate);
				aggregate.changeWithUnstampedEvent("o-1");
				repositories.orders.update(aggregate, {
					expectedVersion: versionAtLoad,
				});
				return undefined;
			});

			expect(flushedEventIds).toEqual(["evt-1"]);
		});

		it("stamps with the default factory when the dependencies name none", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({ outbox });
			const aggregate = createMockAggregate("o-1");

			await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(aggregate);
				aggregate.changeWithUnstampedEvent("o-1");
				repositories.orders.update(aggregate, {
					expectedVersion: versionAtLoad,
				});
				return undefined;
			});

			expect(outbox.added[0]?.[0]?.event.eventId).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});

		it("stamps with the shared stamp options of the run", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({ outbox });
			const aggregate = createMockAggregate("o-1");

			await uow.run(
				async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.changeWithUnstampedEvent("o-1");
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				},
				{ stampOptions: { metadata: { correlationId: "corr-1" } } },
			);

			expect(outbox.added[0]?.[0]?.event.metadata?.correlationId).toBe(
				"corr-1",
			);
		});

		it("names the repository operation when an instance without the recording capability needs a stamp", async () => {
			const decision = buildUnstampedDomainEvent(
				"OrderCreated",
				{ orderId: "x" },
				{ aggregateId: "x", aggregateType: "MockOrder" },
				"test",
			) as unknown as TestEvent;
			const foreign = unstampedOrder([decision]);
			const { uow } = createUow();

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(foreign);
					return undefined;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "UNMANAGED_INSTANCE" });
			expect(rejection).toMatchObject({
				details: { operation: "repository.add" },
			});
		});

		it("keeps the stamps of an instance that the retried attempt registers again", async () => {
			const commitFailure = new Error("attempt one fails at COMMIT");
			let attempts = 0;
			const inner: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					attempts += 1;
					const result = await fn(undefined);
					if (attempts === 1) throw commitFailure;
					return result;
				},
			};
			const scope = new RetryingTransactionScope(inner, {
				maxAttempts: 2,
				isRetryable: (error) => error === commitFailure,
				sleep: async () => {},
			});
			let issued = 0;
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope,
				outbox,
				eventStampFactory: createDomainEventFactory({
					eventIdFactory: () => {
						issued += 1;
						return `evt-${issued}`;
					},
				}),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (_tx: undefined) => ({}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");
			aggregate.changeWithUnstampedEvent("o-1");

			await uow.run(async ({ repositories }) => {
				repositories.orders.add(aggregate);
				return undefined;
			});

			expect(attempts).toBe(2);
			expect(
				outbox.added.map((batch) => batch.map((entry) => entry.event.eventId)),
			).toEqual([["evt-1"], ["evt-1"]]);
		});

		it("rejects domain mutation after write intent was registered", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({ outbox });
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					aggregate.change(testEvent("o-1"));
					return undefined;
				}),
				"mutated_after_registration",
			);
			expect(outbox.added).toHaveLength(0);
		});

		it("also seals a newly added aggregate against later mutation", async () => {
			const { uow } = createUow();
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(aggregate);
					aggregate.change();
					return undefined;
				}),
				"mutated_after_registration",
			);
		});

		it.each(["add", "update", "remove"] as const)(
			"names the operation %s when it repeats after a change",
			async (operation) => {
				const { uow } = createUow();
				const aggregate = createMockAggregate("o-1");
				let repeatedCall: unknown = "not attempted";

				const rejection = await uow
					.run(async ({ repositories }) => {
						if (operation !== "add") {
							repositories.orders.trackLoaded(aggregate);
						}
						repositories.orders[operation](aggregate, {
							expectedVersion: versionAtLoad,
						});
						aggregate.change();
						try {
							repositories.orders[operation](aggregate, {
								expectedVersion: versionAtLoad,
							});
						} catch (error) {
							repeatedCall = error;
							throw error;
						}
						return undefined;
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(repeatedCall).toMatchObject({ code: "AGGREGATE_TRACKING" });
				expect(rejection).toBe(repeatedCall);
				expect(rejection).toMatchObject({
					details: { operation, reason: "mutated_after_registration" },
				});
			},
		);

		it("discards loaded instances when an attempt rolls back", async () => {
			const { uow } = createUow();
			const first = createMockAggregate("o-1");
			const second = createMockAggregate("o-1");

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(first);
					throw new Error("roll back");
				}),
			).rejects.toThrow("roll back");

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(second);
					return second;
				}),
			).resolves.toBe(second);
		});
	});

	describe("transaction lifecycle", () => {
		it("supports a state-stored StateStoredAggregate without event sourcing", async () => {
			type PlainState = Readonly<{ name: string }>;
			class PlainAggregate extends StateStoredAggregate<PlainState, TestId> {
				protected readonly aggregateType = "PlainAggregate";

				constructor(id: TestId) {
					super(id, { name: "before" });
				}

				public rename(name: string): void {
					this.setState({ name });
				}
			}

			const aggregate = new PlainAggregate("plain-1" as TestId);
			aggregate.rename("after");
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					plain: defineTestRepository({
						aggregate: PlainAggregate,
						persistence: versionPersistenceModel<PlainAggregate>(),
						flush: async () => {},
						create: () => ({}),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				repositories.plain.add(aggregate);
			});

			expect(aggregate.pendingEvents).toEqual([]);
			expect(outbox.added).toEqual([]);
		});

		it("commits on success and returns the callback's result", async () => {
			const callOrder: string[] = [];
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					callOrder.push("tx-start");
					const result = await fn(undefined);
					callOrder.push("tx-commit");
					return result;
				},
			};
			const { uow } = createUow({ scope });

			const result = await uow.run(async () => {
				callOrder.push("work");
				return "order-123";
			});

			expect(result).toBe("order-123");
			expect(callOrder).toEqual(["tx-start", "work", "tx-commit"]);
		});

		it("rolls back on callback error: error passes through unchanged, no acknowledgement", async () => {
			const { uow } = createUow();
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);
			const boom = new Error("domain rule violated");

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					throw boom;
				}),
			).rejects.toBe(boom);

			expect(persistedVersionOf(agg)).toBeUndefined();
			expect(agg.pendingEvents).toHaveLength(1);
		});

		it("a repository ConcurrencyConflictError passes through as the same instance (stays distinguishable)", async () => {
			const { uow } = createUow();
			const conflict = new ConcurrencyConflictError({
				reason: "stale_version",
				identity: { aggregateType: "Order", aggregateId: "o-1" },
				expectedVersion: 3,
				actualVersion: 4,
			});

			await expect(
				uow.run(async () => {
					throw conflict;
				}),
			).rejects.toBe(conflict);
		});

		it("a scope that fails before the callback runs passes its error through unwrapped", async () => {
			const txOpenError = new Error("could not open transaction");
			const scope: TransactionScope<undefined> = {
				transactional: async () => {
					throw txOpenError;
				},
			};
			const { uow } = createUow({ scope });

			await expect(uow.run(async () => "unreachable")).rejects.toBe(
				txOpenError,
			);
		});
	});

	describe("repository context", () => {
		it.each([
			[null, "null"],
			[() => undefined, "function"],
		] as const)(
			"rejects the non-adapter factory result %s",
			async (factoryResult, receivedType) => {
				const uow = new UnitOfWork({
					scope: createMockScope(),
					outbox: recordingOutbox<TestEvent>(),
					repositories: {
						orders: defineTestRepository({
							aggregate: MockAggregate,
							persistence: versionPersistenceModel<MockAggregate>(),
							flush: async () => {},
							// Deliberately defeat the static boundary to exercise the runtime
							// guard for JavaScript consumers and dishonest assertions.
							create: () => factoryResult as unknown as object,
						}),
					},
				});

				await expect(uow.run(async () => undefined)).rejects.toMatchObject({
					code: "INVALID_REPOSITORY_ADAPTER",
					category: "WIRING",
					details: { repository: "orders", receivedType },
				});
			},
		);

		it("every repository factory receives the same transaction handle", async () => {
			type FakeTx = { id: string };
			const tx: FakeTx = { id: "tx-42" };
			const scope: TransactionScope<FakeTx> = {
				transactional: async <T>(fn: (ctx: FakeTx) => Promise<T>) => fn(tx),
			};
			const seen: FakeTx[] = [];
			const uow = new UnitOfWork({
				scope,
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					a: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (handle: FakeTx) => {
							seen.push(handle);
							return { handle };
						},
					}),
					b: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (handle: FakeTx) => {
							seen.push(handle);
							return { handle };
						},
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				expect(repositories.a.handle).toBe(tx);
				expect(repositories.b.handle).toBe(tx);
				return undefined;
			});

			expect(seen).toEqual([tx, tx]);
		});

		it("constructs fresh repositories per run", async () => {
			let constructed = 0;
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => {
							constructed += 1;
							return {};
						},
					}),
				},
			});

			await uow.run(async () => undefined);
			await uow.run(async () => undefined);

			expect(constructed).toBe(2);
		});

		function createReflectiveUow() {
			return new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () =>
							Object.defineProperties(
								{ label: "orders", read: (): string => "initial" },
								{
									fixed: {
										value: "fixed",
										enumerable: true,
										configurable: false,
									},
								},
							),
					}),
				},
			});
		}

		it("allows application-local facade properties", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				const repository = repositories.orders as typeof repositories.orders &
					Record<string, unknown>;
				Object.defineProperty(repository, "inspectionTag", {
					value: "scoped",
					enumerable: true,
					configurable: false,
				});

				expect(repository.inspectionTag).toBe("scoped");
				expect(Reflect.ownKeys(repository)).toContain("inspectionTag");
			});
		});

		it("protects Unit-of-Work lifecycle operations from reflection", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				const repository = repositories.orders as typeof repositories.orders &
					Record<string, unknown>;

				expect(() =>
					Object.defineProperty(repository, "remove", {
						value: () => undefined,
						configurable: false,
					}),
				).toThrow(TypeError);
				expect(Reflect.set(repository, "remove", () => undefined)).toBe(false);
				expect("remove" in repository).toBe(false);
			});
		});

		it("deletes facade shadows before forwarded adapter properties", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				const repository = repositories.orders as typeof repositories.orders &
					Record<string, unknown>;
				Object.defineProperty(repository, "label", {
					value: "facade label",
					configurable: true,
				});

				expect(repository.label).toBe("facade label");
				expect(Reflect.deleteProperty(repository, "label")).toBe(true);
				expect(repository.label).toBe("orders");
				expect(Reflect.deleteProperty(repository, "label")).toBe(true);
				expect(repository.label).toBeUndefined();
				expect("label" in repository).toBe(false);
				expect(Reflect.ownKeys(repository)).not.toContain("label");
			});
		});

		it("lists the enumerable own properties of the adapter as own keys of the facade", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				expect(Object.keys(repositories.orders)).toEqual([
					"label",
					"read",
					"fixed",
				]);
			});
		});

		it("reports an own property of the adapter as an own property of the facade", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				expect(Object.hasOwn(repositories.orders, "label")).toBe(true);
			});
		});

		it("keeps the own properties of the adapter after the facade stops to accept new properties", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				Object.preventExtensions(repositories.orders);

				expect(Object.keys(repositories.orders)).toEqual([
					"label",
					"read",
					"fixed",
				]);
				expect(repositories.orders.label).toBe("orders");
			});
		});

		it("keeps a property that the application defined on the facade when the own keys are read", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				Object.defineProperty(repositories.orders, "label", {
					value: "facade label",
					enumerable: true,
					configurable: true,
				});

				expect(Object.keys(repositories.orders)).toEqual([
					"label",
					"read",
					"fixed",
				]);
				expect(repositories.orders.label).toBe("facade label");
			});
		});

		it("lists the own keys in the order of the adapter after an assignment through the facade", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				repositories.orders.read = () => "replacement";

				expect(Object.keys(repositories.orders)).toEqual([
					"label",
					"read",
					"fixed",
				]);
			});
		});

		it("removes a field of the adapter that the application deletes through the facade", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				const deleted = Reflect.deleteProperty(repositories.orders, "label");

				expect(deleted).toBe(true);
				expect(Object.keys(repositories.orders)).toEqual(["read", "fixed"]);
			});
		});

		class SelfChangingAdapter {
			label?: string = "orders";
			declare cache?: Map<string, string>;

			forgetLabel(): void {
				delete this.label;
			}

			rememberCache(): void {
				this.cache = new Map();
			}

			protectLabel(): void {
				Object.defineProperty(this, "label", { writable: false });
			}
		}

		function createSelfChangingUow() {
			return new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => new SelfChangingAdapter(),
					}),
				},
			});
		}

		it("keeps an own property of the facade after the adapter deleted the field", async () => {
			await createSelfChangingUow().run(async ({ repositories }) => {
				repositories.orders.forgetLabel();

				expect("label" in repositories.orders).toBe(true);
				expect(Object.keys(repositories.orders)).toEqual(["label"]);
				expect(repositories.orders.label).toBeUndefined();
			});
		});

		it("fails a read after the run of a field that the adapter deleted during the run", async () => {
			const repository = await createSelfChangingUow().run(
				async ({ repositories }) => {
					repositories.orders.forgetLabel();
					return repositories.orders;
				},
			);

			expect(() => repository.label).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("fails an in probe after the run for a field that the adapter deleted during the run", async () => {
			const repository = await createSelfChangingUow().run(
				async ({ repositories }) => {
					repositories.orders.forgetLabel();
					return repositories.orders;
				},
			);

			expect(() => "label" in repository).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("does not list a field that the adapter gave itself during the run", async () => {
			await createSelfChangingUow().run(async ({ repositories }) => {
				repositories.orders.rememberCache();

				expect(Object.keys(repositories.orders)).toEqual(["label"]);
				expect(repositories.orders.cache).toBeInstanceOf(Map);
			});
		});

		it("names the property when an assignment fails on a field that the adapter made read-only", async () => {
			await createSelfChangingUow().run(async ({ repositories }) => {
				repositories.orders.protectLabel();

				expect(() => {
					repositories.orders.label = "changed";
				}).toThrow("Cannot assign to repository property label");
			});
		});

		it("fails the run when the adapter cannot report its own properties", async () => {
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () =>
							new Proxy(
								{ label: "orders" },
								{
									ownKeys: () => {
										throw new Error("own keys unavailable");
									},
								},
							),
					}),
				},
			});

			await expect(uow.run(async () => undefined)).rejects.toThrow(
				"own keys unavailable",
			);
		});

		function createUowWithAdapter(create: () => object) {
			return new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create,
					}),
				},
			});
		}

		it("reads an own constructor field of the adapter", async () => {
			const uow = createUowWithAdapter(() => ({
				constructor: "order adapter",
			}));

			await uow.run(async ({ repositories }) => {
				expect(repositories.orders.constructor).toBe("order adapter");
			});
		});

		it("fails a read after the run of an own constructor field of the adapter", async () => {
			const uow = createUowWithAdapter(() => ({
				constructor: "order adapter",
			}));

			const repository = await uow.run(
				async ({ repositories }) => repositories.orders,
			);

			expect(() => repository.constructor).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("answers an in probe after the run for an own constructor field of the adapter", async () => {
			const uow = createUowWithAdapter(() => ({
				constructor: "order adapter",
			}));

			const repository = await uow.run(
				async ({ repositories }) => repositories.orders,
			);

			expect("constructor" in repository).toBe(true);
		});

		it("answers an in probe for an own constructor field of an adapter without a prototype", async () => {
			const uow = createUowWithAdapter(() =>
				Object.assign(Object.create(null) as object, {
					constructor: "order adapter",
				}),
			);

			await uow.run(async ({ repositories }) => {
				expect("constructor" in repositories.orders).toBe(true);
			});
		});

		it("rejects an assignment to a field that the adapter declares read-only", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				expect(Reflect.set(repositories.orders, "fixed", "changed")).toBe(
					false,
				);
			});
		});

		it.each([
			[
				"an assignment",
				(repository: object) => Reflect.set(repository, "label", "changed"),
			],
			[
				"a property definition",
				(repository: object) =>
					Reflect.defineProperty(repository, "label", { value: "changed" }),
			],
			[
				"a deletion",
				(repository: object) => Reflect.deleteProperty(repository, "label"),
			],
		])(
			"prints a closed facade the same after it rejected %s",
			async (_write, write) => {
				const repository = await createReflectiveUow().run(
					async ({ repositories }) => repositories.orders,
				);
				const printedBefore = inspect(repository);

				expect(() => write(repository)).toThrow(
					expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
				);

				expect(inspect(repository)).toBe(printedBefore);
			},
		);

		it("uses a replacement method after a forwarded method was cached", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				const cachedRead = repositories.orders.read;
				expect(cachedRead()).toBe("initial");

				repositories.orders.read = () => "replacement";

				expect(repositories.orders.read()).toBe("replacement");
			});
		});

		it("rebuilds the guarded wrapper after an adapter method self-mutates", async () => {
			// Adapter methods run with `this` bound to the raw source, so a
			// lazy-init self-assignment bypasses every proxy trap. The cache
			// must key on the current function identity, not the name alone.
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => ({
							read(): string {
								this.read = (): string => "swapped";
								return "first";
							},
						}),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				expect(repositories.orders.read()).toBe("first");
				expect(repositories.orders.read()).toBe("swapped");
			});
		});

		it("uses a replacement for an inherited method after it was cached", async () => {
			// A class method lives on the prototype, so the assignment takes the
			// write-through-to-source path instead of the own-descriptor path;
			// both must invalidate the guarded-method cache.
			class PrototypeRepository {
				read(): string {
					return "initial";
				}
			}
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => new PrototypeRepository(),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				expect(repositories.orders.read()).toBe("initial");

				repositories.orders.read = () => "replacement";

				expect(repositories.orders.read()).toBe("replacement");
			});
		});

		it("preserves non-configurable adapter properties while freezing", async () => {
			await createReflectiveUow().run(async ({ repositories }) => {
				const repository = repositories.orders as typeof repositories.orders &
					Record<string, unknown>;

				expect(Reflect.deleteProperty(repository, "fixed")).toBe(false);
				expect(repository.fixed).toBe("fixed");
				expect(() => Object.freeze(repository)).not.toThrow();
				expect(Object.isFrozen(repository)).toBe(true);
			});
		});

		it("keeps the members of a function-valued property, and lets a class property construct", async () => {
			class OrderRow {
				constructor(readonly id: string) {}
			}
			const query = Object.assign((status: string) => `all ${status}`, {
				byStatus: (status: string) => `by ${status}`,
			});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (_tx: undefined) => ({ query, OrderRow }),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				expect(repositories.orders.query("open")).toBe("all open");
				expect(repositories.orders.query.byStatus("open")).toBe("by open");
				const row = new repositories.orders.OrderRow("r-1");
				expect(row).toBeInstanceOf(OrderRow);
				expect(row.id).toBe("r-1");
			});
		});

		describe("a member that returns the adapter", () => {
			class LockingOrderRepository {
				lockForUpdate(): this {
					return this;
				}

				get current(): this {
					return this;
				}
			}

			function uowOverLockingAdapter() {
				const adapter = new LockingOrderRepository();
				const flushed: string[] = [];
				const uow = new UnitOfWork({
					scope: createMockScope(),
					outbox: recordingOutbox<TestEvent>(),
					repositories: {
						orders: defineTestRepository({
							aggregate: MockAggregate,
							persistence: versionPersistenceModel<MockAggregate>(),
							flush: async (_tx: undefined, write) => {
								flushed.push(
									`${write.intent} ${write.aggregateIdentity.aggregateId}`,
								);
							},
							create: (_tx: undefined) => adapter,
						}),
					},
				});
				return { uow, flushed };
			}

			it("a fluent method returns the facade, so a chained add goes through the unit of work", async () => {
				const { uow, flushed } = uowOverLockingAdapter();

				await uow.run(async ({ repositories }) => {
					// The adapter implements no add, so its `this` type has none.
					const locked =
						repositories.orders.lockForUpdate() as unknown as typeof repositories.orders;
					expect(locked).toBe(repositories.orders);
					locked.add(createMockAggregate("order-1"));
				});

				expect(flushed).toEqual(["add order-1"]);
			});

			it("hands a promise of an adapter method to the caller unchanged", async () => {
				const inflight = Object.assign(Promise.resolve("row"), {
					cancel: () => "cancelled",
				});
				const uow = new UnitOfWork({
					scope: createMockScope(),
					outbox: recordingOutbox<TestEvent>(),
					repositories: {
						orders: defineTestRepository({
							aggregate: MockAggregate,
							persistence: versionPersistenceModel<MockAggregate>(),
							flush: async () => {},
							create: (_tx: undefined) => ({ load: () => inflight }),
						}),
					},
				});

				await uow.run(async ({ repositories }) => {
					const loaded = repositories.orders.load();
					expect(loaded).toBe(inflight);
					expect(loaded.cancel()).toBe("cancelled");
				});
			});

			it("a getter returns the facade, so a chained add goes through the unit of work", async () => {
				const { uow, flushed } = uowOverLockingAdapter();

				await uow.run(async ({ repositories }) => {
					const current = repositories.orders
						.current as unknown as typeof repositories.orders;
					expect(current).toBe(repositories.orders);
					current.add(createMockAggregate("order-1"));
				});

				expect(flushed).toEqual(["add order-1"]);
			});

			it("a facade handed out by a fluent method is closed after the run", async () => {
				const { uow } = uowOverLockingAdapter();

				const escaped = await uow.run(
					async ({ repositories }) =>
						repositories.orders.lockForUpdate() as unknown as typeof repositories.orders,
				);

				expect(() => escaped.add(createMockAggregate("order-1"))).toThrow(
					expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
				);
			});
		});
	});

	describe("registration + post-commit lifecycle", () => {
		it("does not collect or acknowledge a fresh aggregate that was never added", async () => {
			const { uow, outbox } = createUow();
			const event = testEvent("o-unsaved");
			const aggregate = createMockAggregate("o-unsaved", [event]);

			await expect(
				uow.run(async () => {
					// Constructing and mutating an aggregate is not persistence proof.
					// No repository add means no Unit-of-Work-owned commit token.
					return aggregate.id;
				}),
			).resolves.toBe("o-unsaved");

			expect(
				(
					outbox as Outbox<TestEvent> & {
						added: EventCommitCandidate<TestEvent>[][];
					}
				).added,
			).toEqual([]);
			expect(aggregate.pendingEvents).toEqual([event]);
			expect(persistedVersionOf(aggregate)).toBeUndefined();
		});

		it("saved aggregates: events collected, application observer after commit, publish last", async () => {
			const callOrder: string[] = [];
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					callOrder.push("tx-start");
					const result = await fn(undefined);
					callOrder.push("tx-commit");
					return result;
				},
			};
			const outbox = recordingOutbox<TestEvent>({
				add: async (events) => {
					callOrder.push("outbox.add");
					outbox.added.push([...events]);
				},
			});
			const bus: EventBus<TestEvent> = {
				publish: async () => {
					callOrder.push("bus.publish");
				},
				subscribe: () => () => {},
				subscribeAll: () => () => {},
				subscribeMany: () => () => {},
				once: () => new Promise(() => {}),
				close: () => {},
			};
			const event = testEvent("o-1");
			const agg = createMockAggregate("o-1", [event]);
			const uow = new UnitOfWork({
				scope,
				outbox,
				bus,
				onPersisted: () => {
					callOrder.push("onPersisted");
				},
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							callOrder.push("repository.flush");
						},
						create: (tx: undefined, tracking) =>
							new FakeOrderRepository(tx, tracking),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				callOrder.push("work");
				repositories.orders.add(agg);
				return undefined;
			});

			expect(callOrder).toEqual([
				"tx-start",
				"work",
				"repository.flush",
				"outbox.add",
				"tx-commit",
				"onPersisted",
				"bus.publish",
			]);
			expect(outbox.added).toEqual([[stamped(event)]]);
		});

		it("forwards a post-commit application observer failure to onPersistError", async () => {
			const event = testEvent("o-1");
			const persistError = new Error("cache eviction failed");
			const agg = createMockAggregate("o-1", [event]);
			const reported: Array<{ error: unknown; aggregate: unknown }> = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				bus: createMockBus(),
				onPersisted: () => {
					throw persistError;
				},
				onPersistError: (error, aggregate) => {
					reported.push({ error, aggregate });
				},
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (tx: undefined, tracking) =>
							new FakeOrderRepository(tx, tracking),
					}),
				},
			});

			// The committed write resolves; the cleanup failure is observed.
			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return "ok";
				}),
			).resolves.toBe("ok");
			expect(reported).toHaveLength(1);
			expect(reported[0]?.error).toBe(persistError);
			expect(reported[0]?.aggregate).toBe(agg);
		});

		it("forwards the post-commit timeout and execution context", async () => {
			vi.useFakeTimers();
			const agg = createMockAggregate("o-1");
			const reported: unknown[] = [];
			let signal: AbortSignal | undefined;
			let observerStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				observerStarted = resolve;
			});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				postCommitTimeoutMs: 5,
				onPersisted: (_aggregate, _version, context) => {
					signal = context.signal;
					observerStarted();
					return new Promise<void>(() => {});
				},
				onPersistError: (error) => reported.push(error),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (tx: undefined, tracking) =>
							new FakeOrderRepository(tx, tracking),
					}),
				},
			});

			const execution = uow.run(async ({ repositories }) => {
				repositories.orders.add(agg);
				return "committed";
			});

			try {
				await started;
				await vi.advanceTimersByTimeAsync(5);
				await expect(execution).resolves.toBe("committed");
				expect(signal?.aborted).toBe(true);
				expect(reported).toHaveLength(1);
				expect((reported[0] as Error).name).toBe("TimeoutError");
			} finally {
				vi.useRealTimers();
			}
		});

		it("saving the same instance twice collects its events once and markPersists once", async () => {
			const { uow, outbox } = createUow();
			const event = testEvent("o-1");
			const agg = createMockAggregate("o-1", [event]);

			await uow.run(async ({ repositories }) => {
				repositories.orders.add(agg);
				repositories.orders.add(agg);
				return undefined;
			});

			expect(
				(
					outbox as Outbox<TestEvent> & {
						added: EventCommitCandidate<TestEvent>[][];
					}
				).added,
			).toEqual([[stamped(event)]]);
			expect(persistedVersionOf(agg)).toBe(agg.version);
		});

		it("deleted aggregates: recorded deletion events are collected into the outbox", async () => {
			const { uow, outbox } = createUow();
			const deletionEvent = testEvent("o-1");
			const agg = createMockAggregate("o-1");

			await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(agg);
				agg.change(deletionEvent);
				repositories.orders.remove(agg, { expectedVersion: versionAtLoad });
				return undefined;
			});

			expect(
				(
					outbox as Outbox<TestEvent> & {
						added: EventCommitCandidate<TestEvent>[][];
					}
				).added,
			).toEqual([[stamped(deletionEvent, 2)]]);
		});

		it("a repeated remove of the same instance is an accepted no-op", async () => {
			let flushCalls = 0;
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						physicalRemoval: true,
						flush: async () => {
							flushCalls += 1;
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			// Two defensive cleanup paths both declare the same final
			// lifecycle outcome; collection semantics make this convergent,
			// not conflicting.
			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(aggregate);
				repositories.orders.remove(aggregate, {
					expectedVersion: versionAtLoad,
				});
				repositories.orders.remove(aggregate, {
					expectedVersion: versionAtLoad,
				});
				return "removed";
			});

			expect(result).toBe("removed");
			expect(flushCalls).toBe(1);
		});

		it("removing a second instance with the same id still throws AGGREGATE_DELETED", async () => {
			const { uow } = createUow();
			const first = createMockAggregate("o-1");
			const second = createMockAggregate("o-1");

			const deleted = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(first);
					repositories.orders.remove(first, { expectedVersion: versionAtLoad });
					repositories.orders.trackLoaded(second);
					return undefined;
				})
				.catch((error: unknown) => error);
			expect(deleted).toMatchObject({ code: "AGGREGATE_DELETED" });
			expect(deleted).toMatchObject({
				details: { identity: second.aggregateIdentity },
			});
		});

		it("saving an aggregate after deleting it in the same unit of work throws AGGREGATE_DELETED", async () => {
			const { uow } = createUow();
			const agg = createMockAggregate("o-1");

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(agg);
					repositories.orders.remove(agg, { expectedVersion: versionAtLoad });
					repositories.orders.update(agg, { expectedVersion: versionAtLoad });
					return undefined;
				}),
			).rejects.toMatchObject({ code: "AGGREGATE_DELETED" });

			// The violation aborted the unit of work: nothing was committed.
			expect(persistedVersionOf(agg)).toBeUndefined();
		});

		it("repository add registration stays inside the Unit of Work", async () => {
			const { uow, outbox } = createUow();
			const event = testEvent("o-1");
			const agg = createMockAggregate("o-1", [event]);

			await uow.run(async ({ repositories }) => {
				repositories.orders.add(agg);
				return undefined;
			});

			expect(
				(
					outbox as Outbox<TestEvent> & {
						added: EventCommitCandidate<TestEvent>[][];
					}
				).added,
			).toEqual([[stamped(event)]]);
			expect(persistedVersionOf(agg)).toBe(agg.version);
		});
	});

	describe("session seal + scope retries", () => {
		it("adapter tracking is closed as soon as the callback resolves", async () => {
			// A leaked adapter session must not accept registration after the
			// callback settled. The collection snapshot is already taken, so the
			// session is sealed at callback completion and fails loudly.
			const lateAggregate = createMockAggregate("late-1", [
				testEvent("late-1"),
			]);
			let leakedTracking!: RepositoryTracking<MockAggregate>;
			let lateRegisterError: unknown;
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {},
			});
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const result = await fn(undefined);
					// We are now past the callback (and past collect), still
					// inside the transaction - the window in question.
					try {
						leakedTracking.trackLoaded(lateAggregate);
					} catch (e) {
						lateRegisterError = e;
					}
					return result;
				},
			};
			const { uow } = createUow({
				scope,
				outbox,
				onTracking: (tracking) => {
					leakedTracking = tracking;
				},
			});

			await uow.run(async () => undefined);

			expect(lateRegisterError).toMatchObject({ code: "TRANSACTION_CLOSED" });
		});

		it("a retrying TransactionScope gets a FRESH session per attempt: rolled-back registrations never reach the outbox", async () => {
			// Serialization-retry wrappers (CockroachDB-style) re-invoke the
			// transactional callback. State from the aborted attempt -
			// registrations, identity-map entries, error flags - must not leak
			// into the retry.
			const retryableFailure = new Error("40001 serialization failure");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch (e) {
						if (e === retryableFailure) {
							return await fn(undefined); // retry
						}
						throw e;
					}
				},
			};
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({ scope, outbox });
			const event1 = testEvent("a-1");
			const event2 = testEvent("a-2");
			const attempt1Aggregate = createMockAggregate("a-1", [event1]);
			const attempt2Aggregate = createMockAggregate("a-2", [event2]);
			let attempt = 0;

			const result = await uow.run(async ({ repositories }) => {
				attempt += 1;
				if (attempt === 1) {
					repositories.orders.add(attempt1Aggregate);
					throw retryableFailure; // attempt 1 rolls back
				}
				repositories.orders.add(attempt2Aggregate);
				return "second-attempt";
			});

			expect(result).toBe("second-attempt");
			// Only the committed attempt's events were collected; the
			// rolled-back attempt's registration did not leak into the retry.
			expect(outbox.added).toEqual([[stamped(event2)]]);
			expect(persistedVersionOf(attempt1Aggregate)).toBeUndefined();
			expect(persistedVersionOf(attempt2Aggregate)).toBe(
				attempt2Aggregate.version,
			);
		});

		it("reuses the same immutable event identity when the transaction retries after flush", async () => {
			const outbox = recordingOutbox<TestEvent>();
			let transactionAttempt = 0;
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const firstOutboxLength = outbox.added.length;
					const firstResult = await fn(undefined);
					transactionAttempt += 1;
					if (transactionAttempt === 1) {
						// The database rolls attempt one back, including its outbox row,
						// then re-invokes the transactional callback.
						outbox.added.length = firstOutboxLength;
						return fn(undefined);
					}
					return firstResult;
				},
			};
			const event = testEvent("retry-same-event");
			const aggregate = createMockAggregate("retry-same-event", [event]);
			const { uow } = createUow({ scope, outbox });

			await uow.run(async ({ repositories }) => {
				repositories.orders.add(aggregate);
			});

			expect(outbox.added).toHaveLength(1);
			expect(outbox.added[0]?.[0]?.event).toBe(event);
			expect(aggregate.pendingEvents).toHaveLength(0);
			expect(persistedVersionOf(aggregate)).toBe(aggregate.version);
		});
	});

	describe("close: context invalidation", () => {
		it("reports a closed unit of work before it checks the argument of a leaked add", async () => {
			const { uow } = createUow();
			const leaked = await uow.run(async ({ repositories }) => {
				return repositories.orders;
			});

			expect(() => leaked.add({} as MockAggregate)).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("context.repositories access after run() settles throws TRANSACTION_CLOSED", async () => {
			const { uow } = createUow();
			let leaked!: Parameters<Parameters<typeof uow.run>[0]>[0];

			await uow.run(async (context) => {
				leaked = context;
				return undefined;
			});

			expect(() => leaked.repositories).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("returning the facade from run() resolves the committed result instead of a retryable CommitError", async () => {
			const { uow } = createUow();

			// Promise resolution probes `then` on the returned value after the
			// session closed; that language-level probe must not trip the
			// session-open guard and get misclassified as a commit failure.
			const facade = await uow.run(async ({ repositories }) => {
				return repositories.orders;
			});

			// Real use of the leaked facade after close still fails loudly.
			expect(() => facade.tx).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("answers absent-property probes on a closed facade without throwing", async () => {
			const { uow } = createUow();

			const facade = (await uow.run(async ({ repositories }) => {
				return repositories.orders;
			})) as unknown as Record<PropertyKey, unknown>;

			// JSON.stringify probes toJSON, inspectors probe symbols; a
			// property that exists nowhere is a probe, not a member read.
			expect(facade.toJSON).toBeUndefined();
			expect(facade[Symbol.toStringTag]).toBeUndefined();
			expect(facade.someAbsentProperty).toBeUndefined();
			// Object.prototype members are language plumbing, not repository
			// surface: string interpolation in logging code must not throw.
			expect(() => String(facade)).not.toThrow();
			expect(String(facade)).toBe("[object Object]");
			// Existing members keep the loud invalidation.
			expect(() => facade.tx).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("answers a constructor read on a closed class-based facade", async () => {
			const { uow } = createUow();

			const facade = await uow.run(async ({ repositories }) => {
				return repositories.orders;
			});

			expect(facade.constructor).toBe(FakeOrderRepository);
		});

		it("answers an in probe for an absent property on a closed facade", async () => {
			const { uow } = createUow();

			const facade = await uow.run(async ({ repositories }) => {
				return repositories.orders;
			});

			expect("then" in facade).toBe(false);
			expect(() => "tx" in facade).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("adapter tracking after rollback throws TRANSACTION_CLOSED", async () => {
			let leakedTracking!: RepositoryTracking<MockAggregate>;
			const { uow } = createUow({
				onTracking: (tracking) => {
					leakedTracking = tracking;
				},
			});

			await expect(
				uow.run(async () => {
					throw new Error("rolled back");
				}),
			).rejects.toThrow("rolled back");

			expect(() =>
				leakedTracking.trackLoaded(createMockAggregate("o-1")),
			).toThrow(expect.objectContaining({ code: "TRANSACTION_CLOSED" }));
		});

		it("invalidates repository reads, cached methods, and getters after close", async () => {
			let getterCalls = 0;
			class ReadRepository {
				readonly #value = "transactional-read";

				read(): string {
					return this.#value;
				}

				get status(): string {
					getterCalls += 1;
					return this.#value;
				}
			}
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => new ReadRepository(),
					}),
				},
			});
			let leaked!: Pick<ReadRepository, "read" | "status">;
			let cachedRead!: () => string;

			await uow.run(async ({ repositories }) => {
				leaked = repositories.orders;
				cachedRead = repositories.orders.read;
				expect(leaked.read()).toBe("transactional-read");
				expect(leaked.status).toBe("transactional-read");
			});

			const callsWhileOpen = getterCalls;
			expect(() => leaked.read()).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
			expect(() => cachedRead()).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
			expect(() => leaked.status).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
			expect(getterCalls).toBe(callsWhileOpen);
		});
	});

	describe("nesting + reuse", () => {
		it("run() inside run() on the same instance throws NESTED_UNIT_OF_WORK and rolls back the outer work", async () => {
			const { uow } = createUow();
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);

			await expect(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					// A nested run would NOT join the outer transaction.
					await uow.run(async () => undefined);
					return undefined;
				}),
			).rejects.toMatchObject({ code: "NESTED_UNIT_OF_WORK" });

			expect(persistedVersionOf(agg)).toBeUndefined();
			expect(agg.pendingEvents).toHaveLength(1);
		});

		it("sequential reuse of the same instance works", async () => {
			const { uow } = createUow();

			expect(await uow.run(async () => 1)).toBe(1);
			expect(await uow.run(async () => 2)).toBe(2);
		});

		it("the instance is usable again after a failed run", async () => {
			const { uow } = createUow();

			await expect(
				uow.run(async () => {
					throw new Error("first attempt failed");
				}),
			).rejects.toThrow("first attempt failed");

			expect(await uow.run(async () => "second attempt")).toBe(
				"second attempt",
			);
		});
	});

	describe("a run on the same instance after the commit", () => {
		it("commits when an event handler starts it", async () => {
			const bus = createMockBus();
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({
				outbox,
				bus: {
					...bus,
					publish: async ([event]) => {
						if (event?.payload.orderId !== "o-1") return;
						await uow.run(async ({ repositories }) => {
							repositories.orders.add(
								createMockAggregate("follow-up", [testEvent("follow-up")]),
							);
						});
					},
				},
			});

			await uow.run(async ({ repositories }) => {
				repositories.orders.add(createMockAggregate("o-1", [testEvent("o-1")]));
			});

			expect(
				outbox.added.flat().map(({ event }) => event.payload.orderId),
			).toEqual(["o-1", "follow-up"]);
		});

		it("commits when onPersisted starts it", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({
				outbox,
				onPersisted: async (aggregate) => {
					if (aggregate.id !== "o-1") return;
					await uow.run(async ({ repositories }) => {
						repositories.orders.add(
							createMockAggregate("follow-up", [testEvent("follow-up")]),
						);
					});
				},
			});

			await uow.run(async ({ repositories }) => {
				repositories.orders.add(createMockAggregate("o-1", [testEvent("o-1")]));
			});

			expect(
				outbox.added.flat().map(({ event }) => event.payload.orderId),
			).toEqual(["o-1", "follow-up"]);
		});

		it("still rejects a third run after the first run ended", async () => {
			let endFollowUp = () => {};
			const followUpWork = new Promise<void>((resolve) => {
				endFollowUp = resolve;
			});
			let followUp: Promise<void> | undefined;
			const { uow } = createUow({
				onPersisted: async () => {
					followUp = uow.run(async () => followUpWork);
				},
			});
			await uow.run(async ({ repositories }) => {
				repositories.orders.add(createMockAggregate("o-1"));
			});

			const third = uow.run(async () => undefined);

			await expect(third).rejects.toMatchObject({
				code: "NESTED_UNIT_OF_WORK",
			});
			endFollowUp();
			await followUp;
		});

		it("is rejected while the transaction still commits", async () => {
			let duringCommit: Promise<unknown> | undefined;
			const { uow } = createUow({
				scope: {
					transactional: async (fn) => {
						const result = await fn(undefined);
						duringCommit ??= uow.run(async () => undefined);
						await duringCommit.catch(() => undefined);
						return result;
					},
				},
			});

			await uow.run(async () => undefined);

			await expect(duringCommit).rejects.toMatchObject({
				code: "NESTED_UNIT_OF_WORK",
			});
		});
	});

	describe("identity map integration", () => {
		class OrderAggregate extends StateStoredAggregate<
			Readonly<Record<string, never>>,
			TestId,
			TestEvent
		> {
			protected readonly aggregateType = "MockOrder";

			constructor(id: TestId) {
				super(id, {});
				this.setVersion(1 as Version);
			}

			public change(event: TestEvent): void {
				this.setState(this.state, event);
			}
		}

		/** Identity-map-aware repository over an in-memory row store. */
		class CachingOrderRepository {
			public hydrations = 0;

			constructor(
				private readonly rows: Map<string, TestEvent[]>,
				private readonly tracking: RepositoryTracking<OrderAggregate>,
			) {}

			get trackedIdentities(): RepositoryTracking<OrderAggregate>["identityMap"] {
				return this.tracking.identityMap;
			}

			async findById(id: TestId): Promise<OrderAggregate | null> {
				const cached = this.tracking.identityMap.get(OrderAggregate, id);
				if (cached) return cached;
				// Deleted in this unit of work = uniformly not-found, even
				// when the physical delete is deferred and the row is still
				// visible inside the transaction.
				if (this.tracking.identityMap.isDeleted(OrderAggregate, id)) {
					return null;
				}

				const row = await this.readRow(id);
				if (!row) return null;
				this.hydrations += 1;
				const order = new OrderAggregate(id);
				return this.tracking.trackLoaded(order);
			}

			private async readRow(id: TestId): Promise<TestEvent[] | undefined> {
				return this.rows.get(id);
			}
		}

		function createCachingUow(rows: Map<string, TestEvent[]>) {
			const outbox = recordingOutbox<TestEvent>();
			const repos: CachingOrderRepository[] = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					orders: defineTestRepository({
						aggregate: OrderAggregate,
						persistence: versionPersistenceModel<OrderAggregate>(),
						physicalRemoval: true,
						flush: async () => {},
						create: (_tx: undefined, tracking) => {
							const repo = new CachingOrderRepository(rows, tracking);
							repos.push(repo);
							return repo;
						},
					}),
				},
			});
			return { uow, outbox, repos };
		}

		it("two findById calls return the SAME instance with one hydration; saving via both refs marks persisted once", async () => {
			const event = testEvent("o-1");
			const rows = new Map([["o-1", [event]]]);
			const { uow, outbox, repos } = createCachingUow(rows);

			await uow.run(async ({ repositories }) => {
				const a = await repositories.orders.findById("o-1" as TestId);
				const b = await repositories.orders.findById("o-1" as TestId);

				expect(a).not.toBeNull();
				expect(b).toBe(a);

				(a as OrderAggregate).change(event);
				repositories.orders.update(a as OrderAggregate, {
					expectedVersion: versionAtLoad,
				});
				repositories.orders.update(b as OrderAggregate, {
					expectedVersion: versionAtLoad,
				});
				return undefined;
			});

			expect(repos[0]?.hydrations).toBe(1);
			// One instance → one collect, one acknowledgement.
			expect(outbox.added).toEqual([[stamped(event, 2)]]);
		});

		it("overlapping findById calls for one id return the first tracked instance", async () => {
			const event = testEvent("o-1");
			const rows = new Map([["o-1", [event]]]);
			const { uow, outbox, repos } = createCachingUow(rows);

			await uow.run(async ({ repositories }) => {
				const [a, b] = await Promise.all([
					repositories.orders.findById("o-1" as TestId),
					repositories.orders.findById("o-1" as TestId),
				]);

				expect(a).not.toBeNull();
				expect(b).toBe(a);

				(a as OrderAggregate).change(event);
				repositories.orders.update(a as OrderAggregate, {
					expectedVersion: versionAtLoad,
				});
				return undefined;
			});

			expect(repos[0]?.hydrations).toBe(2);
			expect(outbox.added).toEqual([[stamped(event, 2)]]);
		});

		it("an overlapping load through a second repository of the same aggregate class names the owning repository", async () => {
			const rows = new Map([["o-1", [testEvent("o-1")]]]);
			const definition = () =>
				defineTestRepository({
					aggregate: OrderAggregate,
					persistence: versionPersistenceModel<OrderAggregate>(),
					flush: async () => {},
					create: (_tx: undefined, tracking) =>
						new CachingOrderRepository(rows, tracking),
				});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: { orders: definition(), archive: definition() },
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					await Promise.all([
						repositories.orders.findById("o-1" as TestId),
						repositories.archive.findById("o-1" as TestId),
					]);
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: { operation: "load", reason: "different_repository" },
			});
		});

		it("a load whose baseline capture fails leaves no instance in the identity map", async () => {
			const event = testEvent("o-1");
			const rows = new Map([["o-1", [event]]]);
			let captureFails = true;
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					orders: defineTestRepository({
						aggregate: OrderAggregate,
						persistence: {
							...versionPersistenceModel<OrderAggregate>(),
							capture: (order: OrderAggregate) => {
								if (captureFails) {
									captureFails = false;
									throw new Error("capture failed");
								}
								return order.version;
							},
						},
						flush: async () => {},
						create: (_tx: undefined, tracking) =>
							new CachingOrderRepository(rows, tracking),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				await expect(
					repositories.orders.findById("o-1" as TestId),
				).rejects.toThrow("capture failed");
				expect(
					repositories.orders.trackedIdentities.has(
						OrderAggregate,
						"o-1" as TestId,
					),
				).toBe(false);

				const order = (await repositories.orders.findById(
					"o-1" as TestId,
				)) as OrderAggregate;
				order.change(event);
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
				return undefined;
			});

			expect(outbox.added).toEqual([[stamped(event, 2)]]);
		});

		it("tracking.identityMap access after close throws TRANSACTION_CLOSED", async () => {
			const { uow } = createCachingUow(new Map());
			let repository!: Pick<CachingOrderRepository, "trackedIdentities">;

			await uow.run(async ({ repositories }) => {
				repository = repositories.orders;
				return undefined;
			});

			expect(() => repository.trackedIdentities).toThrow(
				expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
			);
		});

		it("a directly-leaked IdentityMap reference is cleared on close (no stale instances into a later operation)", async () => {
			const event = testEvent("o-1");
			const rows = new Map([["o-1", [event]]]);
			const { uow } = createCachingUow(rows);
			let leakedMap!: ReturnType<
				() => RepositoryTracking<OrderAggregate>["identityMap"]
			>;

			await uow.run(async ({ repositories }) => {
				await repositories.orders.findById("o-1" as TestId);
				leakedMap = repositories.orders.trackedIdentities; // captured while open
				expect(leakedMap.has(OrderAggregate, "o-1" as TestId)).toBe(true);
				return undefined;
			});

			expect(leakedMap.has(OrderAggregate, "o-1" as TestId)).toBe(false);
		});

		it("a captured identity map answers empty while the transaction commits", async () => {
			const event = testEvent("o-1");
			const rows = new Map([["o-1", [event]]]);
			let leakedMap!: ReturnType<
				() => RepositoryTracking<OrderAggregate>["identityMap"]
			>;
			const seenDuringCommit: unknown[] = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>({
					add: async () => {
						seenDuringCommit.push(
							leakedMap.get(OrderAggregate, "o-1" as TestId),
							leakedMap.has(OrderAggregate, "o-1" as TestId),
						);
					},
				}),
				repositories: {
					orders: defineTestRepository({
						aggregate: OrderAggregate,
						persistence: versionPersistenceModel<OrderAggregate>(),
						flush: async () => {},
						create: (_tx: undefined, tracking) =>
							new CachingOrderRepository(rows, tracking),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				const order = (await repositories.orders.findById(
					"o-1" as TestId,
				)) as OrderAggregate;
				leakedMap = repositories.orders.trackedIdentities;
				order.change(event);
				repositories.orders.update(order, { expectedVersion: versionAtLoad });
				return undefined;
			});

			expect(seenDuringCommit).toEqual([undefined, false]);
		});

		it("after delete, findById reads uniformly as null, even when the physical delete is deferred", async () => {
			const event = testEvent("o-1");
			// The row store deliberately keeps the row: simulates a repo
			// whose physical delete is deferred within the transaction.
			const rows = new Map([["o-1", [event]]]);
			const { uow } = createCachingUow(rows);

			const probe = await uow.run(async ({ repositories }) => {
				const order = await repositories.orders.findById("o-1" as TestId);
				repositories.orders.remove(order as OrderAggregate, {
					expectedVersion: versionAtLoad,
				});

				// Row still visible in the tx; the isDeleted check makes a
				// read-only probe behave like not-found instead of crashing
				// at registration.
				return repositories.orders.findById("o-1" as TestId);
			});

			expect(probe).toBeNull();
		});

		it("deletion is final across INSTANCES: saving a re-created aggregate with the same class+id throws", async () => {
			const rows = new Map([["o-1", [testEvent("o-1")]]]);
			const { uow } = createCachingUow(rows);

			await expect(
				uow.run(async ({ repositories }) => {
					const order = await repositories.orders.findById("o-1" as TestId);
					repositories.orders.remove(order as OrderAggregate, {
						expectedVersion: versionAtLoad,
					});

					// A DIFFERENT instance with the same logical identity, e.g.
					// re-created via a static factory after the delete. The
					// instance-keyed gate cannot see it; the class+id tombstone
					// (recorded automatically by registerRemoved) must.
					const resurrected = new OrderAggregate("o-1" as TestId);
					repositories.orders.update(resurrected, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			).rejects.toMatchObject({ code: "AGGREGATE_DELETED" });
		});

		it("a deleted aggregate's events are collected without saved acknowledgement or observation", async () => {
			const event = testEvent("o-1");
			const rows = new Map([["o-1", [event]]]);
			const { uow, outbox } = createCachingUow(rows);
			let deletedOrder!: OrderAggregate;

			await uow.run(async ({ repositories }) => {
				deletedOrder = (await repositories.orders.findById(
					"o-1" as TestId,
				)) as OrderAggregate;
				deletedOrder.change(event);
				repositories.orders.remove(deletedOrder, {
					expectedVersion: versionAtLoad,
				});
				return undefined;
			});

			// Deletion event reached the outbox...
			expect(outbox.added).toEqual([[stamped(event, 2)]]);
			// ...but the saved-aggregate lifecycle did NOT run for the deleted
			// aggregate: no saved acknowledgement or cache-fill observer lie.
			expect(persistedVersionOf(deletedOrder)).toBeUndefined();
			// Pending events are still cleared so a later commit cannot
			// re-emit them.
			expect(deletedOrder.pendingEvents).toHaveLength(0);
		});
	});

	describe("commit/rollback error labeling", () => {
		it("an outbox failure after the callback completed surfaces as CommitError with the cause attached", async () => {
			const outboxError = new Error("outbox write failed");
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					throw outboxError;
				},
			});
			const { uow } = createUow({ outbox });
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(CommitError);
			expect((rejection as CommitError).cause).toBe(outboxError);
			expect(persistedVersionOf(agg)).toBeUndefined();
		});

		it("a commit-phase failure (callback resolved, transactional rejected) surfaces as CommitError", async () => {
			const commitFailure = new Error("serialization failure at COMMIT");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					await fn(undefined);
					throw commitFailure;
				},
			};
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => "completed")
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(CommitError);
			expect((rejection as CommitError).cause).toBe(commitFailure);
		});

		describe("the commit outcome of a CommitError", () => {
			const scopeRejectingAfterTheWork = (
				rejection: unknown,
			): TransactionScope<undefined> => ({
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					await fn(undefined);
					throw rejection;
				},
			});

			const commitErrorOf = async (
				uow: ReturnType<typeof createUow>["uow"],
			): Promise<CommitError> => {
				const rejection = await uow
					.run(async ({ repositories }) => {
						repositories.orders.add(
							createMockAggregate("o-1", [testEvent("o-1")]),
						);
						return undefined;
					})
					.then(
						() => undefined,
						(e: unknown) => e,
					);
				expect(rejection).toBeInstanceOf(CommitError);
				return rejection as CommitError;
			};

			it("is unknown when the scope rejects after a commit that is durable", async () => {
				const flushed: string[] = [];
				const outbox = recordingOutbox<TestEvent>();
				const { uow } = createUow({
					outbox,
					scope: scopeRejectingAfterTheWork(
						new Error("connection reset while waiting for COMMIT"),
					),
					flush: async (_tx, write) => {
						flushed.push(write.intent);
					},
				});

				const commitError = await commitErrorOf(uow);

				expect(flushed).toEqual(["add"]);
				expect(outbox.added).toHaveLength(1);
				expect(commitError.commitOutcome).toBe("unknown");
			});

			it("is not-committed when the outbox write fails and the scope rolls back", async () => {
				const { uow } = createUow({
					outbox: recordingOutbox<TestEvent>({
						add: async () => {
							throw new Error("outbox write failed");
						},
					}),
				});

				const commitError = await commitErrorOf(uow);

				expect(commitError.commitOutcome).toBe("not-committed");
			});

			it.each([
				[
					"reports not-committed",
					Object.assign(new Error("COMMIT answered with an error"), {
						commitOutcome: "not-committed",
					}),
					{ commitOutcome: "not-committed", retryable: false },
				],
				[
					"wraps an error that reports not-committed",
					new Error("scope failed", {
						cause: Object.assign(new Error("COMMIT answered with an error"), {
							commitOutcome: "not-committed",
						}),
					}),
					{ commitOutcome: "not-committed", retryable: false },
				],
				[
					"is retryable and does not state how the commit ended",
					Object.assign(new Error("connection reset at COMMIT"), {
						retryable: true,
					}),
					{ commitOutcome: "unknown", retryable: false },
				],
				[
					"wraps a retryable error that reports not-committed",
					new Error("scope failed", {
						cause: Object.assign(new Error("serialization failure at COMMIT"), {
							retryable: true,
							commitOutcome: "not-committed",
						}),
					}),
					{ commitOutcome: "not-committed", retryable: true },
				],
				[
					"states retryable false around a retryable cause",
					Object.assign(
						new Error("scope gave up", {
							cause: Object.assign(
								new Error("serialization failure at COMMIT"),
								{ retryable: true },
							),
						}),
						{ retryable: false },
					),
					{ commitOutcome: "unknown", retryable: false },
				],
				[
					"is retryable and reports unknown",
					Object.assign(new Error("connection lost at COMMIT"), {
						retryable: true,
						commitOutcome: "unknown",
					}),
					{ commitOutcome: "unknown", retryable: false },
				],
				[
					"reports a value that is no commit outcome",
					Object.assign(new Error("COMMIT failed"), {
						commitOutcome: "rolled back",
					}),
					{ commitOutcome: "unknown", retryable: false },
				],
			] as const)(
				"follows a rejection of the scope that %s",
				async (_case, rejection, expected) => {
					const { uow } = createUow({
						scope: scopeRejectingAfterTheWork(rejection),
					});

					const commitError = await commitErrorOf(uow);

					expect(commitError.commitOutcome).toBe(expected.commitOutcome);
					expect(commitError.retryable).toBe(expected.retryable);
				},
			);
		});

		it("a deterministic collection-guard violation surfaces as EVENT_COLLECTION_FAILED, not a retryable CommitError", async () => {
			// An event missing aggregateId is a createDomainEvent misuse:
			// deterministic, fails identically on every retry. It must NOT be
			// wrapped in CommitError (an InfrastructureError a retry loop
			// would spin on forever).
			const badEvent = createDomainEvent(
				"OrderCreated",
				{ orderId: "x" },
				{
					aggregateType: "MockOrder",
				},
			) as TestEvent;
			const agg = unstampedOrder([badEvent]);
			const { uow } = createUow();

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
			expect(rejection).not.toBeInstanceOf(CommitError);
			expect(rejection).not.toBeInstanceOf(InfrastructureError);
			expect(persistedVersionOf(agg)).toBeUndefined();
		});

		it("a wrapping scope that nests the collection-guard error still surfaces EVENT_COLLECTION_FAILED, not CommitError", async () => {
			// The collection guard throws inside scope.transactional(), so a
			// scope that wraps its callback's rejection nests the
			// EVENT_COLLECTION_FAILED in its cause chain. run() must still treat it
			// as the deterministic, non-retryable failure it is.
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch (e) {
						throw new Error("driver wrapped the failure", { cause: e });
					}
				},
			};
			const badEvent = createDomainEvent(
				"OrderCreated",
				{ orderId: "x" },
				{
					aggregateType: "MockOrder",
				},
			) as TestEvent;
			const agg = unstampedOrder([badEvent]);
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
			expect(rejection).not.toBeInstanceOf(InfrastructureError);
		});

		it("a scope that WRAPS the callback's error passes the wrapper through (not a RollbackError)", async () => {
			const original = new Error("callback failed");
			const wrapper = new Error("driver wrapped it", { cause: original });
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw wrapper;
					}
				},
			};
			const { uow } = createUow({ scope });

			await expect(
				uow.run(async () => {
					throw original;
				}),
			).rejects.toBe(wrapper);
		});

		it("a callback that throws undefined does not let a no-cause scope error masquerade as a wrapper (RollbackError, not pass-through)", async () => {
			// `(plainError).cause` is undefined; with a thrown-undefined
			// callback error, a naive chain walk would find
			// undefined === undefined and pass the rollback failure through
			// as a mere wrapper of the callback error.
			const rollbackFailure = new Error("ROLLBACK failed"); // no cause
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw rollbackFailure;
					}
				},
			};
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => {
					throw undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(RollbackError);
			expect((rejection as RollbackError).rollbackCause).toBe(rollbackFailure);
		});

		it("a throwing `cause` getter on the scope's error cannot replace the real failure", async () => {
			const original = new Error("callback failed");
			const hostile = new Error("driver error");
			Object.defineProperty(hostile, "cause", {
				get() {
					throw new Error("lazy deserialization blew up");
				},
			});
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw hostile;
					}
				},
			};
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => {
					throw original;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			// The getter's exception must not become the rejection; the
			// hostile error is treated as not-wrapping → RollbackError with
			// both failures preserved.
			expect(rejection).toBeInstanceOf(RollbackError);
			expect((rejection as RollbackError).cause).toBe(original);
			expect((rejection as RollbackError).rollbackCause).toBe(hostile);
		});

		it.each([
			[
				"is retryable when the work failed with a retryable error",
				Object.assign(new Error("serialization failure"), { retryable: true }),
				true,
			],
			[
				"is not retryable when the work failed with a non-retryable error",
				Object.assign(new Error("constraint violated"), { retryable: false }),
				false,
			],
			[
				"is not retryable when the error of the work carries no marker",
				new Error("driver error"),
				false,
			],
		] as const)("a RollbackError %s", async (_case, workError, retryable) => {
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw new Error("ROLLBACK failed");
					}
				},
			};
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => {
					throw workError;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(RollbackError);
			expect((rejection as RollbackError).retryable).toBe(retryable);
		});

		it("an outbox failure, then a failed rollback: RollbackError keeps the outbox failure", async () => {
			const outboxError = new Error("outbox write failed");
			const rollbackFailure = new Error("ROLLBACK failed");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw rollbackFailure;
					}
				},
			};
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					throw outboxError;
				},
			});
			const { uow } = createUow({ scope, outbox });
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(RollbackError);
			expect((rejection as RollbackError).rollbackCause).toBe(rollbackFailure);
			expect((rejection as RollbackError).cause).toBe(outboxError);
		});

		it("a wiring error after the work, then a failed rollback: RollbackError keeps the wiring error", async () => {
			const rollbackFailure = new Error("ROLLBACK failed");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw rollbackFailure;
					}
				},
			};
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					agg.change(testEvent("o-1"));
				},
			});
			const { uow } = createUow({ scope, outbox });

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(RollbackError);
			expect((rejection as RollbackError).cause).toMatchObject({
				code: "AGGREGATE_TRACKING",
			});
			expect((rejection as RollbackError).rollbackCause).toBe(rollbackFailure);
		});

		it("a scope that wraps an outbox failure reports a CommitError, not a RollbackError", async () => {
			const outboxError = new Error("outbox write failed");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch (error) {
						throw new Error("driver wrapped it", { cause: error });
					}
				},
			};
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					throw outboxError;
				},
			});
			const { uow } = createUow({ scope, outbox });
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(CommitError);
			expect(((rejection as CommitError).cause as Error).cause).toBe(
				outboxError,
			);
		});

		it("a commit that fails after the callback resolved stays a CommitError", async () => {
			const commitFailure = new Error("COMMIT failed");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					await fn(undefined);
					throw commitFailure;
				},
			};
			const { uow } = createUow({ scope });
			const agg = createMockAggregate("o-1", [testEvent("o-1")]);

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(agg);
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(CommitError);
			expect((rejection as CommitError).cause).toBe(commitFailure);
		});

		it("a repository factory that throws, then a failed rollback: RollbackError keeps the factory error", async () => {
			const factoryFailure = new Error("adapter factory failed");
			const rollbackFailure = new Error("ROLLBACK failed");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw rollbackFailure;
					}
				},
			};
			const uow = new UnitOfWork({
				scope,
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (_tx: undefined): object => {
							throw factoryFailure;
						},
					}),
				},
			});

			const rejection = await uow
				.run(async () => "unreachable")
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toBeInstanceOf(RollbackError);
			expect((rejection as RollbackError).cause).toBe(factoryFailure);
			expect((rejection as RollbackError).rollbackCause).toBe(rollbackFailure);
		});

		it("callback failed AND scope rejected with an unrelated error: RollbackError carrying both", async () => {
			const original = new ConcurrencyConflictError({
				reason: "stale_version",
				identity: { aggregateType: "Order", aggregateId: "o-1" },
				expectedVersion: 3,
				actualVersion: 4,
			});
			const rollbackFailure = new Error("ROLLBACK failed: connection lost");
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						throw rollbackFailure;
					}
				},
			};
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => {
					throw original;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toBeInstanceOf(RollbackError);
			// Primary error preserved as the cause (cause-chain helpers
			// still find the ConcurrencyConflictError)...
			expect((rejection as RollbackError).cause).toBe(original);
			// ...and the scope's own failure rides along.
			expect((rejection as RollbackError).rollbackCause).toBe(rollbackFailure);
		});
	});

	describe("error labeling per scope attempt", () => {
		function retryingOver(
			attempts: ReadonlyArray<
				(fn: (_ctx: undefined) => Promise<unknown>) => Promise<unknown>
			>,
		): TransactionScope<undefined> {
			let attempt = 0;
			const inner: TransactionScope<undefined> = {
				transactional: <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const run = attempts[attempt];
					attempt += 1;
					if (!run) throw new Error("no attempt left");
					return run(fn) as Promise<T>;
				},
			};
			return new RetryingTransactionScope(inner, {
				maxAttempts: attempts.length,
				isRetryable: () => true,
				sleep: async () => {},
			});
		}

		it("a retry that cannot open its transaction passes the open failure through after a rolled-back attempt", async () => {
			const conflict = new Error("attempt one conflicts");
			const openFailure = new Error("attempt two cannot connect");
			const scope = retryingOver([
				(fn) => fn(undefined),
				async () => {
					throw openFailure;
				},
			]);
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => {
					throw conflict;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toBe(openFailure);
		});

		it("a retry that cannot open its transaction passes the open failure through after a failed commit", async () => {
			const commitFailure = new Error("attempt one fails at COMMIT");
			const openFailure = new Error("attempt two cannot connect");
			const scope = retryingOver([
				async (fn) => {
					await fn(undefined);
					throw commitFailure;
				},
				async () => {
					throw openFailure;
				},
			]);
			const { uow } = createUow({ scope });

			const rejection = await uow
				.run(async () => "completed")
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toBe(openFailure);
		});

		it("closes the facade of a failed attempt before the retry waits", async () => {
			const conflict = new Error("attempt one conflicts");
			let leaked!: { findLater(): unknown };
			let readDuringBackoff: unknown = "not attempted";
			const inner: TransactionScope<undefined> = {
				transactional: <T>(fn: (_ctx: undefined) => Promise<T>) =>
					fn(undefined),
			};
			const scope = new RetryingTransactionScope(inner, {
				maxAttempts: 2,
				isRetryable: (error) => error === conflict,
				sleep: async () => {
					try {
						leaked.findLater();
						readDuringBackoff = "served";
					} catch (error) {
						readDuringBackoff = error;
					}
				},
			});
			const uow = new UnitOfWork({
				scope,
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: (_tx: undefined) => ({ findLater: () => "row" }),
					}),
				},
			});
			let calls = 0;

			await uow.run(async ({ repositories }) => {
				calls += 1;
				if (calls === 1) {
					leaked = repositories.orders;
					throw conflict;
				}
				return undefined;
			});

			expect(readDuringBackoff).toMatchObject({ code: "TRANSACTION_CLOSED" });
		});

		it("closes the facade of an attempt whose outbox write failed before the retry waits", async () => {
			const outboxFailure = new Error("outbox write failed");
			let leaked!: { add(order: MockAggregate): void };
			let addDuringBackoff: unknown = "not attempted";
			const inner: TransactionScope<undefined> = {
				transactional: <T>(fn: (_ctx: undefined) => Promise<T>) =>
					fn(undefined),
			};
			const scope = new RetryingTransactionScope(inner, {
				maxAttempts: 2,
				isRetryable: (error) => error === outboxFailure,
				sleep: async () => {
					try {
						leaked.add(createMockAggregate("late-1"));
						addDuringBackoff = "accepted";
					} catch (error) {
						addDuringBackoff = error;
					}
				},
			});
			let outboxCalls = 0;
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					outboxCalls += 1;
					if (outboxCalls === 1) throw outboxFailure;
				},
			});
			const { uow } = createUow({ scope, outbox });

			await uow.run(async ({ repositories }) => {
				leaked = repositories.orders;
				repositories.orders.add(createMockAggregate("o-1", [testEvent("o-1")]));
				return undefined;
			});

			expect(addDuringBackoff).toMatchObject({ code: "TRANSACTION_CLOSED" });
		});

		it("checks an abandoned attempt against its own session when the scope still commits it", async () => {
			let reachOutbox!: () => void;
			const outboxReached = new Promise<void>((resolve) => {
				reachOutbox = resolve;
			});
			let releaseOutbox!: () => void;
			const outboxReleased = new Promise<void>((resolve) => {
				releaseOutbox = resolve;
			});
			let outboxCalls = 0;
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					outboxCalls += 1;
					if (outboxCalls === 1) {
						reachOutbox();
						await outboxReleased;
					}
				},
			});
			// Breaks the scope contract on purpose: it starts a second attempt
			// and then still commits the first one.
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const first = fn(undefined);
					await outboxReached;
					void fn(undefined).catch(() => undefined);
					releaseOutbox();
					return first;
				},
			};
			const { uow } = createUow({ scope, outbox });
			const order = createMockAggregate("o-1", [testEvent("o-1")]);
			const other = createMockAggregate("o-2");
			let attempt = 0;

			const rejection = await uow
				.run(async ({ repositories }) => {
					attempt += 1;
					if (attempt === 1) {
						repositories.orders.trackLoaded(other);
						repositories.orders.add(order);
						void outboxReached.then(() => other.change(testEvent("o-2")));
					}
					return undefined;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "UNREGISTERED_CHANGES" });
		});

		it("fails an abandoned attempt that the scope still commits when a late write reaches it", async () => {
			let reachOutbox!: () => void;
			const outboxReached = new Promise<void>((resolve) => {
				reachOutbox = resolve;
			});
			let releaseOutbox!: () => void;
			const outboxReleased = new Promise<void>((resolve) => {
				releaseOutbox = resolve;
			});
			let outboxCalls = 0;
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					outboxCalls += 1;
					if (outboxCalls === 1) {
						reachOutbox();
						await outboxReleased;
					}
				},
			});
			let attempt = 0;
			let leakedOrders!: { add(order: MockAggregate): void };
			let lateCall: unknown = "not attempted";
			// Breaks the scope contract on purpose: it starts a second attempt
			// and then still commits the first one.
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const first = fn(undefined);
					await outboxReached;
					await fn(undefined).catch(() => undefined);
					try {
						leakedOrders.add(createMockAggregate("late-1"));
						lateCall = "accepted";
					} catch (error) {
						lateCall = error;
					}
					releaseOutbox();
					return first;
				},
			};
			const { uow } = createUow({ scope, outbox });

			const rejection = await uow
				.run(async ({ repositories }) => {
					attempt += 1;
					if (attempt === 1) {
						leakedOrders = repositories.orders;
						repositories.orders.add(
							createMockAggregate("o-1", [testEvent("o-1")]),
						);
					}
					return undefined;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(lateCall).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toBe(lateCall);
		});

		it("ends every session of the run, also one that an overlapping attempt closed during its flush", async () => {
			let enterFlush!: () => void;
			const flushEntered = new Promise<void>((resolve) => {
				enterFlush = resolve;
			});
			let releaseFlush!: () => void;
			const flushReleased = new Promise<void>((resolve) => {
				releaseFlush = resolve;
			});
			let flushCalls = 0;
			let attempt = 0;
			let firstAttemptOrders!: { add(order: MockAggregate): void };
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const first = fn(undefined);
					await flushEntered;
					await fn(undefined).catch(() => undefined);
					releaseFlush();
					return first;
				},
			};
			const uow = new UnitOfWork({
				scope,
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							flushCalls += 1;
							if (flushCalls === 1) {
								enterFlush();
								await flushReleased;
							}
						},
						create: () => ({}),
					}),
				},
			});

			await uow.run(async ({ repositories }) => {
				attempt += 1;
				if (attempt === 1) {
					firstAttemptOrders = repositories.orders;
					repositories.orders.add(createMockAggregate("o-1"));
				}
				return undefined;
			});

			expect(() =>
				firstAttemptOrders.add(createMockAggregate("late-1")),
			).toThrow(expect.objectContaining({ code: "TRANSACTION_CLOSED" }));
		});

		it("an abandoned attempt that throws late does not relabel the failure of the live attempt", async () => {
			const lateFailure = new Error("abandoned attempt fails late");
			const commitFailure = new Error("live attempt fails at COMMIT");
			let releaseAbandoned!: () => void;
			const abandonedReleased = new Promise<void>((resolve) => {
				releaseAbandoned = resolve;
			});
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					const abandoned = fn(undefined).catch(() => undefined);
					await fn(undefined);
					releaseAbandoned();
					await abandoned;
					throw commitFailure;
				},
			};
			const { uow } = createUow({ scope });
			let calls = 0;

			const rejection = await uow
				.run(async () => {
					calls += 1;
					if (calls === 1) {
						await abandonedReleased;
						throw lateFailure;
					}
					return "completed";
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toBeInstanceOf(CommitError);
			expect((rejection as CommitError).cause).toBe(commitFailure);
		});
	});

	describe("cancellation (AbortSignal)", () => {
		it("passes the abort reason through when the scope rejects between attempts", async () => {
			const controller = new AbortController();
			const cancellation = new Error("caller cancelled");
			// A retrying scope whose backoff wait observes the abort: it
			// rejects with the abort reason WITHOUT re-entering the callback,
			// so the attempt flags still describe the previous attempt.
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					try {
						return await fn(undefined);
					} catch {
						controller.abort(cancellation);
						throw cancellation;
					}
				},
			};
			const uow = new UnitOfWork({
				scope,
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {},
						create: () => ({}),
					}),
				},
			});

			const rejection = await uow
				.run(
					async () => {
						throw new Error("attempt 1 conflict");
					},
					{ signal: controller.signal },
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			// The cancellation, not a RollbackError with a retryable cause.
			expect(rejection).toBe(cancellation);
		});

		it("an already-aborted signal rejects run() before opening a transaction", async () => {
			let txOpened = false;
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
					txOpened = true;
					return fn(undefined);
				},
			};
			const { uow } = createUow({ scope });

			const ac = new AbortController();
			ac.abort(new Error("client gave up"));

			let workRan = false;
			await expect(
				uow.run(
					async () => {
						workRan = true;
						return "x";
					},
					{ signal: ac.signal },
				),
			).rejects.toThrow("client gave up");

			expect(txOpened).toBe(false);
			expect(workRan).toBe(false);
		});

		it("rejects with a real Error, not undefined, when a non-spec signal has no reason", async () => {
			const { uow } = createUow();
			// A spec-compliant AbortSignal always populates `reason` when
			// aborted; a minimal polyfill might not. The pre-flight must not
			// `throw undefined`.
			const polyfillSignal = {
				aborted: true,
				reason: undefined,
			} as AbortSignal;

			await expect(
				uow.run(async () => "x", { signal: polyfillSignal }),
			).rejects.toBeInstanceOf(Error);
		});

		it("exposes the signal on the context for cooperative checks", async () => {
			const { uow } = createUow();
			const ac = new AbortController();

			let seen: AbortSignal | undefined;
			await uow.run(
				async (ctx) => {
					seen = ctx.signal;
					return "ok";
				},
				{ signal: ac.signal },
			);

			expect(seen).toBe(ac.signal);
		});

		it("forwards the signal to the TransactionScope's transactional options", async () => {
			let receivedOpts: { signal?: AbortSignal } | undefined;
			const scope: TransactionScope<undefined> = {
				transactional: async <T>(
					fn: (_ctx: undefined) => Promise<T>,
					opts?: { signal?: AbortSignal },
				) => {
					receivedOpts = opts;
					return fn(undefined);
				},
			};
			const { uow } = createUow({ scope });
			const ac = new AbortController();

			await uow.run(async () => "ok", { signal: ac.signal });

			expect(receivedOpts?.signal).toBe(ac.signal);
		});

		it("a cooperative abort mid-work rolls back: error passes through, no acknowledgement", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const { uow } = createUow({ outbox });
			const agg = createMockAggregate("order-1", [testEvent("order-1")]);
			const ac = new AbortController();

			await expect(
				uow.run(
					async (ctx) => {
						ctx.repositories.orders.add(agg);
						ac.abort(new Error("deadline exceeded"));
						if (ctx.signal?.aborted) throw ctx.signal.reason;
						return "unreachable";
					},
					{ signal: ac.signal },
				),
			).rejects.toThrow("deadline exceeded");

			expect(persistedVersionOf(agg)).toBeUndefined();
			expect(outbox.added).toHaveLength(0);
		});

		it("runs normally when no signal is supplied (backwards compatible)", async () => {
			const { uow } = createUow();
			const result = await uow.run(async () => "ok");
			expect(result).toBe("ok");
		});
	});

	describe("registration guard: events recorded after load but never registered", () => {
		/** A loadable state-stored aggregate with a test-only event recorder. */
		function loadable(id: string, initialEvents: TestEvent[] = []) {
			class LoadableAggregate extends StateStoredAggregate<
				Readonly<Record<string, never>>,
				TestId,
				TestEvent
			> {
				protected readonly aggregateType = "MockOrder";

				constructor() {
					super(id as TestId, {});
					this.setVersion(1 as Version);
					for (const event of initialEvents) this.addDomainEvent(event);
				}

				public record(event: TestEvent): void {
					this.setState(this.state, event);
				}

				/** Appends a decision without a state change, so the version stays. */
				public note(event: TestEvent): void {
					this.addDomainEvent(event);
				}
			}

			return new LoadableAggregate();
		}

		function createLoadableUow(aggregate: ReturnType<typeof loadable>) {
			type Loadable = ReturnType<typeof loadable>;
			return new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: aggregate.constructor as AggregateClass<Loadable>,
						persistence: versionPersistenceModel<Loadable>(),
						physicalRemoval: true,
						flush: async () => {},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: Loadable) => tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
		}

		it("throws UNREGISTERED_CHANGES when events are recorded after load and never registered", async () => {
			const agg = loadable("o-1"); // loaded clean
			const uow = createLoadableUow(agg);

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(agg); // findById
					agg.record(testEvent("o-1")); // a domain method records an event
					// ...but repository.update is never called
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(rejection).toMatchObject({ code: "UNREGISTERED_CHANGES" });
			expect(rejection).not.toBeInstanceOf(InfrastructureError);
		});

		it("throws UNREGISTERED_CHANGES when a decision is added after load without a version change", async () => {
			// The version net cannot see this one: addDomainEvent alone leaves
			// the version untouched, so only the pending-count net catches it.
			const agg = loadable("o-1");
			const uow = createLoadableUow(agg);

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(agg);
					agg.note(testEvent("o-1"));
					return undefined;
				})
				.then(
					() => undefined,
					(e: unknown) => e,
				);

			expect(agg.version).toBe(1);
			expect(rejection).toMatchObject({ code: "UNREGISTERED_CHANGES" });
		});

		it("flushes no write when a decision is added after load without a version change", async () => {
			const registered = createMockAggregate("registered");
			const forgotten = loadable("forgotten");
			type Loadable = ReturnType<typeof loadable>;
			const flushed: string[] = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						create: (_tx: undefined, tracking) =>
							new FakeOrderRepository(undefined, tracking),
						flush: async (_tx: undefined, write) => {
							flushed.push(write.aggregateIdentity.aggregateId);
						},
					}),
					loadables: defineTestRepository({
						aggregate: forgotten.constructor as AggregateClass<Loadable>,
						persistence: versionPersistenceModel<Loadable>(),
						flush: async () => {},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: Loadable) => tracking.trackLoaded(loaded),
						}),
					}),
				},
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(registered);
					repositories.loadables.trackLoaded(forgotten);
					registered.change();
					repositories.orders.update(registered, {
						expectedVersion: versionAtLoad,
					});
					forgotten.note(testEvent("forgotten"));
				})
				.catch((error: unknown) => error);

			expect(rejection).toMatchObject({
				code: "UNREGISTERED_CHANGES",
				details: { identity: forgotten.aggregateIdentity },
			});
			expect(flushed).toEqual([]);
		});

		it("does not throw when the mutated aggregate was registered", async () => {
			const agg = loadable("o-1");
			const uow = createLoadableUow(agg);

			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(agg);
				agg.record(testEvent("o-1"));
				repositories.orders.update(agg, { expectedVersion: versionAtLoad });
				return "ok";
			});

			expect(result).toBe("ok");
		});

		it("does not throw on a read-only load (no events recorded)", async () => {
			const agg = loadable("o-1");
			const uow = createLoadableUow(agg);

			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(agg);
				return "read-only";
			});

			expect(result).toBe("read-only");
		});

		it("does not false-positive on a dirty reconstitution that already carried events but gained none", async () => {
			// Reconstituted with events already in pendingEvents; the use case
			// only reads it. No NEW events after load, so no registration is owed.
			const agg = loadable("o-1", [testEvent("o-1")]);
			const uow = createLoadableUow(agg);

			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(agg);
				return "read-only-dirty";
			});

			expect(result).toBe("read-only-dirty");
		});

		it("does not throw when the mutated aggregate was deleted", async () => {
			const agg = loadable("o-1");
			const uow = createLoadableUow(agg);

			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(agg);
				agg.record(testEvent("o-1"));
				repositories.orders.remove(agg, { expectedVersion: versionAtLoad });
				return "deleted";
			});

			expect(result).toBe("deleted");
		});
	});

	describe("definition validation", () => {
		it("rejects a definition whose members would vanish in the spread", () => {
			// A class instance carries create/flush/mapError on the prototype;
			// the builder's spread copies own enumerable properties only, so
			// without validation the loss would surface as a bare TypeError
			// deep inside the first run().
			class PrototypeDefinition {
				readonly aggregate = MockAggregate;
				readonly persistence = versionPersistenceModel<MockAggregate>();
				create(): object {
					return {};
				}
				async flush(): Promise<void> {}
				mapError(): InfrastructureError {
					return new TestRepositoryError(new Error("x"));
				}
			}

			expect(() =>
				defineExplicitRepository<{
					add(aggregate: MockAggregate): void;
					update(aggregate: MockAggregate): void;
				}>()(new PrototypeDefinition() as never),
			).toThrow(/"create" is missing or not a function/);
		});

		function defineOrders(definition: object): unknown {
			return defineExplicitRepository<{
				add(aggregate: MockAggregate): void;
				update(aggregate: MockAggregate): void;
			}>()(definition as never);
		}

		const completeDefinition = {
			aggregate: MockAggregate,
			create: () => ({}),
			flush: async () => {},
			mapError: mapTestRepositoryError,
		};

		it.each(["capture", "changes", "isEmpty"] as const)(
			"rejects a persistence model without %s",
			(member) => {
				const { [member]: _removed, ...persistence } =
					versionPersistenceModel<MockAggregate>();

				expect(() =>
					defineOrders({ ...completeDefinition, persistence }),
				).toThrow(new RegExp(`"persistence\\.${member}" is not a function`));
			},
		);

		it("rejects a persistence model whose captureEquals is not a function", () => {
			const persistence = {
				...versionPersistenceModel<MockAggregate>(),
				captureEquals: true,
			};

			expect(() =>
				defineOrders({ ...completeDefinition, persistence }),
			).toThrow(/"persistence\.captureEquals" is not a function/);
		});

		it.each([
			["appendOnly", 1],
			["physicalRemoval", "yes"],
		] as const)(
			"rejects %s = %s because it is not a boolean",
			(flag, value) => {
				expect(() =>
					defineOrders({
						...completeDefinition,
						persistence: versionPersistenceModel<MockAggregate>(),
						[flag]: value,
					}),
				).toThrow(new RegExp(`"${flag}" must be true or false`));
			},
		);
	});

	describe("an ended event source", () => {
		it("rejects the events of an aggregate created again under a removed identity", async () => {
			const outbox = new InMemoryOutbox<TestEvent>();
			const { uow } = createUow({ outbox });
			await uow.run(async ({ repositories }) => {
				repositories.orders.add(createMockAggregate("o-1", [testEvent("o-1")]));
			});
			await uow.run(async ({ repositories }) => {
				const removed = createMockAggregate("o-1");
				repositories.orders.trackLoaded(removed);
				repositories.orders.remove(removed, { expectedVersion: versionAtLoad });
			});
			const recreated = createMockAggregate("o-1", [testEvent("o-1")]);
			recreated.change(testEvent("o-1"));

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.add(recreated);
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
			expect(
				(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
			).toMatch(/event source ended/);
			expect(persistedVersionOf(recreated)).toBeUndefined();
		});
	});

	describe("registration window", () => {
		function uowWithGatedFlush() {
			let enterFlush!: () => void;
			const flushEntered = new Promise<void>((resolve) => {
				enterFlush = resolve;
			});
			let releaseFlush!: () => void;
			const flushReleased = new Promise<void>((resolve) => {
				releaseFlush = resolve;
			});
			const flushed: string[] = [];
			const outbox = recordingOutbox<TestEvent>();
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox,
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						physicalRemoval: true,
						flush: async (_tx: undefined, write) => {
							enterFlush();
							await flushReleased;
							flushed.push(write.aggregateIdentity.aggregateId);
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			return { uow, outbox, flushed, flushEntered, releaseFlush };
		}

		it.each(["add", "update", "remove"] as const)(
			"rejects a late %s while the flush runs, and fails the run before it commits",
			async (operation) => {
				const { uow, outbox, flushed, flushEntered, releaseFlush } =
					uowWithGatedFlush();
				const late = createMockAggregate("late-1", [testEvent("late-1")]);
				let lateCall: unknown = "not attempted";

				const rejection = await uow
					.run(async ({ repositories }) => {
						const orders = repositories.orders;
						if (operation !== "add") orders.trackLoaded(late);
						orders.add(createMockAggregate("first-1", [testEvent("first-1")]));
						void flushEntered.then(() => {
							try {
								orders[operation](late, { expectedVersion: versionAtLoad });
								lateCall = "accepted";
							} catch (error) {
								lateCall = error;
							}
							releaseFlush();
						});
						return undefined;
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(lateCall).toMatchObject({ code: "AGGREGATE_TRACKING" });
				expect(lateCall).toMatchObject({
					details: { reason: "registered_during_flush", operation },
				});
				expect(rejection).toBe(lateCall);
				expect(flushed).toEqual(["first-1"]);
				expect(outbox.added).toEqual([]);
				expect(persistedVersionOf(late)).toBeUndefined();
			},
		);

		it.each(["add", "update", "remove"] as const)(
			"fails the run when a late %s arrives while the outbox write runs, even if the caller swallows the error",
			async (operation) => {
				const late = createMockAggregate("late-1", [testEvent("late-1")]);
				let lateCall: unknown = "not attempted";
				let registerLate: () => void = () => {};
				const uow = new UnitOfWork({
					scope: createMockScope(),
					outbox: recordingOutbox<TestEvent>({
						add: async () => {
							registerLate();
							await new Promise((resolve) => setTimeout(resolve, 0));
						},
					}),
					repositories: {
						orders: defineTestRepository({
							aggregate: MockAggregate,
							persistence: versionPersistenceModel<MockAggregate>(),
							physicalRemoval: true,
							flush: async () => {},
							create: (_tx: undefined, tracking) => ({
								trackLoaded: (loaded: MockAggregate) =>
									tracking.trackLoaded(loaded),
							}),
						}),
					},
				});

				const rejection = await uow
					.run(async ({ repositories }) => {
						const orders = repositories.orders;
						if (operation !== "add") orders.trackLoaded(late);
						orders.add(createMockAggregate("first-1", [testEvent("first-1")]));
						registerLate = () =>
							queueMicrotask(() => {
								try {
									orders[operation](late, { expectedVersion: versionAtLoad });
									lateCall = "accepted";
								} catch (error) {
									lateCall = error;
								}
							});
						return undefined;
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(lateCall).toMatchObject({ code: "AGGREGATE_TRACKING" });
				expect(lateCall).toMatchObject({
					details: { reason: "registered_during_flush", operation },
				});
				expect(rejection).toBe(lateCall);
			},
		);

		it("passes the publish chain of the run to the post-commit publication", async () => {
			const bus = createMockBus();
			const publish = bus.publish;
			let received: PublishOptions | undefined;
			bus.publish = async (events, options) => {
				received = options;
				await publish(events, options);
			};
			const { uow } = createUow({ bus });
			const publishChain = {} as PublishChain;

			await uow.run(
				async ({ repositories }) => {
					repositories.orders.add(
						createMockAggregate("first-1", [testEvent("first-1")]),
					);
				},
				{ publishChain },
			);

			expect(received?.publishChain).toBe(publishChain);
		});

		it("reports a closed unit of work to a write after the last check before the commit", async () => {
			let leakedOrders!: { add(order: MockAggregate): void };
			let lateCall: unknown = "not attempted";
			const bus = createMockBus();
			const publish = bus.publish;
			bus.publish = async (events, options) => {
				try {
					leakedOrders.add(createMockAggregate("late-2"));
					lateCall = "accepted";
				} catch (error) {
					lateCall = error;
				}
				await publish(events, options);
			};
			const { uow } = createUow({ bus });

			const result = await uow.run(async ({ repositories }) => {
				leakedOrders = repositories.orders;
				repositories.orders.add(
					createMockAggregate("first-1", [testEvent("first-1")]),
				);
				return "committed";
			});

			expect(result).toBe("committed");
			expect(lateCall).toMatchObject({ code: "TRANSACTION_CLOSED" });
		});

		it("keeps a repeated add of the same unchanged instance a no-op while the transaction commits", async () => {
			const order = createMockAggregate("order-1", [testEvent("order-1")]);
			let leakedOrders!: { add(order: MockAggregate): void };
			let repeatedCall: unknown = "not attempted";
			const outbox = recordingOutbox<TestEvent>();
			const add = outbox.add;
			outbox.add = async (candidates) => {
				try {
					leakedOrders.add(order);
					repeatedCall = "accepted";
				} catch (error) {
					repeatedCall = error;
				}
				await add(candidates, undefined);
			};
			const { uow } = createUow({ outbox });

			await uow.run(async ({ repositories }) => {
				leakedOrders = repositories.orders;
				repositories.orders.add(order);
			});

			expect(repeatedCall).toBe("accepted");
			expect(outbox.added).toHaveLength(1);
		});

		it.each(["add", "update", "remove"] as const)(
			"accepts a repeated %s of the same unchanged instance while the flush runs",
			async (operation) => {
				const { uow, outbox, flushed, flushEntered, releaseFlush } =
					uowWithGatedFlush();
				const order = createMockAggregate("order-1", [testEvent("order-1")]);
				let repeatedCall: unknown = "not attempted";

				await uow.run(async ({ repositories }) => {
					const orders = repositories.orders;
					if (operation !== "add") orders.trackLoaded(order);
					orders[operation](order, { expectedVersion: versionAtLoad });
					void flushEntered.then(() => {
						try {
							orders[operation](order, { expectedVersion: versionAtLoad });
							repeatedCall = "accepted";
						} catch (error) {
							repeatedCall = error;
						}
						releaseFlush();
					});
				});

				expect(repeatedCall).toBe("accepted");
				expect(flushed).toEqual(["order-1"]);
				expect(outbox.added).toHaveLength(1);
			},
		);

		it.each(["update", "remove"] as const)(
			"rejects a repeated %s that expects another version while the flush runs, and fails the run before it commits",
			async (operation) => {
				const { uow, outbox, flushEntered, releaseFlush } = uowWithGatedFlush();
				const order = createMockAggregate("order-1", [testEvent("order-1")]);
				let repeatedCall: unknown = "not attempted";

				const rejection = await uow
					.run(async ({ repositories }) => {
						const orders = repositories.orders;
						orders.trackLoaded(order);
						orders[operation](order, { expectedVersion: versionAtLoad });
						void flushEntered.then(() => {
							try {
								orders[operation](order, { expectedVersion: 3 as Version });
								repeatedCall = "accepted";
							} catch (error) {
								repeatedCall = error;
							}
							releaseFlush();
						});
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(repeatedCall).toMatchObject({
					code: "EXPECTED_VERSION_MISMATCH",
					expectedVersion: 3,
					loadedVersion: 1,
				});
				expect(rejection).toBe(repeatedCall);
				expect(outbox.added).toEqual([]);
			},
		);

		it.each(["update", "remove"] as const)(
			"rejects a repeated %s without an expected version while the flush runs, and fails the run before it commits",
			async (operation) => {
				const { uow, outbox, flushEntered, releaseFlush } = uowWithGatedFlush();
				const order = createMockAggregate("order-1", [testEvent("order-1")]);
				let repeatedCall: unknown = "not attempted";

				const rejection = await uow
					.run(async ({ repositories }) => {
						const orders = repositories.orders;
						orders.trackLoaded(order);
						orders[operation](order, { expectedVersion: versionAtLoad });
						void flushEntered.then(() => {
							try {
								(orders[operation] as (aggregate: MockAggregate) => void)(
									order,
								);
								repeatedCall = "accepted";
							} catch (error) {
								repeatedCall = error;
							}
							releaseFlush();
						});
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(repeatedCall).toMatchObject({
					code: "AGGREGATE_TRACKING",
					details: { reason: "expected_version_missing" },
				});
				expect(rejection).toBe(repeatedCall);
				expect(outbox.added).toEqual([]);
			},
		);

		it.each(["update", "remove"] as const)(
			"rejects a repeated %s with an expected version that is not a version while the flush runs, and fails the run before it commits",
			async (operation) => {
				const { uow, outbox, flushEntered, releaseFlush } = uowWithGatedFlush();
				const order = createMockAggregate("order-1", [testEvent("order-1")]);
				let repeatedCall: unknown = "not attempted";

				const rejection = await uow
					.run(async ({ repositories }) => {
						const orders = repositories.orders;
						orders.trackLoaded(order);
						orders[operation](order, { expectedVersion: versionAtLoad });
						void flushEntered.then(() => {
							try {
								orders[operation](order, { expectedVersion: 1.5 as Version });
								repeatedCall = "accepted";
							} catch (error) {
								repeatedCall = error;
							}
							releaseFlush();
						});
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(repeatedCall).toMatchObject({ code: "INVALID_VERSION" });
				expect(rejection).toBe(repeatedCall);
				expect(outbox.added).toEqual([]);
			},
		);
	});

	describe("changes during the outbox write", () => {
		class NotedOrder extends StateStoredAggregate<
			{ readonly note: string },
			TestId,
			TestEvent
		> {
			protected readonly aggregateType = "MockOrder";

			constructor(id: string) {
				super(id as TestId, { note: "" });
				this.setVersion(1 as Version);
			}

			note(note: string, event?: TestEvent): void {
				this.setState({ note }, event);
			}

			noteWithoutVersionBump(note: string): void {
				this.setStateWithoutVersionBump({ note });
			}

			get currentNote(): string {
				return this.state.note;
			}
		}

		function uowWhoseOutboxWriteYields(onOutboxWrite: () => void) {
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>({
					add: async () => {
						onOutboxWrite();
						await new Promise((resolve) => setTimeout(resolve, 0));
					},
				}),
				repositories: {
					orders: defineTestRepository({
						aggregate: NotedOrder,
						persistence: {
							capture: (order: NotedOrder) => order.currentNote,
							changes: (baseline: string, order: NotedOrder) =>
								baseline === order.currentNote ? undefined : order.currentNote,
							isEmpty: (change: string | undefined) => change === undefined,
						},
						flush: async () => {},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: NotedOrder) => tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			return uow;
		}

		it("fails the run with mutated_after_registration when leaked work records an event while the outbox write runs", async () => {
			const order = new NotedOrder("o-1");
			const uow = uowWhoseOutboxWriteYields(() => {
				queueMicrotask(() => order.note("late", testEvent("o-1")));
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(order);
					order.note("first", testEvent("o-1"));
					repositories.orders.update(order, { expectedVersion: versionAtLoad });
					return undefined;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: { reason: "mutated_after_registration" },
			});
			expect(persistedVersionOf(order)).toBeUndefined();
		});

		it("fails the run when leaked work changes registered state while the outbox write runs", async () => {
			const order = new NotedOrder("o-1");
			const uow = uowWhoseOutboxWriteYields(() => {
				queueMicrotask(() => order.noteWithoutVersionBump("late"));
			});

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(order);
					order.note("first", testEvent("o-1"));
					repositories.orders.update(order, { expectedVersion: versionAtLoad });
					return undefined;
				})
				.then(
					() => "committed",
					(error: unknown) => error,
				);

			expect(rejection).toMatchObject({ code: "AGGREGATE_TRACKING" });
			expect(rejection).toMatchObject({
				details: { reason: "mutated_after_registration" },
			});
			expect(persistedVersionOf(order)).toBeUndefined();
		});

		it.each([
			[
				"records an event",
				(other: NotedOrder) => other.note("late", testEvent("o-2")),
			],
			[
				"changes its state",
				(other: NotedOrder) => other.noteWithoutVersionBump("late"),
			],
		] as const)(
			"fails the run when leaked work %s on a loaded aggregate without a write while the outbox write runs",
			async (_change, change) => {
				const order = new NotedOrder("o-1");
				const other = new NotedOrder("o-2");
				const uow = uowWhoseOutboxWriteYields(() => {
					queueMicrotask(() => change(other));
				});

				const rejection = await uow
					.run(async ({ repositories }) => {
						repositories.orders.trackLoaded(order);
						repositories.orders.trackLoaded(other);
						order.note("first", testEvent("o-1"));
						repositories.orders.update(order, {
							expectedVersion: versionAtLoad,
						});
						return undefined;
					})
					.then(
						() => "committed",
						(error: unknown) => error,
					);

				expect(rejection).toMatchObject({ code: "UNREGISTERED_CHANGES" });
				expect(rejection).toMatchObject({
					details: {
						identity: { aggregateType: "MockOrder", aggregateId: "o-2" },
					},
				});
				expect(persistedVersionOf(order)).toBeUndefined();
			},
		);
	});

	describe("conflict attribution", () => {
		const identity = { aggregateType: "MockAggregate", aggregateId: "o-1" };

		function uowWhoseFlushThrows(
			failure: unknown,
			onMapError: (error: unknown) => void = () => {},
		) {
			return new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						physicalRemoval: true,
						flush: async () => {
							throw failure;
						},
						mapError: (error) => {
							onMapError(error);
							return mapTestRepositoryError(error);
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
		}

		async function rejectionOf(run: Promise<unknown>): Promise<unknown> {
			return run.then(
				() => undefined,
				(error: unknown) => error,
			);
		}

		it.each(["update", "remove"] as const)(
			"names the registered %s on a conflict that the flush raised without an intent",
			async (intent) => {
				const conflict = new ConcurrencyConflictError({
					reason: "stale_version",
					identity,
					expectedVersion: 1,
					actualVersion: 2,
				});
				const uow = uowWhoseFlushThrows(conflict);
				const aggregate = createMockAggregate("o-1");

				const rejection = await rejectionOf(
					uow.run(async ({ repositories }) => {
						repositories.orders.trackLoaded(aggregate);
						repositories.orders[intent](aggregate, {
							expectedVersion: versionAtLoad,
						});
						return undefined;
					}),
				);

				expect(rejection).toBeInstanceOf(ConcurrencyConflictError);
				expect(rejection).toMatchObject({ intent, reason: "stale_version" });
			},
		);

		it("names the registered update on a conflict that mapError builds", async () => {
			const uniqueViolation = new Error("duplicate key value");
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							throw uniqueViolation;
						},
						mapError: (error, write) =>
							new ConcurrencyConflictError({
								reason: "stale_version",
								identity: write.aggregateIdentity,
								expectedVersion: 1,
								actualVersion: 2,
								cause: error,
							}),
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(rejection).toBeInstanceOf(ConcurrencyConflictError);
			expect(rejection).toMatchObject({ intent: "update" });
		});

		it("names an add on a conflict from a creation race", async () => {
			const conflict = new ConcurrencyConflictError({
				reason: "stale_version",
				identity,
				expectedVersion: 0,
				actualVersion: 3,
			});
			const uow = uowWhoseFlushThrows(conflict);

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.add(createMockAggregate("o-1"));
					return undefined;
				}),
			);

			expect(rejection).toMatchObject({ intent: "add" });
			expect((rejection as Error).message).toContain(
				"add of MockAggregate(o-1)",
			);
		});

		it("replaces an intent that disagrees with the registered write", async () => {
			const conflict = new ConcurrencyConflictError({
				reason: "aggregate_absent",
				identity,
				intent: "remove",
				expectedVersion: 1,
			});
			const uow = uowWhoseFlushThrows(conflict);
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(rejection).toMatchObject({ intent: "update" });
		});

		it("names the intent on a conflict that the flush wrapped in its own error", async () => {
			const conflict = new ConcurrencyConflictError({
				reason: "stale_version",
				identity,
				expectedVersion: 1,
				actualVersion: 2,
			});
			const uow = uowWhoseFlushThrows(new TestRepositoryError(conflict));
			const aggregate = createMockAggregate("o-1");

			await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(conflict.intent).toBe("update");
			expect(conflict.message).toContain("update of MockAggregate(o-1)");
		});

		it("names the intent on a conflict from another kit copy by its code", async () => {
			const foreign = Object.assign(new Error("foreign copy conflict"), {
				code: "CONCURRENCY_CONFLICT",
				category: "INFRASTRUCTURE",
				retryable: true,
				intent: null,
			});
			const uow = uowWhoseFlushThrows(foreign);
			const aggregate = createMockAggregate("o-1");

			await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(foreign.intent).toBe("update");
		});

		it("keeps the class, the extra fields, and the throw site of the conflict", async () => {
			class StoreConflict extends ConcurrencyConflictError {
				readonly sqlState = "40001";
			}
			const conflict = new StoreConflict({
				reason: "stale_version",
				identity,
				expectedVersion: 1,
				actualVersion: 2,
			});
			const throwSite = String(conflict.stack).split("\n").slice(1).join("\n");
			const uow = uowWhoseFlushThrows(conflict);
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(rejection).toBe(conflict);
			expect(rejection).toBeInstanceOf(StoreConflict);
			expect(conflict.sqlState).toBe("40001");
			expect(String(conflict.stack)).toContain(throwSite);
			expect(String(conflict.stack).split("\n")[0]).toContain(
				"update of MockAggregate(o-1)",
			);
		});

		it("names the intent on an inconsistent conflict instead of failing", async () => {
			const conflict = new ConcurrencyConflictError({
				reason: "stale_version",
				identity,
				expectedVersion: 1,
			} as unknown as ConstructorParameters<
				typeof ConcurrencyConflictError
			>[0]);
			const uow = uowWhoseFlushThrows(conflict);
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(rejection).toBe(conflict);
			expect(conflict.intent).toBe("update");
		});

		it("names the intent on a statement defect that did not know the write", async () => {
			const defect = invalidFlushStatementError({
				identity,
				reason: "no_version",
				received: "3 (string)",
			});
			const uow = uowWhoseFlushThrows(defect);
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(rejection).toBe(defect);
			expect(defect.details.intent).toBe("update");
			expect(defect.message).toContain("update of MockAggregate(o-1)");
		});

		it("keeps the reason, the versions, and the cause of the conflict it attributes", async () => {
			const readFailure = new Error("connection reset");
			const conflict = new ConcurrencyConflictError({
				reason: "version_unknown",
				identity,
				expectedVersion: 1,
				cause: readFailure,
			});
			let mapped: unknown;
			const uow = uowWhoseFlushThrows(conflict, (error) => {
				mapped = error;
			});
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				}),
			);

			expect(rejection).toBe(conflict);
			expect(mapped).toBe(conflict);
			expect(rejection).toMatchObject({
				intent: "update",
				reason: "version_unknown",
				identity,
				expectedVersion: 1,
				actualVersion: null,
				retryable: true,
			});
			expect((rejection as Error).cause).toBe(readFailure);
		});
	});

	describe("expected version of an update and a removal", () => {
		type RecordedWrite = AggregatePersistenceWrite<
			MockAggregate,
			Version | undefined
		>;

		function uowThatRecordsWrites(scope?: TransactionScope<undefined>) {
			const writes: RecordedWrite[] = [];
			const { uow } = createUow({
				scope,
				flush: async (_tx, write) => {
					writes.push(write);
				},
			});
			return { uow, writes };
		}

		async function rejectionOf(run: Promise<unknown>): Promise<unknown> {
			return run.then(
				() => undefined,
				(error: unknown) => error,
			);
		}

		it.each(["update", "remove"] as const)(
			"registers the %s that expects the version that the unit of work loaded",
			async (intent) => {
				const { uow, writes } = uowThatRecordsWrites();
				const aggregate = createMockAggregate("o-1");

				await uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					repositories.orders[intent](aggregate, {
						expectedVersion: 1 as Version,
					});
				});

				expect(writes).toHaveLength(1);
				expect(writes[0]).toMatchObject({ intent, expectedVersion: 1 });
			},
		);

		it.each(["update", "remove"] as const)(
			"rejects the %s that expects another version than the unit of work loaded",
			async (intent) => {
				const { uow, writes } = uowThatRecordsWrites();
				const aggregate = createMockAggregate("o-1");

				const rejection = await rejectionOf(
					uow.run(async ({ repositories }) => {
						repositories.orders.trackLoaded(aggregate);
						aggregate.change();
						repositories.orders[intent](aggregate, {
							expectedVersion: 3 as Version,
						});
					}),
				);

				expect(rejection).toBeInstanceOf(ExpectedVersionMismatchError);
				expect(rejection).toMatchObject({
					code: "EXPECTED_VERSION_MISMATCH",
					category: "INFRASTRUCTURE",
					retryable: false,
					intent,
					identity: { aggregateType: "MockOrder", aggregateId: "o-1" },
					expectedVersion: 3,
					loadedVersion: 1,
				});
				expect(writes).toEqual([]);
			},
		);

		it("names both versions and the aggregate in the message of the mismatch", async () => {
			const { uow } = uowThatRecordsWrites();
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					repositories.orders.update(aggregate, {
						expectedVersion: 3 as Version,
					});
				}),
			);

			expect((rejection as Error).message).toBe(
				"Cannot register the update of MockOrder(o-1): the caller expects " +
					"version 3, the unit of work loaded version 1. The caller must " +
					"read the aggregate again and decide again.",
			);
		});

		it("runs one attempt in a retrying scope when the expected version differs", async () => {
			let attempts = 0;
			const countingScope: TransactionScope<undefined> = {
				transactional: (fn) => {
					attempts += 1;
					return fn(undefined);
				},
			};
			const { uow } = uowThatRecordsWrites(
				new RetryingTransactionScope(countingScope, {
					maxAttempts: 3,
					sleep: async () => {},
				}),
			);

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					const aggregate = repositories.orders.trackLoaded(
						createMockAggregate("o-1"),
					);
					aggregate.change();
					repositories.orders.update(aggregate, {
						expectedVersion: 3 as Version,
					});
				}),
			);

			expect(rejection).toBeInstanceOf(ExpectedVersionMismatchError);
			expect(attempts).toBe(1);
		});

		it("rejects a repeated update that expects another version than the first", async () => {
			const { uow, writes } = uowThatRecordsWrites();
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					repositories.orders.update(aggregate, {
						expectedVersion: 3 as Version,
					});
				}),
			);

			expect(rejection).toBeInstanceOf(ExpectedVersionMismatchError);
			expect(writes).toEqual([]);
		});

		it("rejects a repeated remove that expects another version than the first", async () => {
			const { uow, writes } = uowThatRecordsWrites();
			const aggregate = createMockAggregate("o-1");

			const rejection = await rejectionOf(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					repositories.orders.remove(aggregate, {
						expectedVersion: versionAtLoad,
					});
					repositories.orders.remove(aggregate, {
						expectedVersion: 3 as Version,
					});
				}),
			);

			expect(rejection).toBeInstanceOf(ExpectedVersionMismatchError);
			expect(writes).toEqual([]);
		});

		it.each([
			["no second argument", undefined],
			["an expectation without an expected version", {}],
			["an expected version that is undefined", { expectedVersion: undefined }],
			["an expected version that is null", { expectedVersion: null }],
		])("rejects an update with %s", async (_name, expectation) => {
			const { uow, writes } = uowThatRecordsWrites();
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change();
					const update = repositories.orders.update as (
						aggregate: MockAggregate,
						expectation: unknown,
					) => void;
					update(aggregate, expectation);
				}),
				"expected_version_missing",
			);
			expect(writes).toEqual([]);
		});

		it.each([
			["a numeric string", "1"],
			["a fraction", 1.5],
			["a negative number", -1],
			["a symbol of another origin", Symbol("versionAtLoad")],
		])(
			"rejects an expected version that is %s",
			async (_name, expectedVersion) => {
				const { uow, writes } = uowThatRecordsWrites();
				const aggregate = createMockAggregate("o-1");

				const rejection = await rejectionOf(
					uow.run(async ({ repositories }) => {
						repositories.orders.trackLoaded(aggregate);
						aggregate.change();
						const update = repositories.orders.update as (
							aggregate: MockAggregate,
							expectation: unknown,
						) => void;
						update(aggregate, { expectedVersion });
					}),
				);

				expect(rejection).toMatchObject({
					code: "INVALID_VERSION",
					category: "WIRING",
				});
				expect(writes).toEqual([]);
			},
		);

		it.each([
			["no second argument", undefined],
			["an expectation without an expected version", {}],
			["an expected version that is undefined", { expectedVersion: undefined }],
			["an expected version that is null", { expectedVersion: null }],
		])("rejects a removal with %s", async (_name, expectation) => {
			const { uow, writes } = uowThatRecordsWrites();
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					const remove = repositories.orders.remove as (
						aggregate: MockAggregate,
						expectation: unknown,
					) => void;
					remove(aggregate, expectation);
				}),
				"expected_version_missing",
			);
			expect(writes).toEqual([]);
		});

		it.each([
			["a numeric string", "1"],
			["a fraction", 1.5],
			["a negative number", -1],
			["a symbol of another origin", Symbol("versionAtLoad")],
		])(
			"rejects a removal with an expected version that is %s",
			async (_name, expectedVersion) => {
				const { uow, writes } = uowThatRecordsWrites();
				const aggregate = createMockAggregate("o-1");

				const rejection = await rejectionOf(
					uow.run(async ({ repositories }) => {
						repositories.orders.trackLoaded(aggregate);
						const remove = repositories.orders.remove as (
							aggregate: MockAggregate,
							expectation: unknown,
						) => void;
						remove(aggregate, { expectedVersion });
					}),
				);

				expect(rejection).toMatchObject({
					code: "INVALID_VERSION",
					category: "WIRING",
				});
				expect(writes).toEqual([]);
			},
		);
	});

	describe("cross-copy cooperation", () => {
		it("passes a wiring error from flush to the caller, without the mapper", async () => {
			const wiringDefect = invalidFlushStatementError({
				identity: { aggregateType: "MockAggregate", aggregateId: "o-1" },
				intent: "update",
				reason: "statement_absent",
			});
			let mapperCalls = 0;
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							throw wiringDefect;
						},
						mapError: () => {
							mapperCalls += 1;
							return new TestRepositoryError(new Error("store unavailable"));
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change(testEvent("o-1"));
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			// A mapper must return an InfrastructureError, so mapping a wiring
			// defect would relabel a programming error as a store outage and
			// make a caller retry it.
			expect(rejection).toBe(wiringDefect);
			expect(mapperCalls).toBe(0);
		});

		it("passes a wiring error that the flush wrapped to the caller, without the mapper", async () => {
			const wiringDefect = invalidFlushStatementError({
				identity: { aggregateType: "MockAggregate", aggregateId: "o-1" },
				intent: "update",
				reason: "statement_absent",
			});
			let mapperCalls = 0;
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							throw new Error("order adapter failed", { cause: wiringDefect });
						},
						mapError: () => {
							mapperCalls += 1;
							return new TestRepositoryError(new Error("store unavailable"));
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change(testEvent("o-1"));
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect(rejection).toBe(wiringDefect);
			expect(mapperCalls).toBe(0);
		});

		it("passes a wiring error from another kit copy to the caller as well", async () => {
			// Structurally a wiring error, but not instanceof this copy's class.
			class ForeignWiringError extends Error {
				readonly category = "WIRING";
				readonly code = "INVALID_FLUSH_STATEMENT";
				readonly retryable = false;
			}
			const foreign = new ForeignWiringError("foreign copy wiring defect");
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							throw foreign;
						},
						mapError: () =>
							new TestRepositoryError(new Error("store unavailable")),
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change(testEvent("o-1"));
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect(rejection).toBe(foreign);
		});

		it("accepts a mapped infrastructure error from another kit copy", async () => {
			// Simulates an adapter package carrying its own copy of the kit:
			// structurally an InfrastructureError, but not instanceof this
			// copy's class.
			class ForeignConflictError extends Error {
				readonly category = "INFRASTRUCTURE";
				readonly code = "CONCURRENCY_CONFLICT";
				readonly retryable = true;
			}
			const foreign = new ForeignConflictError("foreign copy conflict");
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: versionPersistenceModel<MockAggregate>(),
						flush: async () => {
							throw new Error("db failure");
						},
						mapError: () => foreign as unknown as InfrastructureError,
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (loaded: MockAggregate) =>
								tracking.trackLoaded(loaded),
						}),
					}),
				},
			});
			const aggregate = createMockAggregate("o-1");

			const rejection = await uow
				.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change(testEvent("o-1"));
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					return undefined;
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			// The mapper behaved correctly; misclassifying its result as a
			// REPOSITORY_ERROR_MAPPING_FAILED would turn a retryable
			// conflict into a non-retryable wiring crash.
			expect(rejection).toBe(foreign);
		});

		it("rejects a hand-built definition object", async () => {
			const handBuilt = Object.freeze({
				aggregate: MockAggregate,
				persistence: versionPersistenceModel<MockAggregate>(),
				flush: async () => {},
				mapError: mapTestRepositoryError,
				create: () => ({}),
			});
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: { orders: handBuilt } as never,
			});

			await expect(uow.run(async () => undefined)).rejects.toMatchObject({
				code: "INVALID_REPOSITORY_DEFINITION",
			});
		});
	});

	describe("full-replacement persistence models", () => {
		interface OrderRow {
			readonly version: number;
			readonly pending: number;
		}

		// The PersistenceModel contract explicitly permits a change set that is
		// the whole row and never empty; mutation detection must not lean on
		// isEmpty().
		function fullReplacementModel(): PersistenceModel<
			MockAggregate,
			OrderRow,
			OrderRow
		> {
			const row = (aggregate: MockAggregate): OrderRow => ({
				version: aggregate.version as number,
				pending: aggregate.pendingEvents.length,
			});
			return {
				capture: row,
				changes: (_baseline, aggregate) => row(aggregate),
				isEmpty: () => false,
			};
		}

		function createFullReplacementUow() {
			const flushed: unknown[] = [];
			const uow = new UnitOfWork({
				scope: createMockScope(),
				outbox: recordingOutbox<TestEvent>(),
				repositories: {
					orders: defineTestRepository({
						aggregate: MockAggregate,
						persistence: fullReplacementModel(),
						flush: async (_tx: undefined, write) => {
							flushed.push(write.changes);
						},
						create: (_tx: undefined, tracking) => ({
							trackLoaded: (aggregate: MockAggregate) =>
								tracking.trackLoaded(aggregate),
						}),
					}),
				},
			});
			return { uow, flushed };
		}

		it("commits an update through a model whose change set is never empty", async () => {
			const { uow, flushed } = createFullReplacementUow();
			const aggregate = createMockAggregate("o-1");

			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(aggregate);
				aggregate.change(testEvent("o-1"));
				repositories.orders.update(aggregate, {
					expectedVersion: versionAtLoad,
				});
				return "ok";
			});

			expect(result).toBe("ok");
			expect(flushed).toEqual([
				{ value: { version: 2, pending: 1 }, empty: false },
			]);
		});

		it("tolerates a merely-loaded aggregate under a never-empty change set", async () => {
			const { uow } = createFullReplacementUow();
			const aggregate = createMockAggregate("o-1");

			const result = await uow.run(async ({ repositories }) => {
				repositories.orders.trackLoaded(aggregate);
				return "read-only";
			});

			expect(result).toBe("read-only");
		});

		it("still rejects mutation after registration under a full-replacement model", async () => {
			const { uow } = createFullReplacementUow();
			const aggregate = createMockAggregate("o-1");

			await expectTrackingFailure(
				uow.run(async ({ repositories }) => {
					repositories.orders.trackLoaded(aggregate);
					aggregate.change(testEvent("o-1"));
					repositories.orders.update(aggregate, {
						expectedVersion: versionAtLoad,
					});
					aggregate.change(testEvent("o-1"));
					return undefined;
				}),
				"mutated_after_registration",
			);
		});
	});
});
