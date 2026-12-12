import type { Aggregate } from "../domain/aggregate/aggregate";
import type { AggregateIdentity } from "../domain/aggregate/aggregate-identity";
import type {
	AnyDomainEvent,
	PendingDomainEvent,
} from "../domain/event/domain-event";
import type { Id } from "../domain/identity/id";
import { deepEqual } from "../internal/structural/deep-equal";
import type { CommittedDomainEvent } from "../messaging/committed-event";
import type {
	ReadStreamOptions,
	StreamReadResult,
} from "../persistence/event-store/event-store";
import {
	versionAtLoad,
	type WriteExpectation,
} from "../persistence/repository/repository";
import {
	assert,
	assertChainConflictNamesIntent,
	assertChainConflictNamesStaleVersion,
	assertChainContainsKitError,
	assertEqual,
	awaitOverlappingCall,
	bindContractEnvironment,
	type ContractTest,
	captureRejection,
	chainContainsRetryable,
	describeError,
	gatedContractTest,
	loadAggregateOrFail,
	OVERLAPPING_CALLS_BOUND_MS,
	overlappingCallsPreflight,
	parkRunCall,
	sortedCommittedEventIds,
	stampedPendingEventIds,
} from "./contract-assertions";

/** Event-sourced repositories normally expose no physical removal. */
export interface EsContractRepository<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> {
	findById(id: TAggregate["id"]): Promise<TAggregate | undefined>;
	add(aggregate: TAggregate): void;
	update(aggregate: TAggregate, expectation: WriteExpectation): void;
}

export interface EsRepositoryContractEnvironment<
	TAggregate extends Aggregate<Id<string>, TEvent>,
	TEvent extends AnyDomainEvent = AnyDomainEvent,
> {
	run<R>(
		work: (context: {
			repository: EsContractRepository<TAggregate>;
		}) => Promise<R>,
	): Promise<R>;
	committedOutboxEvents(): Promise<ReadonlyArray<CommittedDomainEvent<TEvent>>>;
	failNextOutboxWrite(error: Error): void;
	committedStreamEvents(
		stream: AggregateIdentity<TAggregate["id"]>,
		options: ReadStreamOptions,
	): Promise<StreamReadResult<TEvent>>;
	teardown?(): Promise<void>;
}

export interface EsRepositoryContractHarness<
	TAggregate extends Aggregate<Id<string>, TEvent>,
	TEvent extends AnyDomainEvent = AnyDomainEvent,
> {
	createEnvironment(): Promise<
		EsRepositoryContractEnvironment<TAggregate, TEvent>
	>;
	/** Fresh aggregate with exactly one recorded creation event. */
	createAggregate(): TAggregate;
	createAggregateWithId?(id: TAggregate["id"]): TAggregate;
	streamKeyFor(id: TAggregate["id"]): AggregateIdentity<TAggregate["id"]>;
	/** Applies exactly one event and advances the aggregate version by one. */
	mutate(aggregate: TAggregate): void;
	snapshotState?(aggregate: TAggregate): unknown;
	/**
	 * Persists a snapshot of the aggregate at its current version in the
	 * environment's snapshot store, so the next load there starts from it.
	 * Enables the snapshot catch-up proof.
	 */
	captureSnapshot?(
		aggregate: TAggregate,
		environment: EsRepositoryContractEnvironment<TAggregate, TEvent>,
	): Promise<void>;
	/**
	 * Bound for the overlapping `run` calls, in milliseconds: the second call
	 * of the environment preflight, and the committing call of each
	 * stale-writer proof. Raise it only for a second connection that needs
	 * more time to open, or for a slow commit. Keep twice the bound, plus
	 * environment creation and teardown, below the test timeout of the runner.
	 */
	overlappingCallsBoundMs?: number;
}

export type EsRepositoryContractTest = ContractTest;

