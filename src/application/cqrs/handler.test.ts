import { describe, expect, it, vi } from "vite-plus/test";
import type { Aggregate, Version } from "../../domain/aggregate/aggregate";
import { EventSourcedAggregate } from "../../domain/aggregate/event-sourced-aggregate";
import { pendingEventLifecycleReadViewFor } from "../../domain/aggregate/pending-event-lifecycle";
import { StateStoredAggregate } from "../../domain/aggregate/state-stored-aggregate";
import {
	createDomainEvent,
	createDomainEventFactory,
	type DomainEvent,
} from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import { InfrastructureError } from "../../errors/kit-errors";
import type { EventCommitCandidate } from "../../messaging/committed-event";
import { InProcessEventBus } from "../../messaging/event-bus/event-bus";
import type { EventBus, PublishChain } from "../../messaging/event-bus/ports";
import type { OutboxWriter } from "../../messaging/outbox/ports";
import type { TransactionScope } from "../../persistence/repository/scope";
import { recordingOutbox } from "../../testing/recording-outbox";
import { unattributedAggregate } from "../../testing/unattributed-aggregate";
import { stampPendingEvents } from "../unit-of-work/stamp-pending-events";
import { type CommitRegistration, withCommit } from "./handler";

type TestEvent = DomainEvent<"OrderCreated", { orderId: string }>;
type TestId = Id<"TestId">;

class MockAggregate extends StateStoredAggregate<
	Readonly<Record<string, never>>,
	TestId,
	TestEvent
> {
	protected readonly aggregateType = "MockOrder";

	constructor(
		events: TestEvent[],
		version: number,
		restoredVersion?: number,
		// The aggregate takes the aggregate identity its events carry, so a fixture
		// event that belongs to "first" builds aggregate "first".
		id: TestId = (events[0]?.aggregateId ?? "agg-1") as TestId,
	) {
		super(id, {});
		if (restoredVersion !== undefined) {
			this.markReconstituted(restoredVersion as Version);
		}
		this.setVersion(version as Version);
		for (const event of events) this.addDomainEvent(event);
	}

	public advanceForObserverTest(): void {
		this.setVersion((this.version + 1) as Version);
	}

	public recordAfterRegistrationForTest(event: TestEvent): void {
		this.setVersion((this.version + 1) as Version);
		this.addDomainEvent(event);
	}
}

function createMockAggregate(
	events: TestEvent[],
	version = 1,
	restoredVersion?: number,
	id?: TestId,
): MockAggregate {
	return new MockAggregate(events, version, restoredVersion, id);
}

class EventSourcedOrder extends EventSourcedAggregate<
	{ readonly orderIds: readonly string[] },
	TestId,
	TestEvent
