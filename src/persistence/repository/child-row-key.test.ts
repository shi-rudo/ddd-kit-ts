import { describe, expect, it } from "vite-plus/test";
import { type ChildRowKey, encodeChildRowKey } from "./child-row-key";

describe("encodeChildRowKey", () => {
	const differentKeys: ReadonlyArray<{
		name: string;
		a: ChildRowKey;
		b: ChildRowKey;
	}> = [
		{ name: "a number and its text", a: 1, b: "1" },
		{ name: "a number and its bigint", a: 1, b: 1n },
		{ name: "a bigint and its text", a: 1n, b: "1" },
		{ name: "a scalar and the tuple of it", a: "a", b: ["a"] },
		{
			name: "two tuples that join to one text",
			a: ["ab", "c"],
			b: ["a", "bc"],
		},
		{ name: "two parts and their joined digits", a: [1, 2], b: [12] },
		{ name: "two parts in the other order", a: ["a", "b"], b: ["b", "a"] },
		{ name: "a tuple and a longer tuple", a: ["a"], b: ["a", ""] },
		{ name: "a number part and a text part", a: ["a", 1], b: ["a", "1"] },
		{
			name: "a text that holds an encoded part border",
			a: ["as1:b"],
			b: ["a", "b"],
		},
		{
			name: "a text that holds an encoded number part",
			a: ["an1:1"],
			b: ["a", 1],
		},
		{ name: "a text that holds an encoded tuple", a: "(s1:a", b: ["a"] },
		{ name: "a text that holds an encoded scalar", a: "s1:a", b: "a" },
		{ name: "the empty text and a tuple of it", a: "", b: [""] },
	];

	it.each(differentKeys)("gives $name two different encodings", ({ a, b }) => {
		expect(encodeChildRowKey(a, "rows")).not.toBe(encodeChildRowKey(b, "rows"));
	});

	it("gives 0 and -0 the same encoding", () => {
		expect(encodeChildRowKey(-0, "rows")).toBe(encodeChildRowKey(0, "rows"));
	});

	it("gives two tuples with equal parts the same encoding", () => {
		expect(encodeChildRowKey(["m-1", 2, 3n], "rows")).toBe(
			encodeChildRowKey(["m-1", 2, 3n], "rows"),
		);
	});

	it("gives positive and negative infinity two different encodings", () => {
		expect(encodeChildRowKey(Number.POSITIVE_INFINITY, "rows")).not.toBe(
			encodeChildRowKey(Number.NEGATIVE_INFINITY, "rows"),
		);
	});
});
