import { describe, expect, it } from "vite-plus/test";
import { childRowChanges } from "./child-row-changes";
import type { ChildRowKey } from "./child-row-key";

interface OrderLine {
	readonly lineId: number;
	readonly sku: string;
	readonly quantity: number;
}

const lineKey = (line: OrderLine): ChildRowKey => line.lineId;

const line = (lineId: number, sku: string, quantity = 1): OrderLine => ({
	lineId,
	sku,
	quantity,
});

describe("childRowChanges", () => {
	it("gives empty lists when the baseline rows equal the current rows", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna"), line(2, "eel")],
			current: [line(1, "tuna"), line(2, "eel")],
			key: lineKey,
		});

		expect(changes).toEqual({
			inserted: [],
			updated: [],
			updatedBaseline: [],
			removed: [],
		});
	});

	it("reports a row that only the current rows hold as inserted", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna")],
			current: [line(1, "tuna"), line(2, "eel")],
			key: lineKey,
		});

		expect(changes).toEqual({
			inserted: [line(2, "eel")],
			updated: [],
			updatedBaseline: [],
			removed: [],
		});
	});

	it("reports a row that only the baseline rows hold as removed, with the baseline row", () => {
		const baselineRow = line(2, "eel");

		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna"), baselineRow],
			current: [line(1, "tuna")],
			key: lineKey,
		});

		expect(changes.removed).toEqual([baselineRow]);
		expect(changes.removed[0]).toBe(baselineRow);
		expect(changes.inserted).toEqual([]);
		expect(changes.updated).toEqual([]);
	});

	it("reports a row with the same key and other content as updated, with the current row", () => {
		const currentRow = line(1, "tuna", 3);

		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna", 1)],
			current: [currentRow],
			key: lineKey,
		});

		expect(changes.updated).toEqual([currentRow]);
		expect(changes.updated[0]).toBe(currentRow);
		expect(changes.inserted).toEqual([]);
		expect(changes.removed).toEqual([]);
	});

	it("reports the baseline row of each updated row, in the order of the updated rows", () => {
		const baselineTuna = line(1, "tuna", 1);
		const baselineSquid = line(3, "squid", 1);

		const changes = childRowChanges({
			table: "order_lines",
			baseline: [baselineTuna, line(2, "eel"), baselineSquid],
			current: [line(3, "squid", 2), line(2, "eel"), line(1, "tuna", 2)],
			key: lineKey,
		});

		expect(changes.updated).toEqual([line(3, "squid", 2), line(1, "tuna", 2)]);
		expect(changes.updatedBaseline).toHaveLength(2);
		expect(changes.updatedBaseline[0]).toBe(baselineSquid);
		expect(changes.updatedBaseline[1]).toBe(baselineTuna);
	});

	it("reports inserted, updated, and removed rows in one call", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna"), line(2, "eel"), line(3, "squid")],
			current: [line(1, "tuna"), line(2, "eel", 5), line(4, "clam")],
			key: lineKey,
		});

		expect(changes).toEqual({
			inserted: [line(4, "clam")],
			updated: [line(2, "eel", 5)],
			updatedBaseline: [line(2, "eel")],
			removed: [line(3, "squid")],
		});
	});

	it("keeps the order of the current rows for inserted and updated rows", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna"), line(2, "eel"), line(3, "squid")],
			current: [
				line(9, "clam"),
				line(3, "squid", 2),
				line(7, "crab"),
				line(1, "tuna", 2),
				line(2, "eel"),
			],
			key: lineKey,
		});

		expect(changes.inserted.map(lineKey)).toEqual([9, 7]);
		expect(changes.updated.map(lineKey)).toEqual([3, 1]);
	});

	it("keeps the order of the baseline rows for removed rows", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [
				line(5, "crab"),
				line(1, "tuna"),
				line(4, "clam"),
				line(2, "eel"),
			],
			current: [line(2, "eel"), line(1, "tuna")],
			key: lineKey,
		});

		expect(changes.removed.map(lineKey)).toEqual([5, 4]);
	});

	it("reports each current row as inserted when there is no baseline", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: undefined,
			current: [line(2, "eel"), line(1, "tuna")],
			key: lineKey,
		});

		expect(changes).toEqual({
			inserted: [line(2, "eel"), line(1, "tuna")],
			updated: [],
			updatedBaseline: [],
			removed: [],
		});
	});

	it("reports each baseline row as removed when there are no current rows", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(2, "eel"), line(1, "tuna")],
			current: [],
			key: lineKey,
		});

		expect(changes).toEqual({
			inserted: [],
			updated: [],
			updatedBaseline: [],
			removed: [line(2, "eel"), line(1, "tuna")],
		});
	});

	it("returns lists that are not the lists it received", () => {
		const baseline = [line(1, "tuna")];
		const current = [line(2, "eel")];

		const changes = childRowChanges({
			table: "order_lines",
			baseline,
			current,
			key: lineKey,
		});

		expect(changes.inserted).not.toBe(current);
		expect(changes.removed).not.toBe(baseline);
	});
});

