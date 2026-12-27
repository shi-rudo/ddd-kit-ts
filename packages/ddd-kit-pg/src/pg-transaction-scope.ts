import { findInCauseChain } from "@shirudo/base-error";
import {
	classifyDeliveryFailure,
	isWiringErrorLike,
	KitWiringError,
	type TransactionalOptions,
	type TransactionScope,
} from "@shirudo/ddd-kit";
import type { PoolClient, QueryResult } from "pg";
import {
	classifyConnectFailure,
	classifyTransactionFailure,
	PgCommitConstraintViolationError,
	PgCommitOutcomeUnknownError,
	PgCommitRolledBackError,
	PgConnectionLostError,
	PgRetryableTransactionFailureError,
	PgRollbackFailedError,
} from "./pg-errors";
import type { PgQueryExecutor } from "./pg-query-executor";
import {
	canSendStatementWithBegin,
	sendStatementWithBegin,
} from "./statement-with-begin";

/** The part of a `pg` `Pool` that the scope uses. */
export interface PgClientPool {
	connect(): Promise<PoolClient>;
}

/** A transaction isolation level of PostgreSQL. */
export type PgIsolationLevel =
	| "read committed"
	| "repeatable read"
	| "serializable";

const BEGIN_STATEMENTS: Readonly<Record<PgIsolationLevel, string>> = {
	"read committed": "BEGIN ISOLATION LEVEL READ COMMITTED",
	"repeatable read": "BEGIN ISOLATION LEVEL REPEATABLE READ",
	serializable: "BEGIN ISOLATION LEVEL SERIALIZABLE",
};

export interface PgTransactionScopeOptions {
	/**
	 * The isolation level of each transaction. Without it, a transaction runs at
	 * the default of the database, `default_transaction_isolation`.
	 */
	readonly isolationLevel?: PgIsolationLevel | undefined;
}

/**
 * A transaction on one connection of a `pg` pool. The callback receives the
 * executor of that transaction. The scope commits when the callback resolves
 * and rolls back when it rejects.
 *
 * A work failure reaches the caller unchanged, or as a
 * `PgRetryableTransactionFailureError` for a serialization failure or a
 * deadlock. A failed `ROLLBACK` reaches the caller as a
 * `PgRollbackFailedError`, which names both failures. `UnitOfWork` reports it as
 * a `RollbackError`.
 *
 * If PostgreSQL refuses the connection because it starts or shuts down, or if
 * the connect fails with a connection code such as `ECONNREFUSED`, the scope
 * rejects with a retryable `PgConnectionUnavailableError`, and the callback does
 * not run.
 *
 * If a statement failed because the connection failed, and the callback rejects
 * with that failure, the scope rejects with a retryable `PgConnectionLostError`.
 * It does the same if the connection failed before the `COMMIT` went out:
 * nothing committed. A callback that rejects for another reason, for example
 * with a domain rejection, does not become retryable. A session that PostgreSQL
 * ended because of `transaction_timeout` or
 * `idle_in_transaction_session_timeout` does not become retryable either. The
 * same holds for a connection that closes under a statement without a code,
 * because the statement can be the cause.
 *
 * A `COMMIT` without an answer reaches the caller as a
 * `PgCommitOutcomeUnknownError`: the transaction can be durable. `UnitOfWork`
 * reports its `commitOutcome` on the `CommitError`.
 *
 * A deferred constraint of this database that fails at the `COMMIT` reaches the
 * caller as a `PgCommitConstraintViolationError`: nothing committed.
 *
 * The scope speaks only for the database of its pool. If `postgres_fdw` reports
 * that the `COMMIT` of a foreign server failed, the failure reaches the caller
 * unchanged, because another foreign server possibly committed. A serialization
 * failure of this database at the `COMMIT` can also come after a foreign server
 * committed, and nothing in the error shows it. So do not write to a foreign
 * server in a transaction that runs again.
 *
 * If the callback resolved and the rejection states `commitOutcome:
 * "not-committed"`, the scope first calls `onNotCommitted` of the transactional
 * options. It does not call it after another failure. The scope ignores the
 * `signal` of the options.
 *
 * The scope sends the `BEGIN` when the callback runs its first statement. If
 * that statement has values and the client is the JavaScript client of pg, the
 * `BEGIN` and the statement go to PostgreSQL in one round trip. For a callback
 * that runs no statement, the scope takes a connection and sends no statement.
 *
 * The scope destroys the connection after a `BEGIN` that PostgreSQL did not
 * confirm, after a failed `ROLLBACK`, and after a `COMMIT` that PostgreSQL did
 * not answer, because its state is then unknown. An answered `COMMIT` ends the
 * transaction, also with an error. After an answer with the severity `ERROR`, the
 * connection returns to the pool. The scope destroys it after each other
 * severity, because a `FATAL` or a `PANIC` also ends the session. After a `BEGIN`
 * without confirmation, each statement of the callback rejects with the failure
 * of the `BEGIN`. A callback that caught that failure and resolves makes the
 * scope reject with it.
 *
 * The executor runs statements that start together, for example from
 * `Promise.all`, one after another, in call order. `COMMIT` and `ROLLBACK` wait
 * for the statements that the callback started.
 */
