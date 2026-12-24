import { describe, expect, it } from "vite-plus/test";
import {
	createDomainEvent,
	type DomainEvent,
} from "../../domain/event/domain-event";
import {
	InMemoryCapacityExceededError,
	type KitWiringError,
} from "../../errors/kit-errors";
import { InMemoryTransactionScope } from "../../persistence/repository/adapters/in-memory-transaction-scope";
import type { EventCommitCandidate } from "../committed-event";
import { InMemoryOutbox, outboxWriterAcceptingEventLoss } from "./outbox";
import type { FailedOutboxDelivery, OutboxPostponement } from "./ports";

type OrderCreated = DomainEvent<"OrderCreated", { orderId: string }>;

function candidate(
	event: OrderCreated,
	aggregateVersion = 1,
): EventCommitCandidate<OrderCreated> {
	return {
		event,
		source: {
			aggregateId: event.aggregateId ?? event.payload.orderId,
			aggregateType: event.aggregateType ?? "Order",
		},
		position: {
			aggregateVersion,
			commitSequence: 0,
			commitSize: 1,
		},
	};
}

const failedWithoutDelay = (message: string): FailedOutboxDelivery => ({
	error: new Error(message),
	redeliveryDelayMs: 0,
});

describe("InMemoryOutbox with a malformed candidate", () => {
	const orderEvent = (eventId: string) =>
		createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ eventId, aggregateId: "o-1", aggregateType: "Order" },
		);

	it("rejects a candidate whose source or position has the wrong type", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = orderEvent("evt-1");
		const badSource = {
			event,
			source: { aggregateType: "Order", aggregateId: 1 as unknown as string },
			position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
		};
		const badPosition = {
			event,
			source: { aggregateType: "Order", aggregateId: "o-1" },
			position: {
				aggregateVersion: "1" as unknown as number,
				commitSequence: 0,
				commitSize: 1,
			},
		};

		await expect(outbox.add([badSource])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		await expect(outbox.add([badPosition])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		expect(await outbox.getPending()).toEqual([]);
	});

	it.each([
		["aggregateVersion NaN", { aggregateVersion: Number.NaN }],
		[
			"aggregateVersion Infinity",
			{ aggregateVersion: Number.POSITIVE_INFINITY },
		],
		["a negative aggregateVersion", { aggregateVersion: -1 }],
		["a fractional aggregateVersion", { aggregateVersion: 1.5 }],
		["a negative commitSequence", { commitSequence: -1 }],
		["a commitSequence at commitSize", { commitSequence: 1, commitSize: 1 }],
		["commitSize 0", { commitSequence: 0, commitSize: 0 }],
	])("rejects a position with %s", async (_case, override) => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const malformed = {
			event: orderEvent("evt-1"),
			source: { aggregateType: "Order", aggregateId: "o-1" },
			position: {
				aggregateVersion: 1,
				commitSequence: 0,
				commitSize: 1,
				...override,
			},
		};

		await expect(outbox.add([malformed])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		expect(await outbox.getPending()).toEqual([]);
	});

	it.each([
		["an eventId of undefined", { eventId: undefined }],
		["a numeric eventId", { eventId: 1 }],
		["a numeric type", { type: 1 }],
	])("rejects an event with %s", async (_case, override) => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = { ...orderEvent("evt-1"), ...override };

		await expect(
			outbox.add([candidate(event as unknown as OrderCreated, 1)]),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(await outbox.getPending()).toEqual([]);
	});

	it.each([
		["a null candidate", () => null],
		[
			"a null event",
			() => ({ ...candidate(orderEvent("evt-1")), event: null }),
		],
		[
			"an undefined source",
			() => ({ ...candidate(orderEvent("evt-1")), source: undefined }),
		],
		[
			"a null position",
			() => ({ ...candidate(orderEvent("evt-1")), position: null }),
		],
	])("rejects %s with EVENT_COLLECTION_FAILED", async (_case, malformed) => {
		const outbox = new InMemoryOutbox<OrderCreated>();

		await expect(
			outbox.add([
				malformed() as unknown as EventCommitCandidate<OrderCreated>,
			]),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(await outbox.getPending()).toEqual([]);
	});

	it("names the event type when it rejects a candidate", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const malformed = {
			...candidate(orderEvent("evt-1")),
			position: {
				aggregateVersion: Number.NaN,
				commitSequence: 0,
				commitSize: 1,
			},
		};

		await expect(outbox.add([malformed])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
			details: { eventType: "OrderCreated" },
		});
	});
});

