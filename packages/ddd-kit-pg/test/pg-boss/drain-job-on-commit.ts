import type { AnyDomainEvent, OutboxWriter } from "@shirudo/ddd-kit";
import type { PgBoss } from "pg-boss";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import { JobRefusedError } from "./job-refused-error";
import { onExecutor } from "./pg-boss-db";

// #region drain-job-on-commit
export interface DrainJobOptions {
	readonly boss: PgBoss;
	/**
	 * A queue whose policy accepts each job. A queue that refuses a job while
	 * another job waits can leave the events of a commit without a drain,
	 * because the job that waits can run before the commit.
	 */
	readonly queue: string;
}

/**
 * An outbox writer that also sends one job in the transaction of the write.
 *
 * The job commits with the events. A worker that runs `drainOnJob` then
 * delivers them after the commit, so the delivery does not wait for a
 * schedule. The events stay in the outbox, which keeps their order for each
 * aggregate.
 */
export function withDrainJobOnCommit<Evt extends AnyDomainEvent>(
	outbox: OutboxWriter<Evt, PgQueryExecutor>,
	{ boss, queue }: DrainJobOptions,
): OutboxWriter<Evt, PgQueryExecutor> {
	return {
		add: async (candidates, tx) => {
			await outbox.add(candidates, tx);
			if (candidates.length === 0) return;
			const jobId = await boss.send(queue, null, { db: onExecutor(tx) });
			if (jobId === null) {
				throw new JobRefusedError(
					`pg-boss queue "${queue}" refused the drain job of a commit. Use a queue whose policy accepts each job.`,
				);
			}
		},
		endEventSources: (sources, tx) => outbox.endEventSources(sources, tx),
	};
}
// #endregion drain-job-on-commit
