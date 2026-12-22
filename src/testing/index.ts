/**
 * Opt-in testing entry point (`@shirudo/ddd-kit/testing`).
 *
 * Ships the adapter contract test suites: event-sourced repositories, event
 * stores, replayable stream reads, event and command outboxes, idempotency
 * stores, transaction scopes, projections, snapshots, and deadlines. The kit is ORM- and store-agnostic, so
 * optimistic concurrency, outbox semantics, and the idempotency lifecycle
 * are adapter CONTRACTS the consumer's implementation must prove; this
 * entry provides the proof harnesses. It also ships
 * `createReplayableStreamPages`, a replayable stream read built from an
 * in-memory tail for a test of the code that consumes a read.
 *
 * The in-memory reference adapters of the ports live here too, for tests
 * and demos, with the `InMemoryTransactionScope` that gives them a rollback.
 * They pass the contract suites, but they are not durable.
 *
 * Kept out of the core barrel so test-only code never rides into
 * production bundles. Named exports only; a module this file does not
 * export is kit-internal test support.
 *
 * @module @shirudo/ddd-kit/testing
 */
export {
	InMemoryDeadlineStore,
	type InMemoryDeadlineStoreOptions,
} from "../application/deadlines/adapters/in-memory-deadline-store";
export {
	InMemoryIdempotencyStore,
	type InMemoryIdempotencyStoreOptions,
} from "../application/idempotency/adapters/in-memory-idempotency-store";
export {
	InMemoryLeasedIdempotencyStore,
	type InMemoryLeasedIdempotencyStoreOptions,
} from "../application/idempotency/adapters/in-memory-leased-idempotency-store";
export {
	InMemoryProjectionCheckpointStore,
	type InMemoryProjectionCheckpointStoreOptions,
} from "../application/projections/adapters/in-memory-checkpoint-store";
export {
	InMemoryOutbox,
	type InMemoryOutboxOptions,
} from "../messaging/outbox/outbox";
export {
	InMemoryEventStore,
	type InMemoryEventStoreOptions,
} from "../persistence/event-store/adapters/in-memory-event-store";
export { InMemoryTransactionScope } from "../persistence/repository/adapters/in-memory-transaction-scope";
export type {
	InMemoryTransaction,
	InMemoryTransactionParticipant,
} from "../persistence/repository/in-memory-transaction";
export {
	InMemorySnapshotStore,
	type InMemorySnapshotStoreOptions,
} from "../persistence/snapshot-store/adapters/in-memory-snapshot-store";
export {
	type CommandOutboxContractEnvironment,
	type CommandOutboxContractHarness,
	type CommandOutboxContractTest,
	createCommandOutboxContractTests,
} from "./command-outbox-contract";
export type { ContractTest } from "./contract-assertions";
export {
	createDeadlineStoreContractTests,
	type DeadlineStoreContractEnvironment,
	type DeadlineStoreContractHarness,
	type DeadlineStoreContractPayload,
	type DeadlineStoreContractTest,
} from "./deadline-store-contract";
export {
	createEsRepositoryContractTests,
	type EsContractRepository,
	type EsRepositoryContractEnvironment,
	type EsRepositoryContractHarness,
	type EsRepositoryContractTest,
} from "./es-repository-contract";
export {
	createEventBusContractTests,
	type EventBusContractEnvironment,
	type EventBusContractHarness,
	type EventBusContractTest,
} from "./event-bus-contract";
export {
	createEventStoreContractTests,
	type EventStoreContractEnvironment,
	type EventStoreContractHarness,
	type EventStoreContractTest,
} from "./event-store-contract";
export {
	createIdempotencyStoreContractTests,
	type IdempotencyStoreContractEnvironment,
	type IdempotencyStoreContractHarness,
	type IdempotencyStoreContractTest,
} from "./idempotency-store-contract";
export {
	createLeasedIdempotencyStoreContractTests,
	type LeasedIdempotencyStoreContractEnvironment,
	type LeasedIdempotencyStoreContractHarness,
	type LeasedIdempotencyStoreContractTest,
} from "./leased-idempotency-store-contract";
export {
	createOutboxContractTests,
	type OutboxContractEnvironment,
	type OutboxContractHarness,
	type OutboxContractTest,
} from "./outbox-contract";
export {
	createProjectionCheckpointStoreContractTests,
	type ProjectionCheckpointStoreContractEnvironment,
	type ProjectionCheckpointStoreContractHarness,
	type ProjectionCheckpointStoreContractTest,
} from "./projection-checkpoint-contract";
export {
	type CreateReplayableStreamPagesOptions,
	createReplayableStreamPages,
} from "./replayable-stream-pages";
export {
	createReplayableStreamPagesContractTests,
	type ReplayableStreamPagesContractEnvironment,
	type ReplayableStreamPagesContractHarness,
	type ReplayableStreamPagesContractTest,
	type ReplayableStreamPagesContractWindow,
} from "./replayable-stream-pages-contract";
export {
	type ContractRepository,
	createRepositoryContractTests,
	type RepositoryContractEnvironment,
	type RepositoryContractHarness,
	type RepositoryContractTest,
} from "./repository-contract";
export {
	createSnapshotStoreContractTests,
	type SnapshotStoreContractEnvironment,
	type SnapshotStoreContractHarness,
	type SnapshotStoreContractState,
	type SnapshotStoreContractTest,
} from "./snapshot-store-contract";
export {
	createTransactionScopeContractTests,
	type TransactionScopeContractEnvironment,
	type TransactionScopeContractHarness,
	type TransactionScopeContractTest,
} from "./transaction-scope-contract";
