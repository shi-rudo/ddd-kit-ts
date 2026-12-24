import {
	type DomainEvent,
	defineSnapshotModel,
	EventSourcedAggregate,
	type EventStreamReader,
	type Id,
	isInfrastructureErrorLike,
	type KitErrorCode,
	readStreamPages,
	reconstituteAggregateFromSnapshot,
	reconstituteAggregateFromStreamPages,
	type SnapshotStore,
	type UnstampedDomainEventOf,
	type Version,
} from "../../src";

export type OrderId = Id<"OrderId">;
export type OrderPlaced = DomainEvent<"OrderPlaced", { customer: string }>;
export type OrderItemAdded = DomainEvent<"OrderItemAdded", { sku: string }>;
export type OrderEvent = OrderPlaced | OrderItemAdded;

export interface OrderState {
	readonly customer: string;
	readonly skus: ReadonlyArray<string>;
}

export class Order extends EventSourcedAggregate<
	OrderState,
	OrderId,
	OrderEvent
> {
	protected readonly aggregateType = "Order";

	static place(id: OrderId, customer: string): Order {
		const order = Order.reconstitute(id);
		order.apply(order.createEvent("OrderPlaced", { customer }));
		return order;
	}

	static reconstitute(id: OrderId): Order {
		return new Order(id, { customer: "", skus: [] });
	}

	static reconstituteFromSnapshot(
		id: OrderId,
		state: OrderState,
		version: Version,
	): Order {
		const order = new Order(id, state, { trustInitialState: true });
		order.markReconstituted(version);
		return order;
	}

	get contents(): OrderState {
		return this.state;
	}

	addItem(sku: string): void {
		this.apply(this.createEvent("OrderItemAdded", { sku }));
	}

	protected readonly folds = {
		OrderPlaced: (
			state: OrderState,
			event: UnstampedDomainEventOf<OrderPlaced>,
		): OrderState => ({ ...state, customer: event.payload.customer }),
		OrderItemAdded: (
			state: OrderState,
			event: UnstampedDomainEventOf<OrderItemAdded>,
		): OrderState => ({
			...state,
			skus: [...state.skus, event.payload.sku],
		}),
	};
}

export const orderSnapshots = defineSnapshotModel({
	aggregateType: "Order",
	schemaVersion: 2,
	capture: (order: Order): OrderState => order.contents,
	reconstitute: (id: OrderId, state: OrderState, version) =>
		Order.reconstituteFromSnapshot(id, state, version),
});

export interface OrderStores {
	readonly eventStore: EventStreamReader<OrderEvent>;
	readonly snapshots: SnapshotStore;
}

async function replayFromZero(
	{ eventStore }: OrderStores,
	id: OrderId,
): Promise<Order | null> {
	const read = await readStreamPages(
		eventStore,
		{ aggregateType: "Order", aggregateId: id },
		{ limit: 256 },
	);
	if (!read.reachable) return null;

	const loaded = await reconstituteAggregateFromStreamPages(
		() => Order.reconstitute(id),
		read,
	);
	if (loaded.isErr()) throw loaded.error;
	return loaded.value;
}

// #region find-order-by-id
const SNAPSHOT_DISCARD_CODES: ReadonlySet<string> = new Set<KitErrorCode>([
	"SNAPSHOT_SCHEMA_MISMATCH",
	"SNAPSHOT_CORRUPTED",
]);

export async function findOrderById(
	stores: OrderStores,
	id: OrderId,
): Promise<Order | null> {
	const { eventStore, snapshots } = stores;
	const identity = { aggregateType: "Order", aggregateId: id };
	const discardSnapshotAndReplay = async (): Promise<Order | null> => {
		const replayed = await replayFromZero(stores, id);
		await snapshots.delete(identity);
		return replayed;
	};

	const snapshot = await snapshots.load(identity);
	if (snapshot === undefined) return replayFromZero(stores, id);

	let restored: Order;
	try {
		restored = reconstituteAggregateFromSnapshot(orderSnapshots, id, snapshot);
	} catch (error) {
		if (
			isInfrastructureErrorLike(error) &&
			SNAPSHOT_DISCARD_CODES.has(error.code)
		) {
			return discardSnapshotAndReplay();
		}
		throw error;
	}

	const read = await readStreamPages(eventStore, identity, {
		fromVersion: restored.version,
		fromEventId: snapshot.lastEventId,
		limit: 256,
	});
	if (!read.reachable) return discardSnapshotAndReplay();

	const caughtUp = await reconstituteAggregateFromStreamPages(
		() => restored,
		read,
	);
	if (caughtUp.isErr()) return discardSnapshotAndReplay();
	return caughtUp.value;
}
// #endregion find-order-by-id
