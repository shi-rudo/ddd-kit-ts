import { createHash } from "node:crypto";
import type { DurableCommandMessage, PublishedCommand } from "@shirudo/ddd-kit";
import type { PgBoss } from "pg-boss";
import type { PgCommandTransport } from "../../src/pg-command-outbox";
import { JobRefusedError } from "./job-refused-error";
import { onExecutor } from "./pg-boss-db";

// #region pg-boss-command-transport
/** The data of a job that carries one command. */
export interface CommandMessageJob<C extends PublishedCommand> {
	readonly message: DurableCommandMessage<C>;
}

/**
 * A transport of `PgCommandOutbox` that sends each command as one pg-boss job,
 * in the transaction of the commit. The destination of a command is the name
 * of its queue.
 *
 * The id of the job comes from the id of the message, so pg-boss never holds
 * two jobs of one command at the same time.
 */
export function pgBossCommandTransport<C extends PublishedCommand>(
	boss: PgBoss,
): PgCommandTransport<C> {
	return {
		send: async (commits, tx) => {
			const db = onExecutor(tx);
			for (const { messages } of commits) {
				for (const message of messages) {
					const id = jobIdOf(message.messageId);
					const job: CommandMessageJob<C> = { message };

					const jobId = await boss.send(message.destination, job, { id, db });

					// The outbox gives new commits only, so a null answer is not the
					// repeat of a send.
					if (jobId === null) {
						throw new JobRefusedError(
							`pg-boss created no job for command ${message.messageId} on queue "${message.destination}". The commit of the command is new. So the policy of the queue refused the job, or a job with the id ${id} exists without a receipt of its commit.`,
						);
					}
				}
			}
		},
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
// #endregion pg-boss-command-transport
