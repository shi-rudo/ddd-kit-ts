// #region drizzle-scope
import type { TransactionScope } from "@shirudo/ddd-kit";
import { type DrizzleConfig, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

type Schema = Record<string, unknown>;
type DrizzleTx<TSchema extends Schema> = Parameters<
	Parameters<NodePgDatabase<TSchema>["transaction"]>[0]
>[0];

export class DrizzleTransactionScope<
	TSchema extends Schema = Record<string, never>,
> implements TransactionScope<DrizzleTx<TSchema>>
{
	/** `config` is the configuration of your Drizzle database, for example `casing`. */
	constructor(
		private readonly pool: Pool,
		private readonly config: DrizzleConfig<TSchema> = {},
	) {}

	async transactional<T>(
		fn: (tx: DrizzleTx<TSchema>) => Promise<T>,
	): Promise<T> {
		const client = await this.pool.connect();
		let connectionLost = false;
		// An "error" event of a client without a listener ends the process.
		const onConnectionError = () => {
			connectionLost = true;
		};
		client.on("error", onConnectionError);
		let work: { readonly failure: unknown } | undefined;
		let transactionEnded = false;
		try {
			const result = await drizzle({ ...this.config, client }).transaction(
				async (tx) => {
					try {
						const value = await fn(tx);
						// If fn caught a failed statement, PostgreSQL answers the commit
						// with a rollback, and Drizzle resolves. This statement fails.
						await tx.execute(sql`select 1`);
						return value;
					} catch (failure) {
						work = { failure };
						throw failure;
					}
				},
			);
			transactionEnded = true;
			return result;
		} catch (failure) {
			// Drizzle rejects with the failure of the work only after its rollback
			// succeeded.
			transactionEnded = work !== undefined && work.failure === failure;
			throw failure;
		} finally {
			client.off("error", onConnectionError);
			// `true` destroys the connection. Its transaction can still be open.
			client.release(!transactionEnded || connectionLost);
		}
	}
}
// #endregion drizzle-scope
