// #region job-refused-error
/** pg-boss created no job, because the policy of the queue refused it. */
export class JobRefusedError extends Error {
	readonly code = "JOB_REFUSED";

	constructor(message: string) {
		super(message);
		this.name = "JobRefusedError";
	}
}
// #endregion job-refused-error
