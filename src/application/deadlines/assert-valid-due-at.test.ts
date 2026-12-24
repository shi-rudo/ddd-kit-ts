import { describe, expect, it } from "vite-plus/test";
import { assertValidDueAt } from "./assert-valid-due-at";

describe("assertValidDueAt", () => {
	it.each([
		["an invalid Date", new Date(Number.NaN), "an invalid Date"],
		["undefined", undefined, "undefined"],
		["null", null, "null"],
		["an ISO string", "2026-03-01T10:00:00.000Z", "string"],
		["epoch milliseconds", 0, "number"],
	])("rejects %s", (_name, dueAt, described) => {
		expect(() => assertValidDueAt(dueAt, "Store.schedule (p/k)")).toThrow(
			new TypeError(
				`Store.schedule (p/k): dueAt must be a valid Date, got ${described}`,
			),
		);
	});

	it.each([new Date(0), new Date(-8.64e15), new Date(8.64e15)])(
		"accepts %s",
		(dueAt) => {
			expect(() => assertValidDueAt(dueAt, "Store.schedule")).not.toThrow();
		},
	);
});