describe("childRowChanges with a duplicate key", () => {
	it("throws DUPLICATE_CHILD_ROW_KEY and names the table and the key when the current rows hold a key twice", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: [line(1, "tuna")],
				current: [line(1, "tuna"), line(2, "eel"), line(2, "squid")],
				key: lineKey,
			});

		expect(diff).toThrow(
			expect.objectContaining({
				code: "DUPLICATE_CHILD_ROW_KEY",
				category: "WIRING",
				details: { table: "order_lines", key: "2 (number)", side: "current" },
			}),
		);
	});

	it("throws DUPLICATE_CHILD_ROW_KEY and names the table and the key when the baseline rows hold a key twice", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: [line(3, "tuna"), line(3, "eel")],
				current: [line(1, "tuna")],
				key: lineKey,
			});

		expect(diff).toThrow(
			expect.objectContaining({
				code: "DUPLICATE_CHILD_ROW_KEY",
				details: { table: "order_lines", key: "3 (number)", side: "baseline" },
			}),
		);
	});

	it("throws DUPLICATE_CHILD_ROW_KEY for the current rows when there is no baseline", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: undefined,
				current: [line(1, "tuna"), line(1, "eel")],
				key: lineKey,
			});

		expect(diff).toThrow(
			expect.objectContaining({ code: "DUPLICATE_CHILD_ROW_KEY" }),
		);
	});

	it("throws DUPLICATE_CHILD_ROW_KEY for two rows with an equal tuple key", () => {
		const diff = () =>
			childRowChanges({
				table: "menu_prices",
				baseline: undefined,
				current: [
					{ menuId: "m-1", currency: "EUR", amount: 10 },
					{ menuId: "m-1", currency: "EUR", amount: 12 },
				],
				key: (row) => [row.menuId, row.currency],
			});

		expect(diff).toThrow(
			expect.objectContaining({
				code: "DUPLICATE_CHILD_ROW_KEY",
				details: {
					table: "menu_prices",
					key: '["m-1" (string), "EUR" (string)]',
					side: "current",
				},
			}),
		);
	});

	it("states the table and the key in the message", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: undefined,
				current: [line(1, "tuna"), line(1, "eel")],
				key: lineKey,
			});

		expect(diff).toThrow(
			/"order_lines".*1 \(number\)|1 \(number\).*"order_lines"/,
		);
	});
});

