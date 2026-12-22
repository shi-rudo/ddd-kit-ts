import type { TransactionScope } from "@shirudo/ddd-kit";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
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
			return fn({ db: drizzle({ client }), executor });
		});
	}
}
// #endregion drizzle-on-pg-scope
