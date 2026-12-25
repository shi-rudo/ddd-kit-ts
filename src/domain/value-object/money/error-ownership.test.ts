import { describe, expect, it } from "vite-plus/test";
import {
	createMoneyFactory,
	createMoneyFormatter,
	currencyScaleFromRecord,
	formatMoney,
	type Money,
	moneyFromDto,
	moneyFromUnknown,
	moneyOfMinor,
	moneyToDecimalString,
	moneyToDto,
	moneyToSnapshot,
	parseMoneyInput,
	rescaleMoney,
	tryParseMoneyInput,
} from "./index";

function thrownBy(operation: () => unknown): unknown {
	try {
		operation();
	} catch (error) {
		return error;
	}
	throw new Error("the operation did not throw");
}

const invalidScales = ["2", -1, 1.5, 65, Number.NaN, null] as unknown[];
const notMoney = { amountMinor: 1099, currency: "EUR", scale: 2 };

describe("a defect of the application", () => {
	it.each(invalidScales)(
		"rejects a scale record with the scale %s when the resolver is created",
		(scale) => {
			const error = thrownBy(() =>
				currencyScaleFromRecord({ JPY: 0, EUR: scale as number }),
			);

			expect(error).toMatchObject({
				code: "INVALID_MONEY_SCALE",
				category: "WIRING",
				details: { currency: '"EUR"' },
			});
		},
	);

	it.each(invalidScales.filter((scale) => scale !== null))(
		"reports the scale %s of a custom resolver as a wiring error",
		(scale) => {
			const money = createMoneyFactory({ scaleFor: () => scale as number });

			expect(thrownBy(() => money.parse("10.99", "EUR"))).toMatchObject({
				code: "INVALID_MONEY_SCALE",
				category: "WIRING",
				details: { currency: '"EUR"' },
			});
		},
	);

	it.each([
		[
			"parseMoneyInput",
			(scale: number) => parseMoneyInput("1", { currency: "EUR", scale }),
		],
		[
			"tryParseMoneyInput",
			(scale: number) => tryParseMoneyInput("1", { currency: "EUR", scale }),
		],
		[
			"rescaleMoney",
			(scale: number) => rescaleMoney(moneyOfMinor(1n, "EUR", 2), scale),
		],
	])("reports an invalid scale argument of %s as a wiring error", (_, run) => {
		expect(thrownBy(() => run("2" as unknown as number))).toMatchObject({
			code: "INVALID_MONEY_SCALE",
			category: "WIRING",
		});
	});

	it.each([
		["moneyToDto", moneyToDto],
		["moneyToSnapshot", moneyToSnapshot],
		["moneyToDecimalString", moneyToDecimalString],
		["formatMoney", (money: Money) => formatMoney(money, "en-US")],
		["createMoneyFormatter", createMoneyFormatter("en-US")],
	])(
		"reports an argument of %s that is not Money as a wiring error",
		(_, run) => {
			expect(thrownBy(() => run(notMoney as unknown as Money))).toMatchObject({
				code: "INVALID_MONEY_ARGUMENT",
				category: "WIRING",
			});
		},
	);

	it("reports an amount above the limit of the snapshot format as a wiring error", () => {
		const hundredthOfAnEther = moneyOfMinor(10n ** 16n, "ETH", 18);

		expect(thrownBy(() => moneyToSnapshot(hundredthOfAnEther))).toMatchObject({
			code: "MONEY_SNAPSHOT_LIMIT_EXCEEDED",
			category: "WIRING",
		});
	});
});

describe("a value from outside", () => {
	it.each([
		[
			"an input that is not a decimal",
			() => parseMoneyInput("abc", { currency: "EUR", scale: 2 }),
		],
		[
			"a currency code with whitespace",
			() => parseMoneyInput("1", { currency: "E UR", scale: 2 }),
		],
		[
			"a DTO with an invalid scale",
			() => moneyFromDto({ amountMinor: "1", currency: "EUR", scale: "2" }),
		],
		["an unknown value that is not Money", () => moneyFromUnknown(notMoney)],
		["an invalid scale at the construction", () => moneyOfMinor(1n, "EUR", -1)],
	])("stays an INVALID_MONEY domain error: %s", (_, run) => {
		expect(thrownBy(run)).toMatchObject({
			code: "INVALID_MONEY",
			category: "DOMAIN",
		});
	});

	it.each([undefined, null])(
		"gives UNKNOWN_CURRENCY when the lookup of the scale found %s",
		(missing) => {
			const scale = missing as unknown as number;
			const money = createMoneyFactory({ scaleFor: () => scale });

			for (const run of [
				() => money.parse("1", "XXX"),
				() => parseMoneyInput("1", { currency: "XXX", scale }),
				() => tryParseMoneyInput("1", { currency: "XXX", scale }),
			]) {
				expect(thrownBy(run)).toMatchObject({
					code: "UNKNOWN_CURRENCY",
					category: "DOMAIN",
				});
			}
		},
	);

	it("gives INVALID_MONEY for an invalid currency code, also when its lookup gave no valid scale", () => {
		for (const parse of [parseMoneyInput, tryParseMoneyInput]) {
			const run = () => parse("1", { currency: "", scale: Number.NaN });

			expect(thrownBy(run)).toMatchObject({ code: "INVALID_MONEY" });
		}
	});
});

it("limits the length of a currency code in the details of a wiring error", () => {
	const money = createMoneyFactory({ scaleFor: () => Number.NaN });

	const error = thrownBy(() => money.parse("1", "X".repeat(1_000_000)));

	expect(
		JSON.stringify((error as { details: unknown }).details).length,
	).toBeLessThan(200);
});
