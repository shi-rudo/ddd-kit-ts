import { describe, expect, it } from "vite-plus/test";
import { UnitOfWork } from "../../src/application/unit-of-work/unit-of-work";
import { versionAtLoad } from "../../src/persistence/repository/repository";
import type { TransactionScope } from "../../src/persistence/repository/scope";
import { recordingOutbox } from "../../src/testing/recording-outbox";
import {
	type ForStoringRestaurants,
	Restaurant,
	type RestaurantId,
	restaurants,
	type SqlTransaction,
} from "./relational-persistence-example";

const restaurantId = "restaurant-1" as RestaurantId;

/** The rows of one restaurant, in the form that the read statements give. */
const stored = {
	restaurants: [{ name: "Sushi Ya", version: 3 }],
	menu_items: [{ itemId: "item-1", name: "Tamago", priceInCents: 400 }],
	menu_item_allergens: [{ itemId: "item-1", allergen: "egg" }],
	opening_hours: [{ weekday: "friday", opensAt: "18:00", closesAt: "22:00" }],
};

/**
 * A transaction that records each statement that writes or locks. It answers
 * a write statement with one row for each row that the statement names. It
 * answers a read statement and a lock statement with the rows of the table
 * that the statement reads.
 */
function recordingTransaction(
	rowsByTable: Readonly<Record<string, readonly unknown[]>> = {},
) {
	const statements: { statement: string; values: readonly unknown[] }[] = [];
	const transaction: SqlTransaction = {
		query: async <Row>(text: string, values: readonly unknown[] = []) => {
			const write = /^\s*(INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/.exec(text);
			if (write) {
				statements.push({ statement: `${write[1]} ${write[2]}`, values });
				// A statement of a child table takes one array for each column.
				const [column] = values;
				const named = Array.isArray(column) ? column.length : 1;
				return { rows: Array.from({ length: named }, () => ({})) as Row[] };
			}
			const table = /\bFROM\s+(\w+)/.exec(text)?.[1] ?? "";
			if (/\bFOR UPDATE\s*$/.test(text)) {
				statements.push({ statement: `LOCK ${table}`, values });
			}
			return { rows: (rowsByTable[table] ?? []) as Row[] };
		},
	};
	return { transaction, statements };
}

function unitOfWorkOn(transaction: SqlTransaction) {
	const scope: TransactionScope<SqlTransaction> = {
		transactional: (fn) => fn(transaction),
	};
	return new UnitOfWork({
		scope,
		outbox: recordingOutbox(),
		repositories: { restaurants },
	});
}

async function loadRestaurant(
	repository: ForStoringRestaurants,
): Promise<Restaurant> {
	const restaurant = await repository.findById(restaurantId);
	if (!restaurant) throw new Error(`No restaurant "${restaurantId}"`);
	return restaurant;
}

describe("relational-persistence example", () => {
	it("stores a new restaurant with each menu item before its allergens", async () => {
		const store = recordingTransaction();
		const restaurant = Restaurant.register(restaurantId, "Sushi Ya");
		restaurant.addMenuItem({
			itemId: "item-1",
			name: "Tamago",
			priceInCents: 400,
			allergens: ["egg", "soy"],
		});
		restaurant.changeOpeningHours([
			{ weekday: "friday", opensAt: "18:00", closesAt: "22:00" },
		]);

		await unitOfWorkOn(store.transaction).run(async ({ repositories }) => {
			repositories.restaurants.add(restaurant);
		});

		expect(store.statements.map(({ statement }) => statement)).toEqual([
			"INSERT INTO restaurants",
			"INSERT INTO menu_items",
			"INSERT INTO menu_item_allergens",
			"INSERT INTO opening_hours",
		]);
		expect(store.statements[2]?.values).toEqual([
			["item-1", "item-1"],
			["egg", "soy"],
		]);
	});

	it("updates a changed menu item in place and replaces changed opening hours", async () => {
		const store = recordingTransaction(stored);

		await unitOfWorkOn(store.transaction).run(async ({ repositories }) => {
			const restaurant = await loadRestaurant(repositories.restaurants);
			restaurant.changeMenuItemPrice("item-1", 450);
			restaurant.changeOpeningHours([
				{ weekday: "friday", opensAt: "18:00", closesAt: "23:00" },
			]);
			repositories.restaurants.update(restaurant, {
				expectedVersion: versionAtLoad,
			});
		});

		expect(store.statements).toEqual([
			{
				statement: "UPDATE restaurants",
				values: ["Sushi Ya", 5, restaurantId, 3],
			},
			{
				statement: "DELETE FROM opening_hours",
				values: [[restaurantId], ["friday"], ["18:00"]],
			},
			{
				statement: "UPDATE menu_items",
				values: [["item-1"], ["Tamago"], [450]],
			},
			{
				statement: "INSERT INTO opening_hours",
				values: [[restaurantId], ["friday"], ["18:00"], ["23:00"]],
			},
		]);
	});

	it("locks the restaurant row before it removes the child rows, and sends no statement for the opening hours", async () => {
		const store = recordingTransaction(stored);

		await unitOfWorkOn(store.transaction).run(async ({ repositories }) => {
			const restaurant = await loadRestaurant(repositories.restaurants);
			repositories.restaurants.remove(restaurant, {
				expectedVersion: versionAtLoad,
			});
		});

		expect(store.statements).toEqual([
			{ statement: "LOCK restaurants", values: [restaurantId, 3] },
			{
				statement: "DELETE FROM menu_item_allergens",
				values: [["item-1"], ["egg"]],
			},
			{ statement: "DELETE FROM menu_items", values: [["item-1"]] },
			{ statement: "DELETE FROM restaurants", values: [restaurantId, 3] },
		]);
	});
});
