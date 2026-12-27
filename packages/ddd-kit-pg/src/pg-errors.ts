import { findInCauseChain } from "@shirudo/base-error";
import {
	type AggregateIdentity,
	type CommitOutcome,
	classifyDeliveryFailure,
	InfrastructureError,
	isWiringErrorLike,
} from "@shirudo/ddd-kit";

/** PostgreSQL ended the transaction, and a new transaction can succeed. */
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set([
	"40001", // serialization_failure
	"40P01", // deadlock_detected
]);

/**
 * PostgreSQL refused a new connection because of its own state.
 * `53300` (too_many_connections) is not a member: the work itself can hold the
 * connections, and so cause the refusal in each attempt.
 */
const UNAVAILABLE_SQLSTATES: ReadonlySet<string> = new Set([
	"57P01", // admin_shutdown
	"57P02", // crash_shutdown
	"57P03", // cannot_connect_now
]);

/**
 * PostgreSQL rolled back the transaction because of a serialization failure or
 * a deadlock. `RetryingTransactionScope` retries this error by default. The
 * driver error is the `cause`.
 */
export class PgRetryableTransactionFailureError extends InfrastructureError<"PG_RETRYABLE_TRANSACTION_FAILURE"> {
	readonly commitOutcome = "not-committed" satisfies CommitOutcome;
	readonly sqlState: string;

	constructor(options: { readonly sqlState: string; readonly cause: unknown }) {
		super({
			code: "PG_RETRYABLE_TRANSACTION_FAILURE",
			message:
				`PostgreSQL rolled back the transaction with SQLSTATE ` +
				`${options.sqlState}. Run the work again in a new transaction.`,
			cause: options.cause,
			retryable: true,
		});
		this.sqlState = options.sqlState;
	}
}

/**
 * The `COMMIT` of a transaction reported `ROLLBACK`, so nothing committed.
 * PostgreSQL does this without an error when a statement failed before it. The
 * callback caught the failure of that statement and resolved.
 */
export class PgCommitRolledBackError extends InfrastructureError<"PG_COMMIT_ROLLED_BACK"> {
	readonly commitOutcome = "not-committed" satisfies CommitOutcome;

	constructor() {
		super({
			code: "PG_COMMIT_ROLLED_BACK",
			message:
				"The COMMIT rolled back the transaction, so nothing committed. A " +
				"statement failed inside the transaction, and the callback resolved. " +
				"Rethrow the failure of a statement, or run the statement in a " +
				"savepoint.",
		});
	}
}

/**
 * A deferred constraint of this database failed at the `COMMIT`. PostgreSQL
 * checks it before it commits, so nothing committed. The same work fails again
 * while it breaks the constraint. The driver error is the `cause`.
 */
export class PgCommitConstraintViolationError extends InfrastructureError<"PG_COMMIT_CONSTRAINT_VIOLATION"> {
	readonly commitOutcome = "not-committed" satisfies CommitOutcome;
	readonly sqlState: string;
	readonly constraint: string;

	constructor(options: {
		readonly sqlState: string;
		readonly constraint: string;
		readonly cause: unknown;
	}) {
		super({
			code: "PG_COMMIT_CONSTRAINT_VIOLATION",
			message:
				`The deferred constraint ${JSON.stringify(options.constraint)} failed ` +
				`at the COMMIT with SQLSTATE ${options.sqlState}, so nothing ` +
				"committed. Correct the data that the work writes. The cause is the " +
				"error of the driver.",
			cause: options.cause,
		});
		this.sqlState = options.sqlState;
		this.constraint = options.constraint;
	}
}

/**
 * No answer arrived for the `COMMIT` of a transaction, for example because the
 * connection failed. PostgreSQL possibly committed the transaction, so its
 * writes can be durable. The driver error is the `cause`.
 */
export class PgCommitOutcomeUnknownError extends InfrastructureError<"PG_COMMIT_OUTCOME_UNKNOWN"> {
	readonly commitOutcome = "unknown" satisfies CommitOutcome;

	constructor(options: { readonly cause: unknown }) {
		super({
			code: "PG_COMMIT_OUTCOME_UNKNOWN",
			message:
				"PgTransactionScope sent the COMMIT, and no answer arrived. " +
				"PostgreSQL possibly committed the transaction, so its writes can be " +
				"durable. Run the work again only if it is idempotent, or read the " +
				"state first. The cause is the failure of the driver.",
			cause: options.cause,
		});
	}
}

/**
 * PostgreSQL accepts no new connection now, for example because it starts or
 * shuts down, or because no server listens during a restart. The callback did
 * not run, so nothing committed. `RetryingTransactionScope` retries this error
 * by default. The driver error is the `cause`.
 */
export class PgConnectionUnavailableError extends InfrastructureError<"PG_CONNECTION_UNAVAILABLE"> {
	readonly commitOutcome = "not-committed" satisfies CommitOutcome;
	/** The answer of PostgreSQL. `undefined` if the connect got no answer. */
	readonly sqlState: string | undefined;

