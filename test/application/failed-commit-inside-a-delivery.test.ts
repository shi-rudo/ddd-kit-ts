import { describe, expect, it } from "vite-plus/test";
import {
	CommitError,
	ConcurrencyConflictError,
	createDomainEvent,
	DeadlineProcessor,
	type DomainEvent,
	OutboxDispatcher,
	RollbackError,
	type TransactionScope,
	UnitOfWork,
} from "../../src/index";
import { InMemoryDeadlineStore, InMemoryOutbox } from "../../src/testing/index";

type Shipped = DomainEvent<"Shipped", { readonly orderId: string }>;

const DUE_AT = new Date("2026-01-01T00:00:00.000Z");
const NOW = new Date("2026-01-01T00:01:00.000Z");
const AFTER_THE_REDELIVERY_DELAY = new Date("2026-01-01T01:01:00.000Z");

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

const connectionReset = () =>
	Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

const unitsOfWorkThatDidNotCommit = [
	["a commit that did not commit after a conflict", commitThatDidNotCommit],
	["a failed rollback after a conflict", rollbackAfterAConflict],
	[
		"a commit that did not commit after a lost connection",
		() => new CommitError(connectionReset(), "not-committed"),
	],
	[
		"a failed rollback after a lost connection",
		() => new RollbackError(connectionReset(), new Error("ROLLBACK failed")),
	],
] as const;

const commitWithAnUnknownOutcome = () =>
	new CommitError(connectionReset(), "unknown");

const scopeWhoseRollbackFails: TransactionScope<undefined> = {
	transactional: async (work) => {
		try {
			return await work(undefined);
		} catch {
			throw new Error("ROLLBACK failed");
		}
	},
};

const scopeWhoseCommitRejectsWith = (
	rejection: () => Error,
): TransactionScope<undefined> => ({
	transactional: async (work) => {
		await work(undefined);
		throw rejection();
	},
});

const unitOfWorkOver = (scope: TransactionScope<undefined>) =>
	new UnitOfWork({
		scope,
		outbox: new InMemoryOutbox<Shipped>(),
		repositories: {},
	});

const codeOf = (error: unknown) => (error as { readonly code?: unknown }).code;

async function outboxWithOneRecord(options: {
	readonly maxDeliveryAttempts: number;
	readonly clock?: () => Date;
}): Promise<InMemoryOutbox<Shipped>> {
	const outbox = new InMemoryOutbox<Shipped>(options);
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

describe("a unit of work that did not commit for a transient cause inside a delivery", () => {
	it.each(unitsOfWorkThatDidNotCommit)(
		"leaves the outbox record pending after %s in the sink",
		async (_case, failedUnitOfWork) => {
			const outbox = await outboxWithOneRecord({ maxDeliveryAttempts: 1 });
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

	it.each(unitsOfWorkThatDidNotCommit)(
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

describe("a unit of work that loses its connection at the commit inside a delivery", () => {
	it("counts one attempt of the outbox record after a commit with an unknown outcome in the sink, and the record stays pending below the ceiling", async () => {
		let now = NOW;
		const outbox = await outboxWithOneRecord({
			maxDeliveryAttempts: 2,
			clock: () => now,
		});
		const assessments: unknown[] = [];
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: {
				publish: async () => {
					throw commitWithAnUnknownOutcome();
				},
			},
			observers: {
				onDispatchError: (_error, _record, assessment) =>
					assessments.push(assessment),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await dispatcher.drainOnce();

		expect(assessments).toEqual([{ kind: "unknown" }]);
		expect(await outbox.deadLetters()).toEqual([]);
		now = AFTER_THE_REDELIVERY_DELAY;
		expect(await outbox.getPending()).toMatchObject([{ attempts: 1 }]);
	});

	it("counts one attempt of the deadline after a commit with an unknown outcome in the handler, and the deadline stays pending below the ceiling", async () => {
		const store = new InMemoryDeadlineStore<{ readonly orderId: string }>({
			maxDeliveryAttempts: 2,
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
				throw commitWithAnUnknownOutcome();
			},
			observers: {
				onDeliveryError: (_error, _deadline, assessment) =>
					assessments.push(assessment),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await processor.drainOnce();

		expect(assessments).toEqual([{ kind: "unknown" }]);
		expect(await store.deadLetters()).toEqual([]);
		expect(await store.due(AFTER_THE_REDELIVERY_DELAY, 10)).toMatchObject([
			{ attempts: 1 },
		]);
	});
});

describe("a unit of work whose scope loses its connection inside a delivery", () => {
	it("leaves the outbox record pending when the work loses the connection and the rollback fails too", async () => {
		const outbox = await outboxWithOneRecord({ maxDeliveryAttempts: 1 });
		const unitOfWork = unitOfWorkOver(scopeWhoseRollbackFails);
		const failures: unknown[] = [];
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: {
				publish: () =>
					unitOfWork.run(async () => {
						throw connectionReset();
					}),
			},
			redeliveryDelayMs: 0,
			observers: {
				onDispatchError: (error, _record, assessment) =>
					failures.push({ code: codeOf(error), kind: assessment?.kind }),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await dispatcher.drainOnce();

		expect(failures).toEqual([
			{ code: "ROLLBACK_FAILED", kind: "transient" },
			{ code: "ROLLBACK_FAILED", kind: "transient" },
		]);
		expect(await outbox.getPending()).toHaveLength(1);
		expect(await outbox.deadLetters()).toEqual([]);
	});

	it("leaves the outbox record pending when the scope states that the commit over a lost connection did not commit", async () => {
		const outbox = await outboxWithOneRecord({ maxDeliveryAttempts: 1 });
		const unitOfWork = unitOfWorkOver(
			scopeWhoseCommitRejectsWith(() =>
				Object.assign(connectionReset(), { commitOutcome: "not-committed" }),
			),
		);
		const failures: unknown[] = [];
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: { publish: () => unitOfWork.run(async () => {}) },
			redeliveryDelayMs: 0,
			observers: {
				onDispatchError: (error, _record, assessment) =>
					failures.push({ code: codeOf(error), kind: assessment?.kind }),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await dispatcher.drainOnce();

		expect(failures).toEqual([
			{ code: "COMMIT_FAILED", kind: "transient" },
			{ code: "COMMIT_FAILED", kind: "transient" },
		]);
		expect(await outbox.getPending()).toHaveLength(1);
		expect(await outbox.deadLetters()).toEqual([]);
	});

	it("counts one attempt of the outbox record when the commit loses the connection and the scope states no outcome", async () => {
		let now = NOW;
		const outbox = await outboxWithOneRecord({
			maxDeliveryAttempts: 2,
			clock: () => now,
		});
		const unitOfWork = unitOfWorkOver(
			scopeWhoseCommitRejectsWith(connectionReset),
		);
		const failures: unknown[] = [];
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: { publish: () => unitOfWork.run(async () => {}) },
			observers: {
				onDispatchError: (error, _record, assessment) =>
					failures.push({ code: codeOf(error), kind: assessment?.kind }),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await dispatcher.drainOnce();

		expect(failures).toEqual([{ code: "COMMIT_FAILED", kind: "unknown" }]);
		expect(await outbox.deadLetters()).toEqual([]);
		now = AFTER_THE_REDELIVERY_DELAY;
		expect(await outbox.getPending()).toMatchObject([{ attempts: 1 }]);
	});
});
