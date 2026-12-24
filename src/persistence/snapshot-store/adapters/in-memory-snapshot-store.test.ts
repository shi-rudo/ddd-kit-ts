import { describe, expect, it } from "vite-plus/test";
import type {
	AggregateSnapshot,
	Version,
} from "../../../domain/aggregate/aggregate";
import type { Id } from "../../../domain/identity/id";
import { copyPlainData } from "../../../internal/structural/plain-data";
import { InMemoryTransactionScope } from "../../repository/adapters/in-memory-transaction-scope";
import { InMemorySnapshotStore } from "./in-memory-snapshot-store";

interface TestState {
	readonly label: string;
}

const id = (value: string): Id<string> => value as Id<string>;

function snapshot(
	label: string,
	version: number,
): AggregateSnapshot<TestState> {
	return {
		state: { label },
		version: version as Version,
		snapshotAt: new Date("2026-07-13T10:00:00.000Z"),
	};
}

describe("InMemorySnapshotStore aggregate identities", () => {
	it("uses one aggregate identity value and cannot alias delimiter-like values", async () => {
		const store = new InMemorySnapshotStore<TestState>();
		const first = {
			aggregateType: "Sales\u0000Order",
			aggregateId: id("shared"),
		};
		const second = {
			aggregateType: "Sales",
			aggregateId: id("Order\u0000shared"),
		};

		await store.save(first, snapshot("first", 1));
		await store.save(second, snapshot("second", 2));

		await expect(store.load({ ...first })).resolves.toMatchObject({
			state: { label: "first" },
			version: 1,
		});
		await expect(store.load({ ...second })).resolves.toMatchObject({
			state: { label: "second" },
			version: 2,
		});
	});
});

class OrderReference {
	constructor(readonly orderId: string) {}
}

describe("InMemorySnapshotStore states", () => {
	const order = { aggregateType: "Order", aggregateId: id("o-1") };

	it("rejects a state with a class instance and names its path", async () => {
		const store = new InMemorySnapshotStore();

		await expect(
			store.save(order, {
				...snapshot("a", 1),
				state: { order: new OrderReference("o-1") },
			}),
		).rejects.toThrow(
			/^InMemorySnapshotStore\.save \(.*\): state\.order is a class instance \(OrderReference\)/,
		);
	});

	it("keeps a state at the deepest level that the plain-data rule allows", async () => {
		const store = new InMemorySnapshotStore();
		const deepest = Array.from({ length: 99 }).reduce<object>(
			(nested) => ({ nested }),
			{},
		);
		expect(() => copyPlainData(deepest)).not.toThrow();

		await store.save(order, { ...snapshot("a", 1), state: deepest });

		expect((await store.load(order))?.state).toEqual(deepest);
	});
});

describe("InMemorySnapshotStore retention", () => {
	it("evicts the least recently used snapshot at maxEntries", async () => {
		const store = new InMemorySnapshotStore<TestState>({ maxEntries: 2 });
		const first = { aggregateType: "Order", aggregateId: id("o-1") };
		const second = { aggregateType: "Order", aggregateId: id("o-2") };
		const third = { aggregateType: "Order", aggregateId: id("o-3") };
		await store.save(first, snapshot("first", 1));
		await store.save(second, snapshot("second", 1));

		await store.load(first);
		await store.save(third, snapshot("third", 1));

		await expect(store.load(first)).resolves.toMatchObject({
			state: { label: "first" },
		});
		await expect(store.load(second)).resolves.toBeUndefined();
		await expect(store.load(third)).resolves.toMatchObject({
			state: { label: "third" },
		});
	});

	it("expires snapshots at the TTL boundary without extending TTL on load", async () => {
		let nowMs = Date.parse("2026-07-15T08:00:00.000Z");
		const store = new InMemorySnapshotStore<TestState>({
			ttlMs: 1_000,
			clock: () => new Date(nowMs),
		});
		const order = { aggregateType: "Order", aggregateId: id("o-1") };
		await store.save(order, snapshot("first", 1));

		nowMs += 999;
		await expect(store.load(order)).resolves.toMatchObject({
			state: { label: "first" },
		});
		nowMs += 1;
		await expect(store.load(order)).resolves.toBeUndefined();
	});

	it("replacing a snapshot refreshes its TTL and LRU position", async () => {
		let nowMs = Date.parse("2026-07-15T08:00:00.000Z");
		const store = new InMemorySnapshotStore<TestState>({
			maxEntries: 1,
			ttlMs: 1_000,
			clock: () => new Date(nowMs),
		});
		const order = { aggregateType: "Order", aggregateId: id("o-1") };
		await store.save(order, snapshot("first", 1));
		nowMs += 900;
		await store.save(order, snapshot("second", 2));
		nowMs += 900;

		await expect(store.load(order)).resolves.toMatchObject({
			state: { label: "second" },
			version: 2,
		});
	});

	it.each([
		["maxEntries", 0],
		["maxEntries", -1],
		["maxEntries", 1.5],
		["maxEntries", Number.MAX_SAFE_INTEGER + 1],
		["ttlMs", 0],
		["ttlMs", -1],
		["ttlMs", 1.5],
		["ttlMs", Number.MAX_SAFE_INTEGER + 1],
	] as const)("rejects invalid %s option %s", (name, value) => {
		expect(() => new InMemorySnapshotStore({ [name]: value })).toThrow(
			RangeError,
		);
	});

	it("rejects an invalid injected clock result before storing", async () => {
		const store = new InMemorySnapshotStore<TestState>({
			ttlMs: 1_000,
			clock: () => new Date(Number.NaN),
		});

		await expect(
			store.save(
				{ aggregateType: "Order", aggregateId: id("o-1") },
				snapshot("first", 1),
			),
		).rejects.toThrow(TypeError);
	});
});

describe("InMemorySnapshotStore in an InMemoryTransactionScope", () => {
	const order = { aggregateType: "Order", aggregateId: id("o-1") };

	it("accepts a save after a rolled-back removal", async () => {
		const store = new InMemorySnapshotStore<TestState>();
		const scope = new InMemoryTransactionScope([store]);
		await store.save(order, snapshot("committed", 3));

		await expect(
			scope.transactional(async () => {
				await store.endSnapshots(order);
				throw new Error("the removal failed");
			}),
		).rejects.toThrow("the removal failed");

		await expect(store.load(order)).resolves.toMatchObject({ version: 3 });
		await store.save(order, snapshot("next", 4));
		await expect(store.load(order)).resolves.toMatchObject({ version: 4 });
	});

	it("keeps the earlier snapshot after a rolled-back save", async () => {
		const store = new InMemorySnapshotStore<TestState>();
		const scope = new InMemoryTransactionScope([store]);
		await store.save(order, snapshot("committed", 3));

		await scope
			.transactional(async () => {
				await store.save(order, snapshot("rolled back", 5));
				throw new Error("work failed");
			})
			.catch(() => {});

		expect(await store.load(order)).toEqual(snapshot("committed", 3));
	});

	it("restores the snapshot of a rolled-back delete", async () => {
		const store = new InMemorySnapshotStore<TestState>();
		const scope = new InMemoryTransactionScope([store]);
		await store.save(order, snapshot("committed", 3));

		await scope
			.transactional(async () => {
				await store.delete(order);
				throw new Error("work failed");
			})
			.catch(() => {});

		expect(await store.load(order)).toEqual(snapshot("committed", 3));
	});
});