> {
	protected readonly aggregateType = "MockOrder";

	static restoredAt(version: number): EventSourcedOrder {
		const order = new EventSourcedOrder("agg-1" as TestId, { orderIds: [] });
		order.markReconstituted(version as Version);
		return order;
	}

	static create(): EventSourcedOrder {
		return new EventSourcedOrder("agg-1" as TestId, { orderIds: [] });
	}

	recordOrder(orderId: string): void {
		this.apply(this.createEvent<TestEvent>("OrderCreated", { orderId }));
	}

	protected readonly folds = {
		OrderCreated: (
			state: { readonly orderIds: readonly string[] },
			event: { readonly payload: { readonly orderId: string } },
		) => ({ orderIds: [...state.orderIds, event.payload.orderId] }),
	};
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

/** Expected persistence envelope for one collected event. */
function stamped(
	event: TestEvent,
	aggregateVersion = 1,
	commitSequence = 0,
	commitSize = 1,
): EventCommitCandidate<TestEvent> {
	return {
		event,
		source: {
			aggregateId: event.aggregateId ?? "agg-1",
			aggregateType: event.aggregateType ?? "MockOrder",
		},
		position: {
			aggregateVersion,
			commitSequence,
			commitSize,
		},
	};
}

/** The registered MockOrder as an instance from another package copy. */
function unstampedOrder(
	events: ReadonlyArray<TestEvent>,
): Aggregate<TestId, TestEvent> {
	return unattributedAggregate("agg-1" as TestId, "MockOrder", events);
}

/** The version the kit acknowledged as persisted; a discard leaves it. */
function persistedVersionOf(aggregate: object): Version | undefined {
	return pendingEventLifecycleReadViewFor(aggregate)?.persistedVersion();
}

function registeredResult<R>(
	registration: CommitRegistration<TestEvent>,
	result: R,
	aggregates: ReadonlyArray<Aggregate<Id<string>, TestEvent>>,
	deleted: ReadonlyArray<Aggregate<Id<string>, TestEvent>> = [],
): R {
	const deletedSet = new Set(deleted);
	for (const aggregate of aggregates) {
		if (deletedSet.has(aggregate)) registration.registerRemoved(aggregate);
		else registration.registerSaved(aggregate);
	}
	return result;
}

describe("withCommit", () => {
	it("returns the result from the function", async () => {
		const result = await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
			async () => "order-123",
		);

		expect(result).toBe("order-123");
	});

	it("collects pendingEvents only from registered commit tokens", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event]);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		);

		expect(outbox.added).toHaveLength(1);
		expect(outbox.added[0]).toEqual([stamped(event)]);
	});

	it("ends the event source of a removed aggregate after its outbox write", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const removed = createMockAggregate([event], 2, 1, "o-1" as TestId);
		const steps: string[] = [];
		const outbox = recordingOutbox<TestEvent>({
			add: async () => {
				steps.push("add");
			},
			endEventSources: async (sources) => {
				steps.push(
					`end ${sources.map((source) => `${source.aggregateType}(${source.aggregateId})`).join(", ")}`,
				);
			},
		});

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [removed], [removed]),
		);

		expect(steps).toEqual(["add", "end MockOrder(o-1)"]);
	});

	it("ends the event source of a removed aggregate that recorded no event", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const removed = createMockAggregate([], 1, 1, "o-1" as TestId);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [removed], [removed]),
		);

		expect(outbox.added).toEqual([]);
		expect(outbox.ended).toEqual([
			[{ aggregateType: "MockOrder", aggregateId: "o-1" }],
		]);
	});

	it("ends no event source when nothing was removed", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "agg-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [createMockAggregate([event])]),
		);

		expect(outbox.ended).toEqual([]);
	});

	it("an outbox that mutates its input fails the commit instead of changing what the bus publishes", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event]);
		const bus = createMockBus();
		const outbox = recordingOutbox<TestEvent>({
			add: async (candidates) => {
				(candidates as EventCommitCandidate<TestEvent>[]).length = 0;
			},
		});

		await expect(
			withCommit(
				{ outbox, bus, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			),
		).rejects.toBeInstanceOf(TypeError);
		expect(bus.published).toEqual([]);
	});

	describe("stamping at registration", () => {
		class DecisionAggregate extends StateStoredAggregate<
			Readonly<Record<string, never>>,
			TestId,
			TestEvent
		> {
			protected readonly aggregateType = "MockOrder";

			constructor(id: TestId) {
				super(id, {});
			}

			decide(orderId = "order-1"): void {
				this.setState({}, this.createEvent("OrderCreated", { orderId }));
			}
		}

		const fixedStamps = (eventId: string) =>
			createDomainEventFactory({
				eventIdFactory: () => eventId,
				clock: () => new Date("2027-01-01T00:00:00.000Z"),
			});

		it("stamps an unstamped decision with the default factory", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const aggregate = new DecisionAggregate("agg-1" as TestId);
			aggregate.decide();

			await withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			);

			const collected = outbox.added[0]?.[0]?.event;
			expect(collected?.eventId).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
			expect(collected?.occurredAt).toBeInstanceOf(Date);
			expect(aggregate.pendingEvents).toHaveLength(0);
		});

		it("stamps with the factory and the shared stamp options of the dependencies", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const aggregate = new DecisionAggregate("agg-1" as TestId);
			aggregate.decide();

			await withCommit(
				{
					outbox,
					scope: createMockScope(),
					eventStampFactory: fixedStamps("evt-1"),
					stampOptions: { metadata: { correlationId: "corr-1" } },
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			);

			const collected = outbox.added[0]?.[0]?.event;
			expect(collected?.eventId).toBe("evt-1");
			expect(collected?.occurredAt.toISOString()).toBe(
				"2027-01-01T00:00:00.000Z",
			);
			expect(collected?.metadata?.correlationId).toBe("corr-1");
		});

		it("keeps the stamp of an event that stampPendingEvents stamped first", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const aggregate = new DecisionAggregate("agg-1" as TestId);
			aggregate.decide();
			stampPendingEvents(aggregate, fixedStamps("evt-explicit"));
			const commitIds = vi.fn(() => "evt-commit");

			await withCommit(
				{
					outbox,
					scope: createMockScope(),
					eventStampFactory: createDomainEventFactory({
						eventIdFactory: commitIds,
					}),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			);

			expect(outbox.added[0]?.[0]?.event.eventId).toBe("evt-explicit");
			expect(commitIds).not.toHaveBeenCalled();
		});

		it("stamps before the registration records the batch, so a repeated registration passes", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const aggregate = new DecisionAggregate("agg-1" as TestId);
			aggregate.decide();

			await withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) => {
					registration.registerSaved(aggregate);
					registration.registerSaved(aggregate);
					return "ok";
				},
			);

			expect(outbox.added).toHaveLength(1);
			expect(outbox.added[0]).toHaveLength(1);
		});

		it("passes an error of the stamp factory through and leaves every decision unstamped", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const aggregate = new DecisionAggregate("agg-1" as TestId);
			aggregate.decide();
			const failure = new Error("no id source");

			const rejection = await withCommit(
				{
					outbox,
					scope: createMockScope(),
					eventStampFactory: createDomainEventFactory({
						eventIdFactory: () => {
							throw failure;
						},
					}),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			).then(
				() => "committed",
				(error: unknown) => error,
			);

			expect(rejection).toBe(failure);
			expect(outbox.added).toEqual([]);
			expect(aggregate.pendingEvents[0]).not.toHaveProperty("eventId");
		});

		it("stamps the events of a removed aggregate at its registration", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const aggregate = new DecisionAggregate("agg-1" as TestId);
			aggregate.decide();

			await withCommit(
				{
					outbox,
					scope: createMockScope(),
					eventStampFactory: fixedStamps("evt-removed"),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate], [aggregate]),
			);

			expect(outbox.added[0]?.[0]?.event.eventId).toBe("evt-removed");
		});
	});

	it("rejects structural aggregate lookalikes before the transaction can commit", async () => {
		let committed = false;
		const scope: TransactionScope<undefined> = {
			transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
				const result = await fn(undefined);
				committed = true;
				return result;
			},
		};
		const lookalike: Aggregate<TestId, TestEvent> = {
			id: "lookalike" as TestId,
			aggregateIdentity: {
				aggregateType: "Lookalike",
				aggregateId: "lookalike" as TestId,
			},
			version: 1 as Version,
			pendingEvents: [],
		};
		const outbox = recordingOutbox<TestEvent>();

		await expect(
			withCommit({ outbox, scope }, async (_ctx, registration) => {
				registration.registerSaved(lookalike);
				return "must not commit";
			}),
		).rejects.toMatchObject({ code: "UNMANAGED_INSTANCE" });

		expect(committed).toBe(false);
		expect(outbox.added).toEqual([]);
	});

	it("stamps createEvent decisions in the shell and collects them with their stamps", async () => {
		// The documented producer path end to end: the aggregate builds an
		// unstamped decision, the shell stamps it inside the transaction,
		// withCommit collects the stamped event and acknowledges it.
		class ProducingAggregate extends StateStoredAggregate<
			Readonly<Record<string, never>>,
			TestId,
			TestEvent
		> {
			protected readonly aggregateType = "MockOrder";

			constructor() {
				super("agg-1" as TestId, {});
			}

			place(orderId: string): void {
				this.setState({}, this.createEvent("OrderCreated", { orderId }));
			}
		}
		const factory = createDomainEventFactory({
			eventIdFactory: () => "evt-1",
			clock: () => new Date("2027-01-01T00:00:00.000Z"),
		});
		const aggregate = new ProducingAggregate();
		aggregate.place("o-1");
		expect(aggregate.pendingEvents[0]).not.toHaveProperty("eventId");
		const outbox = recordingOutbox<TestEvent>();

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => {
				stampPendingEvents(aggregate, factory);
				return registeredResult(registration, "ok", [aggregate]);
			},
		);

		const collected = outbox.added[0]?.[0];
		expect(collected?.event.eventId).toBe("evt-1");
		expect(collected?.event.occurredAt.toISOString()).toBe(
			"2027-01-01T00:00:00.000Z",
		);
		expect(collected?.source).toEqual({
			aggregateId: "agg-1",
			aggregateType: "MockOrder",
		});
		expect(collected?.position.aggregateVersion).toBe(1);
		expect(aggregate.pendingEvents).toHaveLength(0);
	});

	it("rejects a collected event of another aggregate than the registered one", async () => {
		// The aggregate base classes stamp and check the aggregate identity
		// themselves; this backstop covers an instance whose recording path
		// did not.
		const stray = unstampedOrder([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ aggregateId: "agg-2", aggregateType: "MockOrder" },
			),
		]);
		const outbox = recordingOutbox<TestEvent>();

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [stray]),
			),
		).rejects.toThrow(/belongs to MockOrder\(agg-2\)/);

		expect(outbox.added).toEqual([]);
	});

	it("rejects a collected event of another aggregate type than the registered one", async () => {
		const stray = unstampedOrder([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ aggregateId: "agg-1", aggregateType: "Customer" },
			),
		]);
		const outbox = recordingOutbox<TestEvent>();

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [stray]),
			),
		).rejects.toThrow(
			/belongs to Customer\(agg-1\) but was registered under MockOrder\(agg-1\)/,
		);

		expect(outbox.added).toEqual([]);
	});

	it("does not collect an aggregate that was never registered", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event]);

		const result = await withCommit(
			{ outbox, scope: createMockScope() },
			async () => "done",
		);

		expect(result).toBe("done");
		expect(outbox.added).toEqual([]);
		expect(aggregate.pendingEvents).toEqual([event]);
		expect(persistedVersionOf(aggregate)).not.toBe(aggregate.version);
	});

	it("collects a registered aggregate without a receipt from the callback", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-registered" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event]);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => {
				registration.registerSaved(aggregate);
				return undefined;
			},
		);

		expect(outbox.added[0]?.map(({ event: collected }) => collected)).toEqual([
			event,
		]);
		expect(aggregate.pendingEvents).toEqual([]);
		expect(persistedVersionOf(aggregate)).toBe(aggregate.version);
	});

	it("seals registration before the outbox write begins", async () => {
		let signalOutboxStarted: () => void = () => {};
		const outboxStarted = new Promise<void>((resolve) => {
			signalOutboxStarted = resolve;
		});
		let releaseOutbox: () => void = () => {};
		const outboxBlocked = new Promise<void>((resolve) => {
			releaseOutbox = resolve;
		});
		const outbox = recordingOutbox<TestEvent>();
		outbox.add = async (events) => {
			outbox.added.push([...events]);
			signalOutboxStarted();
			await outboxBlocked;
		};
		const aggregate = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "order-late" },
				{ aggregateId: "agg-1", aggregateType: "MockOrder" },
			),
		]);
		let leaked: CommitRegistration<TestEvent> | undefined;

		const execution = withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => {
				leaked = registration;
				return registeredResult(registration, "ok", [aggregate]);
			},
		);
		await outboxStarted;

		expect(() => leaked?.registerSaved(createMockAggregate([]))).toThrow(
			expect.objectContaining({ code: "EVENT_COLLECTION_FAILED" }),
		);
		releaseOutbox();
		await expect(execution).resolves.toBe("ok");
	});

	it("writes a committed envelope to the outbox but publishes the bare domain event", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const bus = createMockBus();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event], 7, 5);

		await withCommit(
			{ outbox, bus, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		);

		expect(outbox.added[0]?.[0]).toEqual({
			event,
			source: { aggregateId: "agg-1", aggregateType: "MockOrder" },
			position: {
				aggregateVersion: 7,
				commitSequence: 0,
				commitSize: 1,
			},
		});
		expect(bus.published).toEqual([[event]]);
	});

	it("leaves the previous eventful commit to the outbox source", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event], 7, 5);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		);

		const candidate = outbox.added[0]?.[0];
		expect(
			Object.hasOwn(
				candidate?.position ?? {},
				"previousEventfulAggregateVersion",
			),
		).toBe(false);
	});

	it("publishes collected events to the bus when provided", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const bus = createMockBus();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event]);

		await withCommit(
			{ outbox, bus, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		);

		expect(bus.published).toHaveLength(1);
		expect(bus.published[0]).toEqual([event]);
	});

	it("continues the publish chain of the handler that runs the commit, so a cycle through the commit is bounded", async () => {
		const bus = new InProcessEventBus<TestEvent>({ maxPublishDepth: 4 });
		const publishErrors: unknown[] = [];
		let hops = 0;
		const commitOrder = (publishChain?: PublishChain) =>
			withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus,
					publishChain,
					scope: createMockScope(),
					onPublishError: (error) => {
						publishErrors.push(error);
					},
				},
				async (_ctx, registration) => {
					const id = `agg-${hops}`;
					const event = createDomainEvent(
						"OrderCreated",
						{ orderId: id },
						{ aggregateId: id, aggregateType: "MockOrder" },
					);
					registration.registerSaved(createMockAggregate([event]));
				},
			);
		bus.subscribe("OrderCreated", async (_event, context) => {
			if (hops >= 50) return;
			hops++;
			await commitOrder(context.publishChain);
		});

		await commitOrder();

		expect(hops).toBe(4);
		expect(publishErrors).toEqual([
			expect.objectContaining({ code: "PUBLISH_DEPTH_EXCEEDED" }),
		]);
	});

	it("works without a bus", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "order-1" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event]);

		const result = await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		);

		expect(result).toBe("ok");
		expect(outbox.added).toHaveLength(1);
	});

	it("runs fn inside the transaction scope", async () => {
		const callOrder: string[] = [];
		const scope: TransactionScope<undefined> = {
			transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
				callOrder.push("tx-start");
				const result = await fn(undefined);
				callOrder.push("tx-end");
				return result;
			},
		};

		await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope },
			async () => {
				callOrder.push("fn");
				return "ok";
			},
		);

		expect(callOrder).toEqual(["tx-start", "fn", "tx-end"]);
	});

	it("propagates errors from the function", async () => {
		await expect(
			withCommit(
				{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
				async () => {
					throw new Error("Something went wrong");
				},
			),
		).rejects.toThrow("Something went wrong");
	});

	it("propagates errors from the outbox", async () => {
		const outbox = recordingOutbox<TestEvent>({
			add: async () => {
				throw new Error("Outbox failed");
			},
		});
		const agg = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "order-1" },
				{ aggregateId: "agg-1", aggregateType: "MockOrder" },
			),
		]);

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			),
		).rejects.toThrow("Outbox failed");
	});

	it("orders outbox.add inside tx, application observer + bus.publish after commit", async () => {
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
			add: async () => {
				callOrder.push("outbox.add");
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
		const agg = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ aggregateId: "o-1", aggregateType: "MockOrder" },
			),
		]);

		await withCommit(
			{
				outbox,
				bus,
				scope,
				onPersisted: () => {
					callOrder.push("onPersisted");
				},
			},
			async (_ctx, registration) => {
				callOrder.push("fn");
				return registeredResult(registration, "ok", [agg]);
			},
		);

		expect(callOrder).toEqual([
			"tx-start",
			"fn",
			"outbox.add",
			"tx-commit",
			"onPersisted",
			"bus.publish",
		]);
	});

	it("acknowledges every aggregate before application post-commit observers run", async () => {
		const first = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "first" },
				{ aggregateId: "first", aggregateType: "MockOrder" },
			),
		]);
		const second = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "second" },
				{ aggregateId: "second", aggregateType: "MockOrder" },
			),
		]);
		const observed: Array<{ aggregate: unknown; version: Version }> = [];

		await withCommit(
			{
				outbox: recordingOutbox<TestEvent>(),
				scope: createMockScope(),
				onPersisted: async (aggregate, version) => {
					// Application observers never see a half-acknowledged commit set.
					expect(first.pendingEvents).toEqual([]);
					expect(second.pendingEvents).toEqual([]);
					observed.push({ aggregate, version });
				},
			},
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [first, second]),
		);

		expect(observed).toEqual([
			{ aggregate: first, version: 1 },
			{ aggregate: second, version: 1 },
		]);
	});

	it("passes an immutable commit-version receipt to each application observer", async () => {
		const first = createMockAggregate([]);
		const second = createMockAggregate([]);
		const observedVersions: Version[] = [];

		await withCommit(
			{
				outbox: recordingOutbox<TestEvent>(),
				scope: createMockScope(),
				onPersisted: (aggregate, version) => {
					observedVersions.push(version);
					if (aggregate === first) second.advanceForObserverTest();
				},
			},
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [first, second]),
		);

		expect(observedVersions).toEqual([1, 1]);
		expect(second.version).toBe(2);
	});

	it("threads the TransactionScope context through to fn", async () => {
		type DrizzleLikeTx = { id: string; isTx: true };
		const tx: DrizzleLikeTx = { id: "tx-42", isTx: true };

		const scope: TransactionScope<DrizzleLikeTx> = {
			transactional: async <T>(
				fn: (ctx: DrizzleLikeTx) => Promise<T>,
			): Promise<T> => fn(tx),
		};

		let received: DrizzleLikeTx | undefined;
		await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope },
			async (ctx) => {
				received = ctx;
				return ctx.id;
			},
		);

		expect(received).toBe(tx);
	});

	it("acknowledges only AFTER the tx commits (not on a rolled-back tx)", async () => {
		const scope = createMockScope();
		const agg = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ aggregateId: "o-1", aggregateType: "MockOrder" },
			),
		]);

		await expect(
			withCommit({ outbox: recordingOutbox<TestEvent>(), scope }, async () => {
				throw new Error("write failed");
			}),
		).rejects.toThrow("write failed");

		// The callback failed before registration; acknowledgement must not run
		// and pending events must survive.
		expect(persistedVersionOf(agg)).not.toBe(agg.version);
		expect(agg.pendingEvents).toHaveLength(1);
	});

	it("does not publish to the bus when the transaction throws", async () => {
		const scope = createMockScope();
		const outbox = recordingOutbox<TestEvent>();
		const bus = createMockBus();

		await expect(
			withCommit({ outbox, bus, scope }, async () => {
				throw new Error("write failed");
			}),
		).rejects.toThrow("write failed");

		expect(bus.published).toHaveLength(0);
	});

	it("acknowledges EACH registered aggregate", async () => {
		const a = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			),
		]);
		const b = createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "b" },
				{ aggregateId: "b", aggregateType: "MockOrder" },
			),
		]);

		await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [a, b]),
		);

		expect(persistedVersionOf(a)).toBe(a.version);
		expect(persistedVersionOf(b)).toBe(b.version);
		expect(a.pendingEvents).toHaveLength(0);
		expect(b.pendingEvents).toHaveLength(0);
	});

	describe("committed event envelopes", () => {
		it("puts the aggregate commit version on the outbox envelope only", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const bus = createMockBus();
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ aggregateId: "o-1", aggregateType: "MockOrder" },
			);
			const agg = createMockAggregate([event], 7);

			await withCommit(
				{ outbox, bus, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			expect(outbox.added[0]?.[0]?.position.aggregateVersion).toBe(7);
			expect(outbox.added[0]?.[0]?.event).toBe(event);
			expect(bus.published).toEqual([[event]]);
		});

		it("stamps per aggregate: two aggregates carry their own versions", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const eventA = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const eventB = createDomainEvent(
				"OrderCreated",
				{ orderId: "b" },
				{ aggregateId: "b", aggregateType: "MockOrder" },
			);
			const aggA = createMockAggregate([eventA], 3);
			const aggB = createMockAggregate([eventB], 11);

			await withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggA, aggB]),
			);

			expect(
				outbox.added[0]?.map((message) => [
					message.source.aggregateId,
					message.position.aggregateVersion,
				]),
			).toEqual([
				["a", 3],
				["b", 11],
			]);
		});

		it("freezes the envelope while retaining the original domain event", async () => {
			const outbox = recordingOutbox<TestEvent>();
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ aggregateId: "o-1", aggregateType: "MockOrder" },
			);
			const agg = createMockAggregate([event], 7);

			await withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			const message = outbox.added[0]?.[0];
			expect(message?.event).toBe(event);
			expect(Object.isFrozen(message)).toBe(true);
			expect(Object.isFrozen(message?.source)).toBe(true);
			expect(Object.isFrozen(message?.position)).toBe(true);
			expect(Object.hasOwn(event, "aggregateVersion")).toBe(false);
		});
	});

	it("deleted aggregates: events are collected and discarded without saved acknowledgement or observation", async () => {
		// Deletion events must reach the outbox atomically with the row
		// removal, but the saved-aggregate lifecycle is a semantic lie for a
		// deleted row: an application observer doing cache-fill would
		// resurrect the deleted aggregate in the cache.
		const deletionEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "del-1" },
			{ aggregateId: "del-1", aggregateType: "MockOrder" },
		);
		const savedEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "sav-1" },
			{ aggregateId: "sav-1", aggregateType: "MockOrder" },
		);
		const deletedAgg = createMockAggregate([deletionEvent]);
		const savedAgg = createMockAggregate([savedEvent]);
		const outbox = recordingOutbox<TestEvent>();

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(
					registration,
					"ok",
					[savedAgg, deletedAgg],
					[deletedAgg],
				),
		);

		// Both aggregates' events were collected, in array order.
		expect(outbox.added).toEqual([
			[stamped(savedEvent), stamped(deletionEvent)],
		]);
		// Saved aggregate: full post-commit lifecycle.
		expect(persistedVersionOf(savedAgg)).toBe(savedAgg.version);
		// Deleted aggregate: events cleared (no re-emission on a later
		// commit), but no saved acknowledgement or application observer.
		expect(persistedVersionOf(deletedAgg)).not.toBe(deletedAgg.version);
		expect(deletedAgg.pendingEvents).toHaveLength(0);
	});

	it("preserves collection order: aggregates-array order, then each aggregate's emission order", async () => {
		// Subscribers will come to rely on this. Concatenation is:
		//   aggregates[0].pendingEvents... aggregates[1].pendingEvents... etc.
		const e1 = createDomainEvent(
			"OrderCreated",
			{ orderId: "a-evt-1" },
			{ aggregateId: "a", aggregateType: "MockOrder" },
		);
		const e2 = createDomainEvent(
			"OrderCreated",
			{ orderId: "a-evt-2" },
			{ aggregateId: "a", aggregateType: "MockOrder" },
		);
		const e3 = createDomainEvent(
			"OrderCreated",
			{ orderId: "b-evt-1" },
			{ aggregateId: "b", aggregateType: "MockOrder" },
		);
		const e4 = createDomainEvent(
			"OrderCreated",
			{ orderId: "c-evt-1" },
			{ aggregateId: "c", aggregateType: "MockOrder" },
		);

		const aggA = createMockAggregate([e1, e2]);
		const aggB = createMockAggregate([e3]);
		const aggC = createMockAggregate([e4]);

		const outbox = recordingOutbox<TestEvent>();
		const bus = createMockBus();

		await withCommit(
			{ outbox, bus, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [aggA, aggB, aggC]),
		);

		// Sequences restart per aggregate: [e1, e2] on A, [e3] on B, [e4] on C.
		const expected = [
			stamped(e1, 1, 0, 2),
			stamped(e2, 1, 1, 2),
			stamped(e3, 1, 0),
			stamped(e4, 1, 0),
		];
		expect(outbox.added).toEqual([expected]);
		expect(bus.published).toEqual([[e1, e2, e3, e4]]);
	});

	it("dedupes aggregates by reference: same instance twice collects events once and markPersists once", async () => {
		// A use case that touches the same aggregate via two repository
		// references (same identity-map entry) would otherwise double-
		// collect its events through the outbox and acknowledge
		// twice. Dedupe is by JavaScript object identity; distinct
		// instances with the same logical id are NOT detected here.
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const agg = createMockAggregate([event]);

		const outbox = recordingOutbox<TestEvent>();
		const bus = createMockBus();

		await withCommit(
			{ outbox, bus, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "ok", [agg, agg, agg]),
		);

		// Event collected exactly once.
		expect(outbox.added).toEqual([[stamped(event)]]);
		expect(bus.published).toEqual([[event]]);
		// Acknowledgement runs exactly once on the deduped aggregate.
		expect(persistedVersionOf(agg)).toBe(agg.version);
	});

	it("throws if a collected event is missing aggregateId (collection guard)", async () => {
		// The aggregate base classes stamp a missing aggregate identity; an instance
		// from another package copy may not. The collection guard catches the
		// gap with a diagnostic message naming the event type and the
		// missing field, because downstream routing relies on the source.
		const badEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "x" },
			{
				// aggregateType set, aggregateId NOT set → guard rejects
				aggregateType: "MockOrder",
			},
		);
		const agg = unstampedOrder([badEvent]);

		await expect(
			withCommit(
				{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			),
		).rejects.toThrow(/aggregateId/);
	});

	it("the collection guard throws EVENT_COLLECTION_FAILED, not a retryable InfrastructureError", async () => {
		const badEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "x" },
			{
				aggregateType: "MockOrder",
			},
		);
		const agg = unstampedOrder([badEvent]);

		const rejection = await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		).catch((e) => e);

		expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(rejection).not.toBeInstanceOf(InfrastructureError);
	});

	it("throws if a collected event is missing aggregateType (collection guard)", async () => {
		const badEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "x" },
			{
				aggregateId: "agg-1",
				// aggregateType missing → guard rejects
			},
		);
		const agg = unstampedOrder([badEvent]);

		await expect(
			withCommit(
				{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			),
		).rejects.toThrow(/aggregateType/);
	});

	it("guard error message names the event type and lists both missing fields", async () => {
		const badEvent = createDomainEvent("OrderCreated", { orderId: "x" });
		const agg = unstampedOrder([badEvent]);

		await expect(
			withCommit(
				{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			),
		).rejects.toThrow(
			/withCommit: event "OrderCreated" is missing aggregateId and aggregateType/,
		);
	});

	it("skips outbox.add and bus.publish when no aggregates emit events", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const bus = createMockBus();
		const agg = createMockAggregate([]);

		await withCommit(
			{ outbox, bus, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "ok", [agg]),
		);

		expect(outbox.added).toHaveLength(0);
		expect(bus.published).toHaveLength(0);
		// Acknowledgement still runs; keeps the lifecycle consistent even
		// for empty-event commits.
		expect(persistedVersionOf(agg)).toBe(agg.version);
	});

	it("rejects an eventful persisted commit that did not advance aggregate version", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event], 5, 5);

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) => {
					registration.registerSaved(aggregate, {
						expectedVersion: 5 as Version,
					});
					return "r";
				},
			),
		).rejects.toThrow(/did not advance/i);
		expect(outbox.added).toHaveLength(0);
	});

	it("rejects a stalled eventful commit even when registration omits options", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		// Restored at 5, recorded an event without advancing beyond 5, and
		// registered in the documented no-options style: the kit-maintained
		// persisted version must ground the unique-cursor guard, or the
		// envelope claims an aggregateVersion an earlier commit already used.
		const aggregate = createMockAggregate([event], 5, 5);

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) => {
					registration.registerSaved(aggregate);
					return "r";
				},
			),
		).rejects.toThrow(/did not advance/i);
		expect(outbox.added).toHaveLength(0);
	});

	it("admits an eventful version-0 commit of a never-persisted aggregate", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		// Construction-time decision without a version bump: with no persisted
		// row there is no cursor to collide with, so the commit is unique.
		const aggregate = createMockAggregate([event], 0);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => {
				registration.registerSaved(aggregate);
				return "r";
			},
		);

		expect(outbox.added[0]?.[0]?.position.aggregateVersion).toBe(0);
	});

	describe("post-commit application observer isolation", () => {
		it("contains an internal acknowledgement failure and continues with peer aggregates", async () => {
			const frozen = createMockAggregate([
				createDomainEvent(
					"OrderCreated",
					{ orderId: "frozen" },
					{ aggregateId: "frozen", aggregateType: "MockOrder" },
				),
			]);
			Object.freeze(frozen);
			const peer = createMockAggregate([
				createDomainEvent(
					"OrderCreated",
					{ orderId: "peer" },
					{ aggregateId: "peer", aggregateType: "MockOrder" },
				),
			]);
			const reported: Array<{ error: unknown; aggregate: unknown }> = [];
			const observed: unknown[] = [];
			const bus = createMockBus();

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus,
					scope: createMockScope(),
					onPersisted: (aggregate) => {
						observed.push(aggregate);
					},
					onPersistError: (error, aggregate) =>
						reported.push({ error, aggregate }),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [frozen, peer]),
			);

			expect(result).toBe("ok");
			expect(reported).toHaveLength(1);
			expect(reported[0]?.aggregate).toBe(frozen);
			expect(persistedVersionOf(peer)).toBe(peer.version);
			expect(peer.pendingEvents).toEqual([]);
			expect(observed).toEqual([peer]);
			expect(bus.published).toHaveLength(1);
		});

		it("acknowledges every aggregate even when one application observer throws", async () => {
			const eventA = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const eventB = createDomainEvent(
				"OrderCreated",
				{ orderId: "b" },
				{ aggregateId: "b", aggregateType: "MockOrder" },
			);
			const aggA = createMockAggregate([eventA]);
			const aggB = createMockAggregate([eventB]);
			const bus = createMockBus();
			const observed: unknown[] = [];

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus,
					scope: createMockScope(),
					onPersisted: (aggregate) => {
						if (aggregate === aggA) throw new Error("cache eviction failed");
						observed.push(aggregate);
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggA, aggB]),
			);

			// Committed result survives; B's pending events were flushed
			// (no double emission on the next commit); publish still ran.
			expect(result).toBe("ok");
			expect(persistedVersionOf(aggB)).toBe(aggB.version);
			expect(aggB.pendingEvents).toHaveLength(0);
			expect(observed).toEqual([aggB]);
			expect(bus.published).toHaveLength(1);
		});

		it("awaits an asynchronous application observer", async () => {
			const aggregate = createMockAggregate([]);
			let release: () => void = () => {};
			const blocked = new Promise<void>((resolve) => {
				release = resolve;
			});
			let settled = false;

			const execution = withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					scope: createMockScope(),
					onPersisted: async () => blocked,
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			).finally(() => {
				settled = true;
			});

			await Promise.resolve();
			await Promise.resolve();
			expect(settled).toBe(false);
			release();
			await expect(execution).resolves.toBe("ok");
		});

		it("times out a never-settling observer and skips the expired bus phase", async () => {
			vi.useFakeTimers();
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const aggregate = createMockAggregate([event]);
			const bus = createMockBus();
			const reported: unknown[] = [];
			let observerSignal: AbortSignal | undefined;
			let observerDeadline: number | undefined;
			let observerStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				observerStarted = resolve;
			});

			const execution = withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus,
					scope: createMockScope(),
					postCommitTimeoutMs: 5,
					onPersisted: (_aggregate, _version, context) => {
						observerSignal = context.signal;
						observerDeadline = context.deadlineAt;
						observerStarted();
						return new Promise<void>(() => {});
					},
					onPersistError: (error) => reported.push(error),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			);

			try {
				await started;
				await vi.advanceTimersByTimeAsync(5);
				await expect(execution).resolves.toBe("ok");
				expect(observerSignal?.aborted).toBe(true);
				expect(observerDeadline).toEqual(expect.any(Number));
				expect(reported).toHaveLength(1);
				expect((reported[0] as Error).name).toBe("TimeoutError");
				expect(bus.published).toHaveLength(0);
			} finally {
				vi.useRealTimers();
			}
		});

		it("uses one absolute timeout budget for the complete post-commit phase", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-07-16T12:00:00.000Z"));
			const aggregateA = createMockAggregate([]);
			const aggregateB = createMockAggregate([]);
			const deadlines: number[] = [];
			let firstObserverStarted!: () => void;
			const firstStarted = new Promise<void>((resolve) => {
				firstObserverStarted = resolve;
			});
			let secondObserverStarted!: () => void;
			const secondStarted = new Promise<void>((resolve) => {
				secondObserverStarted = resolve;
			});
			let settled = false;
			let execution: Promise<string> | undefined;

			try {
				execution = withCommit(
					{
						outbox: recordingOutbox<TestEvent>(),
						scope: createMockScope(),
						postCommitTimeoutMs: 100,
						onPersisted: (_aggregate, _version, context) => {
							deadlines.push(context.deadlineAt);
							if (deadlines.length === 1) {
								firstObserverStarted();
								return new Promise<void>((resolve) => setTimeout(resolve, 60));
							}
							secondObserverStarted();
							return new Promise<void>(() => {});
						},
						onPersistError: () => {},
					},
					async (_ctx, registration) =>
						registeredResult(registration, "committed", [
							aggregateA,
							aggregateB,
						]),
				);
				void execution.then(() => {
					settled = true;
				});
				await firstStarted;

				await vi.advanceTimersByTimeAsync(60);
				await secondStarted;
				await vi.advanceTimersByTimeAsync(40);
				await Promise.resolve();

				expect(settled).toBe(true);
				expect(deadlines).toHaveLength(2);
				expect(new Set(deadlines).size).toBe(1);
			} finally {
				await vi.runAllTimersAsync();
				if (execution) await execution;
				vi.useRealTimers();
			}
		});

		it("does not start later post-commit callbacks after the shared deadline", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-07-16T12:00:00.000Z"));
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const aggregateA = createMockAggregate([event]);
			const aggregateB = createMockAggregate([]);
			const bus = createMockBus();
			let observerCalls = 0;
			let observerStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				observerStarted = resolve;
			});

			try {
				const execution = withCommit(
					{
						outbox: recordingOutbox<TestEvent>(),
						bus,
						scope: createMockScope(),
						postCommitTimeoutMs: 100,
						onPersisted: () => {
							observerCalls += 1;
							observerStarted();
							return new Promise<void>(() => {});
						},
						onPersistError: () => {},
						onPublishError: () => {},
					},
					async (_ctx, registration) =>
						registeredResult(registration, "committed", [
							aggregateA,
							aggregateB,
						]),
				);
				await started;

				await vi.advanceTimersByTimeAsync(100);
				await vi.runAllTimersAsync();
				await expect(execution).resolves.toBe("committed");

				expect(observerCalls).toBe(1);
				expect(bus.published).toHaveLength(0);
			} finally {
				vi.useRealTimers();
			}
		});

		it("aborts a never-settling application observer without rejecting the committed result", async () => {
			const aggregate = createMockAggregate([]);
			const owner = new AbortController();
			const reason = new Error("request ended after commit");
			const reported: unknown[] = [];
			let observerSignal: AbortSignal | undefined;

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					scope: createMockScope(),
					signal: owner.signal,
					postCommitTimeoutMs: 1_000,
					onPersisted: (_aggregate, _version, context) => {
						observerSignal = context.signal;
						owner.abort(reason);
						return new Promise<void>(() => {});
					},
					onPersistError: (error) => reported.push(error),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "committed", [aggregate]),
			);

			expect(result).toBe("committed");
			expect(observerSignal?.reason).toBe(reason);
			expect(reported).toEqual([reason]);
		});

		it("rejects an invalid post-commit timeout before opening a transaction", async () => {
			let opened = false;
			const scope: TransactionScope<undefined> = {
				transactional: async () => {
					opened = true;
					throw new Error("must not open");
				},
			};

			await expect(
				withCommit(
					{
						outbox: recordingOutbox<TestEvent>(),
						scope,
						postCommitTimeoutMs: -1,
					},
					async () => undefined,
				),
			).rejects.toThrow(/postCommitTimeoutMs/);
			expect(opened).toBe(false);
		});

		it("rejects a post-commit budget above the largest timer delay before opening the transaction", async () => {
			let opened = false;
			const scope: TransactionScope<undefined> = {
				transactional: async () => {
					opened = true;
					throw new Error("must not open");
				},
			};

			await expect(
				withCommit(
					{
						outbox: recordingOutbox<TestEvent>(),
						scope,
						postCommitTimeoutMs: 2 ** 31,
					},
					async () => undefined,
				),
			).rejects.toThrow(/postCommitTimeoutMs/);
			expect(opened).toBe(false);
		});

		it("accepts the largest timer delay as a post-commit budget", async () => {
			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					scope: createMockScope(),
					postCommitTimeoutMs: 2 ** 31 - 1,
				},
				async () => "committed",
			);

			expect(result).toBe("committed");
		});

		it("reports an application observer failure via onPersistError with the failing aggregate", async () => {
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const aggregate = createMockAggregate([event]);
			const persistError = new Error("cache eviction failed");
			const reported: Array<{ error: unknown; aggregate: unknown }> = [];

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createMockBus(),
					scope: createMockScope(),
					onPersisted: () => {
						throw persistError;
					},
					onPersistError: (error, aggregate) => {
						reported.push({ error, aggregate });
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggregate]),
			);

			// The write committed; the persistence-cleanup failure is reported,
			// not thrown.
			expect(result).toBe("ok");
			expect(reported).toHaveLength(1);
			expect(reported[0]?.error).toBe(persistError);
			expect(reported[0]?.aggregate).toBe(aggregate);
		});

		it("swallows a throwing onPersistError observer so the post-commit invariant holds", async () => {
			const eventA = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const eventB = createDomainEvent(
				"OrderCreated",
				{ orderId: "b" },
				{ aggregateId: "b", aggregateType: "MockOrder" },
			);
			const aggA = createMockAggregate([eventA]);
			const aggB = createMockAggregate([eventB]);

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createMockBus(),
					scope: createMockScope(),
					onPersisted: (aggregate) => {
						if (aggregate === aggA) throw new Error("cache eviction failed");
					},
					onPersistError: () => {
						// A misbehaving observer must not break the invariant.
						throw new Error("observer blew up");
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [aggA, aggB]),
			);

			// Peer B is still marked; the committed write still resolves.
			expect(result).toBe("ok");
			expect(persistedVersionOf(aggB)).toBe(aggB.version);
			expect(aggB.pendingEvents).toHaveLength(0);
		});

		it("does not invoke onPersistError when persistence cleanup succeeds", async () => {
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const agg = createMockAggregate([event]);
			let reported = 0;

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createMockBus(),
					scope: createMockScope(),
					onPersistError: () => {
						reported += 1;
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			expect(result).toBe("ok");
			expect(reported).toBe(0);
			expect(persistedVersionOf(agg)).toBe(agg.version);
		});

		it("neutralises an async (rejecting) onPersistError instead of leaking an unhandled rejection", async () => {
			// The observer is typed `=> void`, but a `void` return still admits
			// an async function: a rejecting one must not become an
			// unhandledRejection after a committed write.
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "a" },
				{ aggregateId: "a", aggregateType: "MockOrder" },
			);
			const aggregate = createMockAggregate([event]);

			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown): void => {
				unhandled.push(reason);
			};
			// @ts-expect-error Node's process exists in the test runtime; the package stays Node-type-free.
			process.on("unhandledRejection", onUnhandled);
			try {
				const result = await withCommit(
					{
						outbox: recordingOutbox<TestEvent>(),
						bus: createMockBus(),
						scope: createMockScope(),
						onPersisted: () => {
							throw new Error("observer failed");
						},
						onPersistError: async () => {
							throw new Error("async sink down");
						},
					},
					async (_ctx, registration) =>
						registeredResult(registration, "ok", [aggregate]),
				);

				expect(result).toBe("ok");
				// A macrotask tick lets any un-swallowed rejection surface.
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(unhandled).toEqual([]);
			} finally {
				// @ts-expect-error Node's process exists in the test runtime; the package stays Node-type-free.
				process.off("unhandledRejection", onUnhandled);
			}
		});
	});

	describe("post-commit bus.publish failure", () => {
		function createFailingBus(error: unknown): EventBus<TestEvent> {
			return {
				publish: async () => {
					throw error;
				},
				subscribe: () => () => {},
				subscribeAll: () => () => {},
				subscribeMany: () => () => {},
				once: () => new Promise(() => {}),
				close: () => {},
			};
		}

		function createAggWithEvent(): MockAggregate {
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "order-1" },
				{ aggregateId: "agg-1", aggregateType: "MockOrder" },
			);
			return createMockAggregate([event]);
		}

		it("returns the committed result even when an in-process subscriber fails", async () => {
			// The tx committed and the outbox holds the events; a publish
			// failure is eventual consistency, not use-case failure. A
			// rejection here would make callers retry a committed write.
			const agg = createAggWithEvent();

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createFailingBus(new Error("smtp down")),
					scope: createMockScope(),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "order-123", [agg]),
			);

			expect(result).toBe("order-123");
			// The commit lifecycle completed: pending events are flushed.
			expect(persistedVersionOf(agg)).toBe(agg.version);
		});

		it("reports the publish error and the affected events via onPublishError", async () => {
			const agg = createAggWithEvent();
			const publishError = new Error("subscriber blew up");
			const reported: Array<{
				error: unknown;
				events: ReadonlyArray<TestEvent>;
			}> = [];

			await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createFailingBus(publishError),
					scope: createMockScope(),
					onPublishError: (error, events) => {
						reported.push({ error, events });
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			expect(reported).toHaveLength(1);
			expect(reported[0]?.error).toBe(publishError);
			expect(reported[0]?.events.map((e) => e.type)).toEqual(["OrderCreated"]);
		});

		it("does not invoke onPublishError when publish succeeds", async () => {
			const agg = createAggWithEvent();
			let reported = 0;

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createMockBus(),
					scope: createMockScope(),
					onPublishError: () => {
						reported += 1;
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			expect(result).toBe("ok");
			expect(reported).toBe(0);
		});

		it("still resolves when the onPublishError hook itself throws", async () => {
			const agg = createAggWithEvent();

			const result = await withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus: createFailingBus(new Error("smtp down")),
					scope: createMockScope(),
					onPublishError: () => {
						throw new Error("observer hook is broken too");
					},
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			expect(result).toBe("ok");
		});

		it("times out a never-settling bus after commit", async () => {
			vi.useFakeTimers();
			const agg = createAggWithEvent();
			const reported: unknown[] = [];
			let publishSignal: AbortSignal | undefined;
			let publishTimeoutMs: number | undefined;
			let publishStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				publishStarted = resolve;
			});
			const bus: EventBus<TestEvent> = {
				publish: async (_events, options) => {
					publishSignal = options?.signal;
					publishTimeoutMs = options?.timeoutMs;
					publishStarted();
					return new Promise<void>(() => {});
				},
				subscribe: () => () => {},
				subscribeAll: () => () => {},
				subscribeMany: () => () => {},
				once: () => new Promise(() => {}),
				close: () => {},
			};

			const execution = withCommit(
				{
					outbox: recordingOutbox<TestEvent>(),
					bus,
					scope: createMockScope(),
					postCommitTimeoutMs: 5,
					onPublishError: (error) => reported.push(error),
				},
				async (_ctx, registration) =>
					registeredResult(registration, "ok", [agg]),
			);

			try {
				await started;
				await vi.advanceTimersByTimeAsync(5);
				await expect(execution).resolves.toBe("ok");
				expect(publishSignal?.aborted).toBe(true);
				expect(publishTimeoutMs).toBeGreaterThanOrEqual(0);
				expect(publishTimeoutMs).toBeLessThanOrEqual(5);
				expect(reported).toHaveLength(1);
				expect((reported[0] as Error).name).toBe("TimeoutError");
				expect(persistedVersionOf(agg)).toBe(agg.version);
			} finally {
				vi.useRealTimers();
			}
		});

		it("pre-commit failures still reject (outbox.add inside the tx)", async () => {
			const agg = createAggWithEvent();
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {
					throw new Error("outbox write failed");
				},
			});

			await expect(
				withCommit(
					{ outbox, bus: createMockBus(), scope: createMockScope() },
					async (_ctx, registration) =>
						registeredResult(registration, "ok", [agg]),
				),
			).rejects.toThrow("outbox write failed");
			// Rolled back: pending events must survive for a retry.
			expect(persistedVersionOf(agg)).not.toBe(agg.version);
		});
	});
});

