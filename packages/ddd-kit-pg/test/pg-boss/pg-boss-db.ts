import type { ExecutionContext } from "@shirudo/ddd-kit";
import type { PgQueryExecutor } from "../../src/pg-query-executor";

// #region on-executor
/**
 * The `db` option of a pg-boss call. pg-boss then runs the statements of the
 * call on the executor.
 *
 * With the executor of a transaction, the job commits or rolls back with that
 * transaction. With `fromPgPool` and a context, the database cancels the
 * statement at the deadline of the context.
 */
export function onExecutor(
	executor: PgQueryExecutor,
	context?: ExecutionContext,
) {
	return {
		executeSql: async (text: string, values?: unknown[]) => {
			const { rows } = await executor.query(text, values, context);
			return { rows: [...rows] };
		},
	};
}
// #endregion on-executor
