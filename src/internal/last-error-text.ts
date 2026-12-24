const TEXT_OF_AN_UNREADABLE_ERROR = "unknown error";

/**
 * Returns the text that an outbox or a deadline store keeps as the last error
 * of a failed delivery: `name: message`. An error with an empty message gives
 * its name, and another thrown value gives `String(value)`. If that text is
 * empty, or if the value cannot be read, the text is `unknown error`.
 *
 * Returns `undefined` when `error` is `undefined`: the report has no error, and
 * the store keeps the text of an earlier report.
 *
 * It never throws. A store that throws here counts no attempt, so the failed
 * delivery would repeat without end.
 */
export function lastErrorText(error: unknown): string | undefined {
	if (error === undefined) return undefined;
	try {
		return textOf(error) || TEXT_OF_AN_UNREADABLE_ERROR;
	} catch {
		return TEXT_OF_AN_UNREADABLE_ERROR;
	}
}

function textOf(error: unknown): string {
	if (typeof error !== "object" || error === null) return String(error);
	// An error of another realm, for example of a test runner or a worker, is
	// not an instance of the local Error.
	const { name, message } = error as { name?: unknown; message?: unknown };
	if (typeof message !== "string") return String(error);
	return [name, message]
		.filter((part) => typeof part === "string" && part !== "")
		.join(": ");
}
