import { KitWiringError, type TransactionScope } from "@shirudo/ddd-kit";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { DatabaseError, type PoolClient } from "pg";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import {
	type PgClientPool,
	PgTransactionScope,
} from "../../src/pg-transaction-scope";

// #region drizzle-on-pg-scope
export interface DrizzlePgTransaction {
	/**
	 * Drizzle on the connection of the transaction. `transaction` is not
	 * available, because its `commit` would end the open transaction.
	 */
	readonly db: Omit<NodePgDatabase, "transaction">;
	/** For the adapters of this package, on the same transaction. */
	readonly executor: PgQueryExecutor;
}

/** `PgTransactionScope` owns the transaction, and Drizzle runs statements in it. */
export class DrizzleOnPgTransactionScope
	implements TransactionScope<DrizzlePgTransaction>
{
	constructor(private readonly pool: PgClientPool) {}

	transactional<T>(fn: (tx: DrizzlePgTransaction) => Promise<T>): Promise<T> {
		let client: PoolClient;
		const scope = new PgTransactionScope({
			connect: async () => {
				client = await this.pool.connect();
				return client;
			},
		});
		return scope.transactional(async (executor) => {
			// The scope sends the BEGIN with the first statement of its executor,
			// and the statements of Drizzle do not go through the executor.
			await executor.query("SELECT 1");
			const statements = new TransactionStatements();
			// Drizzle uses only `query` of a client.
			const drizzleClient = {
				query: (...statement: Parameters<PoolClient["query"]>) =>
					statements.run(async () => client.query(...statement)),
			} as unknown as PoolClient;
			let result: T;
			try {
				result = await fn({
					db: drizzle({ client: drizzleClient }),
					executor: {
						query: (...statement) =>
							statements.run(() => executor.query(...statement)),
					},
				});
			} finally {
				await statements.end();
			}
			statements.assertAnswered();
			return result;
		});
	}
}

/** Runs the statements of Drizzle and of the executor one after another. */
class TransactionStatements {
	private ended = false;
	private last: Promise<unknown> = Promise.resolve();
	private unanswered: { readonly failure: unknown } | undefined;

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
			this.assertAnswered();
			return send();
		});
		this.last = statement.catch((failure: unknown) => {
			if (!(failure instanceof DatabaseError)) this.unanswered ??= { failure };
		});
		return statement;
	}

	/** Refuses new statements and waits for the statements that started. */
	async end(): Promise<void> {
		this.ended = true;
		await this.last;
	}

	/**
	 * Throws the failure of a statement that PostgreSQL did not answer. That
	 * statement can be the cause of a lost connection, so a caller must not see
	 * only the loss, which is retryable.
	 */
	assertAnswered(): void {
		if (this.unanswered) throw this.unanswered.failure;
	}
}
// #endregion drizzle-on-pg-scope