describe("childRowChanges row equality", () => {
	it("lets a custom row equality decide that a row with other content is not updated", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna", 1)],
			current: [line(1, "tuna", 4)],
			key: lineKey,
			equals: (baselineRow, currentRow) => baselineRow.sku === currentRow.sku,
		});

		expect(changes.updated).toEqual([]);
	});

	it("lets a custom row equality decide that a row with equal content is updated", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(1, "tuna")],
			current: [line(1, "tuna")],
			key: lineKey,
			equals: () => false,
		});

		expect(changes.updated).toEqual([line(1, "tuna")]);
	});

	it("gives the custom row equality the baseline row first and the current row second", () => {
		const calls: Array<readonly [OrderLine, OrderLine]> = [];
		const baselineRow = line(1, "tuna", 1);
		const currentRow = line(1, "tuna", 2);

		childRowChanges({
			table: "order_lines",
			baseline: [baselineRow],
			current: [currentRow],
			key: lineKey,
			equals: (a, b) => {
				calls.push([a, b]);
				return true;
			},
		});

		expect(calls).toEqual([[baselineRow, currentRow]]);
		expect(calls[0]?.[0]).toBe(baselineRow);
		expect(calls[0]?.[1]).toBe(currentRow);
	});

	it("does not report a row as updated when its Date values are equal", () => {
		const changes = childRowChanges({
			table: "opening_hours",
			baseline: [{ day: "mon", opensAt: new Date("2026-01-05T09:00:00Z") }],
			current: [{ day: "mon", opensAt: new Date("2026-01-05T09:00:00Z") }],
			key: (row) => row.day,
		});

		expect(changes.updated).toEqual([]);
	});

	it("reports a row as updated when a Date value differs", () => {
		const changes = childRowChanges({
			table: "opening_hours",
			baseline: [{ day: "mon", opensAt: new Date("2026-01-05T09:00:00Z") }],
			current: [{ day: "mon", opensAt: new Date("2026-01-05T10:00:00Z") }],
			key: (row) => row.day,
		});

		expect(changes.updated).toHaveLength(1);
	});

	it("reports a row as updated when a nested value differs", () => {
		const changes = childRowChanges({
			table: "menus",
			baseline: [{ menuId: "m-1", price: { amount: 10n, currency: "EUR" } }],
			current: [{ menuId: "m-1", price: { amount: 12n, currency: "EUR" } }],
			key: (row) => row.menuId,
		});

		expect(changes.updated).toHaveLength(1);
	});
});

