// #region job-refused-error
/** pg-boss created no job for a send that must create one. */
export class JobRefusedError extends Error {
	readonly code = "JOB_REFUSED";

	constructor(message: string) {
		super(message);
		this.name = "JobRefusedError";
	}
}
// #endregion job-refused-error
