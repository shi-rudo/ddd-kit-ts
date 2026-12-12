import {
	classifyDeliveryFailure,
	decodeIntegrationMessage,
	type IntegrationMessage,
} from "@shirudo/ddd-kit";
import type { Job, JobResult } from "pg-boss";
import type { IntegrationMessageJob } from "./pg-boss-sink";

// #region integration-message-job-handler
/**
 * A pg-boss handler that gives the integration message of each job to `react`.
 * Start the worker with the option `perJobResults: true`.
 *
 * A failure that `classifyDeliveryFailure` calls permanent answers
 * `deadletter`, and pg-boss makes no further attempt. A job that holds no valid
 * integration message fails in this way. Each other failure answers `failed`,
 * and pg-boss delivers the job again by the retry options of the queue. The
 * failure is the output of the job.
 *
 * pg-boss can deliver a job more than one time. So `react` must commit its
 * writes one time for each message, for example with `withIdempotentCommit`
 * and the id of the message in the key.
 */
export function integrationMessageJobHandler(
	react: (message: IntegrationMessage, signal: AbortSignal) => Promise<void>,
) {
	return async (
		jobs: ReadonlyArray<Job<IntegrationMessageJob>>,
	): Promise<JobResult[]> => {
		const results: JobResult[] = [];
		for (const job of jobs) {
			try {
				await react(decodeIntegrationMessage(job.data.body), job.signal);
				results.push({ id: job.id, status: "completed" });
			} catch (error) {
				results.push({
					id: job.id,
					status:
						classifyDeliveryFailure(error) === "permanent"
							? "deadletter"
							: "failed",
					output: error,
				});
			}
		}
		return results;
	};
}
// #endregion integration-message-job-handler
