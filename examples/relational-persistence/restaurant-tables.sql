CREATE TABLE restaurants (
	restaurant_id text PRIMARY KEY,
	name text NOT NULL,
	version integer NOT NULL
);

CREATE TABLE menu_items (
	item_id text PRIMARY KEY,
	restaurant_id text NOT NULL REFERENCES restaurants (restaurant_id),
	name text NOT NULL,
	price_in_cents integer NOT NULL
);

CREATE TABLE menu_item_allergens (
	item_id text NOT NULL REFERENCES menu_items (item_id),
	allergen text NOT NULL,
	PRIMARY KEY (item_id, allergen)
);

CREATE TABLE opening_hours (
	restaurant_id text NOT NULL
		REFERENCES restaurants (restaurant_id) ON DELETE CASCADE,
	weekday text NOT NULL,
	opens_at text NOT NULL,
	closes_at text NOT NULL,
	PRIMARY KEY (restaurant_id, weekday, opens_at)
);
