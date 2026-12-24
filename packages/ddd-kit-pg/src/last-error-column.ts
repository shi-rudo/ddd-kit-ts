import { lastErrorText } from "@shirudo/ddd-kit";
import { replaceNulBytes } from "./nul-byte";

/**
 * Returns the value for a `last_error` column, or `null` when the report has no
 * error. The statement then keeps the text of an earlier report.
 */
export function lastErrorColumn(error: unknown): string | null {
	const text = lastErrorText(error);
	return text === undefined ? null : replaceNulBytes(text);
}
