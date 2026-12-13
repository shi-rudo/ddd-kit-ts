import {
	assessDeliveryFailure,
	classifyDeliveryFailure,
	type DeliveryFailureClassifier,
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
 * A job that holds no valid integration message answers `deadletter`, because
 * a retry does not change the job. A failure of `react` that `classifyFailure`
 * calls permanent answers `deadletter` too, and pg-boss makes no further
 * attempt. Each other failure answers `failed`, and pg-boss delivers the job
 * again by the retry options of the queue. The failure is the output of the
 * job.
 *
 * The default of `classifyFailure` never answers permanent. So pass a
 * classifier that names the failures of `react` that no retry can repair.
 * The handler reads only the kind of a classification, because the retry
 * options of the queue own the delay.
 * If `classifyFailure` throws or returns an invalid kind, the job answers
 * `failed`. An invalid redelivery delay does not change the answer. In each
 * of these cases, the output holds the failure and the error of the
 * classifier.
 *
 * pg-boss can deliver a job more than one time. So `react` must commit its
 * writes one time for each message, for example with `withIdempotentCommit`
 * and the id of the message in the key.
 */
export function integrationMessageJobHandler(
	react: (message: IntegrationMessage, signal: AbortSignal) => Promise<void>,
	classifyFailure: DeliveryFailureClassifier = classifyDeliveryFailure,
) {
	const resultOf = async (
		job: Job<IntegrationMessageJob>,
	): Promise<JobResult> => {
		let message: IntegrationMessage;
		try {
			message = decodeIntegrationMessage(job.data.body);
		} catch (error) {
			return { id: job.id, status: "deadletter", output: error };
		}
		try {
			await react(message, job.signal);
			return { id: job.id, status: "completed" };
		} catch (error) {
			return failedJob(job, error);
		}
	};

	const failedJob = (
		job: Job<IntegrationMessageJob>,
		failure: unknown,
	): JobResult => {
		// A handler that rejects fails each job of the batch, and
		// `assessDeliveryFailure` never throws.
		const { kind, classifierError } = assessDeliveryFailure(
			failure,
			classifyFailure,
		);
		return {
			id: job.id,
			status: kind === "permanent" ? "deadletter" : "failed",
			output:
				classifierError === undefined ? failure : { failure, classifierError },
		};
	};

	return async (
		jobs: ReadonlyArray<Job<IntegrationMessageJob>>,
	): Promise<JobResult[]> => {
		const results: JobResult[] = [];
		for (const job of jobs) {
			results.push(await resultOf(job));
		}
		return results;
	};
}
// #endregion integration-message-job-handler
