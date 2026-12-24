import type { RepositoryTracking } from "../../src/application/unit-of-work/persistence-contract";
import { relationalPersistence } from "../../src/application/unit-of-work/relational-persistence";
import { defineRepository } from "../../src/application/unit-of-work/unit-of-work";
import { toVersion, type Version } from "../../src/domain/aggregate/aggregate";
import { StateStoredAggregate } from "../../src/domain/aggregate/state-stored-aggregate";
import type { Id } from "../../src/domain/identity/id";
import { InfrastructureError } from "../../src/errors/kit-errors";
import type { Repository } from "../../src/persistence/repository/repository";

export type RestaurantId = Id<"RestaurantId">;

export type MenuItem = {
	readonly itemId: string;
	readonly name: string;
	readonly priceInCents: number;
	readonly allergens: readonly string[];
};

export type OpeningHours = {
	readonly weekday: string;
	readonly opensAt: string;
	readonly closesAt: string;
};

type RestaurantState = {
	readonly name: string;
	readonly menu: readonly MenuItem[];
	readonly openingHours: readonly OpeningHours[];
};

export class Restaurant extends StateStoredAggregate<
	RestaurantState,
	RestaurantId
> {
	protected readonly aggregateType = "Restaurant";

	static register(id: RestaurantId, name: string): Restaurant {
		return new Restaurant(id, { name, menu: [], openingHours: [] });
	}

	static reconstitute(
		id: RestaurantId,
		state: RestaurantState,
		version: Version,
	): Restaurant {
		const restaurant = new Restaurant(id, state);
		restaurant.markReconstituted(version);
		return restaurant;
	}

	get name(): string {
		return this.state.name;
	}

	get menu(): readonly MenuItem[] {
		return this.state.menu;
	}

	get openingHours(): readonly OpeningHours[] {
		return this.state.openingHours;
	}

	addMenuItem(item: MenuItem): void {
		this.setState({ ...this.state, menu: [...this.state.menu, item] });
	}

	changeMenuItemPrice(itemId: string, priceInCents: number): void {
		const menu = this.state.menu.map((item) =>
			item.itemId === itemId ? { ...item, priceInCents } : item,
		);
		this.setState({ ...this.state, menu });
	}

	removeMenuItem(itemId: string): void {
		const menu = this.state.menu.filter((item) => item.itemId !== itemId);
		this.setState({ ...this.state, menu });
	}

	changeOpeningHours(openingHours: readonly OpeningHours[]): void {
		this.setState({ ...this.state, openingHours: [...openingHours] });
	}
}

export interface ForStoringRestaurants
	extends Pick<
		Repository<Restaurant, RestaurantId>,
		"findById" | "add" | "update" | "remove"
	> {}

/** The transaction of the adapter. It runs one SQL statement. */
export interface SqlTransaction {
	query<Row = unknown>(
		text: string,
		values?: readonly unknown[],
	): Promise<{ readonly rows: readonly Row[] }>;
}

export class RestaurantStoreUnavailableError extends InfrastructureError<"RESTAURANT_STORE_UNAVAILABLE"> {
	constructor(cause: unknown) {
		super({
			code: "RESTAURANT_STORE_UNAVAILABLE",
			message: "The restaurant store failed",
			cause,
		});
	}
}

/**
 * PostgreSQL reports each unique violation as SQLSTATE `23505`. The name of
 * the constraint tells that the identity already exists.
 */
const isDuplicateRestaurantId = (error: unknown): boolean =>
	error instanceof Error &&
	"code" in error &&
	error.code === "23505" &&
	"constraint" in error &&
	error.constraint === "restaurants_pkey";

// #region child-rows
type MenuItemRow = {
	readonly restaurantId: string;
	readonly itemId: string;
	readonly name: string;
	readonly priceInCents: number;
};

type MenuItemAllergenRow = {
	readonly itemId: string;
	readonly allergen: string;
};

type OpeningHoursRow = {
	readonly restaurantId: string;
	readonly weekday: string;
	readonly opensAt: string;
	readonly closesAt: string;
};
// #endregion child-rows

// #region menu-item-statements
async function insertMenuItems(
	tx: SqlTransaction,
	rows: readonly MenuItemRow[],
): Promise<void> {
	await tx.query(
		`INSERT INTO menu_items (item_id, restaurant_id, name, price_in_cents)
		SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::integer[])`,
		[
			rows.map((row) => row.itemId),
			rows.map((row) => row.restaurantId),
			rows.map((row) => row.name),
			rows.map((row) => row.priceInCents),
		],
	);
}

