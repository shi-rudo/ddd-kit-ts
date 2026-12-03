import { createHash } from "node:crypto";
import type {
	CommandOutboxWriter,
	DurableCommandMessage,
	PublishedCommand,
} from "@shirudo/ddd-kit";
import type { PgBoss } from "pg-boss";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import { JobRefusedError } from "./job-refused-error";
import { onExecutor } from "./pg-boss-db";

/** The data of a job that carries one command. */
export interface CommandMessageJob<C extends PublishedCommand> {
	readonly message: DurableCommandMessage<C>;
}

/**
 * A command outbox that sends each command as one pg-boss job, in the
 * transaction of the commit. The destination of a command is the name of its
 * queue.
 *
 * The id of the job comes from the id of the message, so a commit that hands
 * a command over again creates no second job. pg-boss deletes a job some time
 * after its end, and a command that arrives after that creates a new job.
 *
 * TODO: this writer does not hold the full contract of `CommandOutboxWriter`.
 * It keeps no receipt for a commit without commands, it does not compare a
 * command with the job that has its id, and it does not reject a commit of an
 * ended source (ddd-kit-ts-dss0.13).
 */
export function pgBossCommandOutbox<C extends PublishedCommand>(
	boss: PgBoss,
): CommandOutboxWriter<C, PgQueryExecutor> {
	return {
		add: async (commits, tx) => {
			const db = onExecutor(tx);
			for (const { messages } of commits) {
				for (const message of messages) {
					const id = jobIdOf(message.messageId);
					const job: CommandMessageJob<C> = { message };

					const jobId = await boss.send(message.destination, job, { id, db });

					// pg-boss answers null for a job id that exists, and also when
					// the policy of the queue refuses the job.
					if (jobId !== null) continue;
					const sentBefore = await boss.getJobById(message.destination, id, {
						db,
					});
					if (sentBefore === null) {
						throw new JobRefusedError(
							`pg-boss queue "${message.destination}" refused the job for command ${message.messageId}, and no job with the id ${id} exists. Check the policy of the queue.`,
						);
					}
				}
			}
		},
		endEventSources: async () => {},
	};
}

/**
 * A UUID that is the same for the same message id. The id of a pg-boss job
 * must be a UUID, and the id of a command message is not one.
 */
function jobIdOf(messageId: string): string {
	const bytes = createHash("sha256").update(messageId).digest().subarray(0, 16);
	// Version 8 and the variant of RFC 9562: a UUID with content of its own.
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20),
	].join("-");
}
