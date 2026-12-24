import { describe, expect, it } from "vite-plus/test";
import { assertValidDate } from "./assert-valid-date";

describe("assertValidDate", () => {
	it.each([
		["an invalid Date", new Date(Number.NaN), "an invalid Date"],
		["undefined", undefined, "undefined"],
		["null", null, "null"],
		["an ISO string", "2026-03-01T10:00:00.000Z", "string"],
		["epoch milliseconds", 0, "number"],
	])("rejects %s", (_name, dueAt, described) => {
		expect(() => assertValidDate(dueAt, "Store.schedule (p/k): dueAt")).toThrow(
			new TypeError(
				`Store.schedule (p/k): dueAt must be a valid Date, got ${described}`,
			),
		);
	});

	it.each([new Date(0), new Date(-8.64e15), new Date(8.64e15)])(
		"accepts %s",
		(dueAt) => {
			expect(() =>
				assertValidDate(dueAt, "Store.schedule: dueAt"),
			).not.toThrow();
		},
	);
});
