import {
	KitWiringError,
	type TransactionalOptions,
	type TransactionScope,
} from "@shirudo/ddd-kit";
import type { DrizzleConfig } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import {
	type PgClientPool,
	PgTransactionScope,
} from "../../src/pg-transaction-scope";

// #region drizzle-on-pg-scope
type Schema = Record<string, unknown>;

export interface DrizzlePgTransaction<
	TSchema extends Schema = Record<string, never>,
> {
	/**
	 * Drizzle on the connection of the transaction. `transaction` is not
	 * available, because its `commit` would end the open transaction.
	 */
	readonly db: Omit<NodePgDatabase<TSchema>, "transaction">;
	/** For the adapters of this package, on the same transaction. */
	readonly executor: PgQueryExecutor;
}

/** `PgTransactionScope` owns the transaction, and Drizzle runs statements in it. */
export class DrizzleOnPgTransactionScope<
	TSchema extends Schema = Record<string, never>,
> implements TransactionScope<DrizzlePgTransaction<TSchema>>
{
	/** `config` is the configuration of your Drizzle database, for example `casing`. */
	constructor(
		private readonly pool: PgClientPool,
		private readonly config: DrizzleConfig<TSchema> = {},
	) {}

	transactional<T>(
		fn: (tx: DrizzlePgTransaction<TSchema>) => Promise<T>,
		options?: TransactionalOptions,
	): Promise<T> {
		let client: PoolClient;
		const scope = new PgTransactionScope({
			connect: async () => {
				client = await this.pool.connect();
				return client;
			},
		});
		return scope.transactional(
			async (executor) => {
				// The scope sends the BEGIN with the first statement of its executor,
				// and the statements of Drizzle do not go through the executor.
				await executor.query("SELECT 1");
				const statements = new TransactionStatements();
				let executorFailed = false;
				// Drizzle uses only `query` of a client.
				const drizzleClient = {
					query: (...statement: Parameters<PoolClient["query"]>) =>
						statements.run(async () => {
							const result = await client.query(...statement);
							if (executorFailed) {
								// The scope reads a COMMIT without an answer as a rollback if
								// the last statement of its executor met a shutdown. It cannot
								// see that Drizzle recovered, so a statement tells it.
								await executor.query("SELECT 1");
								executorFailed = false;
							}
							return result;
						}),
				} as unknown as PoolClient;
				let result: T;
				try {
					result = await fn({
						db: drizzle({ ...this.config, client: drizzleClient }),
						executor: {
							query: <Row>(text: string, values?: readonly unknown[]) =>
								statements.run(async () => {
									executorFailed = true;
									const result = await executor.query<Row>(text, values);
									executorFailed = false;
									return result;
								}),
						},
					});
				} finally {
					await statements.end();
				}
				statements.assertSessionIntact();
				return result;
			},
			{
				signal: options?.signal,
				onAttemptStart: options?.onAttemptStart,
				// PgTransactionScope got another callback, so name the received one.
				onNotCommitted: ({ result }) =>
					options?.onNotCommitted?.({ callback: fn, result }),
			},
		);
	}
}

/** Runs the statements of Drizzle and of the executor one after another. */
class TransactionStatements {
	private ended = false;
	private last: Promise<unknown> = Promise.resolve();
	private sessionFailure: { readonly failure: unknown } | undefined;

	async run<R>(send: () => Promise<R>): Promise<R> {
		// The pool can give the connection to another transaction.
		if (this.ended) {
			throw new KitWiringError({
				code: "TRANSACTION_CLOSED",
				message:
					"A statement started after its transaction ended. Await all work " +
					"inside the callback of transactional.",
				details: { operation: "DrizzleOnPgTransactionScope.transactional" },
			});
		}
		const statement = this.last.then(() => {
			this.assertSessionIntact();
			return send();
		});
		this.last = statement.catch((failure: unknown) => {
			if (canEndSession(failure)) this.sessionFailure ??= { failure };
		});
		return statement;
	}

	/** Refuses new statements and waits for the statements that started. */
	async end(): Promise<void> {
		this.ended = true;
		await this.last;
	}

	/**
	 * Throws the failure of a statement that can be the cause of a lost
	 * connection. Without it, the caller sees only the loss, which is retryable.
	 */
	assertSessionIntact(): void {
		if (this.sessionFailure) throw this.sessionFailure.failure;
	}
}

/**
 * Tells if a statement failed without an answer of PostgreSQL, or met a time
 * limit that ends the session. The fields decide, because the error class
 * differs between the native client and each copy of pg.
 */
function canEndSession(failure: unknown): boolean {
	const { code, severity } = failure as { code?: unknown; severity?: unknown };
	const isAnswer = typeof code === "string" && typeof severity === "string";
	return (
		!isAnswer ||
		code === "25P03" || // idle_in_transaction_session_timeout
		code === "25P04" // transaction_timeout
	);
}
// #endregion drizzle-on-pg-scope