describe("the transaction of the outbox", () => {
	const order = () =>
		createMockAggregate([
			createDomainEvent(
				"OrderCreated",
				{ orderId: "order-1" },
				{ aggregateId: "agg-1", aggregateType: "MockOrder" },
			),
		]);

	it("hands the transaction of the scope to add and endEventSources", async () => {
		const added: unknown[] = [];
		const ended: unknown[] = [];
		const scope: TransactionScope<string> = {
			transactional: async (fn) => fn("transaction-1"),
		};
		const outbox: OutboxWriter<TestEvent, string> = {
			add: async (_events, tx) => {
				added.push(tx);
			},
			endEventSources: async (_sources, tx) => {
				ended.push(tx);
			},
		};

		await withCommit<TestEvent, void, string>(
			{ scope, outbox },
			async (_tx, registration) => {
				registration.registerSaved(order());
				registration.registerRemoved(order());
			},
		);

		expect(added).toEqual(["transaction-1"]);
		expect(ended).toEqual(["transaction-1"]);
	});

	it("does not compile with an outbox of another transaction type", () => {
		const scope: TransactionScope<string> = {
			transactional: async (fn) => fn("transaction"),
		};
		const outbox: OutboxWriter<TestEvent, number> = {
			add: async () => {},
			endEventSources: async () => {},
		};
		const wiredWithAnotherTransaction = () =>
			withCommit<TestEvent, void, string>(
				// @ts-expect-error The outbox writes in a number, the scope opens a string.
				{ scope, outbox },
				async () => {},
			);

		expect(wiredWithAnotherTransaction).toBeTypeOf("function");
	});
});