async function updateMenuItems(
	tx: SqlTransaction,
	rows: readonly MenuItemRow[],
): Promise<number> {
	const matched = await tx.query(
		`UPDATE menu_items AS stored
		SET name = changed.name, price_in_cents = changed.price_in_cents
		FROM unnest($1::text[], $2::text[], $3::integer[])
			AS changed (item_id, name, price_in_cents)
		WHERE stored.item_id = changed.item_id
		RETURNING stored.item_id`,
		[
			rows.map((row) => row.itemId),
			rows.map((row) => row.name),
			rows.map((row) => row.priceInCents),
		],
	);
	return matched.rows.length;
}

async function deleteMenuItems(
	tx: SqlTransaction,
	rows: readonly MenuItemRow[],
): Promise<number> {
	const matched = await tx.query(
		`DELETE FROM menu_items WHERE item_id = ANY($1::text[])
		RETURNING item_id`,
		[rows.map((row) => row.itemId)],
	);
	return matched.rows.length;
}
// #endregion menu-item-statements

async function insertMenuItemAllergens(
	tx: SqlTransaction,
	rows: readonly MenuItemAllergenRow[],
): Promise<void> {
	await tx.query(
		`INSERT INTO menu_item_allergens (item_id, allergen)
		SELECT * FROM unnest($1::text[], $2::text[])`,
		[rows.map((row) => row.itemId), rows.map((row) => row.allergen)],
	);
}

async function deleteMenuItemAllergens(
	tx: SqlTransaction,
	rows: readonly MenuItemAllergenRow[],
): Promise<number> {
	const matched = await tx.query(
		`DELETE FROM menu_item_allergens WHERE (item_id, allergen) IN
			(SELECT * FROM unnest($1::text[], $2::text[]))
		RETURNING item_id`,
		[rows.map((row) => row.itemId), rows.map((row) => row.allergen)],
	);
	return matched.rows.length;
}

async function insertOpeningHours(
	tx: SqlTransaction,
	rows: readonly OpeningHoursRow[],
): Promise<void> {
	await tx.query(
		`INSERT INTO opening_hours (restaurant_id, weekday, opens_at, closes_at)
		SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])`,
		[
			rows.map((row) => row.restaurantId),
			rows.map((row) => row.weekday),
			rows.map((row) => row.opensAt),
			rows.map((row) => row.closesAt),
		],
	);
}

async function deleteOpeningHours(
	tx: SqlTransaction,
	rows: readonly OpeningHoursRow[],
): Promise<number> {
	const matched = await tx.query(
		`DELETE FROM opening_hours WHERE (restaurant_id, weekday, opens_at) IN
			(SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))
		RETURNING weekday`,
		[
			rows.map((row) => row.restaurantId),
			rows.map((row) => row.weekday),
			rows.map((row) => row.opensAt),
		],
	);
	return matched.rows.length;
}

class SqlRestaurantReadAdapter {
	constructor(
		private readonly tx: SqlTransaction,
		private readonly tracking: RepositoryTracking<Restaurant>,
	) {}

	async findById(id: RestaurantId): Promise<Restaurant | undefined> {
		const { identityMap } = this.tracking;
		const tracked = identityMap.get(Restaurant, id);
		if (tracked) return tracked;
		if (identityMap.isDeleted(Restaurant, id)) return undefined;

		// The root row comes first. If a writer commits between two of these
		// statements, the aggregate holds newer child rows with the older
		// version, and the version predicate of the next update rejects it.
		const {
			rows: [root],
		} = await this.tx.query<{ name: string; version: number }>(
			`SELECT name, version FROM restaurants WHERE restaurant_id = $1`,
			[id],
		);
		if (!root) return undefined;
		const { rows: menuItems } = await this.tx.query<
			Omit<MenuItem, "allergens">
		>(
			`SELECT item_id AS "itemId", name, price_in_cents AS "priceInCents"
			FROM menu_items WHERE restaurant_id = $1 ORDER BY item_id`,
			[id],
		);
		const { rows: allergens } = await this.tx.query<MenuItemAllergenRow>(
			`SELECT item_id AS "itemId", allergen
			FROM menu_item_allergens JOIN menu_items USING (item_id)
			WHERE restaurant_id = $1 ORDER BY allergen`,
			[id],
		);
		const { rows: openingHours } = await this.tx.query<OpeningHours>(
			`SELECT weekday, opens_at AS "opensAt", closes_at AS "closesAt"
			FROM opening_hours WHERE restaurant_id = $1 ORDER BY weekday, opens_at`,
			[id],
		);

		const restaurant = Restaurant.reconstitute(
			id,
			{
				name: root.name,
				menu: menuItems.map((item) => ({
					...item,
					allergens: allergens
						.filter(({ itemId }) => itemId === item.itemId)
						.map(({ allergen }) => allergen),
				})),
				openingHours,
			},
			toVersion(root.version),
		);
		return this.tracking.trackLoaded(restaurant);
	}
}

