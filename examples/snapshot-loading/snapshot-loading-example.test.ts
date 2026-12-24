import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
	type AggregateSnapshot,
	captureAggregateSnapshot,
	createDomainEvent,
	reconstituteAggregateFromHistory,
	type Version,
} from "../../src";
import { InMemoryEventStore, InMemorySnapshotStore } from "../../src/testing";
import {
	findOrderById,
	Order,
	type OrderEvent,
	type OrderId,
	type OrderState,
	orderSnapshots,
} from "./snapshot-loading-example";

const id = "order-1" as OrderId;
const identity = { aggregateType: "Order", aggregateId: id };
const SNAPSHOT_AT = new Date("2026-01-05T10:20:30.456Z");

/** Holds the snapshot row as is, so a test can hold a corrupt one. */
class SnapshotRow extends InMemorySnapshotStore {
	row: AggregateSnapshot<unknown> | undefined;

	override async load(): Promise<AggregateSnapshot<unknown> | undefined> {
		return this.row;
	}

	override async delete(): Promise<void> {
		this.row = undefined;
	}
}

let eventStore: InMemoryEventStore<OrderEvent>;
let snapshots: SnapshotRow;

const orderPlaced = createDomainEvent(
	"OrderPlaced",
	{ customer: "Ada" },
	identity,
);
const itemAdded = (sku: string) =>
	createDomainEvent("OrderItemAdded", { sku }, identity);
const itemAAdded = itemAdded("a");

/** The snapshot of the order after its first two events. */
function snapshotAtTwo(): AggregateSnapshot<OrderState> {
	const loaded = reconstituteAggregateFromHistory(
		() => Order.reconstitute(id),
		[orderPlaced, itemAAdded],
	);
	if (loaded.isErr()) throw loaded.error;
	return captureAggregateSnapshot(orderSnapshots, loaded.value, SNAPSHOT_AT);
}

/** A state that no replay gives, so a test sees which path loaded the order. */
const markedState: OrderState = { customer: "from snapshot", skus: ["a"] };

const fullReplay = { customer: "Ada", skus: ["a", "b"] };

beforeEach(async () => {
	eventStore = new InMemoryEventStore<OrderEvent>();
	snapshots = new SnapshotRow();
	await eventStore.append(identity, [orderPlaced, itemAAdded, itemAdded("b")], {
		expectedVersion: 0,
	});
});

describe("findOrderById", () => {
	it("replays only the events after a usable snapshot", async () => {
		snapshots.row = { ...snapshotAtTwo(), state: markedState };

		const order = await findOrderById({ eventStore, snapshots }, id);

		expect(order?.version).toBe(3);
		expect(order?.contents).toEqual({
			customer: "from snapshot",
			skus: ["a", "b"],
		});
		expect(snapshots.row).toBeDefined();
	});

	it.each([-1, 1.5, Number.NaN])(
		"discards a snapshot with the corrupt version %s and replays the full stream",
		async (version) => {
			snapshots.row = {
				...snapshotAtTwo(),
				state: markedState,
				version: version as Version,
			};

			const order = await findOrderById({ eventStore, snapshots }, id);

			expect(order?.version).toBe(3);
			expect(order?.contents).toEqual(fullReplay);
			expect(snapshots.row).toBeUndefined();
		},
	);

	it("discards a snapshot of another schema and replays the full stream", async () => {
		snapshots.row = {
			...snapshotAtTwo(),
			state: markedState,
			schemaVersion: 1,
		};

		const order = await findOrderById({ eventStore, snapshots }, id);

		expect(order?.contents).toEqual(fullReplay);
		expect(snapshots.row).toBeUndefined();
	});

	it("discards a snapshot beyond the stream head and replays the full stream", async () => {
		snapshots.row = {
			...snapshotAtTwo(),
			state: markedState,
			version: 4 as Version,
		};

		const order = await findOrderById({ eventStore, snapshots }, id);

		expect(order?.version).toBe(3);
		expect(order?.contents).toEqual(fullReplay);
		expect(snapshots.row).toBeUndefined();
	});

	it.each([2, -1])(
		"finds no order for an absent stream and discards its leftover snapshot at version %s",
		async (version) => {
			snapshots.row = { ...snapshotAtTwo(), version: version as Version };

			const order = await findOrderById(
				{ eventStore: new InMemoryEventStore<OrderEvent>(), snapshots },
				id,
			);

			expect(order).toBeNull();
			expect(snapshots.row).toBeUndefined();
		},
	);

	it.each([
		["below the head", ["a", "b"]],
		["at the head", ["a"]],
	])(
		"discards a snapshot of a diverged history %s and replays the full stream",
		async (_name, skus) => {
			const lostHistory = reconstituteAggregateFromHistory(
				() => Order.reconstitute(id),
				[orderPlaced, itemAdded("LOST")],
			);
			if (lostHistory.isErr()) throw lostHistory.error;
			snapshots.row = captureAggregateSnapshot(
				orderSnapshots,
				lostHistory.value,
				SNAPSHOT_AT,
			);
			const restoredStore = new InMemoryEventStore<OrderEvent>();
			await restoredStore.append(
				identity,
				[orderPlaced, ...skus.map(itemAdded)],
				{
					expectedVersion: 0,
				},
			);

			const order = await findOrderById(
				{ eventStore: restoredStore, snapshots },
				id,
			);

			expect(order?.contents).toEqual({ customer: "Ada", skus });
			expect(snapshots.row).toBeUndefined();
		},
	);

	it("loads through a snapshot without an event id, and keeps it", async () => {
		const { lastEventId: _dropped, ...withoutEventId } = snapshotAtTwo();
		snapshots.row = { ...withoutEventId, state: markedState };

		const order = await findOrderById({ eventStore, snapshots }, id);

		expect(order?.contents.customer).toBe("from snapshot");
		expect(snapshots.row).toBeDefined();
	});

	it("propagates a lost connection of the event store and keeps the snapshot", async () => {
		snapshots.row = snapshotAtTwo();
		const connectionLost = new Error("connection lost");
		let reads = 0;
		const failing = {
			readStream: async () => {
				reads += 1;
				throw connectionLost;
			},
		};

		await expect(
			findOrderById({ eventStore: failing, snapshots }, id),
		).rejects.toBe(connectionLost);
		expect(reads).toBe(1);
		expect(snapshots.row).toBeDefined();
	});

	it("propagates the failure for an unknown event and keeps the snapshot", async () => {
		snapshots.row = snapshotAtTwo();
		const unknown = createDomainEvent("OrderTeleported", {}, identity);
		await eventStore.append(identity, [unknown as unknown as OrderEvent], {
			expectedVersion: 3,
		});

		await expect(
			findOrderById({ eventStore, snapshots }, id),
		).rejects.toMatchObject({ code: "MISSING_FOLD" });
		expect(snapshots.row).toBeDefined();
	});

	it("propagates a failed discard after the full replay", async () => {
		const deleteFailed = new Error("snapshot store unavailable");
		snapshots.row = { ...snapshotAtTwo(), version: -1 as Version };
		snapshots.delete = async () => {
			throw deleteFailed;
		};

		await expect(findOrderById({ eventStore, snapshots }, id)).rejects.toBe(
			deleteFailed,
		);
	});
});
