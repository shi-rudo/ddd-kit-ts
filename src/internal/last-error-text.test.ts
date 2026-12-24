import { describe, expect, it } from "vite-plus/test";
import { IdempotencyInFlightError } from "../errors/kit-errors";
import { lastErrorText } from "./last-error-text";

const errorNamed = (name: string, message: string): Error =>
	Object.assign(new Error(message), { name });

describe("lastErrorText", () => {
	it.each<[string, unknown, string]>([
		["an Error", new Error("boom"), "Error: boom"],
		[
			"an Error of a subclass",
			new RangeError("too big"),
			"RangeError: too big",
		],
		["an Error with an empty message", new TypeError(), "TypeError"],
		["an Error with an empty name", errorNamed("", "boom"), "boom"],
		["an Error without name and message", errorNamed("", ""), "unknown error"],
		[
			"an error of another realm",
			{ name: "Error", message: "boom" },
			"Error: boom",
		],
		["an object with a message only", { message: "boom" }, "boom"],
		["a string", "broker down", "broker down"],
		["an empty string", "", "unknown error"],
		["a number", 503, "503"],
		["null", null, "null"],
		["a symbol", Symbol("boom"), "Symbol(boom)"],
		["an object with toString", { toString: () => "custom" }, "custom"],
		["an object without toString", Object.create(null), "unknown error"],
		[
			"an object whose toString throws",
			{
				toString: () => {
					throw new Error("no text");
				},
			},
			"unknown error",
		],
		[
			"an object whose message throws",
			{
				get message() {
					throw new Error("no message");
				},
			},
			"unknown error",
		],
	])("renders %s", (_name, error, text) => {
		expect(lastErrorText(error)).toBe(text);
	});

	it("starts with the code of a kit error", () => {
		const error = new IdempotencyInFlightError({ key: "k" });

		expect(lastErrorText(error)).toBe(`${error.code}: ${error.message}`);
	});

	it("returns undefined for a report without an error", () => {
		expect(lastErrorText(undefined)).toBeUndefined();
	});
});
