import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { childRowChanges } from "./child-row-changes";
import {
	type ChildRowKey,
	type ChildRowKeyPart,
	encodeChildRowKey,
} from "./child-row-key";

interface Row {
	readonly id: number;
	readonly content: number;
}

const rowKey = (row: Row): ChildRowKey => row.id;

// A small id range makes two row sets share keys often, so each run holds
// inserted, updated, and removed rows together.
const rowsArb: fc.Arbitrary<Row[]> = fc.uniqueArray(
	fc.record({
		id: fc.integer({ min: 0, max: 30 }),
		content: fc.integer({ min: 0, max: 3 }),
	}),
	{ selector: (row) => row.id, maxLength: 20 },
);

const diff = (baseline: readonly Row[], current: readonly Row[]) =>
	childRowChanges({ table: "rows", baseline, current, key: rowKey });

const ids = (rows: readonly Row[]): number[] => rows.map((row) => row.id);

const byId = (a: Row, b: Row): number => a.id - b.id;

describe("childRowChanges properties", () => {
	it("gives the current rows when the changes are applied to the baseline rows", () => {
		fc.assert(
			fc.property(rowsArb, rowsArb, (baseline, current) => {
				const changes = diff(baseline, current);

				const removed = new Set(ids(changes.removed));
				const updated = new Map(changes.updated.map((row) => [row.id, row]));
				const applied = [
					...baseline
						.filter((row) => !removed.has(row.id))
						.map((row) => updated.get(row.id) ?? row),
					...changes.inserted,
				];
				expect(applied.sort(byId)).toEqual([...current].sort(byId));
			}),
		);
	});

	it("gives inserted, updated, and removed rows that share no key", () => {
		fc.assert(
			fc.property(rowsArb, rowsArb, (baseline, current) => {
				const changes = diff(baseline, current);

				const keys = [
					...ids(changes.inserted),
					...ids(changes.updated),
					...ids(changes.removed),
				];
				expect(new Set(keys).size).toBe(keys.length);
			}),
		);
	});

	it("gives empty lists for a row set against itself", () => {
		fc.assert(
			fc.property(rowsArb, (rows) => {
				const changes = diff(rows, structuredClone(rows));

				expect(changes).toEqual({
					inserted: [],
					updated: [],
					updatedBaseline: [],
					removed: [],
				});
			}),
		);
	});

	it("removes only keys of the baseline rows that the current rows do not hold", () => {
		fc.assert(
			fc.property(rowsArb, rowsArb, (baseline, current) => {
				const changes = diff(baseline, current);

				const expected = ids(baseline).filter(
					(id) => !ids(current).includes(id),
				);
				expect(ids(changes.removed)).toEqual(expected);
			}),
		);
	});

	it("inserts only keys of the current rows that the baseline rows do not hold", () => {
		fc.assert(
			fc.property(rowsArb, rowsArb, (baseline, current) => {
				const changes = diff(baseline, current);

				const expected = ids(current).filter(
					(id) => !ids(baseline).includes(id),
				);
				expect(ids(changes.inserted)).toEqual(expected);
			}),
		);
	});

	it("updates only keys that both sides hold with other content", () => {
		fc.assert(
			fc.property(rowsArb, rowsArb, (baseline, current) => {
				const changes = diff(baseline, current);

				const expected = current.filter((row) =>
					baseline.some(
						(baselineRow) =>
							baselineRow.id === row.id && baselineRow.content !== row.content,
					),
				);
				expect(changes.updated).toEqual(expected);
			}),
		);
	});

	it("gives the baseline row of each updated row at the same place", () => {
		fc.assert(
			fc.property(rowsArb, rowsArb, (baseline, current) => {
				const changes = diff(baseline, current);

				const expected = changes.updated.map((row) =>
					baseline.find((baselineRow) => baselineRow.id === row.id),
				);
				expect(changes.updatedBaseline).toEqual(expected);
			}),
		);
	});
});

// The texts hold the characters that an encoding can use as a tag, a
// length, or a separator, so a part can imitate the encoding of another key.
const keyTextArb = fc.oneof(
	fc.string(),
	fc.constantFrom("", "1", "1n", "s1:1", "n1:1", "b1:1", "(", ")", ",", ":"),
	fc.stringMatching(/^[snb0-9:(),]{0,6}$/),
);

const keyPartArb: fc.Arbitrary<ChildRowKeyPart> = fc.oneof(
	keyTextArb,
	fc.integer({ min: -3, max: 3 }),
	fc.double({ noNaN: true }),
	fc.bigInt({ min: -3n, max: 3n }),
	fc.bigInt(),
);

const keyArb: fc.Arbitrary<ChildRowKey> = fc.oneof(
	keyPartArb,
	fc.array(keyPartArb, { minLength: 1, maxLength: 4 }),
);

const samePart = (a: ChildRowKeyPart, b: ChildRowKeyPart): boolean =>
	typeof a === typeof b && a === b;

function sameKey(a: ChildRowKey, b: ChildRowKey): boolean {
	if (Array.isArray(a) || Array.isArray(b)) {
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((part, index) => samePart(part, b[index] as ChildRowKeyPart))
		);
	}
	return samePart(a as ChildRowKeyPart, b as ChildRowKeyPart);
}

describe("child row key encoding properties", () => {
	it("gives two different keys two different encodings", () => {
		fc.assert(
			fc.property(keyArb, keyArb, (a, b) => {
				fc.pre(!sameKey(a, b));

				expect(encodeChildRowKey(a, "rows")).not.toBe(
					encodeChildRowKey(b, "rows"),
				);
			}),
			{ numRuns: 2000 },
		);
	});

	it("gives two equal keys the same encoding", () => {
		fc.assert(
			fc.property(keyArb, (key) => {
				expect(encodeChildRowKey(structuredClone(key), "rows")).toBe(
					encodeChildRowKey(key, "rows"),
				);
			}),
		);
	});

	it("splits a text at any place into two tuples with different encodings", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 2 }),
				fc.nat(),
				fc.nat(),
				(text, first, second) => {
					const cutA = 1 + (first % (text.length - 1));
					const cutB = 1 + (second % (text.length - 1));
					fc.pre(cutA !== cutB);

					expect(
						encodeChildRowKey([text.slice(0, cutA), text.slice(cutA)], "rows"),
					).not.toBe(
						encodeChildRowKey([text.slice(0, cutB), text.slice(cutB)], "rows"),
					);
				},
			),
		);
	});
});