export class PgTransactionScope implements TransactionScope<PgQueryExecutor> {
	private readonly beginStatement: string;

	constructor(
		private readonly pool: PgClientPool,
		options: PgTransactionScopeOptions = {},
	) {
		const { isolationLevel } = options;
		if (isolationLevel === undefined) {
			this.beginStatement = "BEGIN";
		} else if (Object.hasOwn(BEGIN_STATEMENTS, isolationLevel)) {
			this.beginStatement = BEGIN_STATEMENTS[isolationLevel];
		} else {
			throw new RangeError(
				`PgTransactionScope: isolationLevel must be one of ` +
					`${Object.keys(BEGIN_STATEMENTS).join(", ")}, got ${String(isolationLevel)}`,
			);
		}
	}

	private async connect(): Promise<PoolClient> {
		try {
			return await this.pool.connect();
		} catch (failure) {
			throw classifyConnectFailure(failure);
		}
	}

	async transactional<T>(
		fn: (ctx: PgQueryExecutor) => Promise<T>,
		options?: TransactionalOptions,
	): Promise<T> {
		const reportNotCommitted = (result: T) =>
			options?.onNotCommitted?.({ callback: fn, result });
		const client = await this.connect();
		// A checked-out client has no pool listener, and an unhandled "error"
		// event of a lost connection ends the process.
		let connectionLoss: ConnectionLoss | undefined;
		const onConnectionError = (failure: unknown) => {
			connectionLoss ??= { failure };
		};
		client.on("error", onConnectionError);
		const session = openSession(
			client,
			this.beginStatement,
			() => connectionLoss !== undefined,
		);
		// No transaction is open on the connection, and its state is known.
		let connectionClean = false;
		try {
			let result: T;
			try {
				result = await fn(session.executor);
			} catch (workFailure) {
				// A statement after this point would run outside the transaction.
				session.close();
				const begin = await session.settledBegin();
				const rollback =
					begin.status === "confirmed"
						? await rollBack(session)
						: ({ status: "not needed" } as const);
				if (
					(begin.status === "not confirmed" || rollback.status === "failed") &&
					isCausedByLostConnection(workFailure, session, connectionLoss)
				) {
					throw new PgConnectionLostError({ cause: workFailure });
				}
				if (rollback.status === "failed") {
					throw new PgRollbackFailedError({
						cause: rollback.failure,
						workFailure,
					});
				}
				connectionClean = begin.status !== "not confirmed";
				throw classifyTransactionFailure(workFailure);
			}
			session.close();
			const begin = await session.settledBegin();
			// The callback caught the failure of the BEGIN.
			if (begin.status === "not confirmed") {
				if (isCausedByLostConnection(begin.failure, session, connectionLoss)) {
					reportNotCommitted(result);
					throw new PgConnectionLostError({ cause: begin.failure });
				}
				// The first statement possibly ran outside of a transaction, so its
				// write can be durable.
				throw begin.failure;
			}
			if (begin.status === "confirmed") {
				const workIsSuspect = canWorkCauseLoss(session, connectionLoss);
				if (connectionLoss !== undefined && !workIsSuspect) {
					reportNotCommitted(result);
					throw new PgConnectionLostError({ cause: connectionLoss.failure });
				}
				try {
					await commit(session);
				} catch (commitFailure) {
					connectionClean =
						commitFailure instanceof PgCommitRolledBackError ||
						isAnswerOfOpenSession(commitFailure);
					// The last statement ended the session or aborted the transaction,
					// so this COMMIT cannot commit. The client can report the loss
					// later than the answer to that statement.
					const { lastStatementFailure } = session;
					if (
						commitFailure instanceof PgCommitOutcomeUnknownError &&
						isServerShutdown(lastStatementFailure) &&
						!workIsSuspect
					) {
						reportNotCommitted(result);
						throw new PgConnectionLostError({ cause: lastStatementFailure });
					}
					if (
						commitFailure instanceof PgCommitRolledBackError ||
						commitFailure instanceof PgCommitConstraintViolationError ||
						commitFailure instanceof PgRetryableTransactionFailureError
					) {
						reportNotCommitted(result);
					}
					throw commitFailure;
				}
			}
			connectionClean = true;
			return result;
		} finally {
			session.close();
			client.off("error", onConnectionError);
			client.release(!connectionClean || connectionLoss !== undefined);
		}
	}
}