describe("commit registration lifecycle", () => {
	it("rejects events recorded after registration instead of dropping them", async () => {
		const first = createDomainEvent(
			"OrderCreated",
			{ orderId: "first" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const later = createDomainEvent(
			"OrderCreated",
			{ orderId: "later" },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([first]);
		const outbox = recordingOutbox<TestEvent>();

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) => {
					registration.registerSaved(aggregate);
					aggregate.recordAfterRegistrationForTest(later);
					return undefined;
				},
			),
		).rejects.toThrow(
			/changed after its commit batch was registered.*register last/s,
		);

		// Rolled back: nothing collected, nothing acknowledged; the late
		// event was never part of the attested write.
		expect(outbox.added).toHaveLength(0);
		expect(aggregate.pendingEvents).toEqual([first, later]);
		expect(persistedVersionOf(aggregate)).not.toBe(aggregate.version);
	});

	it("treats an omitted expectedVersion on re-registration as no assertion", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event], 7, 5);
		const outbox = recordingOutbox<TestEvent>();

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => {
				registration.registerSaved(aggregate, {
					expectedVersion: 5 as Version,
				});
				// Duplicate registration is idempotent by reference; a repeat
				// call without options makes no OCC assertion.
				registration.registerSaved(aggregate);
				return "r";
			},
		);

		expect(outbox.added).toHaveLength(1);
		expect(persistedVersionOf(aggregate)).toBe(aggregate.version);
	});

	it("acknowledges with the registration-time version, not the live version", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event], 7, 5);
		// Un-awaited concurrent work mutates the instance after the commit
		// but before the post-commit acknowledgement.
		const scope: TransactionScope<undefined> = {
			transactional: async <T>(fn: (_ctx: undefined) => Promise<T>) => {
				const result = await fn(undefined);
				aggregate.advanceForObserverTest();
				return result;
			},
		};

		await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope },
			async (_ctx, registration) => {
				registration.registerSaved(aggregate);
				return "r";
			},
		);

		// The marker reflects what the commit persisted (7), not the version
		// the concurrent mutation pushed the instance to (8).
		const lifecycle = pendingEventLifecycleReadViewFor(aggregate);
		expect(lifecycle?.persistedVersion()).toBe(7);
	});

	it("discard after deletion leaves the persisted marker untouched", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event], 7, 5);

		await withCommit(
			{ outbox: recordingOutbox<TestEvent>(), scope: createMockScope() },
			async (_ctx, registration) => {
				registration.registerRemoved(aggregate);
				return "r";
			},
		);

		// The row is gone: stamping the marker from the live instance would
		// trip the unique-cursor guard on a later legitimate re-registration.
		const lifecycle = pendingEventLifecycleReadViewFor(aggregate);
		expect(lifecycle?.persistedVersion()).toBe(5);
		expect(aggregate.pendingEvents).toHaveLength(0);
	});

	it("keeps the saved disposition when a later delete registration is rejected", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event], 7, 5);
		const outbox = recordingOutbox<TestEvent>();

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => {
				registration.registerSaved(aggregate);
				// A rejected delete registration whose error the callback catches
				// must not flip the record to deleted.
				expect(() =>
					registration.registerRemoved(aggregate, {
						expectedVersion: 99 as Version,
					}),
				).toThrow(/re-registered with expectedVersion/);
				return "r";
			},
		);

		// Acknowledged as SAVED: the persisted version moves; a discard leaves it.
		expect(persistedVersionOf(aggregate)).toBe(aggregate.version);
	});

	it("rejects a re-registration that asserts a different expectedVersion", async () => {
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([event], 7, 5);
		const outbox = recordingOutbox<TestEvent>();

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) => {
					registration.registerSaved(aggregate, {
						expectedVersion: 5 as Version,
					});
					registration.registerSaved(aggregate, {
						expectedVersion: 6 as Version,
					});
					return "r";
				},
			),
		).rejects.toThrow(/re-registered with expectedVersion/);
		expect(outbox.added).toHaveLength(0);
	});

	it("rejects saved registration after delete registration in one transaction", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const deletionEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "inv-1" },
			{ aggregateId: "inv-1", aggregateType: "MockOrder" },
		);
		const aggregate = createMockAggregate([deletionEvent]);

		await expect(
			withCommit(
				{ outbox, scope: createMockScope() },
				async (_ctx, registration) => {
					registration.registerRemoved(aggregate);
					registration.registerSaved(aggregate);
					return "r";
				},
			),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

		expect(outbox.added).toHaveLength(0);
		expect(aggregate.pendingEvents).toHaveLength(1);
		expect(persistedVersionOf(aggregate)).not.toBe(aggregate.version);
	});
});

