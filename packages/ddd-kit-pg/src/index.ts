/** @module @shirudo/ddd-kit-pg */

export {
	PgCommandOutbox,
	type PgCommandOutboxOptions,
	type PgCommandTransport,
} from "./pg-command-outbox";
export {
	PgDeadlineStore,
	type PgDeadlineStoreOptions,
} from "./pg-deadline-store";
export {
	PgCommitConstraintViolationError,
	PgCommitOutcomeUnknownError,
	PgCommitRolledBackError,
	PgConnectionLostError,
	PgConnectionUnavailableError,
	PgEventDecodeError,
	PgEventStreamCorruptError,
	PgRetryableTransactionFailureError,
	PgRollbackFailedError,
	PgSchemaMismatchError,
	PgTransactionNotOpenError,
	PgUnsupportedIsolationLevelError,
} from "./pg-errors";
export type { PgEventCodec } from "./pg-event-codec";
export { PgEventStore, type PgEventStoreOptions } from "./pg-event-store";
export { PgIdempotencyStore } from "./pg-idempotency-store";
export { PgOutbox, type PgOutboxOptions } from "./pg-outbox";
export { fromPgPool, type PgPollPool } from "./pg-pool-executor";
export { PgProjectionCheckpointStore } from "./pg-projection-checkpoint-store";
export {
	fromPg,
	type PgQueryExecutor,
	type PgQueryResult,
} from "./pg-query-executor";
export { assertPgSchema, type PgSchemaFile } from "./pg-schema";
export { PgSnapshotStore } from "./pg-snapshot-store";
export {
	type PgClientPool,
	type PgIsolationLevel,
	PgTransactionScope,
	type PgTransactionScopeOptions,
} from "./pg-transaction-scope";