// #region restaurant-repository
export const restaurants = defineRepository<ForStoringRestaurants>()({
	aggregate: Restaurant,
	...relationalPersistence<Restaurant, SqlTransaction>()({
		rows: (restaurant) => ({
			root: { name: restaurant.name },
			children: {
				menu_items: restaurant.menu.map(
					({ itemId, name, priceInCents }): MenuItemRow => ({
						restaurantId: restaurant.id,
						itemId,
						name,
						priceInCents,
					}),
				),
				menu_item_allergens: restaurant.menu.flatMap(({ itemId, allergens }) =>
					allergens.map(
						(allergen): MenuItemAllergenRow => ({
							itemId,
							allergen,
						}),
					),
				),
				opening_hours: restaurant.openingHours.map(
					(hours): OpeningHoursRow => ({
						restaurantId: restaurant.id,
						...hours,
					}),
				),
			},
		}),
		root: {
			insert: async (tx, write) => {
				await tx.query(
					`INSERT INTO restaurants (restaurant_id, name, version)
					VALUES ($1, $2, $3)`,
					[
						write.aggregateIdentity.aggregateId,
						write.changes.value.root.name,
						write.version,
					],
				);
			},
			isDuplicateIdentity: isDuplicateRestaurantId,
			update: async (tx, write) => {
				const { rows } = await tx.query(
					`UPDATE restaurants SET name = $1, version = $2
					WHERE restaurant_id = $3 AND version = $4
					RETURNING restaurant_id`,
					[
						write.changes.value.root.name,
						write.version,
						write.aggregateIdentity.aggregateId,
						write.expectedVersion,
					],
				);
				return rows.length;
			},
			remove: async (tx, write) => {
				const { rows } = await tx.query(
					`DELETE FROM restaurants
					WHERE restaurant_id = $1 AND version = $2
					RETURNING restaurant_id`,
					[write.aggregateIdentity.aggregateId, write.expectedVersion],
				);
				return rows.length;
			},
			lock: async (tx, write) => {
				const { rows } = await tx.query(
					`SELECT restaurant_id FROM restaurants
					WHERE restaurant_id = $1 AND version = $2
					FOR UPDATE`,
					[write.aggregateIdentity.aggregateId, write.expectedVersion],
				);
				return rows.length;
			},
			currentVersion: async (tx, restaurantId) => {
				const {
					rows: [stored],
				} = await tx.query<{ version: number }>(
					`SELECT version FROM restaurants WHERE restaurant_id = $1`,
					[restaurantId],
				);
				return stored?.version;
			},
		},
		children: {
			menu_items: {
				key: (row) => row.itemId,
				insert: insertMenuItems,
				update: updateMenuItems,
				remove: deleteMenuItems,
			},
			menu_item_allergens: {
				references: { menu_items: (row) => row.itemId },
				key: (row) => [row.itemId, row.allergen],
				insert: insertMenuItemAllergens,
				remove: deleteMenuItemAllergens,
			},
			opening_hours: {
				key: (row) => [row.weekday, row.opensAt],
				insert: insertOpeningHours,
				remove: deleteOpeningHours,
				removalCascade: "schema",
			},
		},
	}),
	physicalRemoval: true,
	create: (tx: SqlTransaction, tracking) =>
		new SqlRestaurantReadAdapter(tx, tracking),
	mapError: (error) =>
		error instanceof InfrastructureError
			? error
			: new RestaurantStoreUnavailableError(error),
});
// #endregion restaurant-repository