describe("commit envelope positioning", () => {
	const eventFor = (orderId: string) =>
		createDomainEvent(
			"OrderCreated",
			{ orderId },
			{ aggregateId: "agg-1", aggregateType: "MockOrder" },
		);

	it("assigns a zero-based per-aggregate sequence", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const agg = createMockAggregate([eventFor("a"), eventFor("b")], 7);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "r", [agg]),
		);

		const [batch] = outbox.added;
		expect(batch?.map((message) => message.position.commitSequence)).toEqual([
			0, 1,
		]);
		expect(batch?.map((message) => message.position.aggregateVersion)).toEqual([
			7, 7,
		]);
	});

	it("gives each event of a new event-sourced aggregate its stream position", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const order = EventSourcedOrder.create();
		order.recordOrder("a");
		order.recordOrder("b");
		order.recordOrder("c");

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "r", [order]),
		);

		const [batch] = outbox.added;
		expect(batch?.map((message) => message.position)).toEqual([
			{ aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
			{ aggregateVersion: 2, commitSequence: 0, commitSize: 1 },
			{ aggregateVersion: 3, commitSequence: 0, commitSize: 1 },
		]);
	});

	it("continues the stream positions of a loaded event-sourced aggregate", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const order = EventSourcedOrder.restoredAt(5);
		order.recordOrder("a");
		order.recordOrder("b");

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "r", [order]),
		);

		const [batch] = outbox.added;
		expect(batch?.map((message) => message.position)).toEqual([
			{ aggregateVersion: 6, commitSequence: 0, commitSize: 1 },
			{ aggregateVersion: 7, commitSequence: 0, commitSize: 1 },
		]);
	});

	it("sequences each aggregate independently", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const first = createMockAggregate([eventFor("a"), eventFor("b")], 3);
		const second = createMockAggregate([eventFor("c")], 9);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) =>
				registeredResult(registration, "r", [first, second]),
		);

		const [batch] = outbox.added;
		expect(batch?.map((message) => message.position.commitSequence)).toEqual([
			0, 1, 0,
		]);
	});

	it("puts commit size on every candidate and leaves the predecessor to the outbox", async () => {
		const outbox = recordingOutbox<TestEvent>();
		const agg = createMockAggregate([eventFor("a"), eventFor("b")], 7, 5);

		await withCommit(
			{ outbox, scope: createMockScope() },
			async (_ctx, registration) => registeredResult(registration, "r", [agg]),
		);

		const [batch] = outbox.added;
		expect(batch?.map((message) => message.position.commitSize)).toEqual([
			2, 2,
		]);
		expect(
			batch?.map((message) =>
				Object.hasOwn(message.position, "previousEventfulAggregateVersion"),
			),
		).toEqual([false, false]);
	});
});
