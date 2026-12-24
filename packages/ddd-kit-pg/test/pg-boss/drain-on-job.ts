import type { DrainOutcome } from "@shirudo/ddd-kit";
import type { Job } from "pg-boss";

// #region drain-on-job
/** The part of `OutboxDispatcher` and `DeadlineProcessor` that a job starts. */
export interface PollLoopPass {
	drainOnce(signal?: AbortSignal): Promise<DrainOutcome>;
}

/**
 * A pg-boss handler that runs one pass of a poll loop of the kit.
 *
 * The pass gets the signal of the job, so it ends when pg-boss expires the job
 * or shuts down. A pass that stopped rejects the job. pg-boss then runs the job
 * again by the retry options of the queue. The work that failed waits for its
 * redelivery delay. A retry that runs before the end of that delay finds no
 * work and completes, and a later job delivers the work. A job during a pause
 * of the loop completes too, because no delivery failed in it.
 */
export function drainOnJob(loop: PollLoopPass) {
	return async (jobs: ReadonlyArray<Pick<Job, "signal">>): Promise<void> => {
		const signal = AbortSignal.any(jobs.map((job) => job.signal));
		const outcome = await loop.drainOnce(signal);
		if (outcome === "stopped") {
			throw new Error(
				"The pass stopped before the backlog was empty. The work that remains stays pending for the next job.",
			);
		}
	};
}
// #endregion drain-on-job