describe("childRowChanges keys", () => {
	it("identifies a row by a string key", () => {
		const changes = childRowChanges({
			table: "opening_hours",
			baseline: [
				{ day: "mon", open: true },
				{ day: "tue", open: true },
			],
			current: [
				{ day: "tue", open: false },
				{ day: "wed", open: true },
			],
			key: (row) => row.day,
		});

		expect(changes).toEqual({
			inserted: [{ day: "wed", open: true }],
			updated: [{ day: "tue", open: false }],
			updatedBaseline: [{ day: "tue", open: true }],
			removed: [{ day: "mon", open: true }],
		});
	});

	it("identifies a row by a bigint key", () => {
		const changes = childRowChanges({
			table: "ledger_entries",
			baseline: [{ entryId: 9007199254740993n, amount: 1 }],
			current: [
				{ entryId: 9007199254740993n, amount: 2 },
				{ entryId: 9007199254740992n, amount: 1 },
			],
			key: (row) => row.entryId,
		});

		expect(changes.updated).toEqual([
			{ entryId: 9007199254740993n, amount: 2 },
		]);
		expect(changes.inserted).toEqual([
			{ entryId: 9007199254740992n, amount: 1 },
		]);
	});

	it("identifies a row by a tuple key", () => {
		const changes = childRowChanges({
			table: "menu_prices",
			baseline: [
				{ menuId: "m-1", currency: "EUR", amount: 10 },
				{ menuId: "m-1", currency: "USD", amount: 11 },
				{ menuId: "m-2", currency: "EUR", amount: 20 },
			],
			current: [
				{ menuId: "m-1", currency: "EUR", amount: 10 },
				{ menuId: "m-1", currency: "USD", amount: 12 },
				{ menuId: "m-2", currency: "USD", amount: 21 },
			],
			key: (row) => [row.menuId, row.currency],
		});

		expect(changes).toEqual({
			inserted: [{ menuId: "m-2", currency: "USD", amount: 21 }],
			updated: [{ menuId: "m-1", currency: "USD", amount: 12 }],
			updatedBaseline: [{ menuId: "m-1", currency: "USD", amount: 11 }],
			removed: [{ menuId: "m-2", currency: "EUR", amount: 20 }],
		});
	});

	it("treats 1, the string 1, and the bigint 1 as three different keys", () => {
		const changes = childRowChanges<{ id: ChildRowKey; label: string }>({
			table: "mixed",
			baseline: [
				{ id: 1, label: "number" },
				{ id: "1", label: "string" },
			],
			current: [
				{ id: "1", label: "string" },
				{ id: 1n, label: "bigint" },
			],
			key: (row) => row.id,
		});

		expect(changes).toEqual({
			inserted: [{ id: 1n, label: "bigint" }],
			updated: [],
			updatedBaseline: [],
			removed: [{ id: 1, label: "number" }],
		});
	});

	it("treats a scalar key and a tuple with that one part as different keys", () => {
		const changes = childRowChanges<{ id: ChildRowKey }>({
			table: "mixed",
			baseline: [{ id: "a" }],
			current: [{ id: ["a"] }],
			key: (row) => row.id,
		});

		expect(changes.inserted).toEqual([{ id: ["a"] }]);
		expect(changes.removed).toEqual([{ id: "a" }]);
	});

	it("treats two tuples that join to the same text as different keys", () => {
		const changes = childRowChanges<{ id: ChildRowKey }>({
			table: "mixed",
			baseline: [{ id: ["ab", "c"] }],
			current: [{ id: ["a", "bc"] }],
			key: (row) => row.id,
		});

		expect(changes.inserted).toEqual([{ id: ["a", "bc"] }]);
		expect(changes.removed).toEqual([{ id: ["ab", "c"] }]);
	});

	it("treats 0 and -0 as the same key", () => {
		const changes = childRowChanges({
			table: "order_lines",
			baseline: [line(0, "tuna")],
			current: [line(-0, "tuna")],
			key: lineKey,
		});

		expect(changes.inserted).toEqual([]);
		expect(changes.removed).toEqual([]);
	});

	it.each([
		{ name: "undefined", value: undefined, received: "undefined" },
		{ name: "NaN", value: Number.NaN, received: "NaN (number)" },
		{ name: "an object", value: { id: 1 }, received: "object" },
		{ name: "null", value: null, received: "null" },
		{ name: "a boolean", value: true, received: "true (boolean)" },
		{ name: "a function", value: () => 1, received: "function" },
		{
			name: "a symbol",
			value: Symbol("line"),
			received: "Symbol(line) (symbol)",
		},
		{ name: "an empty tuple", value: [], received: "[]" },
		{
			name: "a tuple with an undefined part",
			value: ["m-1", undefined],
			received: '["m-1" (string), undefined]',
		},
		{
			name: "a tuple with a NaN part",
			value: [Number.NaN, 1],
			received: "[NaN (number), 1 (number)]",
		},
		{
			name: "a tuple with a tuple part",
			value: [1, [2]],
			received: "[1 (number), array]",
		},
	])(
		"throws INVALID_CHILD_ROW_KEY and names the table for a key that is $name",
		({ value, received }) => {
			const diff = () =>
				childRowChanges({
					table: "order_lines",
					baseline: undefined,
					current: [{ lineId: value }],
					key: (row) => row.lineId as ChildRowKey,
				});

			expect(diff).toThrow(
				expect.objectContaining({
					code: "INVALID_CHILD_ROW_KEY",
					category: "WIRING",
					details: { table: "order_lines", received },
				}),
			);
		},
	);

	it("throws INVALID_CHILD_ROW_KEY for a baseline row with an invalid key", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: [{ lineId: undefined }],
				current: [],
				key: (row) => row.lineId as unknown as ChildRowKey,
			});

		expect(diff).toThrow(
			expect.objectContaining({ code: "INVALID_CHILD_ROW_KEY" }),
		);
	});

	it("states the table and the received value in the message of an invalid key", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: undefined,
				current: [{ lineId: Number.NaN }],
				key: (row) => row.lineId,
			});

		expect(diff).toThrow(/"order_lines"/);
		expect(diff).toThrow(/NaN \(number\)/);
	});

	it("leaves referencedTable out of the details of an invalid key that the key function gives", () => {
		const diff = () =>
			childRowChanges({
				table: "order_lines",
				baseline: undefined,
				current: [{ lineId: Number.NaN }],
				key: (row) => row.lineId,
			});

		expect(diff).toThrow(
			expect.objectContaining({
				details: expect.not.objectContaining({ referencedTable: undefined }),
			}),
		);
	});
});