describe("InMemoryOutbox in an InMemoryTransactionScope", () => {
	const orderEvent = (eventId: string, orderId = "o-1") =>
		createDomainEvent(
			"OrderCreated",
			{ orderId },
			{ eventId, aggregateId: orderId, aggregateType: "Order" },
		);
	const failed = (work: Promise<unknown>) =>
		work.then(
			() => "committed",
			(error: unknown) => error,
		);

	async function holdOpen(
		scope: InMemoryTransactionScope,
		work: () => Promise<void>,
	): Promise<{ commit(): Promise<void> }> {
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let workDone!: () => void;
		const workFinished = new Promise<void>((resolve) => {
			workDone = resolve;
		});
		const transaction = scope.transactional(async () => {
			await work();
			workDone();
			await released;
		});
		await workFinished;
		return {
			commit: async () => {
				release();
				await transaction;
			},
		};
	}
	const pendingIds = async (outbox: InMemoryOutbox<OrderCreated>) =>
		(await outbox.getPending()).map((record) => record.event.eventId);

	it("hides the records of an open transaction from getPending until the commit", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);
		await scope.transactional(() =>
			outbox.add([candidate(orderEvent("evt-1", "o-1"), 1)]),
		);

		const transaction = await holdOpen(scope, () =>
			outbox.add([candidate(orderEvent("evt-2", "o-2"), 1)]),
		);
		const duringTransaction = await pendingIds(outbox);
		await transaction.commit();

		expect(duringTransaction).toEqual(["evt-1"]);
		expect(await pendingIds(outbox)).toEqual(["evt-1", "evt-2"]);
	});

	it("hides a dead letter that an open transaction requeued", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({ maxDeliveryAttempts: 1 });
		const scope = new InMemoryTransactionScope([outbox]);
		const event = orderEvent("evt-1");
		await scope.transactional(() => outbox.add([candidate(event, 1)]));
		await outbox.markFailed(
			{ dispatchId: "evt-1" },
			failedWithoutDelay("broker down"),
		);

		const transaction = await holdOpen(scope, () =>
			outbox.requeueDeadLetters(["evt-1"]),
		);
		const duringTransaction = await pendingIds(outbox);
		await transaction.commit();

		expect(duringTransaction).toEqual([]);
		expect(await pendingIds(outbox)).toEqual(["evt-1"]);
	});

	it("returns the committed copy of a record that an open transaction refreshed", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);
		const first = orderEvent("evt-1");
		await outbox.add([candidate(first, 1)]);
		await outbox.add([candidate(orderEvent("evt-2"), 2)]);

		const transaction = await holdOpen(scope, () =>
			outbox.add([candidate(first, 3)]),
		);
		const duringTransaction = await outbox.getPending();
		await transaction.commit();
		const afterCommit = await outbox.getPending();

		expect(
			duringTransaction.map((record) => [
				record.event.eventId,
				record.position.aggregateVersion,
			]),
		).toEqual([
			["evt-1", 1],
			["evt-2", 2],
		]);
		expect(
			afterCommit.map((record) => [
				record.event.eventId,
				record.position.aggregateVersion,
			]),
		).toEqual([
			["evt-1", 3],
			["evt-2", 2],
		]);
	});

	it("keeps a committed record visible when an open transaction retries it exactly", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);
		const first = orderEvent("evt-1");
		await scope.transactional(() => outbox.add([candidate(first, 1)]));
		await scope.transactional(() =>
			outbox.add([candidate(orderEvent("evt-2"), 2)]),
		);

		const transaction = await holdOpen(scope, () =>
			outbox.add([candidate(first, 1)]),
		);
		const duringTransaction = await pendingIds(outbox);
		await transaction.commit();

		expect(duringTransaction).toEqual(["evt-1", "evt-2"]);
	});

	async function afterBeginAndOutsideWrite(
		scope: InMemoryTransactionScope,
		outsideWrite: () => Promise<unknown>,
		transactionWrite: () => Promise<void>,
	) {
		let began!: () => void;
		const transactionBegan = new Promise<void>((resolve) => {
			began = resolve;
		});
		let outsideWritten!: () => void;
		const outsideWriteDone = new Promise<void>((resolve) => {
			outsideWritten = resolve;
		});
		let written!: () => void;
		const transactionWritten = new Promise<void>((resolve) => {
			written = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const transaction = scope.transactional(async () => {
			began();
			await outsideWriteDone;
			await transactionWrite();
			written();
			await released;
		});
		await transactionBegan;
		await outsideWrite();
		outsideWritten();
		await transactionWritten;
		return {
			commit: async () => {
				release();
				await transaction;
			},
		};
	}

	it("reports the attempts of a failure report made after the transaction began", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({ maxDeliveryAttempts: 5 });
		const scope = new InMemoryTransactionScope([outbox]);
		const event = orderEvent("evt-1");
		await scope.transactional(() => outbox.add([candidate(event, 1)]));

		const transaction = await afterBeginAndOutsideWrite(
			scope,
			() =>
				outbox.markFailed(
					{ dispatchId: "evt-1" },
					failedWithoutDelay("broker down"),
				),
			() => outbox.add([candidate(event, 1)]),
		);
		const duringTransaction = await outbox.getPending();
		await transaction.commit();

		expect(duringTransaction).toMatchObject([
			{ dispatchId: "evt-1", attempts: 1 },
		]);
	});

	it("skips a record that a dispatcher dead-lettered before the transaction requeued it", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({ maxDeliveryAttempts: 1 });
		const scope = new InMemoryTransactionScope([outbox]);
		const event = orderEvent("evt-1");
		await scope.transactional(() => outbox.add([candidate(event, 1)]));

		const transaction = await afterBeginAndOutsideWrite(
			scope,
			() =>
				outbox.markFailed(
					{ dispatchId: "evt-1" },
					failedWithoutDelay("poison"),
				),
			() => outbox.requeueDeadLetters(["evt-1"]),
		);
		const duringTransaction = await pendingIds(outbox);
		await transaction.commit();

		expect(duringTransaction).toEqual([]);
		expect(await pendingIds(outbox)).toEqual(["evt-1"]);
	});

	it("skips a record that a dispatcher dead-lettered after the first write when the transaction requeues it", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({ maxDeliveryAttempts: 1 });
		const scope = new InMemoryTransactionScope([outbox]);
		const event = orderEvent("evt-1");
		await scope.transactional(() => outbox.add([candidate(event, 1)]));
		let firstWritten!: () => void;
		const firstWrite = new Promise<void>((resolve) => {
			firstWritten = resolve;
		});
		let deadLettered!: () => void;
		const deadLetter = new Promise<void>((resolve) => {
			deadLettered = resolve;
		});
		let secondWritten!: () => void;
		const secondWrite = new Promise<void>((resolve) => {
			secondWritten = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const transaction = scope.transactional(async () => {
			await outbox.add([candidate(event, 1)]);
			firstWritten();
			await deadLetter;
			await outbox.requeueDeadLetters(["evt-1"]);
			secondWritten();
			await released;
		});
		await firstWrite;

		await outbox.markFailed(
			{ dispatchId: "evt-1" },
			failedWithoutDelay("poison"),
		);
		deadLettered();
		await secondWrite;
		const duringTransaction = await pendingIds(outbox);
		release();
		await transaction;

		expect(duringTransaction).toEqual([]);
	});

	it("leaves no record and no cursor change after a rolled-back add", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);
		const event = orderEvent("evt-1");

		await failed(
			scope.transactional(async () => {
				await outbox.add([candidate(event, 1)]);
				throw new Error("commit failed");
			}),
		);
		await outbox.add([candidate(orderEvent("evt-2"), 1)]);

		const pending = await outbox.getPending();
		expect(pending.map((record) => record.event.eventId)).toEqual(["evt-2"]);
		expect(pending[0]?.position.previousEventfulAggregateVersion).toBeNull();
	});

	it("leaves the source open after a rolled-back endEventSources", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);
		await outbox.add([candidate(orderEvent("evt-1"), 1)]);

		await failed(
			scope.transactional(async () => {
				await outbox.endEventSources([
					{ aggregateType: "Order", aggregateId: "o-1" },
				]);
				throw new Error("commit failed");
			}),
		);
		await outbox.add([candidate(orderEvent("evt-2"), 2)]);

		expect(
			(await outbox.getPending()).map((record) => record.event.eventId),
		).toEqual(["evt-1", "evt-2"]);
	});

	it("restores a pending record that a rolled-back add refreshed", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);
		const event = orderEvent("evt-1");
		await outbox.add([candidate(event, 1)]);

		await failed(
			scope.transactional(async () => {
				await outbox.add([candidate(event, 2)]);
				throw new Error("commit failed");
			}),
		);

		const [record] = await outbox.getPending();
		expect(record?.position.aggregateVersion).toBe(1);
	});

	it("keeps the writes of a transaction that succeeds", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const scope = new InMemoryTransactionScope([outbox]);

		await scope.transactional(async () => {
			await outbox.add([candidate(orderEvent("evt-1"), 1)]);
		});

		expect(
			(await outbox.getPending()).map((record) => record.event.eventId),
		).toEqual(["evt-1"]);
	});
});

