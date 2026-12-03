import {
	type AnyDomainEvent,
	encodeIntegrationMessage,
	type IntegrationMessage,
	type OutboxRecord,
	type OutboxSink,
} from "@shirudo/ddd-kit";
import type { PgBoss } from "pg-boss";
import type { PgQueryExecutor } from "../../src/pg-query-executor";

/** The data of a job that carries one integration message. */
export interface IntegrationMessageJob {
	/** The message as `encodeIntegrationMessage` wrote it. */
	readonly body: string;
}

export interface PgBossSinkOptions<Evt extends AnyDomainEvent> {
	readonly boss: PgBoss;
	/**
	 * A queue with the policy `key_strict_fifo`, so that a worker gets the
	 * messages of one aggregate in their order.
	 */
	readonly queue: string;
	/**
	 * Runs the statements of a send. Give `fromPgPool(pool)`, so that the
	 * database cancels a send at the deadline of the publication.
	 */
	readonly executor: PgQueryExecutor;
	readonly toMessage: (record: OutboxRecord<Evt>) => IntegrationMessage;
}

/** pg-boss created no job for the message, and no job with its id exists. */
export class JobRefusedError extends Error {
	readonly code = "JOB_REFUSED";

	constructor(queue: string, messageId: string) {
		super(
			`pg-boss queue "${queue}" refused the job for message ${messageId}, and no job with this id exists. Check the policy of the queue.`,
		);
		this.name = "JobRefusedError";
	}
}

/**
 * An outbox sink that sends each event to a pg-boss queue as one job.
 *
 * The id of the message is the id of the job, so a second publication of an
 * event creates no second job. The id must be a UUID. The aggregate is the
 * `singletonKey` of the job.
 */
export function pgBossSink<Evt extends AnyDomainEvent>({
	boss,
	queue,
	executor,
	toMessage,
}: PgBossSinkOptions<Evt>): OutboxSink<Evt> {
	return {
		publish: async (record, context) => {
			const message = toMessage(record);
			const db = {
				executeSql: async (text: string, values?: unknown[]) => {
					const { rows } = await executor.query(text, values, context);
					return { rows: [...rows] };
				},
			};
			const job: IntegrationMessageJob = {
				body: encodeIntegrationMessage(message),
			};

			const jobId = await boss.send(queue, job, {
				id: message.messageId,
				singletonKey: JSON.stringify([
					message.source.aggregateType,
					message.source.aggregateId,
				]),
				db,
			});

			// pg-boss answers null for a job id that exists, and also when the
			// policy of the queue refuses the job.
			if (jobId !== null) return;
			const sentBefore = await boss.getJobById(queue, message.messageId, {
				db,
			});
			if (sentBefore === null) {
				throw new JobRefusedError(queue, message.messageId);
			}
		},
	};
}