/**
 * Contract suite for event-stream adapters using v3 Unit-of-Work receipts.
 *
 * `add` and `update` register intent only. At commit, the adapter appends the
 * receipt's exact event batch with the Unit of Work's expected version, in the
 * same transaction as the outbox. `run` must support overlapping calls so the
 * mandatory stale-writer proof exercises a real stream OCC predicate.
 */
export function createEsRepositoryContractTests<
	TAggregate extends Aggregate<Id<string>, TEvent>,
	TEvent extends AnyDomainEvent = AnyDomainEvent,
>(
	harness: EsRepositoryContractHarness<TAggregate, TEvent>,
): EsRepositoryContractTest[] {
	type Environment = EsRepositoryContractEnvironment<TAggregate, TEvent>;
	const inEnvironment = bindContractEnvironment(() =>
		harness.createEnvironment(),
	);
	const readAll = { limit: 100 } as const;
	const createAggregateWithId = harness.createAggregateWithId;
	const snapshotState = harness.snapshotState;
	const captureSnapshot = harness.captureSnapshot;
	const overlappingCallsBoundMs =
		harness.overlappingCallsBoundMs ?? OVERLAPPING_CALLS_BOUND_MS;

	const load = (
		repository: EsContractRepository<TAggregate>,
		id: TAggregate["id"],
	): Promise<TAggregate> =>
		loadAggregateOrFail(
			repository,
			id,
			"the stream was not appended or replayed correctly",
		);
	const streamFor = (id: TAggregate["id"]) => harness.streamKeyFor(id);
	// Identities of the registered batch. The unit of work stamps it when
	// add or update registers it, before the flush, so the suite reads the
	// batch after that call, inside the run.
	const registeredIds = (
		events: ReadonlyArray<PendingDomainEvent<TEvent>>,
	): string[] =>
		stampedPendingEventIds(
			events,
			"the unit of work must stamp the batch that add registers",
		);
	// Read-back identities: adapters may serialize committed events to rows
	// and decode them on read. A decoded event does not carry the in-memory
	// recorded brand, and no contract demands a rebuild on read, so only
	// the persisted identity is asserted here.
	const ids = (events: ReadonlyArray<TEvent>): string[] =>
		events.map((event) => {
			assert(
				typeof event.eventId === "string" && event.eventId.length > 0,
				"committed events must carry their persisted eventId",
			);
			return event.eventId;
		});
	const outboxIds = (
		events: ReadonlyArray<CommittedDomainEvent<TEvent>>,
	): string[] => sortedCommittedEventIds(events);

	async function seed(environment: Environment): Promise<TAggregate> {
		const aggregate = harness.createAggregate();
		await environment.run(async ({ repository }) => {
			repository.add(aggregate);
		});
		return aggregate;
	}

	const tests: EsRepositoryContractTest[] = [
		overlappingCallsPreflight<Environment, TAggregate["id"]>(
			inEnvironment,
			() => harness.createAggregate().id,
			overlappingCallsBoundMs,
		),
		{
			name: "add appends the exact creation batch to stream and outbox",
			run: inEnvironment(async (environment) => {
				const aggregate = harness.createAggregate();
				assertEqual(
					aggregate.pendingEvents.length,
					1,
					"createAggregate must record exactly one creation event",
				);
				let expectedIds: string[] = [];
				await environment.run(async ({ repository }) => {
					repository.add(aggregate);
					expectedIds = registeredIds(aggregate.pendingEvents);
				});
				const stream = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					readAll,
				);
				assert(
					stream.exists && deepEqual(ids(stream.events), expectedIds),
					"the stream must contain exactly the registered creation batch",
				);
				assert(
					deepEqual(
						outboxIds(await environment.committedOutboxEvents()),
						[...expectedIds].sort(),
					),
					"the outbox must contain the same exact creation batch",
				);
				assertEqual(
					aggregate.pendingEvents.length,
					0,
					"successful commit must acknowledge the creation batch",
				);
			}),
		},
		{
			name: "committed outbox envelopes carry the stream position of each event",
			run: inEnvironment(async (environment) => {
				// A projection rebuilt from the stream composes this position.
				// The outbox must carry the same one, or the rebuilt projection
				// rejects the records that were pending at the rebuild.
				const aggregate = harness.createAggregate();
				harness.mutate(aggregate);
				harness.mutate(aggregate);

				await environment.run(async ({ repository }) => {
					repository.add(aggregate);
				});

				const stream = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					readAll,
				);
				assertEqual(
					stream.events.length,
					3,
					"the stream must contain the creation event and both mutations",
				);
				const outboxPositions = new Map(
					(await environment.committedOutboxEvents()).map(
						({ event, position }) => [event.eventId, position],
					),
				);
				stream.events.forEach((event, index) => {
					assert(
						deepEqual(outboxPositions.get(event.eventId), {
							aggregateVersion: index + 1,
							commitSequence: 0,
							commitSize: 1,
							previousEventfulAggregateVersion: index === 0 ? null : index,
						}),
						"each outbox envelope must carry the stream position of its event, as a commit of one event",
					);
				});
			}),
		},
		{
			name: "MANDATORY stale append: writer B conflicts after writer A commits and appends no prefix",
			run: inEnvironment(async (environment) => {
				const seeded = await seed(environment);
				const writerB = await parkRunCall((hold) =>
					environment.run(async ({ repository }) => {
						const stale = await load(repository, seeded.id);
						await hold();
						harness.mutate(stale);
						harness.mutate(stale);
						repository.update(stale, { expectedVersion: versionAtLoad });
					}),
				);

				const winner = await awaitOverlappingCall(
					() =>
						environment.run(async ({ repository }) => {
							const current = await load(repository, seeded.id);
							harness.mutate(current);
							repository.update(current, { expectedVersion: versionAtLoad });
							return current;
						}),
					writerB,
					overlappingCallsBoundMs,
				);
				const streamAfterWinner = await environment.committedStreamEvents(
					streamFor(seeded.id),
					readAll,
				);
				writerB.release();
				const rejection = await captureRejection(writerB.call);
				assertChainContainsKitError(
					rejection,
					["CONCURRENCY_CONFLICT"],
					`stale append must reject with ConcurrencyConflictError; got ${describeError(rejection)}`,
				);
				assertChainConflictNamesIntent(
					rejection,
					"update",
					"the stale append conflict must name the update in its intent",
				);
				assertChainConflictNamesStaleVersion(rejection, {
					storedVersion: winner.version,
					subject: "the stale append conflict",
					versionReadRule:
						"The read of the stream head must read the current stream, not the snapshot of the transaction",
				});
				assert(
					chainContainsRetryable(rejection),
					`the stale append conflict must be retryable: the nearest retryable marker in its cause chain must be true; got ${describeError(rejection)}`,
				);
				const finalStream = await environment.committedStreamEvents(
					streamFor(seeded.id),
					readAll,
				);
				assert(
					finalStream.exists &&
						deepEqual(ids(finalStream.events), ids(streamAfterWinner.events)),
					"a rejected multi-event append must leave no prefix in the stream",
				);
				const reloaded = await environment.run(({ repository }) =>
					load(repository, seeded.id),
				);
				assertEqual(
					reloaded.version,
					winner.version,
					"replay must end at the winning stream version",
				);
				if (snapshotState) {
					assert(
						deepEqual(
							snapshotState.call(harness, reloaded),
							snapshotState.call(harness, winner),
						),
						"replay must fold to writer A's state",
					);
				}
			}),
		},
		{
			name: "replay preserves emission order and returns no pending events",
			run: inEnvironment(async (environment) => {
				const aggregate = harness.createAggregate();
				harness.mutate(aggregate);
				harness.mutate(aggregate);
				let expectedIds: string[] = [];
				await environment.run(async ({ repository }) => {
					repository.add(aggregate);
					expectedIds = registeredIds(aggregate.pendingEvents);
				});
				const reloaded = await environment.run(({ repository }) =>
					load(repository, aggregate.id),
				);
				assertEqual(
					reloaded.version,
					expectedIds.length,
					"event-sourced version must equal the folded event count",
				);
				assertEqual(
					reloaded.pendingEvents.length,
					0,
					"replay must not re-stamp historical events",
				);
				if (snapshotState) {
					assert(
						deepEqual(
							snapshotState.call(harness, reloaded),
							snapshotState.call(harness, aggregate),
						),
						"replay must fold to the same state in emission order",
					);
				}
				const stream = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					readAll,
				);
				assert(
					stream.exists && deepEqual(ids(stream.events), expectedIds),
					"the committed stream must preserve emission order",
				);
			}),
		},
		{
			name: "rollback leaves stream and outbox absent and acknowledges nothing",
			run: inEnvironment(async (environment) => {
				const aggregate = harness.createAggregate();
				harness.mutate(aggregate);
				let pending: ReadonlyArray<PendingDomainEvent<TEvent>> = [];
				await captureRejection(
					environment.run(async ({ repository }) => {
						repository.add(aggregate);
						pending = [...aggregate.pendingEvents];
						throw new Error("rollback probe");
					}),
				);
				const stream = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					readAll,
				);
				assert(!stream.exists, "rollback must leave the stream absent");
				assertEqual(
					(await environment.committedOutboxEvents()).length,
					0,
					"rollback must leave the outbox empty",
				);
				assert(
					deepEqual(aggregate.pendingEvents, pending),
					"rollback must retain the exact pending batch",
				);
			}),
		},
		{
			name: "retrying the same never-persisted instance after rollback creates the full stream",
			run: inEnvironment(async (environment) => {
				const aggregate = harness.createAggregate();
				harness.mutate(aggregate);
				let expectedIds: string[] = [];
				await captureRejection(
					environment.run(async ({ repository }) => {
						repository.add(aggregate);
						expectedIds = registeredIds(aggregate.pendingEvents);
						throw new Error("rollback probe");
					}),
				);
				// The documented retry carve-out: a never-persisted instance has
				// no row or stream to reload, so the caller re-adds the SAME
				// instance with its retained pending batch.
				await environment.run(async ({ repository }) => {
					repository.add(aggregate);
				});
				const stream = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					readAll,
				);
				assert(
					stream.exists && deepEqual(ids(stream.events), expectedIds),
					"the retried add must create the stream with the full pending history",
				);
				assertEqual(
					aggregate.pendingEvents.length,
					0,
					"the successful retry must acknowledge the whole batch",
				);
			}),
		},
		{
			name: "outbox failure rolls the already-appended stream batch back",
			run: inEnvironment(async (environment) => {
				const aggregate = harness.createAggregate();
				let pending: ReadonlyArray<PendingDomainEvent<TEvent>> = [];
				environment.failNextOutboxWrite(new Error("outbox failure probe"));
				const rejection = await captureRejection(
					environment.run(async ({ repository }) => {
						repository.add(aggregate);
						pending = [...aggregate.pendingEvents];
					}),
				);
				assert(rejection !== undefined, "the outbox failure must reject");
				const stream = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					readAll,
				);
				assert(!stream.exists, "stream append must roll back with the outbox");
				assertEqual(
					(await environment.committedOutboxEvents()).length,
					0,
					"failed outbox write must commit no envelope",
				);
				assert(
					deepEqual(aggregate.pendingEvents, pending),
					"failed commit must acknowledge none of the event batch",
				);
			}),
		},
		{
			name: "read windows preserve absence, actual head, and point-in-time bounds",
			run: inEnvironment(async (environment) => {
				const missingAggregate = harness.createAggregate();
				const missing = await environment.committedStreamEvents(
					streamFor(missingAggregate.id),
					readAll,
				);
				assert(
					!missing.exists && missing.lastVersion === 0,
					"a missing stream must report exists=false and head 0",
				);
				const aggregate = harness.createAggregate();
				harness.mutate(aggregate);
				harness.mutate(aggregate);
				await environment.run(async ({ repository }) => {
					repository.add(aggregate);
				});
				const afterOne = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					{ limit: 100, fromVersion: 1 },
				);
				const asOfTwo = await environment.committedStreamEvents(
					streamFor(aggregate.id),
					{ limit: 100, toVersion: 2 },
				);
				assert(
					afterOne.exists &&
						afterOne.lastVersion === 3 &&
						afterOne.events.length === 2,
					"fromVersion is exclusive and preserves the actual stream head",
				);
				assert(
					asOfTwo.exists &&
						asOfTwo.lastVersion === 3 &&
						asOfTwo.events.length === 2,
					"toVersion is inclusive and preserves the actual stream head",
				);
			}),
		},
		{
			name: "identity map returns one replayed instance per Unit of Work",
			run: inEnvironment(async (environment) => {
				const seeded = await seed(environment);
				await environment.run(async ({ repository }) => {
					const first = await repository.findById(seeded.id);
					const second = await repository.findById(seeded.id);
					assert(
						first !== undefined && first === second,
						"repeated stream loads must return the same tracked instance",
					);
				});
			}),
		},
	];

	tests.push(
		gatedContractTest(
			{
				capability: "createAggregateWithId",
				satisfiedBy: Boolean(createAggregateWithId),
			},
			{
				name: "duplicate add conflicts and leaves the existing stream untouched",
				run: inEnvironment(async (environment) => {
					assert(createAggregateWithId !== undefined, "capability gate");
					const seeded = await seed(environment);
					const before = await environment.committedStreamEvents(
						streamFor(seeded.id),
						readAll,
					);
					const duplicate = createAggregateWithId.call(harness, seeded.id);
					const rejection = await captureRejection(
						environment.run(async ({ repository }) => {
							repository.add(duplicate);
						}),
					);
					assertChainContainsKitError(
						rejection,
						["CONCURRENCY_CONFLICT", "DUPLICATE_AGGREGATE"],
						`duplicate stream creation must reject with a mapped kit error; got ${describeError(rejection)}`,
					);
					const after = await environment.committedStreamEvents(
						streamFor(seeded.id),
						readAll,
					);
					assert(
						deepEqual(ids(after.events), ids(before.events)),
						"duplicate add must not modify the existing stream",
					);
				}),
			},
		),
	);

	tests.push(
		gatedContractTest(
			{
				capability: "captureSnapshot",
				satisfiedBy: Boolean(captureSnapshot),
			},
			{
				name: "snapshot catch-up ends at the stream head and folds only the tail",
				run: inEnvironment(async (environment) => {
					assert(captureSnapshot !== undefined, "capability gate");
					const seeded = await seed(environment);
					await environment.run(async ({ repository }) => {
						const loaded = await load(repository, seeded.id);
						harness.mutate(loaded);
						repository.update(loaded, { expectedVersion: versionAtLoad });
					});
					const snapshotted = await environment.run(({ repository }) =>
						load(repository, seeded.id),
					);
					await captureSnapshot.call(harness, snapshotted, environment);

					const atHead = await environment.run(({ repository }) =>
						load(repository, seeded.id),
					);
					assert(
						atHead.version === snapshotted.version,
						`a snapshot at the head must load at the head ${snapshotted.version}, not beyond it; got ${atHead.version}`,
					);

					const winner = await environment.run(async ({ repository }) => {
						const loaded = await load(repository, seeded.id);
						harness.mutate(loaded);
						harness.mutate(loaded);
						repository.update(loaded, { expectedVersion: versionAtLoad });
						return loaded;
					});
					const caughtUp = await environment.run(({ repository }) =>
						load(repository, seeded.id),
					);
					assert(
						caughtUp.version === winner.version,
						`snapshot catch-up must end at the stream head ${winner.version}; got ${caughtUp.version}`,
					);
					if (snapshotState) {
						assert(
							deepEqual(
								snapshotState.call(harness, caughtUp),
								snapshotState.call(harness, winner),
							),
							"snapshot catch-up must fold only the tail after the snapshot",
						);
					}
				}),
			},
		),
	);

	return tests;
}