	constructor(options: {
		readonly sqlState?: string | undefined;
		readonly cause: unknown;
	}) {
		super({
			code: "PG_CONNECTION_UNAVAILABLE",
			message:
				(options.sqlState === undefined
					? "The connection to PostgreSQL failed before it opened"
					: `PostgreSQL refused a new connection with SQLSTATE ${options.sqlState}`) +
				", so the transaction did not start. Run the work again later.",
			cause: options.cause,
			retryable: true,
		});
		this.sqlState = options.sqlState;
	}
}

/**
 * The connection of a transaction failed before the scope sent the `COMMIT`.
 * PostgreSQL ends a transaction without a `COMMIT`, so nothing committed, and
 * a new transaction can succeed. `RetryingTransactionScope` retries this error
 * by default. The `cause` is the failure of the callback, or the failure of the
 * connection if the callback resolved.
 */
export class PgConnectionLostError extends InfrastructureError<"PG_CONNECTION_LOST"> {
	readonly commitOutcome = "not-committed" satisfies CommitOutcome;

	constructor(options: { readonly cause: unknown }) {
		super({
			code: "PG_CONNECTION_LOST",
			message:
				"The connection of the transaction failed before the COMMIT, so " +
				"nothing committed. Run the work again in a new transaction. The " +
				"cause is the failure of the callback or of the connection.",
			cause: options.cause,
			retryable: true,
		});
	}
}

/**
 * The `ROLLBACK` after a failed callback failed too, so the state of the
 * connection is unknown. The rollback failure is the `cause`. `workFailure` is a
 * field and not in the cause chain, because `UnitOfWork` reads a chain that
 * holds the work failure as a successful rollback. If a lost connection caused
 * both failures, the scope throws a `PgConnectionLostError` instead.
 */
export class PgRollbackFailedError extends InfrastructureError<"PG_ROLLBACK_FAILED"> {
	readonly workFailure: unknown;

	constructor(options: {
		readonly cause: unknown;
		readonly workFailure: unknown;
	}) {
		super({
			code: "PG_ROLLBACK_FAILED",
			message:
				"The ROLLBACK after a failed callback failed too. The cause is the " +
				"rollback failure, and workFailure is the failure of the callback. " +
				"PostgreSQL ends the transaction when the connection closes.",
			cause: options.cause,
		});
		this.workFailure = options.workFailure;
	}
}

/**
 * A stream has a gap at a position. An event store must reject this, because a
 * replay would otherwise fold a truncated stream without an error. Only a
 * change outside `PgEventStore` causes it, for example a manual `DELETE` or a
 * partial restore.
 */
export class PgEventStreamCorruptError extends InfrastructureError<"PG_EVENT_STREAM_CORRUPT"> {
	readonly identity: AggregateIdentity;
	readonly expectedPosition: number;
	readonly actualPosition: number;

	constructor(options: {
		readonly identity: AggregateIdentity;
		readonly expectedPosition: number;
		readonly actualPosition: number;
	}) {
		super({
			code: "PG_EVENT_STREAM_CORRUPT",
			message:
				`The stream ${options.identity.aggregateType}/` +
				`${options.identity.aggregateId} has a gap: the read expected position ` +
				`${options.expectedPosition} and found ${options.actualPosition}. ` +
				"A change outside PgEventStore removed events. Restore the stream.",
		});
		this.identity = options.identity;
		this.expectedPosition = options.expectedPosition;
		this.actualPosition = options.actualPosition;
	}
}

/**
 * A stored event cannot be decoded. The codec threw, for example because the
 * deploy of a new event type did not reach this process yet, or a `Date` cannot
 * hold the stored `occurred_at`, for example `infinity`. A read of its stream rejects with
 * this error. A poll of the outbox reports it to `onUndecodableEvent`, and holds
 * back the event and the later events of its source. The failure is the
 * `cause`.
 */
export class PgEventDecodeError extends InfrastructureError<"PG_EVENT_DECODE_FAILED"> {
	readonly eventId: string;
	readonly eventType: string;
	readonly schemaVersion: number;
	readonly identity: AggregateIdentity;

	constructor(options: {
		readonly eventId: string;
		readonly eventType: string;
		readonly schemaVersion: number;
		readonly identity: AggregateIdentity;
		readonly cause: unknown;
	}) {
		super({
			code: "PG_EVENT_DECODE_FAILED",
			message:
				`The stored event ${options.eventId} ` +
				`(${options.eventType}, schema version ${options.schemaVersion}) of ` +
				`${options.identity.aggregateType}/${options.identity.aggregateId} cannot ` +
				"be decoded; the cause names the reason. Deploy a codec that decodes " +
				"it, or correct the stored row. Until then, a read of the stream " +
				"fails, and the outbox holds back this event and the later events of " +
				"its source.",
			cause: options.cause,
		});
		this.eventId = options.eventId;
		this.eventType = options.eventType;
		this.schemaVersion = options.schemaVersion;
		this.identity = options.identity;
	}
}