type Rollback =
	| { readonly status: "confirmed" }
	| { readonly status: "failed"; readonly failure: unknown };

async function rollBack(session: TransactionSession): Promise<Rollback> {
	try {
		await session.queryInTurn("ROLLBACK");
		return { status: "confirmed" };
	} catch (failure) {
		return { status: "failed", failure };
	}
}

/** The first failure that the client reported for its connection. */
interface ConnectionLoss {
	readonly failure: unknown;
}

/**
 * Tells if a statement of this transaction that met a lost connection caused
 * `failure`. A failure without an answer counts only if the client reported a
 * failed connection. A wiring error states a defect, so it never counts.
 */
function isCausedByLostConnection(
	failure: unknown,
	session: TransactionSession,
	connectionLoss: ConnectionLoss | undefined,
): boolean {
	if (
		canWorkCauseLoss(session, connectionLoss) ||
		findInCauseChain(failure, isWiringErrorLike) !== undefined
	) {
		return false;
	}
	return (
		findInCauseChain(
			failure,
			(node) =>
				session.statementFailures.has(node) &&
				(isErrorResponse(node)
					? isServerShutdown(node)
					: connectionLoss !== undefined),
		) !== undefined
	);
}

/**
 * Tells if the work itself can be the cause of the loss, and so cause it again
 * in each attempt. PostgreSQL ends a session that meets a time limit. A
 * statement that crashes its backend, and one that the client gives up after
 * `query_timeout`, fail without an answer and without a connection code.
 */
function canWorkCauseLoss(
	session: TransactionSession,
	connectionLoss: ConnectionLoss | undefined,
): boolean {
	return (
		session.hasUnexplainedFailure ||
		[...session.statementFailures, connectionLoss?.failure].some(
			(failure) =>
				isErrorResponse(failure) && TIME_LIMIT_SQLSTATES.has(failure.code),
		)
	);
}

