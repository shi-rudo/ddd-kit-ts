import { describe, expect, it } from "vite-plus/test";
import {
	CommitError,
	ConcurrencyConflictError,
	createDomainEvent,
	DeadlineProcessor,
	type DomainEvent,
	OutboxDispatcher,
	RollbackError,
} from "../../src/index";
import { InMemoryDeadlineStore, InMemoryOutbox } from "../../src/testing/index";

type Shipped = DomainEvent<"Shipped", { readonly orderId: string }>;

const DUE_AT = new Date("2026-01-01T00:00:00.000Z");
const NOW = new Date("2026-01-01T00:01:00.000Z");

const staleVersion = () =>
	new ConcurrencyConflictError({
		reason: "stale_version",
		identity: { aggregateType: "Order", aggregateId: "o-1" },
		expectedVersion: 1,
		actualVersion: 2,
	});

const commitThatDidNotCommit = () =>
	new CommitError(staleVersion(), "not-committed");

const rollbackAfterAConflict = () =>
	new RollbackError(staleVersion(), new Error("ROLLBACK failed"));

const failedUnitsOfWork = [
	["a commit that did not commit", commitThatDidNotCommit],
	["a failed rollback", rollbackAfterAConflict],
] as const;

async function outboxWithOneRecord(): Promise<InMemoryOutbox<Shipped>> {
	const outbox = new InMemoryOutbox<Shipped>({ maxDeliveryAttempts: 1 });
	await outbox.add([
		{
			event: createDomainEvent(
				"Shipped",
				{ orderId: "o-1" },
				{ aggregateType: "Order", aggregateId: "o-1" },
			) as Shipped,
			source: { aggregateType: "Order", aggregateId: "o-1" },
			position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
		},
	]);
	return outbox;
}

describe("a unit of work that fails with a retryable cause inside a delivery", () => {
	it.each(failedUnitsOfWork)(
		"leaves the outbox record pending after %s in the sink",
		async (_case, failedUnitOfWork) => {
			const outbox = await outboxWithOneRecord();
			const assessments: unknown[] = [];
			const dispatcher = new OutboxDispatcher({
				outbox,
				sink: {
					publish: async () => {
						throw failedUnitOfWork();
					},
				},
				redeliveryDelayMs: 0,
				observers: {
					onDispatchError: (_error, _record, assessment) =>
						assessments.push(assessment),
					onPollError: () => {},
					onDeadLetter: () => {},
				},
			});

			await dispatcher.drainOnce();

			expect(assessments).toEqual([
				{ kind: "transient" },
				{ kind: "transient" },
			]);
			expect(await outbox.getPending()).toHaveLength(1);
			expect(await outbox.deadLetters()).toEqual([]);
		},
	);

	it.each(failedUnitsOfWork)(
		"counts no attempt of the deadline after %s in the handler",
		async (_case, failedUnitOfWork) => {
			const store = new InMemoryDeadlineStore<{ readonly orderId: string }>({
				maxDeliveryAttempts: 1,
			});
			await store.schedule({
				processName: "payment-timeout",
				key: "o-1",
				dueAt: DUE_AT,
				payload: { orderId: "o-1" },
			});
			const assessments: unknown[] = [];
			const processor = new DeadlineProcessor({
				store,
				clock: () => NOW,
				handler: async () => {
					throw failedUnitOfWork();
				},
				observers: {
					onDeliveryError: (_error, _deadline, assessment) =>
						assessments.push(assessment),
					onPollError: () => {},
					onDeadLetter: () => {},
				},
			});

			await processor.drainOnce();

			expect(assessments).toEqual([{ kind: "transient" }]);
			expect(await store.deadLetters()).toEqual([]);
		},
	);
});