/**
 * A statement succeeded behind the `BEGIN` of its transaction, and the client
 * then reported no open transaction. The statement possibly ran outside of a
 * transaction. `PgTransactionScope` fails the run and destroys the connection.
 */
export class PgTransactionNotOpenError extends InfrastructureError<"PG_TRANSACTION_NOT_OPEN"> {
	/** The transaction status that the client reported. `"T"` is an open transaction. */
	readonly transactionStatus: string | null;

	constructor(options: { readonly transactionStatus: string | null }) {
		super({
			code: "PG_TRANSACTION_NOT_OPEN",
			message:
				"PgTransactionScope sent a BEGIN in front of a statement, and the statement succeeded. " +
				`The client then reported the transaction status ${JSON.stringify(options.transactionStatus)}, and "T" was expected. ` +
				"The statement possibly ran outside of a transaction. " +
				"The installed version of pg is possibly not compatible with @shirudo/ddd-kit-pg.",
		});
		this.transactionStatus = options.transactionStatus;
	}
}

/**
 * The database does not have the tables or columns that this version of the
 * package needs. A retry does not help: install or upgrade the tables first.
 */
export class PgSchemaMismatchError extends InfrastructureError<"PG_SCHEMA_MISMATCH"> {
	/** Each missing table as `table`, and each missing column as `table.column`. */
	readonly missing: ReadonlyArray<string>;

	constructor(options: { readonly missing: ReadonlyArray<string> }) {
		super({
			code: "PG_SCHEMA_MISMATCH",
			message:
				"The database does not have the tables that this version of " +
				`@shirudo/ddd-kit-pg needs. Missing: ${options.missing.join(", ")}. ` +
				"If you did not install a table yet, run its file in sql/. If you did, " +
				"run its files in sql/upgrades/ with a higher number than the version " +
				"that you installed or upgraded to. If the table exists in another " +
				"schema, correct the search_path of the connection.",
		});
		this.missing = options.missing;
	}
}

/**
 * `PgEventStore.removeStream` ran at an isolation level with one snapshot for the
 * whole transaction. A retry does not help: begin the transaction at READ
 * COMMITTED.
 */
export class PgUnsupportedIsolationLevelError extends InfrastructureError<"PG_UNSUPPORTED_ISOLATION_LEVEL"> {
	readonly isolationLevel: string;
	readonly identity: AggregateIdentity;

	constructor(options: {
		readonly isolationLevel: string;
		readonly identity: AggregateIdentity;
	}) {
		super({
			code: "PG_UNSUPPORTED_ISOLATION_LEVEL",
			message:
				`PgEventStore.removeStream ran at ${options.isolationLevel.toUpperCase()} ` +
				`on ${options.identity.aggregateType}/${options.identity.aggregateId}. ` +
				"A removal needs READ COMMITTED. A snapshot for the whole transaction " +
				"misses an append that commits while the removal waits for the lock, " +
				"and that event would survive the removal. Begin the transaction at READ " +
				"COMMITTED, for example with the isolationLevel option of " +
				"PgTransactionScope.",
		});
		this.isolationLevel = options.isolationLevel;
		this.identity = options.identity;
	}
}

/**
 * The retryable error for a connect that fails only for now, and the same
 * `error` otherwise. Only the code of `error` itself decides. A code in its
 * cause chain can come from another service, for example from the lookup of the
 * password. A timeout of the pool has no such code: the work itself can hold the
 * connections. A defect such as a pool that already ended has none either.
 */
export function classifyConnectFailure(error: unknown): unknown {
	const code = (error as { code?: unknown } | null | undefined)?.code;
	if (typeof code !== "string") return error;
	if (UNAVAILABLE_SQLSTATES.has(code)) {
		return new PgConnectionUnavailableError({ sqlState: code, cause: error });
	}
	// The default rule of the kit owns the list of the connection codes.
	return classifyDeliveryFailure({ code }) === "transient"
		? new PgConnectionUnavailableError({ cause: error })
		: error;
}

function hasRetryableSqlState(error: unknown): error is { code: string } {
	const code = (error as { code?: unknown } | null | undefined)?.code;
	return typeof code === "string" && RETRYABLE_SQLSTATES.has(code);
}

/**
 * The retryable error for a serialization failure or a deadlock anywhere in the
 * cause chain, and the same `error` otherwise. A new error keeps `error` as its
 * `cause`, so `UnitOfWork` still recognizes the failure of its work.
 *
 * A kit wiring error in the cause chain gives the same `error` too. A wiring
 * error states a defect, and a new attempt that meets no race hides the defect.
 * The nearest `retryable` marker cannot decide this: a store error states
 * `retryable: false` by default, and its serialization failure stays retryable.
 */
export function classifyTransactionFailure(error: unknown): unknown {
	if (findInCauseChain(error, isWiringErrorLike) !== undefined) return error;
	const driverError = findInCauseChain(error, hasRetryableSqlState);
	return driverError === undefined
		? error
		: new PgRetryableTransactionFailureError({
				sqlState: driverError.code,
				cause: error,
			});
}