async function commit(session: TransactionSession): Promise<void> {
	let command: string;
	try {
		({ command } = await session.queryInTurn("COMMIT"));
	} catch (commitFailure) {
		const answer = findInCauseChain(commitFailure, isErrorResponse);
		if (answer === undefined) {
			throw new PgCommitOutcomeUnknownError({ cause: commitFailure });
		}
		if (isFailureOfForeignCommit(answer)) throw commitFailure;
		if (isConstraintViolationOfThisDatabase(answer)) {
			throw new PgCommitConstraintViolationError({
				sqlState: answer.code,
				constraint: answer.constraint,
				cause: commitFailure,
			});
		}
		throw classifyTransactionFailure(commitFailure);
	}
	if (command === "ROLLBACK") throw new PgCommitRolledBackError();
}

const TIME_LIMIT_SQLSTATES: ReadonlySet<string> = new Set([
	"25P03", // idle_in_transaction_session_timeout
	"25P04", // transaction_timeout
]);

const SERVER_SHUTDOWN_SQLSTATES: ReadonlySet<string> = new Set([
	"57P01", // admin_shutdown
	"57P02", // crash_shutdown
]);

/**
 * PostgreSQL translates the severity `FATAL` with `lc_messages`, so only the
 * code decides. An error of a remote server, for example through
 * `postgres_fdw`, can have the same code and leaves the session open.
 */
function isServerShutdown(error: unknown): boolean {
	return isErrorResponse(error) && SERVER_SHUTDOWN_SQLSTATES.has(error.code);
}

/**
 * Tells if PostgreSQL answered with `failure` and keeps the session open. A
 * `FATAL` or a `PANIC` is an answer too, but it ends the session. pg gives only
 * the severity that PostgreSQL translates with `lc_messages`, so a translated
 * `ERROR` does not count.
 */
function isAnswerOfOpenSession(failure: unknown): boolean {
	return findInCauseChain(failure, isErrorResponse)?.severity === "ERROR";
}

/**
 * Tells if the `COMMIT` of a foreign server failed. `postgres_fdw` commits the
 * foreign servers one after another, so another one possibly committed. It
 * names its own statement in the context of the error. PostgreSQL translates the
 * text around the statement, and not the statement.
 */
function isFailureOfForeignCommit(answer: object): boolean {
	return (
		"where" in answer &&
		typeof answer.where === "string" &&
		answer.where.includes("COMMIT TRANSACTION")
	);
}

const INTEGRITY_CONSTRAINT_VIOLATION_CLASS = "23";

/**
 * PostgreSQL checks its own constraints before the first foreign server commits.
 * `postgres_fdw` and `dblink` pass on the SQLSTATE of a foreign server without the
 * name of the constraint. At such an answer, another foreign server possibly
 * committed.
 */
function isConstraintViolationOfThisDatabase<
	Answer extends { readonly code: string },
>(answer: Answer): answer is Answer & { readonly constraint: string } {
	return (
		answer.code.startsWith(INTEGRITY_CONSTRAINT_VIOLATION_CLASS) &&
		"constraint" in answer &&
		typeof answer.constraint === "string"
	);
}

/** An error response of PostgreSQL. A failure of the socket has no severity. */
function isErrorResponse(
	error: unknown,
): error is { readonly code: string; readonly severity: string } {
	const fields = error as
		| { readonly code?: unknown; readonly severity?: unknown }
		| null
		| undefined;
	return (
		typeof fields?.code === "string" && typeof fields.severity === "string"
	);
}

/** The statements of one transaction on its connection. */
interface TransactionSession {
	/** Stops when the transaction ends. */
	readonly executor: PgQueryExecutor;
	/** The failures that the executor gave to the callback. */
	readonly statementFailures: ReadonlySet<unknown>;
	/** The failure of the last statement, or `undefined` if it succeeded. */
	readonly lastStatementFailure: unknown;
	/**
	 * A statement went out before the client reported a loss, and it failed
	 * without an answer of PostgreSQL and without a connection code.
	 */
	readonly hasUnexplainedFailure: boolean;
	/**
	 * Waits for the statements that the callback started, then tells what became
	 * of the `BEGIN`. No `BEGIN` goes to PostgreSQL without a statement.
	 */
	settledBegin(): Promise<Begin>;
	/** Runs a statement after the statements before it, also after `close`. */
	queryInTurn(text: string): Promise<QueryResult>;
	close(): void;
}