describe("InMemoryOutbox", () => {
	describe("batch atomicity", () => {
		it("rejects a stale-head batch atomically without leaking earlier candidates", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const head = createDomainEvent("OrderCreated", { orderId: "o-b" });
			await outbox.add([candidate(head, 6)]);

			// The pre-validation must reject the whole batch: without it, the
			// main loop inserts the fresh candidate first and only then throws
			// for the stale one, leaving a pending event for a commit the
			// caller rolled back.
			const fresh = createDomainEvent("OrderCreated", { orderId: "o-a" });
			const stale = createDomainEvent("OrderCreated", { orderId: "o-b" });
			await expect(
				outbox.add([candidate(fresh), candidate(stale, 4)]),
			).rejects.toThrow(/stale/);

			const pending = await outbox.getPending();
			expect(pending.map((record) => record.event.eventId)).toEqual([
				head.eventId,
			]);
		});
	});

	describe("capacity", () => {
		it("rejects an oversized batch atomically and releases record capacity after acknowledgement", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({ maxRecords: 1 });
			const first = createDomainEvent("OrderCreated", { orderId: "o-1" });
			const second = createDomainEvent("OrderCreated", { orderId: "o-2" });

			await expect(
				outbox.add([candidate(first), candidate(second)]),
			).rejects.toMatchObject({
				code: "IN_MEMORY_CAPACITY_EXCEEDED",
				store: "InMemoryOutbox",
				resource: "records",
				limit: 1,
				current: 0,
				attempted: 2,
			});
			expect(await outbox.getPending()).toEqual([]);

			await outbox.add([candidate(first)]);
			await expect(outbox.add([candidate(first)])).resolves.toBeUndefined();
			await outbox.markDispatched([first.eventId]);
			await expect(outbox.add([candidate(second)])).resolves.toBeUndefined();
		});

		it("counts a dead letter as the same record and permits requeue at capacity", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxRecords: 1,
				maxDeliveryAttempts: 1,
			});
			const event = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(event)]);

			await outbox.markFailed(
				{ dispatchId: event.eventId },
				failedWithoutDelay("poison"),
			);
			expect(await outbox.deadLetters()).toHaveLength(1);
			await expect(outbox.add([candidate(event)])).resolves.toBeUndefined();
			await outbox.requeueDeadLetters([event.eventId]);
			expect(await outbox.deadLetters()).toEqual([]);
			expect(await outbox.getPending()).toHaveLength(1);
		});

		it("rejects a new source atomically while allowing the existing source to advance", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxRecords: 2,
				maxSources: 1,
			});
			const forSource = (eventId: string, aggregateId: string) =>
				createDomainEvent(
					"OrderCreated",
					{ orderId: aggregateId },
					{ eventId, aggregateType: "Order", aggregateId },
				);
			const first = forSource("evt-o1-1", "o-1");
			const next = forSource("evt-o1-2", "o-1");
			const foreign = forSource("evt-o2-1", "o-2");
			await outbox.add([candidate(first, 1)]);
			await outbox.markDispatched([first.eventId]);

			await expect(
				outbox.add([candidate(next, 2), candidate(foreign, 1)]),
			).rejects.toBeInstanceOf(InMemoryCapacityExceededError);
			expect(await outbox.getPending()).toEqual([]);

			await expect(outbox.add([candidate(next, 2)])).resolves.toBeUndefined();
			await expect(outbox.add([candidate(foreign, 1)])).rejects.toMatchObject({
				resource: "sources",
				limit: 1,
				current: 1,
				attempted: 1,
			});
		});

		it.each([
			["maxRecords", 0],
			["maxRecords", -1],
			["maxRecords", 1.5],
			["maxRecords", Number.MAX_SAFE_INTEGER + 1],
			["maxSources", 0],
			["maxSources", -1],
			["maxSources", 1.5],
			["maxSources", Number.MAX_SAFE_INTEGER + 1],
		] as const)("rejects invalid %s capacity %s", (name, value) => {
			expect(() => new InMemoryOutbox({ [name]: value })).toThrow(RangeError);
		});
	});

	it("stores the committed envelope while exposing its bare event in the record", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = createDomainEvent("OrderCreated", { orderId: "o-1" });
		const message = candidate(event, 4);

		await outbox.add([message]);

		const [record] = await outbox.getPending();
		expect(record).toMatchObject({
			dispatchId: event.eventId,
			event,
			source: message.source,
			position: {
				aggregateVersion: 4,
				commitSequence: 0,
				commitSize: 1,
				previousEventfulAggregateVersion: null,
			},
		});
	});

	it("defensively owns source and position after add", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = createDomainEvent("OrderCreated", { orderId: "o-1" });
		const message = candidate(event, 4);

		await outbox.add([message]);
		(message.source as { aggregateId: string }).aggregateId = "tampered";
		(message.position as { aggregateVersion: number }).aggregateVersion = 99;

		const [record] = await outbox.getPending();
		expect(record?.source.aggregateId).toBe("o-1");
		expect(record?.position.aggregateVersion).toBe(4);
	});

	describe("eventId collisions across aggregate sources", () => {
		const eventFor = (
			eventId: string,
			aggregateType: string,
			aggregateId: string,
		) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: aggregateId },
				{ eventId, aggregateType, aggregateId },
			);

		it("rejects a pending collision without replacing the record or advancing the foreign source", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const original = eventFor("evt-collision", "Order", "o-1");
			const collision = eventFor("evt-collision", "Invoice", "i-1");
			await outbox.add([candidate(original, 1)]);

			await expect(outbox.add([candidate(collision, 1)])).rejects.toMatchObject(
				{ code: "EVENT_COLLECTION_FAILED" },
			);

			const foreignNext = eventFor("evt-invoice-next", "Invoice", "i-1");
			await outbox.add([candidate(foreignNext, 2)]);
			const pending = await outbox.getPending();
			expect(pending).toHaveLength(2);
			expect(pending[0]).toMatchObject({
				event: original,
				source: { aggregateType: "Order", aggregateId: "o-1" },
			});
			expect(pending[1]).toMatchObject({
				event: foreignNext,
				source: { aggregateType: "Invoice", aggregateId: "i-1" },
				position: { previousEventfulAggregateVersion: null },
			});
		});

		it("rejects a dead-letter collision without requeueing the recorded event", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const original = eventFor("evt-collision", "Order", "o-1");
			const collision = eventFor("evt-collision", "Invoice", "i-1");
			await outbox.add([candidate(original)]);
			await outbox.markFailed(
				{ dispatchId: original.eventId },
				failedWithoutDelay("poison"),
			);

			await expect(outbox.add([candidate(collision)])).rejects.toMatchObject({
				code: "EVENT_COLLECTION_FAILED",
			});

			expect(await outbox.getPending()).toEqual([]);
			expect(await outbox.deadLetters()).toMatchObject([
				{
					event: original,
					source: { aggregateType: "Order", aggregateId: "o-1" },
				},
			]);
		});

		it("rejects a collision covered by a retained dispatched receipt", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const original = eventFor("evt-collision", "Order", "o-1");
			const collision = eventFor("evt-collision", "Invoice", "i-1");
			await outbox.add([candidate(original)]);
			await outbox.markDispatched([original.eventId]);

			await expect(outbox.add([candidate(collision)])).rejects.toMatchObject({
				code: "EVENT_COLLECTION_FAILED",
			});

			expect(await outbox.getPending()).toEqual([]);
		});
	});

	describe("event identity at one qualified source position", () => {
		const eventAt = (eventId: string, aggregateVersion: number) =>
			candidate(
				createDomainEvent(
					"OrderCreated",
					{ orderId: "o-position" },
					{
						eventId,
						aggregateId: "o-position",
						aggregateType: "Order",
					},
				),
				aggregateVersion,
			);

		it("rejects a different eventId at an occupied position without changing records or the source head", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const original = eventAt("evt-position-original", 1);
			const collision = eventAt("evt-position-collision", 1);

			await outbox.add([original]);
			await expect(outbox.add([collision])).rejects.toMatchObject({
				code: "EVENT_COLLECTION_FAILED",
			});

			const next = eventAt("evt-position-next", 2);
			await outbox.add([next]);
			const pending = await outbox.getPending();
			expect(pending.map(({ event }) => event.eventId)).toEqual([
				original.event.eventId,
				next.event.eventId,
			]);
			expect(pending[1]?.position.previousEventfulAggregateVersion).toBe(1);
		});

		it("rejects an intra-add position collision atomically", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const original = eventAt("evt-intra-add-original", 1);
			const collision = eventAt("evt-intra-add-collision", 1);

			await expect(outbox.add([original, collision])).rejects.toMatchObject({
				code: "EVENT_COLLECTION_FAILED",
			});
			expect(await outbox.getPending()).toEqual([]);

			const afterRejectedBatch = eventAt("evt-after-rejected-batch", 2);
			await outbox.add([afterRejectedBatch]);
			const [record] = await outbox.getPending();
			expect(record?.position.previousEventfulAggregateVersion).toBeNull();
		});

		it("rejects moving a pending eventId to another sequence of the same commit", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const original = {
				...eventAt("evt-pending-position", 1),
				position: {
					aggregateVersion: 1,
					commitSequence: 0,
					commitSize: 2,
				},
			};
			await outbox.add([original]);

			await expect(
				outbox.add([
					{
						...original,
						position: { ...original.position, commitSequence: 1 },
					},
				]),
			).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

			const [record] = await outbox.getPending();
			expect(record?.position.commitSequence).toBe(0);
		});
	});

	it("derives the predecessor from the last eventful source commit, not the aggregate OCC baseline", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const first = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "Order" },
		);
		await outbox.add([candidate(first, 1)]);
		await outbox.markDispatched([first.eventId]);

		// Aggregate v2 was persisted without an event. The next eventful
		// commit is v3, but its predecessor in the EVENT source is still v1.
		const afterStateOnlySave = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "Order" },
		);
		await outbox.add([candidate(afterStateOnlySave, 3)]);

		const [record] = await outbox.getPending();
		expect(record?.position.previousEventfulAggregateVersion).toBe(1);
	});

	it("treats the first event after state-only persistence as event-source genesis", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const firstEvent = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ aggregateId: "o-1", aggregateType: "Order" },
		);

		// Aggregate v1 was persisted without an event; its first eventful
		// commit therefore has no event-source predecessor even though it is v2.
		await outbox.add([candidate(firstEvent, 2)]);

		const [record] = await outbox.getPending();
		expect(record?.position.previousEventfulAggregateVersion).toBeNull();
	});

	it("dedupes a recently dispatched eventId without rewinding the source head", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const first = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ eventId: "evt-v1", aggregateId: "o-1", aggregateType: "Order" },
		);
		const second = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ eventId: "evt-v2", aggregateId: "o-1", aggregateType: "Order" },
		);
		const third = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ eventId: "evt-v3", aggregateId: "o-1", aggregateType: "Order" },
		);
		await outbox.add([candidate(first, 1)]);
		await outbox.markDispatched([first.eventId]);
		await outbox.add([candidate(second, 2)]);
		await outbox.markDispatched([second.eventId]);

		await outbox.add([candidate(first, 1)]);
		expect(await outbox.getPending()).toEqual([]);

		await outbox.add([candidate(third, 3)]);
		const [record] = await outbox.getPending();
		expect(record?.event.eventId).toBe("evt-v3");
		expect(record?.position.previousEventfulAggregateVersion).toBe(2);
	});

	it("rejects a retained dispatched eventId with a different commit position", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-dispatched-receipt" },
			{
				eventId: "evt-dispatched-receipt",
				aggregateId: "o-dispatched-receipt",
				aggregateType: "Order",
			},
		);
		await outbox.add([candidate(event, 1)]);
		await outbox.markDispatched([event.eventId]);

		await expect(outbox.add([candidate(event, 2)])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		expect(await outbox.getPending()).toEqual([]);
	});

	it("preflights a late contradictory retry before mutating earlier batch entries", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-atomic-receipt" },
				{
					eventId,
					aggregateId: "o-atomic-receipt",
					aggregateType: "Order",
				},
			);
		const retained = event("evt-retained-receipt");
		await outbox.add([candidate(retained, 1)]);
		await outbox.markDispatched([retained.eventId]);

		const fresh = candidate(event("evt-fresh-prefix"), 2);
		const contradictoryRetry = candidate(retained, 2);
		await expect(
			outbox.add([
				{
					...fresh,
					position: { ...fresh.position, commitSequence: 0, commitSize: 2 },
				},
				{
					...contradictoryRetry,
					position: {
						...contradictoryRetry.position,
						commitSequence: 1,
						commitSize: 2,
					},
				},
			]),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

		expect(await outbox.getPending()).toEqual([]);
		const successor = event("evt-successor-after-rejection");
		await outbox.add([candidate(successor, 2)]);
		const [record] = await outbox.getPending();
		expect(record?.position.previousEventfulAggregateVersion).toBe(1);
	});

	it("rejects a batch-local eventId reassignment before mutating pending records or the source head", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-batch-self-collision" },
				{
					eventId,
					aggregateId: "o-batch-self-collision",
					aggregateType: "Order",
				},
			);
		const repeated = event("evt-batch-self-collision");
		const first = {
			...candidate(repeated, 1),
			position: {
				aggregateVersion: 1,
				commitSequence: 0,
				commitSize: 2,
			},
		};
		const reassigned = {
			...first,
			position: { ...first.position, commitSequence: 1 },
		};

		await expect(outbox.add([first, reassigned])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		expect(await outbox.getPending()).toEqual([]);

		await outbox.add([candidate(event("evt-after-self-collision"), 2)]);
		const [record] = await outbox.getPending();
		expect(record?.position.previousEventfulAggregateVersion).toBeNull();
	});

	it("keeps an exact batch-local eventId repetition idempotent", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-exact-batch-retry" },
			{
				eventId: "evt-exact-batch-retry",
				aggregateId: "o-exact-batch-retry",
				aggregateType: "Order",
			},
		);
		const exact = candidate(event, 1);

		await outbox.add([
			exact,
			{
				...exact,
				source: { ...exact.source },
				position: { ...exact.position },
			},
		]);

		expect(await outbox.getPending()).toMatchObject([
			{
				event,
				position: {
					aggregateVersion: 1,
					commitSequence: 0,
					commitSize: 1,
					previousEventfulAggregateVersion: null,
				},
			},
		]);
	});

	it("does not re-queue a dispatched event at the source head after its receipt was evicted", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({
			maxRetainedDispatchedEventIds: 1,
		});
		const dispatched = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-1" },
			{ eventId: "evt-o1-v1", aggregateId: "o-1", aggregateType: "Order" },
		);
		const other = createDomainEvent(
			"OrderCreated",
			{ orderId: "o-2" },
			{ eventId: "evt-o2-v1", aggregateId: "o-2", aggregateType: "Order" },
		);
		await outbox.add([candidate(dispatched, 1)]);
		await outbox.markDispatched([dispatched.eventId]);
		await outbox.add([candidate(other, 1)]);
		await outbox.markDispatched([other.eventId]);

		await outbox.add([candidate(dispatched, 1)]);

		expect(await outbox.getPending()).toEqual([]);
	});

	it("accepts a batch of exact retries whose receipts partly expired, without leaking a new event on failure", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({
			maxRetainedDispatchedEventIds: 1,
		});
		const event = (eventId: string, orderId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId },
				{ eventId, aggregateId: orderId, aggregateType: "Order" },
			);
		const a = event("evt-a", "o-a");
		const c = event("evt-c", "o-b");
		const d = event("evt-d", "o-b");
		const n = event("evt-n", "o-n");
		await outbox.add([candidate(a, 1)]);
		await outbox.markDispatched([a.eventId]);
		await outbox.add([candidate(c, 2)]);
		await outbox.markDispatched([c.eventId]);
		await outbox.add([candidate(d, 3)]);

		await outbox.add([candidate(n, 1), candidate(a, 1), candidate(c, 2)]);

		expect(
			(await outbox.getPending()).map((record) => record.event.eventId),
		).toEqual(["evt-d", "evt-n"]);
	});

	it.each([
		["the retry first", ["retry", "next"]],
		["the retry last", ["next", "retry"]],
	] as const)(
		"dedupes a retry at the source head with %s in the batch",
		async (_order, order) => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxRetainedDispatchedEventIds: 1,
			});
			const event = (eventId: string, orderId: string) =>
				createDomainEvent(
					"OrderCreated",
					{ orderId },
					{ eventId, aggregateId: orderId, aggregateType: "Order" },
				);
			const retry = event("evt-a1", "o-a");
			const evicting = event("evt-b1", "o-b");
			const next = event("evt-a2", "o-a");
			await outbox.add([candidate(retry, 1)]);
			await outbox.markDispatched([retry.eventId]);
			await outbox.add([candidate(evicting, 1)]);
			await outbox.markDispatched([evicting.eventId]);
			const byName = {
				retry: candidate(retry, 1),
				next: candidate(next, 2),
			};

			await outbox.add(order.map((name) => byName[name]));

			const pending = await outbox.getPending();
			expect(pending.map((record) => record.event.eventId)).toEqual(["evt-a2"]);
			expect(pending[0]?.position.previousEventfulAggregateVersion).toBe(1);
		},
	);

	it("accepts the same batch twice after the receipt of its head event expired", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({
			maxRetainedDispatchedEventIds: 1,
		});
		const event = (eventId: string, orderId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId },
				{ eventId, aggregateId: orderId, aggregateType: "Order" },
			);
		const x = event("evt-x", "o-a");
		const other = event("evt-o", "o-b");
		const y = event("evt-y", "o-a");
		await outbox.add([candidate(x, 5)]);
		await outbox.markDispatched([x.eventId]);
		await outbox.add([candidate(other, 1)]);
		await outbox.markDispatched([other.eventId]);
		const batch = [candidate(x, 5), candidate(y, 6)];

		await outbox.add(batch);
		await outbox.add(batch);

		expect(
			(await outbox.getPending()).map((record) => record.event.eventId),
		).toEqual(["evt-y"]);
	});

	it("names a re-created identity as a cause when a new event takes an owned source position", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId, aggregateId: "o-1", aggregateType: "Order" },
			);
		await outbox.add([candidate(event("evt-removed-v1"), 1)]);

		const rejection = await outbox
			.add([candidate(event("evt-recreated-v1"), 1)])
			.then(
				() => "accepted",
				(error: unknown) => error,
			);

		expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(
			(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
		).toMatch(/removed and created again under the same identity/);
	});

	it("names both causes when a retry with an expired receipt reaches an ended source below its head", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({
			maxRetainedDispatchedEventIds: 1,
		});
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId, aggregateId: "o-1", aggregateType: "Order" },
			);
		const first = event("evt-v1");
		const second = event("evt-v2");
		await outbox.add([candidate(first, 1)]);
		await outbox.markDispatched([first.eventId]);
		await outbox.add([candidate(second, 2)]);
		await outbox.markDispatched([second.eventId]);
		await outbox.endEventSources([
			{ aggregateType: "Order", aggregateId: "o-1" },
		]);

		const rejection = await outbox.add([candidate(first, 1)]).then(
			() => "accepted",
			(error: unknown) => error,
		);

		expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(
			(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
		).toMatch(/receipt/);
		expect(
			(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
		).toMatch(/removed and created again/);
	});

	it("names a re-created identity as a cause when a new event of an ended source takes an owned head position with another commit size", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId, aggregateId: "o-1", aggregateType: "Order" },
			);
		await outbox.add([candidate(event("evt-removed-v1"), 1)]);
		await outbox.endEventSources([
			{ aggregateType: "Order", aggregateId: "o-1" },
		]);
		const recreated = {
			...candidate(event("evt-recreated-v1"), 1),
			position: { aggregateVersion: 1, commitSequence: 0, commitSize: 2 },
		};

		const rejection = await outbox.add([recreated]).then(
			() => "accepted",
			(error: unknown) => error,
		);

		expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(
			(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
		).toMatch(/removed and created again under the same identity/);
	});

	it("names a re-created identity as a cause when a new event lands below the source head", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId, aggregateId: "o-1", aggregateType: "Order" },
			);
		const removed = event("evt-removed-v3");
		await outbox.add([candidate(removed, 3)]);
		await outbox.markDispatched([removed.eventId]);

		const rejection = await outbox
			.add([candidate(event("evt-recreated-v1"), 1)])
			.then(
				() => "accepted",
				(error: unknown) => error,
			);

		expect(rejection).toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		expect(
			(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
		).toMatch(/removed and created again under the same identity/);
		expect(
			(rejection as KitWiringError<"EVENT_COLLECTION_FAILED">).message,
		).toMatch(/new id/);
	});

	it("rejects an evicted stale candidate without changing the source head", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>({
			maxRetainedDispatchedEventIds: 1,
		});
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId, aggregateId: "o-1", aggregateType: "Order" },
			);
		const first = event("evt-v1");
		const second = event("evt-v2");
		const third = event("evt-v3");
		await outbox.add([candidate(first, 1)]);
		await outbox.markDispatched([first.eventId]);
		await outbox.add([candidate(second, 2)]);
		await outbox.markDispatched([second.eventId]);

		await expect(outbox.add([candidate(first, 1)])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		await outbox.add([candidate(third, 3)]);

		const [record] = await outbox.getPending();
		expect(record?.event.eventId).toBe("evt-v3");
		expect(record?.position.previousEventfulAggregateVersion).toBe(2);
	});

	it("rejects a downward pending refresh without changing the record or source head", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const event = (eventId: string) =>
			createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId, aggregateId: "o-1", aggregateType: "Order" },
			);
		const pending = event("evt-pending");
		const next = event("evt-next");
		await outbox.add([candidate(pending, 3)]);

		await expect(outbox.add([candidate(pending, 1)])).rejects.toMatchObject({
			code: "EVENT_COLLECTION_FAILED",
		});
		await outbox.add([candidate(next, 4)]);

		expect(
			(await outbox.getPending()).map((record) => ({
				eventId: record.event.eventId,
				aggregateVersion: record.position.aggregateVersion,
				previousEventfulAggregateVersion:
					record.position.previousEventfulAggregateVersion,
			})),
		).toEqual([
			{
				eventId: "evt-pending",
				aggregateVersion: 3,
				previousEventfulAggregateVersion: null,
			},
			{
				eventId: "evt-next",
				aggregateVersion: 4,
				previousEventfulAggregateVersion: 3,
			},
		]);
	});

	it("getPending returns everything added until something is marked", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const e1 = createDomainEvent("OrderCreated", { orderId: "o-1" });
		const e2 = createDomainEvent("OrderCreated", { orderId: "o-2" });

		await outbox.add([candidate(e1), candidate(e2)]);

		const pending = await outbox.getPending();
		expect(pending).toHaveLength(2);
		expect(pending.map((r) => r.event.payload.orderId)).toEqual(
			expect.arrayContaining(["o-1", "o-2"]),
		);
	});

	it("markDispatched removes only the matching records", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const e1 = createDomainEvent("OrderCreated", { orderId: "o-1" });
		const e2 = createDomainEvent("OrderCreated", { orderId: "o-2" });
		await outbox.add([candidate(e1), candidate(e2)]);

		await outbox.markDispatched([e1.eventId]);

		const pending = await outbox.getPending();
		expect(pending).toHaveLength(1);
		expect(pending[0]?.event.payload.orderId).toBe("o-2");
	});

	it("markDispatched is idempotent on already-marked ids", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
		await outbox.add([candidate(e)]);

		await outbox.markDispatched([e.eventId]);
		// Calling again on the same id must not throw
		await expect(outbox.markDispatched([e.eventId])).resolves.toBeUndefined();
		// Calling with an id that was never in the outbox must not throw
		await expect(
			outbox.markDispatched(["never-existed"]),
		).resolves.toBeUndefined();

		expect(await outbox.getPending()).toHaveLength(0);
	});

	it("getPending respects the optional limit", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		await outbox.add(
			["o-1", "o-2", "o-3"].map((orderId) =>
				candidate(createDomainEvent("OrderCreated", { orderId })),
			),
		);

		const firstTwo = await outbox.getPending(2);
		expect(firstTwo).toHaveLength(2);
	});

	it("getPending with a zero or negative limit returns nothing", async () => {
		const outbox = new InMemoryOutbox<OrderCreated>();
		await outbox.add(
			["o-1", "o-2", "o-3"].map((orderId) =>
				candidate(createDomainEvent("OrderCreated", { orderId })),
			),
		);

		// A dispatcher computing `batchSize - inFlight` can go negative:
		// slice's end-relative indexing must not dispatch the whole backlog.
		expect(await outbox.getPending(0)).toHaveLength(0);
		expect(await outbox.getPending(-1)).toHaveLength(0);
	});

	it("re-adding the same eventId is naturally idempotent", async () => {
		// Re-adds (via at-least-once consumers, transactional outbox-
		// dispatcher retries, etc.) overwrite the existing entry keyed on
		// eventId, so getPending still returns each event exactly once.
		const outbox = new InMemoryOutbox<OrderCreated>();
		const e = createDomainEvent("OrderCreated", { orderId: "o-1" });

		await outbox.add([candidate(e)]);
		await outbox.add([candidate(e)]); // duplicate add

		const pending = await outbox.getPending();
		expect(pending).toHaveLength(1);
		expect(pending[0]?.dispatchId).toBe(e.eventId);
	});

	it("getPending returns records in insertion (commit) order", async () => {
		// The port contract: withCommit promises subscribers per-aggregate
		// causal order; a dispatcher can only honor it when getPending
		// preserves add() order.
		const outbox = new InMemoryOutbox<OrderCreated>();
		const e1 = createDomainEvent("OrderCreated", { orderId: "o-1" });
		const e2 = createDomainEvent("OrderCreated", { orderId: "o-2" });
		const e3 = createDomainEvent("OrderCreated", { orderId: "o-3" });
		await outbox.add([candidate(e1), candidate(e2)]);
		await outbox.add([candidate(e3)]);

		const pending = await outbox.getPending();
		expect(pending.map((r) => r.event.eventId)).toEqual([
			e1.eventId,
			e2.eventId,
			e3.eventId,
		]);
	});

	describe("dispatch tracking (markFailed / deadLetters)", () => {
		it("markFailed increments the record's attempts, visible on getPending", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			await outbox.markFailed(
				{ dispatchId: e.eventId },
				failedWithoutDelay("broker down"),
			);

			const pending = await outbox.getPending();
			expect(pending).toHaveLength(1);
			expect(pending[0]?.attempts).toBe(1);
		});

		it("markFailed rejects a failure report without a string dispatchId", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			const idInPlaceOfTheRecord = e.eventId as unknown as {
				dispatchId: string;
			};

			const report = outbox.markFailed(
				idInPlaceOfTheRecord,
				failedWithoutDelay("broker down"),
			);

			await expect(report).rejects.toThrow(
				new TypeError(
					"InMemoryOutbox: the failure report has no string dispatchId. Pass the record that getPending returned.",
				),
			);
		});

		it("holds back a failed record until its clock reaches the end of the redelivery delay", async () => {
			let now = Date.UTC(2026, 0, 1);
			const outbox = new InMemoryOutbox<OrderCreated>({
				clock: () => new Date(now),
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			await outbox.markFailed(
				{ dispatchId: e.eventId },
				{ error: new Error("broker down"), redeliveryDelayMs: 1000 },
			);
			now += 999;
			const beforeTheEnd = await outbox.getPending();
			now += 1;
			const atTheEnd = await outbox.getPending();

			expect(beforeTheEnd).toEqual([]);
			expect(atTheEnd).toMatchObject([{ dispatchId: e.eventId, attempts: 1 }]);
		});

		it("re-adding a pending event keeps its redelivery delay", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			await outbox.markFailed(
				{ dispatchId: e.eventId },
				{ error: new Error("broker down"), redeliveryDelayMs: 3_600_000 },
			);

			await outbox.add([candidate(e)]);

			expect(await outbox.getPending()).toEqual([]);
		});

		it("markFailed rejects a call without a failure and counts no attempt", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			const noFailure = undefined as unknown as FailedOutboxDelivery;

			const report = outbox.markFailed({ dispatchId: e.eventId }, noFailure);

			await expect(report).rejects.toThrow(
				new RangeError(
					"InMemoryOutbox.markFailed: failure.redeliveryDelayMs must be a non-negative finite number, got undefined",
				),
			);
			expect(await outbox.getPending()).toMatchObject([{ attempts: 0 }]);
		});

		it("markFailed counts no attempt when the clock returns an invalid Date", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				clock: () => new Date(Number.NaN),
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			const report = outbox.markFailed(
				{ dispatchId: e.eventId },
				{ error: new Error("broker down"), redeliveryDelayMs: 1000 },
			);

			await expect(report).rejects.toThrow(
				new TypeError("InMemoryOutbox: clock must return a valid Date"),
			);
			expect(await outbox.getPending()).toMatchObject([{ attempts: 0 }]);
		});

		it("holds back a postponed record until its clock reaches the end of the redelivery delay", async () => {
			let now = Date.UTC(2026, 0, 1);
			const outbox = new InMemoryOutbox<OrderCreated>({
				clock: () => new Date(now),
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			await outbox.postpone(
				{ dispatchId: e.eventId },
				{ redeliveryDelayMs: 1000 },
			);
			now += 999;
			const beforeTheEnd = await outbox.getPending();
			now += 1;
			const atTheEnd = await outbox.getPending();

			expect(beforeTheEnd).toEqual([]);
			expect(atTheEnd).toMatchObject([
				{ dispatchId: e.eventId, attempts: 0, postponements: 1 },
			]);
		});

		it("postpone never dead-letters a record", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 2,
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			for (let i = 0; i < 5; i++) {
				await outbox.postpone(
					{ dispatchId: e.eventId },
					{ redeliveryDelayMs: 0 },
				);
			}

			expect(await outbox.deadLetters()).toEqual([]);
			expect(await outbox.getPending()).toMatchObject([
				{ attempts: 0, postponements: 5 },
			]);
		});

		it("postpone rejects a postponement without a string dispatchId", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			const idInPlaceOfTheRecord = e.eventId as unknown as {
				dispatchId: string;
			};

			const postponement = outbox.postpone(idInPlaceOfTheRecord, {
				redeliveryDelayMs: 0,
			});

			await expect(postponement).rejects.toThrow(
				new TypeError(
					"InMemoryOutbox: the postponement has no string dispatchId. Pass the record that getPending returned.",
				),
			);
		});

		it("postpone rejects a call without a postponement and counts nothing", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			const noPostponement = undefined as unknown as OutboxPostponement;

			const postponement = outbox.postpone(
				{ dispatchId: e.eventId },
				noPostponement,
			);

			await expect(postponement).rejects.toThrow(
				new RangeError(
					"InMemoryOutbox.postpone: postponement.redeliveryDelayMs must be a non-negative finite number, got undefined",
				),
			);
			expect(await outbox.getPending()).toMatchObject([{ postponements: 0 }]);
		});

		it("postpone counts nothing when the clock returns an invalid Date", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				clock: () => new Date(Number.NaN),
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			const postponement = outbox.postpone(
				{ dispatchId: e.eventId },
				{ redeliveryDelayMs: 1000 },
			);

			await expect(postponement).rejects.toThrow(
				new TypeError("InMemoryOutbox: clock must return a valid Date"),
			);
			expect(await outbox.getPending()).toMatchObject([{ postponements: 0 }]);
		});

		it("moveToDeadLetters records the error of the failed delivery in the dead letter", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			const deadLetter = await outbox.moveToDeadLetters(
				{ dispatchId: e.eventId },
				{ error: new Error("rejected payload") },
			);

			expect(deadLetter).toMatchObject({
				dispatchId: e.eventId,
				attempts: 1,
				lastError: "Error: rejected payload",
			});
			expect(await outbox.deadLetters()).toEqual([deadLetter]);
		});

		it("moveToDeadLetters rejects a call without a string dispatchId", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			const idInPlaceOfTheRecord = e.eventId as unknown as {
				dispatchId: string;
			};

			const move = outbox.moveToDeadLetters(idInPlaceOfTheRecord, {
				error: new Error("rejected payload"),
			});

			await expect(move).rejects.toThrow(
				new TypeError(
					"InMemoryOutbox: the move to the dead letters has no string dispatchId. Pass the record that getPending returned.",
				),
			);
		});

		it("moveToDeadLetters moves a record when a caller without types passes no failure", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			const noFailure = undefined as unknown as { error?: unknown };

			const deadLetter = await outbox.moveToDeadLetters(
				{ dispatchId: e.eventId },
				noFailure,
			);

			expect(deadLetter).toMatchObject({
				dispatchId: e.eventId,
				attempts: 1,
			});
			expect(deadLetter?.lastError).toBeUndefined();
		});

		it("keeps insertion order across failures (a failed record does not move)", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e1 = createDomainEvent("OrderCreated", { orderId: "o-1" });
			const e2 = createDomainEvent("OrderCreated", { orderId: "o-2" });
			await outbox.add([candidate(e1), candidate(e2)]);

			await outbox.markFailed(
				{ dispatchId: e1.eventId },
				failedWithoutDelay("transient"),
			);

			const pending = await outbox.getPending();
			expect(pending.map((r) => r.event.eventId)).toEqual([
				e1.eventId,
				e2.eventId,
			]);
		});

		it("dead-letters a record after maxDeliveryAttempts failures", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 2,
			});
			const poison = createDomainEvent("OrderCreated", { orderId: "o-1" });
			const healthy = createDomainEvent("OrderCreated", { orderId: "o-2" });
			await outbox.add([candidate(poison), candidate(healthy)]);

			await outbox.markFailed(
				{ dispatchId: poison.eventId },
				failedWithoutDelay("first failure"),
			);
			expect(await outbox.getPending()).toHaveLength(2);

			await outbox.markFailed(
				{ dispatchId: poison.eventId },
				failedWithoutDelay("second failure"),
			);

			// The poison record stops coming back; the healthy one still does.
			const pending = await outbox.getPending();
			expect(pending.map((r) => r.event.eventId)).toEqual([healthy.eventId]);

			const dead = await outbox.deadLetters();
			expect(dead).toHaveLength(1);
			expect(dead[0]?.event.eventId).toBe(poison.eventId);
			expect(dead[0]?.attempts).toBe(2);
			expect(dead[0]?.lastError).toContain("second failure");
		});

		it("markFailed on an unknown or already-dispatched id is a no-op", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			await outbox.markDispatched([e.eventId]);

			await expect(
				outbox.markFailed(
					{ dispatchId: e.eventId },
					failedWithoutDelay("late failure"),
				),
			).resolves.toBeUndefined();
			await expect(
				outbox.markFailed(
					{ dispatchId: "never-existed" },
					failedWithoutDelay("noise"),
				),
			).resolves.toBeUndefined();

			expect(await outbox.deadLetters()).toHaveLength(0);
		});

		it("re-adding a pending event refreshes the stored copy but keeps the delivery bookkeeping", async () => {
			// A failed-commit-then-retry re-adds the same eventId with a NEWLY
			// assigned aggregateVersion (withCommit assigns it at collection). The
			// outbox must serve the latest copy, or dispatched events carry a
			// version from a commit that never happened; the attempts count
			// belongs to delivery, not to the payload, and survives.
			const outbox = new InMemoryOutbox<OrderCreated>();
			const staleCopy = createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId: "evt-1" },
			);
			const committedCopy = createDomainEvent(
				"OrderCreated",
				{ orderId: "o-1" },
				{ eventId: "evt-1" },
			);
			await outbox.add([candidate(staleCopy, 3)]);
			await outbox.markFailed(
				{ dispatchId: "evt-1" },
				failedWithoutDelay("broker down"),
			);

			await outbox.add([candidate(committedCopy, 4)]);

			const pending = await outbox.getPending();
			expect(pending).toHaveLength(1);
			expect(pending[0]?.position.aggregateVersion).toBe(4);
			// The v3 envelope leaked from a transaction that rolled back. A
			// refresh of that same eventId replaces the uncommitted position;
			// it must not turn the leaked v3 into a durable predecessor.
			expect(pending[0]?.position.previousEventfulAggregateVersion).toBeNull();
			expect(pending[0]?.attempts).toBe(1);
		});

		it("requeueDeadLetters returns a dead letter to pending with a fresh attempts budget", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			await outbox.markFailed(
				{ dispatchId: e.eventId },
				failedWithoutDelay("poison"),
			);

			await outbox.requeueDeadLetters([e.eventId]);

			expect(await outbox.deadLetters()).toHaveLength(0);
			expect(await outbox.getPending()).toMatchObject([
				{ dispatchId: e.eventId, event: e, attempts: 0 },
			]);
		});

		it("requeueDeadLetters restores the commit order of the pending records", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const events = ["o-1", "o-2", "o-3"].map((orderId) =>
				createDomainEvent(
					"OrderCreated",
					{ orderId },
					{ eventId: `evt-${orderId}`, aggregateId: orderId },
				),
			);
			await outbox.add(events.map((event) => candidate(event)));
			await outbox.markFailed(
				{ dispatchId: "evt-o-1" },
				failedWithoutDelay("poison"),
			);
			await outbox.markFailed(
				{ dispatchId: "evt-o-2" },
				failedWithoutDelay("poison"),
			);

			await outbox.requeueDeadLetters(["evt-o-2", "evt-o-1"]);

			const pending = await outbox.getPending();
			expect(pending.map((record) => record.dispatchId)).toEqual([
				"evt-o-1",
				"evt-o-2",
				"evt-o-3",
			]);
		});

		it("deadLetters reports only the fields of the dead-letter record", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);

			const transition = await outbox.markFailed(
				{ dispatchId: e.eventId },
				failedWithoutDelay("poison"),
			);

			const [deadLetter] = await outbox.deadLetters();
			expect(Object.keys(deadLetter ?? {}).sort()).toEqual([
				"attempts",
				"dispatchId",
				"event",
				"lastError",
				"position",
				"source",
			]);
			expect(transition).toEqual(deadLetter);
		});

		it("requeueDeadLetters ignores a pending, a dispatched, and an unknown id", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>();
			const pendingEvent = createDomainEvent("OrderCreated", {
				orderId: "o-1",
			});
			const dispatchedEvent = createDomainEvent("OrderCreated", {
				orderId: "o-2",
			});
			await outbox.add([candidate(pendingEvent), candidate(dispatchedEvent)]);
			await outbox.markFailed(
				{ dispatchId: pendingEvent.eventId },
				failedWithoutDelay("boom"),
			);
			await outbox.markDispatched([dispatchedEvent.eventId]);

			await outbox.requeueDeadLetters([
				pendingEvent.eventId,
				dispatchedEvent.eventId,
				"no-such-id",
			]);

			expect(await outbox.getPending()).toMatchObject([
				{ dispatchId: pendingEvent.eventId, attempts: 1 },
			]);
		});

		it("a rollback returns a requeued record to the dead letters", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const scope = new InMemoryTransactionScope([outbox]);
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await scope.transactional(() => outbox.add([candidate(e)]));
			await outbox.markFailed(
				{ dispatchId: e.eventId },
				failedWithoutDelay("poison"),
			);

			await expect(
				scope.transactional(async () => {
					await outbox.requeueDeadLetters([e.eventId]);
					throw new Error("rolled back");
				}),
			).rejects.toThrow("rolled back");

			expect(await outbox.getPending()).toEqual([]);
			expect(await outbox.deadLetters()).toMatchObject([
				{ dispatchId: e.eventId },
			]);
		});

		it("an exact retry of add leaves a dead letter dead", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			await outbox.markFailed(
				{ dispatchId: e.eventId },
				failedWithoutDelay("poison"),
			);

			await outbox.add([candidate(e)]);

			expect(await outbox.getPending()).toEqual([]);
			expect(await outbox.deadLetters()).toMatchObject([
				{ dispatchId: e.eventId, attempts: 1 },
			]);
		});

		it("rejects re-adding a dead-lettered eventId at a different commit position", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const event = createDomainEvent(
				"OrderCreated",
				{ orderId: "o-dead-receipt" },
				{
					eventId: "evt-dead-receipt",
					aggregateId: "o-dead-receipt",
					aggregateType: "Order",
				},
			);
			await outbox.add([candidate(event, 1)]);
			await outbox.markFailed(
				{ dispatchId: event.eventId },
				failedWithoutDelay("poison"),
			);

			await expect(outbox.add([candidate(event, 2)])).rejects.toMatchObject({
				code: "EVENT_COLLECTION_FAILED",
			});
			expect(await outbox.getPending()).toEqual([]);
			expect(await outbox.deadLetters()).toHaveLength(1);
		});

		it("markDispatched clears a dead-lettered record (manual redelivery then ack)", async () => {
			const outbox = new InMemoryOutbox<OrderCreated>({
				maxDeliveryAttempts: 1,
			});
			const e = createDomainEvent("OrderCreated", { orderId: "o-1" });
			await outbox.add([candidate(e)]);
			await outbox.markFailed(
				{ dispatchId: e.eventId },
				failedWithoutDelay("poison"),
			);
			expect(await outbox.deadLetters()).toHaveLength(1);

			await outbox.markDispatched([e.eventId]);

			expect(await outbox.deadLetters()).toHaveLength(0);
			expect(await outbox.getPending()).toHaveLength(0);
		});
	});
});

describe("getPending limit edge cases", () => {
	it("a NaN limit yields an empty batch, never the whole backlog", async () => {
		const outbox = new InMemoryOutbox();
		await outbox.add([
			{
				event: { eventId: "e1", type: "T" },
				source: { aggregateId: "1", aggregateType: "A" },
				position: {
					aggregateVersion: 1,
					commitSequence: 0,
					commitSize: 1,
				},
			} as never,
		]);

		const batchSize = undefined as unknown as number;
		const inFlight = 0;
		expect(await outbox.getPending(batchSize - inFlight)).toHaveLength(0);
	});
});

describe("outboxWriterAcceptingEventLoss", () => {
	it("drops every event and retains nothing", async () => {
		const writer = outboxWriterAcceptingEventLoss<OrderCreated>();
		await expect(
			writer.add(
				[
					candidate(createDomainEvent("OrderCreated", { orderId: "o-1" })),
					candidate(createDomainEvent("OrderCreated", { orderId: "o-2" })),
				],
				undefined,
			),
		).resolves.toBeUndefined();
		// Nothing to poll, nothing retained: the writer has no read side at
		// all; the type system already prevents getPending on it.
	});
});
