// #region drizzle-scope
import type { TransactionScope } from "@shirudo/ddd-kit";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

type DrizzleTx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

/** A scope over the transaction of Drizzle. Create one for each pool. */
export class DrizzleTransactionScope implements TransactionScope<DrizzleTx> {
	private readonly db: NodePgDatabase;

	constructor(pool: Pool) {
		this.db = drizzle({ client: pool });
		// An "error" event of a client without a listener ends the process.
		// The statement that meets the lost connection reports the failure.
		pool.on("connect", (client) => client.on("error", () => {}));
	}

	transactional<T>(fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
		return this.db.transaction(async (tx) => {
			const result = await fn(tx);
			// If fn caught a failed statement, PostgreSQL answers the commit with
			// a rollback, and Drizzle resolves. This statement fails instead.
			await tx.execute(sql`select 1`);
			return result;
		});
	}
}
// #endregion drizzle-scope