type Begin =
	| { readonly status: "not sent" }
	| { readonly status: "confirmed" }
	| { readonly status: "not confirmed"; readonly failure: unknown };

/**
 * Opens the statements of one transaction. The executor stops when the
 * transaction ends, because the pool can hand the connection to another
 * transaction, and a late statement would then join it.
 *
 * A client runs one statement at a time, and pg deprecates starting a statement
 * while another one runs. So each statement waits for the statement before it.
 * Only the scope has the client, so no other statement can go first.
 *
 * The `BEGIN` goes to PostgreSQL with the first statement, or before it.
 */
function openSession(
	client: PoolClient,
	beginStatement: string,
	isLossReported: () => boolean,
): TransactionSession {
	let open = true;
	let begin: Begin = { status: "not sent" };
	let lastStatement: Promise<unknown> = Promise.resolve();
	const statementFailures = new Set<unknown>();
	let lastStatementFailure: unknown;
	let hasUnexplainedFailure = false;

	const inTurn = <R>(send: () => Promise<R>): Promise<R> => {
		const statement = lastStatement.then(send);
		// The next statement also waits for a failed statement. It keeps no rows.
		lastStatement = statement.then(
			() => undefined,
			() => undefined,
		);
		return statement;
	};

	const failBegin = (failure: unknown): never => {
		begin = { status: "not confirmed", failure };
		throw failure;
	};

	const sendWithBegin = async (
		text: string,
		values: unknown[] | undefined,
	): Promise<QueryResult> => {
		if (values?.length && canSendStatementWithBegin(client)) {
			const outcome = await sendStatementWithBegin(
				client,
				beginStatement,
				text,
				values,
			);
			if (!outcome.beginConfirmed) return failBegin(outcome.failure);
			begin = { status: "confirmed" };
			if ("failure" in outcome.statement) throw outcome.statement.failure;
			return outcome.statement.result;
		}
		await client.query(beginStatement).catch(failBegin);
		begin = { status: "confirmed" };
		return client.query(text, values);
	};

	const send = async (
		text: string,
		values: unknown[] | undefined,
	): Promise<QueryResult> => {
		// A statement after a BEGIN without confirmation would commit at once.
		if (begin.status === "not confirmed") throw begin.failure;
		if (begin.status === "not sent") return sendWithBegin(text, values);
		return client.query(text, values);
	};

	return {
		executor: {
			query: async (text, values) => {
				if (!open) {
					throw new KitWiringError({
						code: "TRANSACTION_CLOSED",
						message:
							"A PgQueryExecutor ran a statement after its transaction ended. " +
							"Await all work inside the callback of transactional, and do " +
							"not keep the executor.",
						details: { operation: "PgQueryExecutor.query" },
					});
				}
				let sentAfterLoss = false;
				try {
					const { rows } = await inTurn(() => {
						sentAfterLoss = isLossReported();
						return send(text, values && [...values]);
					});
					lastStatementFailure = undefined;
					return { rows };
				} catch (failure) {
					lastStatementFailure = failure;
					statementFailures.add(failure);
					// The default rule of the kit knows the connection codes.
					hasUnexplainedFailure ||=
						!sentAfterLoss &&
						!isErrorResponse(failure) &&
						classifyDeliveryFailure(failure) !== "transient";
					throw failure;
				}
			},
		},
		statementFailures,
		get lastStatementFailure() {
			return lastStatementFailure;
		},
		get hasUnexplainedFailure() {
			return hasUnexplainedFailure;
		},
		settledBegin: async () => {
			await lastStatement;
			return begin;
		},
		queryInTurn: (text) => inTurn(() => client.query(text)),
		close: () => {
			open = false;
		},
	};
}
