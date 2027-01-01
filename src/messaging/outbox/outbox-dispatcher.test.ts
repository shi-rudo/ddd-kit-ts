import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	createDomainEvent,
	type DomainEvent,
} from "../../domain/event/domain-event";
import { AcknowledgedRecordPendingError } from "../../errors/kit-errors";
import type { ExecutionContext } from "../../internal/async/execution";
import { recordingOutbox } from "../../testing/recording-outbox";
import type { CommittedDomainEvent } from "../committed-event";
import { InProcessEventBus } from "../event-bus/event-bus";
import { InMemoryOutbox } from "./outbox";
import {
	eventBusSink,
	OutboxDispatcher,
	type OutboxDispatcherObservers,
	type OutboxDispatcherOptions,
	type OutboxSink,
} from "./outbox-dispatcher";
import type {
	DeadLetterRecord,
	DispatchTrackingOutbox,
	Outbox,
	OutboxRecord,
} from "./ports";

type TestEvent = DomainEvent<"ThingHappened", { n: number }>;
type TestDispatcherOptions = OutboxDispatcherOptions<TestEvent>;

// @ts-expect-error legacy optional callbacks must not bypass the required bundle
type RemovedDispatcherPollObserver = TestDispatcherOptions["onPollError"];
// @ts-expect-error legacy optional callbacks must not bypass the required bundle
type RemovedDispatcherErrorObserver = TestDispatcherOptions["onDispatchError"];
// @ts-expect-error the v3 classifier uses explicit failure kinds, not a boolean compatibility alias
type RemovedCountsTowardCeiling = TestDispatcherOptions["countsTowardCeiling"];
void (undefined as unknown as RemovedDispatcherPollObserver);
void (undefined as unknown as RemovedDispatcherErrorObserver);
void (undefined as unknown as RemovedCountsTowardCeiling);

type PollWithoutAttemptCount = Outbox<TestEvent>["getPending"];
// @ts-expect-error each pending record of a tracking outbox has an attempt count
const trackingPoll: DispatchTrackingOutbox<TestEvent>["getPending"] =
	undefined as unknown as PollWithoutAttemptCount;
void trackingPoll;

function makeEvent(n: number): TestEvent {
	return createDomainEvent("ThingHappened", { n }, { eventId: `evt-${n}` });
}

function makeCommitted(n: number): CommittedDomainEvent<TestEvent> {
	return {
		event: makeEvent(n),
		source: { aggregateId: `thing-${n}`, aggregateType: "Thing" },
		position: {
			aggregateVersion: 1,
			commitSequence: 0,
			commitSize: 1,
			previousEventfulAggregateVersion: null,
		},
	};
}

/** The record of event `n` as version 2 of the source of event `first`. */
function makeLaterCommitted(
	n: number,
	first: number,
): CommittedDomainEvent<TestEvent> {
	const earlier = makeCommitted(first);
	return {
		event: makeEvent(n),
		source: earlier.source,
		position: {
			aggregateVersion: 2,
			commitSequence: 0,
			commitSize: 1,
			previousEventfulAggregateVersion: 1,
		},
	};
}

function fastDispatcher<Evt extends TestEvent>(
	options: Omit<OutboxDispatcherOptions<Evt>, "observers"> & {
		observers?: Partial<OutboxDispatcherObservers<Evt>>;
	},
): OutboxDispatcher<Evt> {
	const { observers, ...dispatcherOptions } = options;
	return new OutboxDispatcher({
		pollIntervalMs: 1,
		baseDelayMs: 1,
		maxDelayMs: 2,
		redeliveryDelayMs: 0,
		random: () => 0.5,
		...dispatcherOptions,
		observers: {
			onDispatchError: () => {},
			onPollError: () => {},
			onDeadLetter: () => {},
			...observers,
		},
	});
}

const alwaysFailingSink: OutboxSink<TestEvent> = {
	publish: async () => {
		throw new Error("poison");
	},
};

function connectionReset(): Error {
	return Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
}

const connectionResetSink: OutboxSink<TestEvent> = {
	publish: async () => {
		throw connectionReset();
	},
};

type ClaimedRecord = Pick<OutboxRecord<TestEvent>, "dispatchId" | "claimToken">;

/**
 * An outbox whose claims never end on their own. A claim also holds back the
 * later records of its source.
 */
class ClaimingOutbox extends InMemoryOutbox<TestEvent> {
	override readonly claimLeaseMs: number | undefined = Number.POSITIVE_INFINITY;
	private readonly claimed = new Set<string>();

	override async getPending(limit?: number) {
		const heldSources = new Set<string>();
		const claimable = (await super.getPending()).filter((record) => {
			const source = record.source.aggregateId;
			if (this.claimed.has(record.dispatchId)) heldSources.add(source);
			return !heldSources.has(source);
		});
		return claimable.slice(0, limit).map((record) => {
			this.claimed.add(record.dispatchId);
			return { ...record, claimToken: `claim-of-${record.dispatchId}` };
		});
	}

	override async markFailed(
		record: ClaimedRecord,
		failure: Parameters<InMemoryOutbox<TestEvent>["markFailed"]>[1],
	) {
		this.claimed.delete(record.dispatchId);
		return super.markFailed(record, failure);
	}

	override async releaseClaims(
		records: ReadonlyArray<ClaimedRecord>,
		context?: ExecutionContext,
	): Promise<void> {
		context?.signal.throwIfAborted();
		for (const { dispatchId } of records) this.claimed.delete(dispatchId);
	}

	/** The ids that a second dispatcher gets now. */
	async deliverableIds(): Promise<ReadonlyArray<string>> {
		return (await this.getPending()).map((record) => record.dispatchId);
	}
}

/** An outbox whose claims end `claimLeaseMs` after the poll. */
class LeasingOutbox extends InMemoryOutbox<TestEvent> {
	override readonly claimLeaseMs: number;
	private readonly claimEnds = new Map<string, number>();

	constructor(claimLeaseMs: number) {
		super();
		this.claimLeaseMs = claimLeaseMs;
	}

	override async getPending(limit?: number) {
		const now = performance.now();
		const claimable = (await super.getPending()).filter(
			(record) => (this.claimEnds.get(record.dispatchId) ?? 0) <= now,
		);
		return claimable.slice(0, limit).map((record) => {
			this.claimEnds.set(record.dispatchId, now + this.claimLeaseMs);
			return { ...record, claimToken: `claim-at-${now}` };
		});
	}

	override async releaseClaims(
		records: ReadonlyArray<ClaimedRecord>,
	): Promise<void> {
		for (const { dispatchId } of records) this.claimEnds.delete(dispatchId);
	}
}

/** Runs the dispatcher until `until` resolves, then stops it. */
async function runUntil<Evt extends TestEvent>(
	dispatcher: OutboxDispatcher<Evt>,
	until: () => Promise<void> | void,
): Promise<void> {
	const stop = new AbortController();
	const loop = dispatcher.run(stop.signal);
	try {
		await until();
	} finally {
		stop.abort();
		await loop;
	}
}

/** Polls a condition via vitest's waitFor; fails the test after ~500ms. */
function eventually(check: () => boolean): Promise<void> {
	return vi.waitFor(() => expect(check()).toBe(true), {
		interval: 1,
		timeout: 500,
	});
}

/** Delegating wrapper around an InMemoryOutbox with targeted overrides. */
function interceptOutbox(
	inner: InMemoryOutbox<TestEvent>,
	overrides: Partial<Outbox<TestEvent>>,
): Outbox<TestEvent> {
	return recordingOutbox<TestEvent>({
		add: (events) => inner.add(events),
		getPending: (limit) => inner.getPending(limit),
		markDispatched: (ids) => inner.markDispatched(ids),
		...overrides,
	});
}

describe("OutboxDispatcher", () => {
	it("requires a complete observer bundle at type and runtime boundaries", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		expect(
			() =>
				// @ts-expect-error productive pollers require explicit operability observers
				new OutboxDispatcher({ outbox, sink }),
		).toThrow(/observers/);
		expect(
			() =>
				new OutboxDispatcher({
					outbox,
					sink,
					// @ts-expect-error every operational channel is required
					observers: { onDispatchError: () => {}, onPollError: () => {} },
				}),
		).toThrow(/onDeadLetter/);
	});

	it("reports the exact dead-letter transition through observers captured at construction", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		const observed: DeadLetterRecord<TestEvent>[] = [];
		const options = {
			outbox,
			sink: {
				publish: async () => {
					throw new Error("poison");
				},
			},
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: (record: DeadLetterRecord<TestEvent>) => {
					observed.push(record);
				},
			},
		};
		const dispatcher = new OutboxDispatcher(options);
		options.observers.onDeadLetter = () => {};

		await expect(dispatcher.drainOnce()).resolves.toBe("stopped");

		expect(observed).toMatchObject([
			{ dispatchId: "evt-1", attempts: 1, event: { eventId: "evt-1" } },
		]);
	});

	it("calls the observers of a class instance on that instance", async () => {
		class RecordingObservers implements OutboxDispatcherObservers<TestEvent> {
			readonly signals: string[] = [];
			onDispatchError(): void {
				this.signals.push("dispatch error");
			}
			onPollError(): void {
				this.signals.push("poll error");
			}
			onDeadLetter(): void {
				this.signals.push("dead letter");
			}
		}
		const observers = new RecordingObservers();
		const poisoned = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await poisoned.add([makeCommitted(1)]);
		const unreadable = interceptOutbox(new InMemoryOutbox<TestEvent>(), {
			getPending: async () => {
				throw new Error("storage blip");
			},
		});
		const sink: OutboxSink<TestEvent> = {
			publish: async () => {
				throw new Error("poison");
			},
		};

		await new OutboxDispatcher({
			outbox: poisoned,
			sink,
			observers,
		}).drainOnce();
		await new OutboxDispatcher({
			outbox: unreadable,
			sink,
			observers,
		}).drainOnce();

		expect(observers.signals).toEqual([
			"dispatch error",
			"dead letter",
			"poll error",
		]);
	});

	it("delivers in commit order and acks the delivered batch in one call, only after publish", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1), makeCommitted(2), makeCommitted(3)]);
		const ackCalls: ReadonlyArray<string>[] = [];
		const outbox = interceptOutbox(inner, {
			markDispatched: async (ids) => {
				ackCalls.push(ids);
				return inner.markDispatched(ids);
			},
		});
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink });
		await runUntil(dispatcher, () => eventually(() => delivered.length === 3));

		expect(delivered).toEqual([1, 2, 3]);
		// Batch ack: one markDispatched call for the whole delivered batch.
		expect(ackCalls[0]).toEqual(["evt-1", "evt-2", "evt-3"]);
		expect(await inner.getPending()).toHaveLength(0);
	});

	it("stops the batch on the first failure, acks the delivered prefix, and preserves order across retries", async () => {
		const inner = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 99 });
		await inner.add([makeCommitted(1), makeCommitted(2), makeCommitted(3)]);
		const ackCalls: ReadonlyArray<string>[] = [];
		const outbox = interceptOutbox(inner, {
			markDispatched: async (ids) => {
				ackCalls.push(ids);
				return inner.markDispatched(ids);
			},
		});
		const delivered: number[] = [];
		let failuresLeft = 2;
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 2 && failuresLeft > 0) {
					failuresLeft--;
					throw new Error("transient");
				}
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink });
		await runUntil(dispatcher, () => eventually(() => delivered.length === 3));

		// Event 3 must never overtake event 2, and the prefix ack of the
		// failed pass must not include the failed record.
		expect(delivered).toEqual([1, 2, 3]);
		expect(ackCalls[0]).toEqual(["evt-1"]);
	});

	it("survives transient getPending failures and reports them to onPollError", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1)]);
		let pollFailures = 2;
		const outbox = interceptOutbox(inner, {
			getPending: async (limit) => {
				if (pollFailures > 0) {
					pollFailures--;
					throw new Error("storage blip");
				}
				return inner.getPending(limit);
			},
		});
		const delivered: number[] = [];
		const pollErrors: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: {
				onPollError: (error) => {
					pollErrors.push(error);
				},
			},
		});
		await runUntil(dispatcher, () => eventually(() => delivered.length === 1));

		expect(delivered).toEqual([1]);
		expect(pollErrors).toHaveLength(2);
	});

	it("aborts a never-settling getPending call through the storage execution context", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		let context: ExecutionContext | undefined;
		const outbox = interceptOutbox(inner, {
			getPending: (_limit, received?: ExecutionContext) => {
				context = received;
				return new Promise<ReadonlyArray<OutboxRecord<TestEvent>>>(() => {});
			},
		});
		const options = {
			outbox,
			sink: { publish: async () => {} },
			storageTimeoutMs: 1_000,
		};
		const dispatcher = fastDispatcher(options);
		const stop = new AbortController();
		const reason = new Error("worker stopping");
		const loop = dispatcher.run(stop.signal);

		stop.abort(reason);
		const outcome = await loop.then(() => "stopped" as const);

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toBe(reason);
		expect(context?.deadlineAt).toBeTypeOf("number");
	});

	it("aborts a never-settling outbox acknowledgement without losing the delivered record", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1)]);
		let context: ExecutionContext | undefined;
		let ackStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			ackStarted = resolve;
		});
		const outbox = interceptOutbox(inner, {
			markDispatched: (_ids, received?: ExecutionContext) => {
				context = received;
				ackStarted();
				return new Promise<void>(() => {});
			},
		});
		const options = {
			outbox,
			sink: { publish: async () => {} },
			storageTimeoutMs: 1_000,
		};
		const dispatcher = fastDispatcher(options);
		const stop = new AbortController();
		const reason = new Error("worker stopping during ack");
		const loop = dispatcher.run(stop.signal);
		await started;

		stop.abort(reason);
		const outcome = await loop.then(() => "stopped" as const);

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toBe(reason);
		expect(await inner.getPending()).toHaveLength(1);
	});

	it("observes one idempotent acknowledgement that completes after its storage timeout", async () => {
		vi.useFakeTimers();
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1)]);
		let releaseAck!: () => void;
		const ackGate = new Promise<void>((resolve) => {
			releaseAck = resolve;
		});
		let ackStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			ackStarted = resolve;
		});
		let ackCompleted!: () => void;
		const completed = new Promise<void>((resolve) => {
			ackCompleted = resolve;
		});
		let ackCalls = 0;
		const outbox = interceptOutbox(inner, {
			markDispatched: async (ids) => {
				ackCalls += 1;
				ackStarted();
				await ackGate;
				await inner.markDispatched(ids);
				ackCompleted();
			},
		});
		const dispatcher = fastDispatcher({
			outbox,
			sink: { publish: async () => {} },
			storageTimeoutMs: 5,
		});

		try {
			const execution = dispatcher.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);
			await expect(execution).resolves.toBe("stopped");
			expect(await inner.getPending()).toHaveLength(1);

			releaseAck();
			await completed;
			expect(await inner.getPending()).toHaveLength(0);
			expect(ackCalls).toBe(1);
		} finally {
			releaseAck();
			vi.useRealTimers();
		}
	});

	it("aborts a never-settling outbox failure update without hiding the delivery error", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 9 });
		await outbox.add([makeCommitted(1)]);
		let context: ExecutionContext | undefined;
		let updateStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			updateStarted = resolve;
		});
		outbox.markFailed = (_record, _failure, received?: ExecutionContext) => {
			context = received;
			updateStarted();
			return new Promise(() => {});
		};
		const deliveryError = new Error("permanent rejection");
		const reported: unknown[] = [];
		const options = {
			outbox,
			sink: {
				publish: async () => {
					throw deliveryError;
				},
			},
			storageTimeoutMs: 1_000,
			observers: {
				onDispatchError: (error: unknown) => reported.push(error),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const dispatcher = new OutboxDispatcher(options);
		const stop = new AbortController();
		const reason = new Error("worker stopping during failure update");
		const loop = dispatcher.run(stop.signal);
		await started;

		stop.abort(reason);
		const outcome = await loop.then(() => "stopped" as const);

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toBe(reason);
		expect(reported).toContain(deliveryError);
	});

	it("reports failures to the tracking outbox so poison messages dead-letter and unblock the queue", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 2 });
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const delivered: number[] = [];
		const errors: unknown[] = [];
		const deadLettered: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw new Error("poison");
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: {
				onDispatchError: (error) => {
					errors.push(error);
				},
				onDeadLetter: (record) => {
					deadLettered.push(record);
				},
			},
		});
		await runUntil(dispatcher, () =>
			eventually(() => deadLettered.length === 1),
		);

		expect(delivered).toEqual([2]);
		const dead = await outbox.deadLetters();
		expect(dead).toHaveLength(1);
		expect(dead[0]?.event.payload.n).toBe(1);
		expect(dead[0]?.attempts).toBe(2);
		expect(errors.length).toBeGreaterThanOrEqual(2);
	});

	it("does not count a failed ack toward the poison ceiling and redelivers instead", async () => {
		const inner = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await inner.add([makeCommitted(1)]);
		let failAcks = 1;
		const outbox = interceptOutbox(inner, {
			markDispatched: async (ids) => {
				if (failAcks > 0) {
					failAcks--;
					throw new Error("ack failed");
				}
				return inner.markDispatched(ids);
			},
		});
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink });
		await runUntil(dispatcher, () => eventually(() => delivered.length >= 2));

		// Delivered twice (the documented at-least-once duplicate), never
		// dead-lettered: the wrapped outbox has a ceiling of 1, which a
		// markFailed report would have tripped.
		expect(delivered.slice(0, 2)).toEqual([1, 1]);
		expect(await inner.deadLetters()).toHaveLength(0);
	});

	it("a drainOnce call during an in-flight pass waits for the next pass instead of double-delivering", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				await gate;
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink });
		const first = dispatcher.drainOnce();
		const second = dispatcher.drainOnce(); // overlapping cron tick
		release();

		expect(await first).toBe("drained");
		expect(await second).toBe("drained");
		// One delivery each: the waiting call started no competing poll
		// over the same un-acked records.
		expect(delivered).toEqual([1, 2]);
		expect(await outbox.getPending(10)).toHaveLength(0);
	});

	it("run(signal) shuts down gracefully even while a joined signal-less pass is mid-flight", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const sink: OutboxSink<TestEvent> = {
			publish: async () => {
				await gate;
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink });
		// An unbounded cron-style pass, blocked mid-publish.
		const cronPass = dispatcher.drainOnce();
		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);
		stop.abort();

		// run() must resolve on abort instead of waiting the foreign,
		// signal-less pass out; the pass keeps running for its owner.
		await loop;
		release();
		expect(await cronPass).toBe("drained");
	});

	it("ends the pass when a record that it acknowledged comes back", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1)]);
		let polls = 0;
		const outbox: Outbox<TestEvent> = {
			add: (events) => inner.add(events),
			endEventSources: (sources) => inner.endEventSources(sources),
			getPending: async (limit) => {
				polls += 1;
				return polls <= 3 ? inner.getPending(limit) : [];
			},
			markDispatched: async () => {},
		};
		let publishes = 0;
		const pollErrors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async () => {
					publishes += 1;
				},
			},
			observers: { onPollError: (error) => pollErrors.push(error) },
		});

		const outcome = await dispatcher.drainOnce();

		expect(outcome).toBe("stopped");
		expect(publishes).toBe(1);
		expect(pollErrors).toHaveLength(1);
		expect(String(pollErrors[0])).toContain("evt-1");
	});

	it("remembers at most 64 batches of acknowledged records after a long pass", async () => {
		const batchSize = 4;
		const total = 64 * 64 * batchSize;
		let returned = 0;
		const recordOf = (n: number): OutboxRecord<TestEvent> => ({
			...makeCommitted(n),
			dispatchId: `rec-${n}`,
		});
		const range = (first: number, count: number) =>
			Array.from({ length: count }, (_, index) => recordOf(first + index));
		const outbox: Outbox<TestEvent> = {
			add: async () => {},
			endEventSources: async () => {},
			getPending: async (limit = 0) => {
				// After the last fresh record, every acknowledged record comes back.
				// The dispatcher reports the first one that it remembers.
				if (returned === total) return range(1, total);
				const page = range(returned + 1, limit);
				returned += limit;
				return page;
			},
			markDispatched: async () => {},
		};
		const pollErrors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			batchSize,
			sink: { publish: async () => {} },
			observers: { onPollError: (error) => pollErrors.push(error) },
		});

		const outcome = await dispatcher.drainOnce();

		expect(outcome).toBe("stopped");
		expect(pollErrors).toMatchObject([
			{
				code: "ACKNOWLEDGED_RECORD_PENDING",
				dispatchId: `rec-${total - 64 * batchSize + 1}`,
			},
		]);
	});

	it.each([
		{ loopStartsAt: 0, loopLength: 1 },
		{ loopStartsAt: 0, loopLength: 1000 },
		{ loopStartsAt: 700, loopLength: 1000 },
	])(
		"ends the pass when acknowledged records come back in a loop of $loopLength records after $loopStartsAt records",
		async ({ loopStartsAt, loopLength }) => {
			const batchSize = 2;
			const publishLimit = 10_000;
			let returned = 0;
			const outbox: Outbox<TestEvent> = {
				add: async () => {},
				endEventSources: async () => {},
				// A lease hides each record until the loop comes back to it, and the
				// acknowledgement has no effect.
				getPending: async (limit = 0) => {
					if (returned >= publishLimit) return [];
					return Array.from({ length: Math.min(limit, loopLength) }, () => {
						const n =
							returned < loopStartsAt
								? returned
								: loopStartsAt + ((returned - loopStartsAt) % loopLength);
						returned += 1;
						return { ...makeCommitted(n), dispatchId: `rec-${n}` };
					});
				},
				markDispatched: async () => {},
			};
			let publishes = 0;
			const pollErrors: unknown[] = [];
			const dispatcher = fastDispatcher({
				outbox,
				batchSize,
				sink: {
					publish: async () => {
						publishes += 1;
					},
				},
				observers: { onPollError: (error) => pollErrors.push(error) },
			});

			const outcome = await dispatcher.drainOnce();

			expect(outcome).toBe("stopped");
			expect(pollErrors).toMatchObject([
				{ code: "ACKNOWLEDGED_RECORD_PENDING" },
			]);
			expect(publishes).toBeLessThanOrEqual(3 * (loopStartsAt + loopLength));
		},
	);

	it("counts an attempt when the timer of the sink ends at the delivery deadline before the timer of the dispatcher", async () => {
		vi.useFakeTimers();
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async (_record, context) => {
					vi.setSystemTime(context.deadlineAt);
					expect(context.signal.aborted).toBe(false);
					throw new DOMException("publish timed out", "TimeoutError");
				},
			},
		});

		try {
			await dispatcher.drainOnce();

			expect(await outbox.deadLetters()).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("dead-letters a record whose delivery keeps running past the delivery budget", async () => {
		vi.useFakeTimers();
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		let context: ExecutionContext | undefined;
		let sinkStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			sinkStarted = resolve;
		});
		const errors: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (_record, received) => {
				context = received;
				sinkStarted();
				await new Promise<void>(() => {});
			},
		};
		const options = {
			outbox,
			sink,
			deliveryTimeoutMs: 5,
			observers: {
				onDispatchError: (error: unknown) => errors.push(error),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const dispatcher = new OutboxDispatcher(options);

		try {
			const execution = dispatcher.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);
			await expect(execution).resolves.toBe("stopped");

			expect(context?.signal.aborted).toBe(true);
			expect(context?.deadlineAt).toBeTypeOf("number");
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatchObject({ name: "TimeoutError" });
			expect(await outbox.getPending()).toEqual([]);
			expect(await outbox.deadLetters()).toMatchObject([
				{ dispatchId: "evt-1", attempts: 1 },
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("aborts a never-settling sink without counting shutdown as a delivery failure", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		let context: ExecutionContext | undefined;
		const errors: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (_record, received) => {
				context = received;
				await new Promise<void>(() => {});
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: { onDispatchError: (error) => errors.push(error) },
		});
		const stop = new AbortController();
		const pass = dispatcher.drainOnce(stop.signal);
		await vi.waitFor(() => expect(context).toBeDefined());

		stop.abort(new Error("worker stopping"));
		const outcome = await pass;

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toMatchObject({
			message: "worker stopping",
		});
		expect(errors).toEqual([]);
		const [pending] = await outbox.getPending();
		expect(pending).toMatchObject({ dispatchId: "evt-1", attempts: 0 });
		expect(await outbox.deadLetters()).toEqual([]);
	});

	it("keeps an acknowledged delivery successful when shutdown starts during the outbox ack", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		const persistDispatch = outbox.markDispatched.bind(outbox);
		let ackStarted: () => void = () => {};
		const acknowledging = new Promise<void>((resolve) => {
			ackStarted = resolve;
		});
		let releaseAck: () => void = () => {};
		const ackReleased = new Promise<void>((resolve) => {
			releaseAck = resolve;
		});
		outbox.markDispatched = async (dispatchIds) => {
			ackStarted();
			await ackReleased;
			await persistDispatch(dispatchIds);
		};
		const errors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: { publish: async () => {} },
			observers: { onDispatchError: (error) => errors.push(error) },
		});
		const stop = new AbortController();

		const pass = dispatcher.drainOnce(stop.signal);
		await acknowledging;
		stop.abort(new Error("worker stopping"));
		releaseAck();

		// The pass reports worker shutdown, but the already-confirmed record is
		// still acknowledged and is not reclassified as a delivery failure.
		await expect(pass).resolves.toBe("stopped");
		expect(await outbox.getPending()).toEqual([]);
		expect(errors).toEqual([]);
		expect(await outbox.deadLetters()).toEqual([]);
	});

	it("lets broker acknowledgement win when shutdown follows it in the same turn", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		let acknowledge: () => void = () => {};
		let publishStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			publishStarted = resolve;
		});
		const sink: OutboxSink<TestEvent> = {
			publish: () =>
				new Promise<void>((resolve) => {
					acknowledge = resolve;
					publishStarted();
				}),
		};
		const errors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: { onDispatchError: (error) => errors.push(error) },
		});
		const stop = new AbortController();

		const pass = dispatcher.drainOnce(stop.signal);
		await started;
		acknowledge();
		stop.abort(new Error("worker stopping"));

		await expect(pass).resolves.toBe("stopped");
		expect(await outbox.getPending()).toEqual([]);
		expect(errors).toEqual([]);
		expect(await outbox.deadLetters()).toEqual([]);
	});

	it("transient failures back off without consuming the poison ceiling", async () => {
		// Ceiling 1: the default cause-chain classifier recognizes the broker's
		// retryable marker and keeps the record alive until the outage recovers.
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);
		let outage = 3;
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (outage > 0) {
					outage--;
					throw Object.assign(new Error("broker down"), { retryable: true });
				}
				delivered.push(record.event.payload.n);
			},
		};

		const options = { outbox, sink };
		const dispatcher = fastDispatcher(options);
		await runUntil(dispatcher, () => eventually(() => delivered.length === 1));

		expect(delivered).toEqual([1]);
		expect(await outbox.deadLetters()).toHaveLength(0);
	});

	it("passes a redelivery delay that doubles for each earlier attempt of the record, up to the ceiling", async () => {
		let now = 0;
		const outbox = new InMemoryOutbox<TestEvent>({
			maxDeliveryAttempts: 6,
			clock: () => new Date(now),
		});
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			redeliveryDelayMs: 100,
			maxRedeliveryDelayMs: 1_000,
		});

		for (let attempt = 1; attempt <= 6; attempt++) {
			await dispatcher.drainOnce();
			now += 1_000;
		}

		expect(
			markFailed.mock.calls.map(([, failure]) => failure.redeliveryDelayMs),
		).toEqual([100, 200, 400, 800, 1_000, 1_000]);
	});

	it("starts the redelivery delay at one second and stops its growth at one hour by default", async () => {
		let now = 0;
		const outbox = new InMemoryOutbox<TestEvent>({
			maxDeliveryAttempts: 13,
			clock: () => new Date(now),
		});
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: alwaysFailingSink,
			random: () => 0.5,
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		for (let attempt = 1; attempt <= 13; attempt++) {
			await dispatcher.drainOnce();
			now += 3_600_000;
		}

		expect(
			markFailed.mock.calls.map(([, failure]) => failure.redeliveryDelayMs),
		).toEqual([
			1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
			512_000, 1_024_000, 2_048_000, 3_600_000,
		]);
	});

	it("varies the redelivery delay with the jitter source", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			redeliveryDelayMs: 100,
			random: () => 0,
		});

		await dispatcher.drainOnce();

		expect(markFailed.mock.calls[0]?.[1].redeliveryDelayMs).toBe(80);
	});

	it("delivers the records of the other sources while a failed record waits for its redelivery delay", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const attempted: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 1) throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			redeliveryDelayMs: 60_000,
			maxTransientRedeliveryDelayMs: 60_000,
		});

		await runUntil(dispatcher, async () => {
			await eventually(() => attempted.includes(2));
			await outbox.add([makeCommitted(3)]);
			await eventually(() => attempted.includes(3));
		});

		expect(attempted).toEqual([1, 2, 3]);
	});

	it("paces the next poll by its failed cycles and not by the attempts of the failed record", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 100 });
		await outbox.add([makeCommitted(1)]);
		for (let attempt = 1; attempt <= 12; attempt++) {
			await outbox.markFailed(
				{ dispatchId: "evt-1" },
				{ redeliveryDelayMs: 0 },
			);
		}
		let failures = 1;
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (failures > 0) {
					failures--;
					throw new Error("blip");
				}
				delivered.push(record.event.payload.n);
			},
		};
		// A backoff that reads the 13 attempts of the record takes 4096 ms.
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			baseDelayMs: 1,
			maxDelayMs: 60_000,
		});

		await runUntil(dispatcher, () => eventually(() => delivered.length === 1));

		expect(delivered).toEqual([1]);
	});

	it("postpones a record after a transient failure, and reports no failed delivery", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const postpone = vi.spyOn(outbox, "postpone");
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({
			outbox,
			sink: connectionResetSink,
			redeliveryDelayMs: 100,
		});

		await dispatcher.drainOnce();

		expect(
			postpone.mock.calls.map(([record, postponement]) => [
				record.dispatchId,
				postponement,
			]),
		).toEqual([["evt-1", { redeliveryDelayMs: 100 }]]);
		expect(markFailed).not.toHaveBeenCalled();
	});

	it("passes a delay with a postponement that doubles for each earlier postponement of the record, up to its own ceiling", async () => {
		let now = 0;
		const outbox = new InMemoryOutbox<TestEvent>({
			clock: () => new Date(now),
		});
		await outbox.add([makeCommitted(1)]);
		const postpone = vi.spyOn(outbox, "postpone");
		const dispatcher = fastDispatcher({
			outbox,
			sink: connectionResetSink,
			redeliveryDelayMs: 100,
			maxTransientRedeliveryDelayMs: 1_000,
		});

		for (let postponement = 1; postponement <= 6; postponement++) {
			await dispatcher.drainOnce();
			now += 1_000;
		}

		expect(
			postpone.mock.calls.map(
				([, postponement]) => postponement.redeliveryDelayMs,
			),
		).toEqual([100, 200, 400, 800, 1_000, 1_000]);
	});

	it("starts the delay of a postponement at one second and stops its growth at 30 seconds by default", async () => {
		let now = 0;
		const outbox = new InMemoryOutbox<TestEvent>({
			clock: () => new Date(now),
		});
		await outbox.add([makeCommitted(1)]);
		const postpone = vi.spyOn(outbox, "postpone");
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: connectionResetSink,
			random: () => 0.5,
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		for (let postponement = 1; postponement <= 7; postponement++) {
			await dispatcher.drainOnce();
			now += 30_000;
		}

		expect(
			postpone.mock.calls.map(
				([, postponement]) => postponement.redeliveryDelayMs,
			),
		).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
	});

	it("grows the delay of a postponement with the postponements of the record, not with its attempts", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		for (let attempt = 1; attempt <= 3; attempt++) {
			await outbox.markFailed(
				{ dispatchId: "evt-1" },
				{ redeliveryDelayMs: 0 },
			);
		}
		const postpone = vi.spyOn(outbox, "postpone");
		const dispatcher = fastDispatcher({
			outbox,
			sink: connectionResetSink,
			redeliveryDelayMs: 100,
		});

		await dispatcher.drainOnce();

		expect(postpone.mock.calls[0]?.[1].redeliveryDelayMs).toBe(100);
	});

	it("grows the redelivery delay of a counted failure with the attempts of the record, not with its postponements", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		for (let postponement = 1; postponement <= 3; postponement++) {
			await outbox.postpone({ dispatchId: "evt-1" }, { redeliveryDelayMs: 0 });
		}
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			redeliveryDelayMs: 100,
		});

		await dispatcher.drainOnce();

		expect(markFailed.mock.calls[0]?.[1].redeliveryDelayMs).toBe(100);
	});

	it("keeps the growth of the redelivery delay of a counted failure above the ceiling of a postponement", async () => {
		let now = 0;
		const outbox = new InMemoryOutbox<TestEvent>({
			maxDeliveryAttempts: 5,
			clock: () => new Date(now),
		});
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			redeliveryDelayMs: 100,
			maxTransientRedeliveryDelayMs: 200,
			maxRedeliveryDelayMs: 1_000,
		});

		for (let attempt = 1; attempt <= 5; attempt++) {
			await dispatcher.drainOnce();
			now += 1_000;
		}

		expect(
			markFailed.mock.calls.map(([, failure]) => failure.redeliveryDelayMs),
		).toEqual([100, 200, 400, 800, 1_000]);
	});

	it("delivers the record of another source in the pass in which a delivery fails with a transient failure", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw connectionReset();
				delivered.push(record.event.payload.n);
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink });

		const outcome = await dispatcher.drainOnce();

		expect(delivered).toEqual([2]);
		expect(outcome).toBe("stopped");
	});

	it("delivers the record of another source in the pass in which a delivery fails with a counted failure", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw new Error("poison");
				delivered.push(record.event.payload.n);
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink });

		const outcome = await dispatcher.drainOnce();

		expect(delivered).toEqual([2]);
		expect(outcome).toBe("stopped");
	});

	it("skips the later records of a source in the batch after its failed delivery", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([
			makeCommitted(1),
			makeLaterCommitted(2, 1),
			makeCommitted(3),
		]);
		const attempted: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 1) throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink, redeliveryDelayMs: 100 });

		await dispatcher.drainOnce();

		expect(attempted).toEqual([1, 3]);
	});

	it("delivers a failed record in the pass in which its redelivery delay ends", async () => {
		let now = 0;
		const outbox = new InMemoryOutbox<TestEvent>({
			clock: () => new Date(now),
		});
		await outbox.add([1, 2, 3].map(makeCommitted));
		let failures = 1;
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1 && failures > 0) {
					failures--;
					throw connectionReset();
				}
				now += 10;
				delivered.push(record.event.payload.n);
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			batchSize: 1,
			redeliveryDelayMs: 5,
		});

		await dispatcher.drainOnce();

		expect(delivered).toEqual([2, 1, 3]);
	});

	it("delivers a failed record again in the next batch of the pass when no redelivery delay holds it back", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		let failures = 1;
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1 && failures > 0) {
					failures--;
					throw connectionReset();
				}
				delivered.push(record.event.payload.n);
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink, redeliveryDelayMs: 0 });

		await dispatcher.drainOnce();

		expect(delivered).toEqual([2, 1]);
	});

	it("delivers the later record of a source in the batch in which the outbox dead-letters its failed record", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1), makeLaterCommitted(2, 1)]);
		const poll = vi.spyOn(outbox, "getPending");
		const delivered: { n: number; poll: number }[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw new Error("poison");
				delivered.push({
					n: record.event.payload.n,
					poll: poll.mock.calls.length,
				});
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink });

		await dispatcher.drainOnce();

		expect(delivered).toEqual([{ n: 2, poll: 1 }]);
	});

	it.each([
		["no source", undefined],
		["a source without an aggregate type", { aggregateId: "thing-2" }],
		["a source without an aggregate id", { aggregateType: "Thing" }],
	])(
		"reports a record with %s, and delivers nothing of its batch",
		async (_case, source) => {
			const published: string[] = [];
			const pollErrors: unknown[] = [];
			const dispatcher = fastDispatcher({
				outbox: interceptOutbox(new InMemoryOutbox<TestEvent>(), {
					getPending: async () => [
						{ ...makeCommitted(1), dispatchId: "evt-1" },
						{
							...makeCommitted(2),
							dispatchId: "evt-2",
							source: source as never,
						},
					],
				}),
				sink: {
					publish: async (record) => {
						published.push(record.dispatchId);
					},
				},
				observers: { onPollError: (error) => pollErrors.push(error) },
			});

			const outcome = await dispatcher.drainOnce();

			expect(outcome).toBe("stopped");
			expect(published).toEqual([]);
			expect(pollErrors).toEqual([
				new TypeError(
					'OutboxDispatcher: the outbox returned record "evt-2" without a valid source. ' +
						"An outbox must return the aggregate type and the aggregate id of each record.",
				),
			]);
		},
	);

	it("waits for the failure backoff after the outbox returns a record without a valid source", async () => {
		vi.useFakeTimers();
		let polls = 0;
		const dispatcher = fastDispatcher({
			outbox: interceptOutbox(new InMemoryOutbox<TestEvent>(), {
				getPending: async () => {
					polls++;
					return [
						{
							...makeCommitted(1),
							dispatchId: "evt-1",
							source: undefined as never,
						},
					];
				},
			}),
			sink: { publish: async () => {} },
			baseDelayMs: 1_000,
			maxDelayMs: 1_000,
		});
		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(500);

			expect(polls).toBe(1);
		} finally {
			stop.abort();
			await loop;
			vi.useRealTimers();
		}
	});

	it("continues the pass after a failed delivery when a delivery succeeds before the next failed delivery", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([1, 2, 3, 4, 5].map(makeCommitted));
		const attempted: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 1 || record.event.payload.n === 3) {
					throw new Error("poison");
				}
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink, redeliveryDelayMs: 100 });

		await dispatcher.drainOnce();

		expect(attempted).toEqual([1, 2, 3, 4, 5]);
	});

	it("ends the pass at the second failed delivery in a row, so an outage postpones two records in one pass", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([1, 2, 3, 4, 5].map(makeCommitted));
		const postpone = vi.spyOn(outbox, "postpone");
		const dispatcher = fastDispatcher({ outbox, sink: connectionResetSink });

		const outcome = await dispatcher.drainOnce();

		expect(postpone.mock.calls.map(([record]) => record.dispatchId)).toEqual([
			"evt-1",
			"evt-2",
		]);
		expect(outcome).toBe("stopped");
	});

	it("ends the pass at the second failed delivery in a row, so an outage with counted failures counts two attempts in one pass", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([1, 2, 3, 4, 5].map(makeCommitted));
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({ outbox, sink: alwaysFailingSink });

		const outcome = await dispatcher.drainOnce();

		expect(markFailed.mock.calls.map(([record]) => record.dispatchId)).toEqual([
			"evt-1",
			"evt-2",
		]);
		expect(outcome).toBe("stopped");
	});

	it("polls at the poll interval, not at the failure backoff, while a failed record waits for its redelivery delay", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		let failures = 1;
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (failures > 0) {
					failures--;
					throw new Error("blip");
				}
				delivered.push(record.event.payload.n);
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			baseDelayMs: 60_000,
			maxDelayMs: 60_000,
			redeliveryDelayMs: 5,
		});

		await runUntil(dispatcher, () => eventually(() => delivered.length === 1));

		expect(delivered).toEqual([1]);
	});

	it("waits for the failure backoff after a record without a redelivery delay fails two times in a row", async () => {
		vi.useFakeTimers();
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 100 });
		await outbox.add([makeCommitted(1)]);
		let attempts = 0;
		const sink: OutboxSink<TestEvent> = {
			publish: async () => {
				attempts++;
				throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			redeliveryDelayMs: 0,
			baseDelayMs: 1_000,
			maxDelayMs: 1_000,
		});
		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(500);

			expect(attempts).toBe(2);
		} finally {
			stop.abort();
			await loop;
			vi.useRealTimers();
		}
	});

	it("ends the pass when the outbox rejects the failure report", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const reportError = new Error("storage blip");
		outbox.markFailed = async () => {
			throw reportError;
		};
		const attempted: number[] = [];
		const errors: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 1) throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: { onDispatchError: (error) => errors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(attempted).toEqual([1]);
		expect(errors[1]).toBe(reportError);
	});

	it("ends the pass when the outbox rejects the postponement", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const postponementError = new Error("storage blip");
		outbox.postpone = async () => {
			throw postponementError;
		};
		const attempted: number[] = [];
		const errors: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 1) throw connectionReset();
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: { onDispatchError: (error) => errors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(attempted).toEqual([1]);
		expect(errors[1]).toBe(postponementError);
	});

	it("moves a record to the dead letters at its first permanent failure, with no failure report and no postponement", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const moveToDeadLetters = vi.spyOn(outbox, "moveToDeadLetters");
		const markFailed = vi.spyOn(outbox, "markFailed");
		const postpone = vi.spyOn(outbox, "postpone");
		const deliveryError = new Error("rejected payload");
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async () => {
					throw deliveryError;
				},
			},
			classifyFailure: () => "permanent",
		});

		await dispatcher.drainOnce();

		expect(
			moveToDeadLetters.mock.calls.map(([record, failure]) => [
				record.dispatchId,
				failure,
			]),
		).toEqual([["evt-1", { error: deliveryError }]]);
		expect(markFailed).not.toHaveBeenCalled();
		expect(postpone).not.toHaveBeenCalled();
		expect(await outbox.deadLetters()).toMatchObject([
			{ dispatchId: "evt-1", attempts: 1 },
		]);
	});

	it("reports the dead letter of a permanent failure to onDeadLetter", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const deadLettered: DeadLetterRecord<TestEvent>[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			classifyFailure: () => "permanent",
			observers: { onDeadLetter: (record) => deadLettered.push(record) },
		});

		await dispatcher.drainOnce();

		expect(deadLettered).toEqual(await outbox.deadLetters());
		expect(deadLettered).toMatchObject([{ dispatchId: "evt-1", attempts: 1 }]);
	});

	it("delivers the later record of a source in the batch in which a permanent failure dead-letters its earlier record", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeLaterCommitted(2, 1)]);
		const poll = vi.spyOn(outbox, "getPending");
		const delivered: { n: number; poll: number }[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw new Error("poison");
				delivered.push({
					n: record.event.payload.n,
					poll: poll.mock.calls.length,
				});
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			classifyFailure: () => "permanent",
		});

		await dispatcher.drainOnce();

		expect(delivered).toEqual([{ n: 2, poll: 1 }]);
	});

	it("moves a record to the dead letters when a permanent failure is the end of the delivery budget", async () => {
		vi.useFakeTimers();
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		let sinkStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			sinkStarted = resolve;
		});
		const sink: OutboxSink<TestEvent> = {
			publish: async () => {
				sinkStarted();
				await new Promise<void>(() => {});
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			deliveryTimeoutMs: 5,
			classifyFailure: () => "permanent",
		});

		try {
			const execution = dispatcher.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);
			await execution;

			expect(await outbox.deadLetters()).toMatchObject([
				{ dispatchId: "evt-1", attempts: 1 },
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("holds back the later record of a source in the batch when the outbox ignores the move to the dead letters", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([
			makeCommitted(1),
			makeLaterCommitted(2, 1),
			makeCommitted(3),
		]);
		outbox.moveToDeadLetters = async () => undefined;
		const poll = vi.spyOn(outbox, "getPending");
		const attempted: { n: number; poll: number }[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push({
					n: record.event.payload.n,
					poll: poll.mock.calls.length,
				});
				if (record.event.payload.n === 1) throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			classifyFailure: () => "permanent",
		});

		await dispatcher.drainOnce();

		expect(attempted.filter((attempt) => attempt.poll === 1)).toEqual([
			{ n: 1, poll: 1 },
			{ n: 3, poll: 1 },
		]);
	});

	it("ends the pass when the outbox rejects the move to the dead letters", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const moveError = new Error("storage blip");
		outbox.moveToDeadLetters = async () => {
			throw moveError;
		};
		const attempted: number[] = [];
		const errors: unknown[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 1) throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({
			outbox,
			sink,
			classifyFailure: () => "permanent",
			observers: { onDispatchError: (error) => errors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(attempted).toEqual([1]);
		expect(errors[1]).toBe(moveError);
	});

	it("ends the pass at the second failed delivery in a row, so a sink that rejects each record dead-letters two records in one pass", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([1, 2, 3, 4, 5].map(makeCommitted));
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			classifyFailure: () => "permanent",
		});

		const outcome = await dispatcher.drainOnce();

		expect(
			(await outbox.deadLetters()).map((record) => record.dispatchId),
		).toEqual(["evt-1", "evt-2"]);
		expect(outcome).toBe("stopped");
	});

	it("reports the failed delivery and ends the pass when the outbox rejects the acknowledgement of the records before it", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1), makeCommitted(2), makeCommitted(3)]);
		outbox.markDispatched = async () => {
			throw new Error("ack failed");
		};
		const markFailed = vi.spyOn(outbox, "markFailed");
		const attempted: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				attempted.push(record.event.payload.n);
				if (record.event.payload.n === 2) throw new Error("poison");
			},
		};
		const dispatcher = fastDispatcher({ outbox, sink });

		await dispatcher.drainOnce();

		expect(attempted).toEqual([1, 2]);
		expect(markFailed.mock.calls.map(([record]) => record.dispatchId)).toEqual([
			"evt-2",
		]);
	});

	it("reports a record of a tracking outbox without a valid postponement count, and postpones nothing", async () => {
		const postponements: unknown[] = [];
		const outbox = {
			...recordingOutbox<TestEvent>({
				getPending: async () => [
					{ ...makeCommitted(1), dispatchId: "evt-1", attempts: 0 },
				],
			}),
			markFailed: async () => undefined,
			postpone: async (...postponement: unknown[]) => {
				postponements.push(postponement);
			},
			moveToDeadLetters: async () => undefined,
			releaseClaims: async () => {},
			claimLeaseMs: undefined,
			deadLetters: async () => [],
		};
		const errors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: connectionResetSink,
			observers: { onDispatchError: (error) => errors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(errors[1]).toEqual(
			new TypeError(
				'OutboxDispatcher: the outbox returned record "evt-1" with postponements undefined. A tracking outbox must return an integer of at least 0.',
			),
		);
		expect(postponements).toEqual([]);
	});

	it("reports a record of a tracking outbox without a valid attempt count, and counts no attempt", async () => {
		const failureReports: unknown[] = [];
		const outbox = {
			...recordingOutbox<TestEvent>({
				getPending: async () => [{ ...makeCommitted(1), dispatchId: "evt-1" }],
			}),
			markFailed: async (...report: unknown[]) => {
				failureReports.push(report);
				return undefined;
			},
			postpone: async () => {},
			moveToDeadLetters: async () => undefined,
			releaseClaims: async () => {},
			claimLeaseMs: undefined,
			deadLetters: async () => [],
		};
		const errors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			observers: { onDispatchError: (error) => errors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(errors[1]).toEqual(
			new TypeError(
				'OutboxDispatcher: the outbox returned record "evt-1" with attempts undefined. A tracking outbox must return an integer of at least 0.',
			),
		);
		expect(failureReports).toEqual([]);
	});

	it("a throwing failure classifier becomes observable unknown failure and cannot break the loop", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw new Error("poison");
				delivered.push(record.event.payload.n);
			},
		};

		const assessments: unknown[] = [];
		const classifierError = new Error("classifier bug");
		const options = {
			outbox,
			sink,
			classifyFailure: () => {
				throw classifierError;
			},
			observers: {
				onDispatchError: (
					_error: unknown,
					_record: unknown,
					assessment?: unknown,
				) => assessments.push(assessment),
			},
		};
		const dispatcher = fastDispatcher(options);
		await runUntil(dispatcher, () => eventually(() => delivered.length === 1));

		// The safe default under a broken classifier: the failure counted,
		// the poison record dead-lettered, the successor flowed.
		expect(delivered).toEqual([2]);
		expect(await outbox.deadLetters()).toHaveLength(1);
		expect(assessments[0]).toMatchObject({
			kind: "unknown",
			classifierError,
		});
	});

	it("postpones a record for the redelivery delay that the classifier gives after a transient failure", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const postpone = vi.spyOn(outbox, "postpone");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			random: () => 1,
			classifyFailure: () => ({ kind: "transient", redeliveryDelayMs: 90_000 }),
		});

		await dispatcher.drainOnce();

		expect(postpone.mock.calls.map(([, postponement]) => postponement)).toEqual(
			[{ redeliveryDelayMs: 90_000 }],
		);
	});

	it("reports a counted failure with the redelivery delay that the classifier gives", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const deliveryError = new Error("throttled");
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async () => {
					throw deliveryError;
				},
			},
			random: () => 1,
			classifyFailure: () => ({ kind: "unknown", redeliveryDelayMs: 90_000 }),
		});

		await dispatcher.drainOnce();

		expect(markFailed.mock.calls.map(([, failure]) => failure)).toEqual([
			{ error: deliveryError, redeliveryDelayMs: 90_000 },
		]);
	});

	it.each(["transient", "unknown"] as const)(
		"uses the computed redelivery delay when the classifier gives a smaller delay for a failure of the kind %s",
		async (kind) => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1)]);
			const postpone = vi.spyOn(outbox, "postpone");
			const markFailed = vi.spyOn(outbox, "markFailed");
			const dispatcher = fastDispatcher({
				outbox,
				sink: alwaysFailingSink,
				redeliveryDelayMs: 4_000,
				classifyFailure: () => ({ kind, redeliveryDelayMs: 0 }),
			});

			await dispatcher.drainOnce();

			const delays = [...postpone.mock.calls, ...markFailed.mock.calls].map(
				([, delayed]) => delayed.redeliveryDelayMs,
			);
			expect(delays).toEqual([4_000]);
		},
	);

	it.each(["transient", "unknown"] as const)(
		"keeps a redelivery delay of the classifier above the computed delay for a failure of the kind %s, and adds no jitter",
		async (kind) => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1)]);
			const postpone = vi.spyOn(outbox, "postpone");
			const markFailed = vi.spyOn(outbox, "markFailed");
			const dispatcher = fastDispatcher({
				outbox,
				sink: alwaysFailingSink,
				redeliveryDelayMs: 4_000,
				random: () => 1,
				classifyFailure: () => ({ kind, redeliveryDelayMs: 90_000 }),
			});

			await dispatcher.drainOnce();

			const delays = [...postpone.mock.calls, ...markFailed.mock.calls].map(
				([, delayed]) => delayed.redeliveryDelayMs,
			);
			expect(delays).toEqual([90_000]);
		},
	);

	it.each(["transient", "unknown"] as const)(
		"stops the redelivery delay that the classifier gives for a failure of the kind %s at maxRedeliveryDelayMs",
		async (kind) => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1)]);
			const postpone = vi.spyOn(outbox, "postpone");
			const markFailed = vi.spyOn(outbox, "markFailed");
			const dispatcher = fastDispatcher({
				outbox,
				sink: alwaysFailingSink,
				maxRedeliveryDelayMs: 60_000,
				classifyFailure: () => ({ kind, redeliveryDelayMs: 90_000 }),
			});

			await dispatcher.drainOnce();

			const delays = [...postpone.mock.calls, ...markFailed.mock.calls].map(
				([, delayed]) => delayed.redeliveryDelayMs,
			);
			expect(delays).toEqual([60_000]);
		},
	);

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, "90"])(
		"uses the computed redelivery delay and reports a classifier error when the classifier gives the redelivery delay %s",
		async (redeliveryDelayMs) => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1), makeCommitted(2)]);
			const postpone = vi.spyOn(outbox, "postpone");
			const delivered: number[] = [];
			const assessments: unknown[] = [];
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: async (record) => {
						if (record.event.payload.n === 1) throw new Error("throttled");
						delivered.push(record.event.payload.n);
					},
				},
				redeliveryDelayMs: 100,
				classifyFailure: () => ({
					kind: "transient",
					redeliveryDelayMs: redeliveryDelayMs as number,
				}),
				observers: {
					onDispatchError: (_error, _record, assessment) =>
						assessments.push(assessment),
				},
			});

			await dispatcher.drainOnce();

			expect(
				postpone.mock.calls.map(([, postponement]) => postponement),
			).toEqual([{ redeliveryDelayMs: 100 }]);
			expect(assessments).toEqual([
				{
					kind: "transient",
					classifierError: new TypeError(
						`Delivery failure classifier returned invalid redeliveryDelayMs: ${redeliveryDelayMs}`,
					),
				},
			]);
			expect(delivered).toEqual([2]);
		},
	);

	it("moves a record to the dead letters after a permanent failure for which the classifier gives a redelivery delay", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const postpone = vi.spyOn(outbox, "postpone");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			classifyFailure: () => ({ kind: "permanent", redeliveryDelayMs: 90_000 }),
		});

		await dispatcher.drainOnce();

		expect(await outbox.deadLetters()).toMatchObject([
			{ dispatchId: "evt-1", attempts: 1 },
		]);
		expect(markFailed).not.toHaveBeenCalled();
		expect(postpone).not.toHaveBeenCalled();
	});

	describe("pause for a throttled receiver", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		const pauseFor30Seconds = () => ({
			kind: "transient" as const,
			redeliveryDelayMs: 30_000,
			pausesWorker: true,
		});

		it("sends no record of another source until the time that the receiver named ends", async () => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1), makeCommitted(2), makeCommitted(3)]);
			const publish = vi.fn(async () => {
				throw new Error("429");
			});
			const dispatcher = fastDispatcher({
				outbox,
				sink: { publish },
				classifyFailure: pauseFor30Seconds,
			});

			const stop = new AbortController();
			const loop = dispatcher.run(stop.signal);
			await vi.advanceTimersByTimeAsync(29_900);
			const callsDuringThePause = publish.mock.calls.length;
			await vi.advanceTimersByTimeAsync(200);
			const callsAfterThePause = publish.mock.calls.length;
			stop.abort();
			await loop;

			expect(callsDuringThePause).toBe(1);
			expect(callsAfterThePause).toBe(2);
		});

		it("acknowledges the records that it delivered before the pause and polls again after it", async () => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1), makeCommitted(2), makeCommitted(3)]);
			const getPending = vi.spyOn(outbox, "getPending");
			const delivered: number[] = [];
			let isThrottled = true;
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: async ({ event }) => {
						if (isThrottled && event.payload.n === 2) throw new Error("429");
						delivered.push(event.payload.n);
					},
				},
				classifyFailure: pauseFor30Seconds,
			});

			await dispatcher.drainOnce();
			isThrottled = false;
			const deliveredBeforeThePause = [...delivered];
			getPending.mockClear();
			const duringThePause = await dispatcher.drainOnce();
			const pollsDuringThePause = getPending.mock.calls.length;
			await vi.advanceTimersByTimeAsync(31_000);
			const afterThePause = await dispatcher.drainOnce();

			expect(deliveredBeforeThePause).toEqual([1]);
			expect(duringThePause).toBe("paused");
			expect(pollsDuringThePause).toBe(0);
			expect(afterThePause).toBe("drained");
			expect(delivered.sort()).toEqual([1, 2, 3]);
		});

		it("pauses when the outbox does not track the dispatch", async () => {
			const inner = new InMemoryOutbox<TestEvent>();
			await inner.add([makeCommitted(1), makeCommitted(2)]);
			const publish = vi.fn(async () => {
				throw new Error("429");
			});
			const dispatcher = fastDispatcher({
				outbox: interceptOutbox(inner, {}),
				sink: { publish },
				classifyFailure: pauseFor30Seconds,
			});

			const stop = new AbortController();
			const loop = dispatcher.run(stop.signal);
			await vi.advanceTimersByTimeAsync(29_900);
			const callsDuringThePause = publish.mock.calls.length;
			await vi.advanceTimersByTimeAsync(200);
			stop.abort();
			await loop;

			expect(callsDuringThePause).toBe(1);
			expect(publish).toHaveBeenCalledTimes(2);
		});

		it("pauses when the outbox does not store the failure report", async () => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add([makeCommitted(1), makeCommitted(2)]);
			vi.spyOn(outbox, "postpone").mockRejectedValue(new Error("store down"));
			const publish = vi.fn(async () => {
				throw new Error("429");
			});
			const dispatcher = fastDispatcher({
				outbox,
				sink: { publish },
				classifyFailure: pauseFor30Seconds,
			});

			await dispatcher.drainOnce();
			await dispatcher.drainOnce();

			expect(publish).toHaveBeenCalledTimes(1);
		});
	});

	it("reports a failed ack once per record of the delivered prefix", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1), makeCommitted(2), makeCommitted(3)]);
		let failAcks = 1;
		const outbox = interceptOutbox(inner, {
			markDispatched: async (ids) => {
				if (failAcks > 0) {
					failAcks--;
					throw new Error("ack failed");
				}
				return inner.markDispatched(ids);
			},
		});
		const reported: string[] = [];
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: {
				onDispatchError: (_error, record) =>
					reported.push(record.event.eventId),
			},
		});
		await runUntil(dispatcher, () => eventually(() => delivered.length >= 6));

		// Every record of the delivered prefix redelivers; each one gets its
		// own report, so the duplicates are traceable to the ack failure.
		expect(reported).toEqual(["evt-1", "evt-2", "evt-3"]);
	});

	it("does not mistake a plain outbox with an unrelated markFailed helper for a tracking outbox", async () => {
		const inner = new InMemoryOutbox<TestEvent>();
		await inner.add([makeCommitted(1), makeCommitted(2)]);
		const helperCalls: unknown[] = [];
		// Structurally an Outbox, plus a markFailed that is NOT the tracking
		// protocol (no deadLetters); the dispatcher must never call it.
		const outbox = {
			...interceptOutbox(inner, {}),
			markFailed: async (reason: string) => {
				helperCalls.push(reason);
			},
		};
		const delivered: number[] = [];
		let poisonAttempts = 0;
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1 && poisonAttempts < 2) {
					poisonAttempts++;
					throw new Error("poison");
				}
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink });
		// The wiring-test assertion the option docs recommend: tracking is
		// structurally OFF for this outbox, visible before anything runs.
		expect(dispatcher.usesDispatchTracking).toBe(false);
		await runUntil(dispatcher, () => eventually(() => delivered.length === 2));

		expect(delivered).toEqual([1, 2]);
		expect(helperCalls).toEqual([]);
	});

	it("rejects at construction a tracking outbox that does not implement postpone", () => {
		const outbox = {
			...recordingOutbox<TestEvent>(),
			markFailed: async () => undefined,
			deadLetters: async () => [],
		};
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		const construct = () => fastDispatcher({ outbox, sink });

		expect(construct).toThrow(
			new TypeError(
				"OutboxDispatcher: the outbox has markFailed and deadLetters, but no postpone. A tracking outbox must implement postpone, and a wrapper must forward it.",
			),
		);
	});

	it("rejects at construction a tracking outbox that does not implement moveToDeadLetters", () => {
		const outbox = {
			...recordingOutbox<TestEvent>(),
			markFailed: async () => undefined,
			postpone: async () => {},
			deadLetters: async () => [],
		};
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		const construct = () => fastDispatcher({ outbox, sink });

		expect(construct).toThrow(
			new TypeError(
				"OutboxDispatcher: the outbox has markFailed and deadLetters, but no moveToDeadLetters. A tracking outbox must implement moveToDeadLetters, and a wrapper must forward it.",
			),
		);
	});

	it("rejects at construction a tracking outbox that does not implement releaseClaims", () => {
		const outbox = {
			...recordingOutbox<TestEvent>(),
			markFailed: async () => undefined,
			postpone: async () => {},
			moveToDeadLetters: async () => undefined,
			deadLetters: async () => [],
		};
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		const construct = () => fastDispatcher({ outbox, sink });

		expect(construct).toThrow(
			new TypeError(
				"OutboxDispatcher: the outbox has markFailed and deadLetters, but no releaseClaims. A tracking outbox must implement releaseClaims, and a wrapper must forward it.",
			),
		);
	});

	it("rejects at construction a tracking outbox that does not state claimLeaseMs", () => {
		const outbox = {
			...recordingOutbox<TestEvent>(),
			markFailed: async () => undefined,
			postpone: async () => {},
			moveToDeadLetters: async () => undefined,
			releaseClaims: async () => {},
			deadLetters: async () => [],
		};
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		const construct = () =>
			fastDispatcher({
				outbox,
				sink,
			});

		expect(construct).toThrow(
			new TypeError(
				"OutboxDispatcher: the outbox has markFailed and deadLetters, but no claimLeaseMs. A tracking outbox must state claimLeaseMs, undefined if it does not claim, and a wrapper must forward it.",
			),
		);
	});

	it.each([400, Number.NaN])(
		"rejects at construction a lease of %s ms that does not cover the poll, one delivery, and its acknowledgement",
		(leaseMs) => {
			const construct = () =>
				fastDispatcher({
					outbox: new LeasingOutbox(leaseMs),
					sink: { publish: async () => {} },
					deliveryTimeoutMs: 200,
					storageTimeoutMs: 100,
				});

			expect(construct).toThrow(
				new RangeError(
					`OutboxDispatcher: the claimLeaseMs of the outbox must be greater than deliveryTimeoutMs + 2 * storageTimeoutMs (400), got ${leaseMs}. The lease must cover the poll, one delivery, and its acknowledgement.`,
				),
			);
		},
	);

	it("exposes active dispatch tracking via usesDispatchTracking", () => {
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };
		const tracking = fastDispatcher({
			outbox: new InMemoryOutbox<TestEvent>(),
			sink,
		});
		expect(tracking.usesDispatchTracking).toBe(true);

		const plain = fastDispatcher({
			outbox: interceptOutbox(new InMemoryOutbox<TestEvent>(), {}),
			sink,
		});
		expect(plain.usesDispatchTracking).toBe(false);
	});

	it("a throwing onDispatchError observer cannot break the loop", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				if (record.event.payload.n === 1) throw new Error("poison");
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({
			outbox,
			sink,
			observers: {
				onDispatchError: () => {
					throw new Error("observer bug");
				},
			},
		});
		await runUntil(dispatcher, () => eventually(() => delivered.length === 1));

		expect(delivered).toEqual([2]);
	});

	it("drains a backlog larger than the batch size", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add(Array.from({ length: 10 }, (_, i) => makeCommitted(i)));
		const delivered: number[] = [];
		const sink: OutboxSink<TestEvent> = {
			publish: async (record) => {
				delivered.push(record.event.payload.n);
			},
		};

		const dispatcher = fastDispatcher({ outbox, sink, batchSize: 3 });
		await runUntil(dispatcher, () => eventually(() => delivered.length === 10));

		expect(delivered).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	});

	it("resolves promptly on abort while idle", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink,
			pollIntervalMs: 60_000, // would hang without abortable sleep
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);
		await new Promise((resolve) => setTimeout(resolve, 5));
		stop.abort();
		await expect(loop).resolves.toBeUndefined();
	});

	it("validates numeric options at construction", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };
		expect(() => fastDispatcher({ outbox, sink, batchSize: 0 })).toThrow(
			"batchSize",
		);
		expect(() => fastDispatcher({ outbox, sink, pollIntervalMs: -1 })).toThrow(
			"pollIntervalMs",
		);
		expect(() =>
			fastDispatcher({ outbox, sink, baseDelayMs: Number.NaN }),
		).toThrow("baseDelayMs");
		expect(() =>
			fastDispatcher({ outbox, sink, deliveryTimeoutMs: -1 }),
		).toThrow("deliveryTimeoutMs");
		expect(() =>
			fastDispatcher({ outbox, sink, storageTimeoutMs: Number.NaN }),
		).toThrow("storageTimeoutMs");
	});

	it("rejects a delay above the largest timer delay at construction", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };
		expect(() =>
			fastDispatcher({ outbox, sink, pollIntervalMs: 2 ** 31 }),
		).toThrow("pollIntervalMs");
		expect(() => fastDispatcher({ outbox, sink, maxDelayMs: 2 ** 31 })).toThrow(
			"maxDelayMs",
		);
		expect(() =>
			fastDispatcher({ outbox, sink, deliveryTimeoutMs: 2 ** 31 }),
		).toThrow("deliveryTimeoutMs");
		expect(() =>
			fastDispatcher({ outbox, sink, storageTimeoutMs: 2 ** 31 }),
		).toThrow("storageTimeoutMs");
	});

	it("rejects a redelivery delay option that is not a timer delay at construction", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		expect(() =>
			fastDispatcher({ outbox, sink, redeliveryDelayMs: -1 }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: redeliveryDelayMs must be a finite number of milliseconds from 0 to 2147483647, got -1",
			),
		);
		expect(() =>
			fastDispatcher({ outbox, sink, redeliveryDelayMs: Number.NaN }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: redeliveryDelayMs must be a finite number of milliseconds from 0 to 2147483647, got NaN",
			),
		);
		expect(() =>
			fastDispatcher({ outbox, sink, maxRedeliveryDelayMs: -1 }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: maxRedeliveryDelayMs must be a finite number of milliseconds from 0 to 2147483647, got -1",
			),
		);
		expect(() =>
			fastDispatcher({ outbox, sink, maxRedeliveryDelayMs: 2 ** 31 }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: maxRedeliveryDelayMs must be a finite number of milliseconds from 0 to 2147483647, got 2147483648",
			),
		);
	});

	it("rejects a first redelivery delay above the ceiling at construction", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		expect(() =>
			fastDispatcher({
				outbox,
				sink,
				redeliveryDelayMs: 2_000,
				maxRedeliveryDelayMs: 1_000,
			}),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: redeliveryDelayMs (2000) must not be above maxRedeliveryDelayMs (1000)",
			),
		);
	});

	it("rejects a ceiling of the delay of a postponement that is not a timer delay at construction", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		expect(() =>
			fastDispatcher({ outbox, sink, maxTransientRedeliveryDelayMs: -1 }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: maxTransientRedeliveryDelayMs must be a finite number of milliseconds from 0 to 2147483647, got -1",
			),
		);
		expect(() =>
			fastDispatcher({ outbox, sink, maxTransientRedeliveryDelayMs: 2 ** 31 }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: maxTransientRedeliveryDelayMs must be a finite number of milliseconds from 0 to 2147483647, got 2147483648",
			),
		);
	});

	it("rejects a first redelivery delay above the ceiling of the delay of a postponement at construction", () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		const sink: OutboxSink<TestEvent> = { publish: async () => {} };

		expect(() =>
			fastDispatcher({
				outbox,
				sink,
				redeliveryDelayMs: 2_000,
				maxTransientRedeliveryDelayMs: 1_000,
			}),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: redeliveryDelayMs (2000) must not be above maxTransientRedeliveryDelayMs (1000)",
			),
		);
		expect(() =>
			fastDispatcher({ outbox, sink, redeliveryDelayMs: 60_000 }),
		).toThrow(
			new RangeError(
				"OutboxDispatcher: redeliveryDelayMs (60000) must not be above maxTransientRedeliveryDelayMs (30000, the default)",
			),
		);
	});

	it("accepts a first redelivery delay equal to the ceiling", async () => {
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 3 });
		await outbox.add([makeCommitted(1)]);
		const markFailed = vi.spyOn(outbox, "markFailed");
		const dispatcher = fastDispatcher({
			outbox,
			sink: alwaysFailingSink,
			redeliveryDelayMs: 0,
			maxRedeliveryDelayMs: 0,
		});

		await dispatcher.drainOnce();

		expect(
			markFailed.mock.calls.map(([, failure]) => failure.redeliveryDelayMs),
		).toEqual([0, 0]);
	});

	it("dead-letters a record that always fails 511 seconds after its first attempt, with all defaults", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const startedAt = Date.now();
		const deadLetteredAfterMs: number[] = [];
		const dispatcher = new OutboxDispatcher<TestEvent>({
			outbox,
			sink: alwaysFailingSink,
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => deadLetteredAfterMs.push(Date.now() - startedAt),
			},
		});
		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(600_000);

			// The nine redelivery delays from 1 to 256 seconds add up to 511
			// seconds. Each attempt waits for the next poll, at most 250 ms.
			expect(deadLetteredAfterMs).toHaveLength(1);
			expect(deadLetteredAfterMs[0]).toBeGreaterThanOrEqual(511_000);
			expect(deadLetteredAfterMs[0]).toBeLessThan(511_000 + 9 * 250);
		} finally {
			stop.abort();
			await loop;
			random.mockRestore();
			vi.useRealTimers();
		}
	});

	it("dead-letters nothing in an outage of 60 seconds and delivers the record after it, with all defaults and the shortest jitter", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0);
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const outageEndsAt = Date.now() + 60_000;
		const delivered: number[] = [];
		const dispatcher = new OutboxDispatcher<TestEvent>({
			outbox,
			sink: {
				publish: async (record) => {
					if (Date.now() < outageEndsAt) throw new Error("the broker is down");
					delivered.push(record.event.payload.n);
				},
			},
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});
		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(60_000);
			const deadLettersAtTheEndOfTheOutage = await outbox.deadLetters();
			await vi.advanceTimersByTimeAsync(60_000);

			expect(deadLettersAtTheEndOfTheOutage).toEqual([]);
			expect(delivered).toEqual([1]);
			expect(await outbox.deadLetters()).toEqual([]);
		} finally {
			stop.abort();
			await loop;
			random.mockRestore();
			vi.useRealTimers();
		}
	});

	it("dead-letters nothing while the sink fails with a refused connection for 20 minutes, and delivers the record after it, with all defaults", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([makeCommitted(1)]);
		const outageEndsAt = Date.now() + 1_200_000;
		const delivered: number[] = [];
		const dispatcher = new OutboxDispatcher<TestEvent>({
			outbox,
			sink: {
				publish: async (record) => {
					if (Date.now() < outageEndsAt) {
						throw new TypeError("fetch failed", {
							cause: Object.assign(
								new Error("connect ECONNREFUSED 127.0.0.1:5672"),
								{ code: "ECONNREFUSED" },
							),
						});
					}
					delivered.push(record.event.payload.n);
				},
			},
			observers: {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});
		const stop = new AbortController();
		const loop = dispatcher.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(1_200_000);
			const deadLettersAtTheEndOfTheOutage = await outbox.deadLetters();
			const deliveredAtTheEndOfTheOutage = [...delivered];
			await vi.advanceTimersByTimeAsync(10_000);

			expect(deadLettersAtTheEndOfTheOutage).toEqual([]);
			expect(deliveredAtTheEndOfTheOutage).toEqual([]);
			expect(delivered).toEqual([1]);
		} finally {
			stop.abort();
			await loop;
			random.mockRestore();
			vi.useRealTimers();
		}
	});

	describe("drainOnce", () => {
		it("dispatches the whole backlog in one pass and reports drained", async () => {
			const outbox = new InMemoryOutbox<TestEvent>();
			await outbox.add(Array.from({ length: 7 }, (_, i) => makeCommitted(i)));
			const delivered: number[] = [];
			const sink: OutboxSink<TestEvent> = {
				publish: async (record) => {
					delivered.push(record.event.payload.n);
				},
			};

			const dispatcher = fastDispatcher({ outbox, sink, batchSize: 3 });
			await expect(dispatcher.drainOnce()).resolves.toBe("drained");

			expect(delivered).toEqual([0, 1, 2, 3, 4, 5, 6]);
			expect(await outbox.getPending()).toHaveLength(0);
		});

		it("returns stopped on a failure, leaving the failed record for the next tick", async () => {
			const outbox = new InMemoryOutbox<TestEvent>({
				maxDeliveryAttempts: 99,
			});
			await outbox.add([makeCommitted(1), makeCommitted(2)]);
			let fail = true;
			const sink: OutboxSink<TestEvent> = {
				publish: async (record) => {
					if (record.event.payload.n === 2 && fail) {
						throw new Error("transient");
					}
				},
			};

			const dispatcher = fastDispatcher({ outbox, sink });
			await expect(dispatcher.drainOnce()).resolves.toBe("stopped");
			expect(await outbox.getPending()).toHaveLength(1);

			// Next tick succeeds.
			fail = false;
			await expect(dispatcher.drainOnce()).resolves.toBe("drained");
			expect(await outbox.getPending()).toHaveLength(0);
		});

		it("never rejects on a poll failure", async () => {
			const outbox = recordingOutbox<TestEvent>({
				add: async () => {},
				getPending: async () => {
					throw new Error("storage down");
				},
			});
			const sink: OutboxSink<TestEvent> = { publish: async () => {} };
			const pollErrors: unknown[] = [];

			const dispatcher = fastDispatcher({
				outbox,
				sink,
				observers: {
					onPollError: (error) => {
						pollErrors.push(error);
					},
				},
			});
			await expect(dispatcher.drainOnce()).resolves.toBe("stopped");
			expect(pollErrors).toHaveLength(1);
		});

		/** An outbox whose first read takes its page and returns it at `releaseFirstRead`. */
		function withHeldFirstRead(inner: InMemoryOutbox<TestEvent>) {
			let reads = 0;
			let releaseFirstRead = () => {};
			const firstReadMayReturn = new Promise<void>((resolve) => {
				releaseFirstRead = resolve;
			});
			let firstReadTookItsPage = () => {};
			const firstReadTaken = new Promise<void>((resolve) => {
				firstReadTookItsPage = resolve;
			});
			const outbox = interceptOutbox(inner, {
				getPending: async (limit) => {
					reads += 1;
					const page = await inner.getPending(limit);
					if (reads === 1) {
						firstReadTookItsPage();
						await firstReadMayReturn;
					}
					return page;
				},
			});
			return { outbox, reads: () => reads, firstReadTaken, releaseFirstRead };
		}

		const discardingSink: OutboxSink<TestEvent> = { publish: async () => {} };

		it("delivers a record that a commit stored after the last read of a pass, before a call that arrived after the commit answers", async () => {
			const inner = new InMemoryOutbox<TestEvent>();
			const { outbox, firstReadTaken, releaseFirstRead } =
				withHeldFirstRead(inner);
			const delivered: number[] = [];
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: async (record) => {
						delivered.push(record.event.payload.n);
					},
				},
			});
			const passThatReadBeforeTheCommit = dispatcher.drainOnce();
			await firstReadTaken;
			await inner.add([makeCommitted(1)]);

			const callAfterTheCommit = dispatcher.drainOnce();
			releaseFirstRead();

			expect(await callAfterTheCommit).toBe("drained");
			expect(delivered).toEqual([1]);
			expect(await passThatReadBeforeTheCommit).toBe("drained");
		});

		it("runs one next pass for all the calls that arrive during a pass", async () => {
			const { outbox, reads, firstReadTaken, releaseFirstRead } =
				withHeldFirstRead(new InMemoryOutbox<TestEvent>());
			const dispatcher = fastDispatcher({ outbox, sink: discardingSink });
			const first = dispatcher.drainOnce();
			await firstReadTaken;

			const duringThePass = [
				dispatcher.drainOnce(),
				dispatcher.drainOnce(),
				dispatcher.drainOnce(),
			];
			releaseFirstRead();

			expect(await Promise.all([first, ...duringThePass])).toEqual([
				"drained",
				"drained",
				"drained",
				"drained",
			]);
			expect(reads()).toBe(2);
		});

		it("starts no read for a waiting call while the pass in flight runs", async () => {
			const { outbox, reads, firstReadTaken, releaseFirstRead } =
				withHeldFirstRead(new InMemoryOutbox<TestEvent>());
			const dispatcher = fastDispatcher({ outbox, sink: discardingSink });
			const first = dispatcher.drainOnce();
			await firstReadTaken;

			const waiting = dispatcher.drainOnce();
			await new Promise((resolve) => setTimeout(resolve, 5));
			const readsWhileThePassRuns = reads();
			releaseFirstRead();
			await Promise.all([first, waiting]);

			expect(readsWhileThePassRuns).toBe(1);
		});

		it("answers stopped to a call with an aborted signal during a pass, and runs the next pass for the call after it", async () => {
			const { outbox, reads, firstReadTaken, releaseFirstRead } =
				withHeldFirstRead(new InMemoryOutbox<TestEvent>());
			const dispatcher = fastDispatcher({ outbox, sink: discardingSink });
			const first = dispatcher.drainOnce();
			await firstReadTaken;

			const aborted = await dispatcher.drainOnce(AbortSignal.abort());
			const callAfterIt = dispatcher.drainOnce();
			releaseFirstRead();
			await first;

			expect(aborted).toBe("stopped");
			expect(await callAfterIt).toBe("drained");
			expect(reads()).toBe(2);
		});

		it("answers stopped to a waiting call whose signal aborts, and runs the next pass for the other calls", async () => {
			const inner = new InMemoryOutbox<TestEvent>();
			const { outbox, firstReadTaken, releaseFirstRead } =
				withHeldFirstRead(inner);
			const dispatcher = fastDispatcher({ outbox, sink: discardingSink });
			const first = dispatcher.drainOnce();
			await firstReadTaken;
			await inner.add([makeCommitted(1)]);
			const stays = dispatcher.drainOnce();
			const stop = new AbortController();
			const leaves = dispatcher.drainOnce(stop.signal);

			stop.abort();

			expect(await leaves).toBe("stopped");
			releaseFirstRead();
			await first;
			expect(await stays).toBe("drained");
			expect(await inner.getPending()).toHaveLength(0);
		});

		it("answers stopped, not drained, to a waiting call when the first waiting call aborts before the next pass", async () => {
			const inner = new InMemoryOutbox<TestEvent>();
			const { outbox, firstReadTaken, releaseFirstRead } =
				withHeldFirstRead(inner);
			const dispatcher = fastDispatcher({ outbox, sink: discardingSink });
			const first = dispatcher.drainOnce();
			await firstReadTaken;
			await inner.add([makeCommitted(1)]);
			const stop = new AbortController();
			const firstWaiting = dispatcher.drainOnce(stop.signal);
			const secondWaiting = dispatcher.drainOnce();

			stop.abort();
			releaseFirstRead();

			expect(await firstWaiting).toBe("stopped");
			expect(await secondWaiting).toBe("stopped");
			await first;
			expect(await inner.getPending()).toHaveLength(1);
		});
	});
});

describe("eventBusSink", () => {
	it("delivers through the in-process bus and propagates handler failures", async () => {
		const bus = new InProcessEventBus<TestEvent>();
		const seen: number[] = [];
		bus.subscribe("ThingHappened", (event) => {
			if (event.payload.n === 99) throw new Error("handler failed");
			seen.push(event.payload.n);
		});
		const sink = eventBusSink<TestEvent>(bus);
		const context = {
			signal: new AbortController().signal,
			deadlineAt: Date.now() + 1_000,
		};

		const ok = makeEvent(7);
		const okMessage = makeCommitted(7);
		const okRecord: OutboxRecord<TestEvent> = {
			dispatchId: ok.eventId,
			event: ok,
			source: okMessage.source,
			position: okMessage.position,
		};
		await sink.publish(okRecord, context);
		expect(seen).toEqual([7]);

		const bad = makeEvent(99);
		const badMessage = makeCommitted(99);
		await expect(
			sink.publish(
				{
					dispatchId: bad.eventId,
					event: bad,
					source: badMessage.source,
					position: badMessage.position,
				},
				context,
			),
		).rejects.toThrow("handler failed");
	});

	it.each([
		["one handler fails", 1],
		["two handlers fail", 2],
	])(
		"counts no attempt for a transient failure when %s",
		async (_count, handlers) => {
			const bus = new InProcessEventBus<TestEvent>();
			for (let handler = 0; handler < handlers; handler += 1) {
				bus.subscribe("ThingHappened", () => {
					throw connectionReset();
				});
			}
			const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
			await outbox.add([makeCommitted(1)]);

			await fastDispatcher({
				outbox,
				sink: eventBusSink<TestEvent>(bus),
			}).drainOnce();

			expect(await outbox.deadLetters()).toEqual([]);
		},
	);

	it("counts an attempt when one of two failing handlers fails without a transient marker", async () => {
		const bus = new InProcessEventBus<TestEvent>();
		bus.subscribe("ThingHappened", () => {
			throw connectionReset();
		});
		bus.subscribe("ThingHappened", () => {
			throw new Error("poison");
		});
		const outbox = new InMemoryOutbox<TestEvent>({ maxDeliveryAttempts: 1 });
		await outbox.add([makeCommitted(1)]);

		await fastDispatcher({
			outbox,
			sink: eventBusSink<TestEvent>(bus),
		}).drainOnce();

		expect(await outbox.deadLetters()).toHaveLength(1);
	});
});

describe("OutboxDispatcher releases the claims of the records that it did not hand to the sink", () => {
	it("releases the skipped later record of a failed source", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([
			makeCommitted(1),
			makeLaterCommitted(2, 1),
			makeCommitted(3),
		]);
		const delivered: number[] = [];
		let failures = 0;
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async (record) => {
					const { n } = record.event.payload;
					if (n === 1 && failures === 0) {
						failures += 1;
						throw new Error("rejected one time");
					}
					delivered.push(n);
				},
			},
		});

		await dispatcher.drainOnce();

		expect(delivered).toEqual([3, 1, 2]);
	});

	it("releases the remainder of the batch after the second failed delivery in a row", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([1, 2, 3, 4].map(makeCommitted));
		const dispatcher = fastDispatcher({ outbox, sink: alwaysFailingSink });

		await dispatcher.drainOnce();

		expect(await outbox.deliverableIds()).toEqual([
			"evt-1",
			"evt-2",
			"evt-3",
			"evt-4",
		]);
	});

	it("releases the remainder of the batch when a shutdown comes between two deliveries", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([1, 2, 3].map(makeCommitted));
		const shutdown = new AbortController();
		const dispatcher = fastDispatcher({
			outbox,
			sink: { publish: async () => shutdown.abort() },
		});

		await dispatcher.drainOnce(shutdown.signal);

		expect(await outbox.deliverableIds()).toEqual(["evt-2", "evt-3"]);
	});

	it("keeps the claim of a delivery that a shutdown interrupted, because the sink can have the event", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([
			makeCommitted(1),
			makeLaterCommitted(2, 1),
			makeCommitted(3),
		]);
		const shutdown = new AbortController();
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: () => {
					shutdown.abort();
					return new Promise<void>(() => {});
				},
			},
		});

		await dispatcher.drainOnce(shutdown.signal);

		expect(await outbox.deliverableIds()).toEqual(["evt-3"]);
	});

	it("keeps the claim of a delivered record whose acknowledgement failed", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([makeCommitted(1), makeCommitted(2)]);
		vi.spyOn(outbox, "markDispatched").mockRejectedValue(
			new Error("the store is down"),
		);
		const dispatcher = fastDispatcher({
			outbox,
			sink: { publish: async () => {} },
		});

		await dispatcher.drainOnce();

		expect(await outbox.deliverableIds()).toEqual([]);
	});

	it("reports a failed release to onPollError and delivers the records of the next poll", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([makeCommitted(1), makeLaterCommitted(2, 1)]);
		const storeFailure = new Error("the store is down");
		vi.spyOn(outbox, "releaseClaims").mockRejectedValue(storeFailure);
		const pollErrors: unknown[] = [];
		const delivered: number[] = [];
		let failures = 0;
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async (record) => {
					if (failures === 0) {
						failures += 1;
						throw new Error("rejected one time");
					}
					delivered.push(record.event.payload.n);
				},
			},
			observers: { onPollError: (error) => pollErrors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(pollErrors).toEqual([storeFailure]);
		expect(delivered).toEqual([1]);
	});

	it("releases the other records of a batch with a record that the pass already acknowledged", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([1, 2, 3].map(makeCommitted));
		vi.spyOn(outbox, "markDispatched").mockResolvedValue();
		const claimPage = outbox.getPending.bind(outbox);
		vi.spyOn(outbox, "getPending")
			.mockImplementationOnce(() => claimPage(1))
			.mockImplementationOnce(async () => {
				await outbox.releaseClaims([{ dispatchId: "evt-1" }]);
				return claimPage();
			});
		const pollErrors: unknown[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: { publish: async () => {} },
			observers: { onPollError: (error) => pollErrors.push(error) },
		});

		await dispatcher.drainOnce();

		expect(pollErrors).toEqual([expect.any(AcknowledgedRecordPendingError)]);
		expect(await outbox.deliverableIds()).toEqual(["evt-2", "evt-3"]);
	});

	it("releases the other records of a batch with a record without a source, so that the next pass delivers them", async () => {
		const outbox = new ClaimingOutbox();
		await outbox.add([1, 2, 3].map(makeCommitted));
		const claimPage = outbox.getPending.bind(outbox);
		vi.spyOn(outbox, "getPending").mockImplementation(async (limit) =>
			(await claimPage(limit)).map((record) =>
				record.dispatchId === "evt-1"
					? { ...record, source: undefined as unknown as typeof record.source }
					: record,
			),
		);
		const delivered: number[] = [];
		const dispatcher = fastDispatcher({
			outbox,
			sink: {
				publish: async (record) => {
					delivered.push(record.event.payload.n);
				},
			},
		});

		await dispatcher.drainOnce();
		await dispatcher.drainOnce();

		expect(delivered).toEqual([2, 3]);
	});

	describe("a batch that outlasts the lease of its claims", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.restoreAllMocks();
			vi.useRealTimers();
		});

		const eventIds = [1, 2, 3, 4, 5, 6].map((n) => `evt-${n}`);
		const wait = (ms: number) =>
			new Promise<void>((resolve) => setTimeout(resolve, ms));

		it("delivers each record one time with a second dispatcher", async () => {
			const outbox = new LeasingOutbox(1_000);
			await outbox.add([1, 2, 3, 4, 5, 6].map(makeCommitted));
			const delivered: string[] = [];
			const dispatcher = () =>
				fastDispatcher({
					outbox,
					sink: {
						publish: async (record) => {
							delivered.push(record.dispatchId);
							await wait(250);
						},
					},
					deliveryTimeoutMs: 300,
					storageTimeoutMs: 100,
				});

			const first = dispatcher().drainOnce();
			await vi.advanceTimersByTimeAsync(1_010);
			const second = dispatcher().drainOnce();
			await vi.advanceTimersByTimeAsync(5_000);
			await Promise.all([first, second]);

			expect([...delivered].sort()).toEqual(eventIds);
		});

		it("starts no delivery that can outlast the claim, and acknowledges before the claim ends", async () => {
			const outbox = new LeasingOutbox(1_100);
			await outbox.add([1, 2, 3, 4, 5, 6].map(makeCommitted));
			const pollTimes: number[] = [];
			const claimPage = outbox.getPending.bind(outbox);
			vi.spyOn(outbox, "getPending").mockImplementation((limit) => {
				pollTimes.push(performance.now());
				return claimPage(limit);
			});
			const claimAges: Record<"delivery" | "acknowledgement", number[]> = {
				delivery: [],
				acknowledgement: [],
			};
			const claimAge = () => performance.now() - (pollTimes.at(-1) ?? 0);
			const acknowledge = outbox.markDispatched.bind(outbox);
			vi.spyOn(outbox, "markDispatched").mockImplementation((ids) => {
				claimAges.acknowledgement.push(claimAge());
				return acknowledge(ids);
			});
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: async () => {
						claimAges.delivery.push(claimAge());
						await wait(250);
					},
				},
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const drained = dispatcher.drainOnce();
			await vi.advanceTimersByTimeAsync(5_000);

			expect(await drained).toBe("drained");
			expect(claimAges.delivery).toEqual([0, 250, 500, 0, 250, 500]);
			expect(claimAges.acknowledgement).toEqual([750, 750]);
		});

		it("stores the report of a failed delivery before the claim ends, also after an acknowledgement", async () => {
			const leaseMs = 660;
			const outbox = new LeasingOutbox(leaseMs);
			await outbox.add([1, 2].map(makeCommitted));
			let polledAt = 0;
			const claimPage = outbox.getPending.bind(outbox);
			vi.spyOn(outbox, "getPending").mockImplementation((limit) => {
				polledAt = performance.now();
				return claimPage(limit);
			});
			const acknowledge = outbox.markDispatched.bind(outbox);
			vi.spyOn(outbox, "markDispatched").mockImplementation(async (ids) => {
				await wait(90);
				return acknowledge(ids);
			});
			const claimAgesAtReport: number[] = [];
			const reportFailure = outbox.markFailed.bind(outbox);
			vi.spyOn(outbox, "markFailed").mockImplementation(
				async (record, failure) => {
					await wait(90);
					claimAgesAtReport.push(performance.now() - polledAt);
					return reportFailure(record, failure);
				},
			);
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: (record) =>
						record.dispatchId === "evt-1"
							? wait(250)
							: new Promise<void>(() => {}),
				},
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const drained = dispatcher.drainOnce();
			await vi.advanceTimersByTimeAsync(5_000);
			await drained;

			expect(claimAgesAtReport.length).toBeGreaterThan(0);
			expect(Math.max(...claimAgesAtReport)).toBeLessThan(leaseMs);
		});

		it("counts the time of the poll against the lease", async () => {
			const outbox = new LeasingOutbox(1_050);
			await outbox.add([1, 2, 3].map(makeCommitted));
			const claimPage = outbox.getPending.bind(outbox);
			vi.spyOn(outbox, "getPending").mockImplementation(async (limit) => {
				const page = await claimPage(limit);
				await wait(90);
				return page;
			});
			const batchSizes: number[] = [];
			const acknowledge = outbox.markDispatched.bind(outbox);
			vi.spyOn(outbox, "markDispatched").mockImplementation((ids) => {
				batchSizes.push(ids.length);
				return acknowledge(ids);
			});
			const dispatcher = fastDispatcher({
				outbox,
				sink: { publish: () => wait(260) },
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const drained = dispatcher.drainOnce();
			await vi.advanceTimersByTimeAsync(5_000);
			await drained;

			expect(batchSizes).toEqual([2, 1]);
		});

		it("delivers after the slowest poll with the shortest lease", async () => {
			const outbox = new LeasingOutbox(501);
			await outbox.add([makeCommitted(1)]);
			const claimPage = outbox.getPending.bind(outbox);
			vi.spyOn(outbox, "getPending").mockImplementation(async (limit) => {
				const page = await claimPage(limit);
				await wait(99);
				return page;
			});
			const delivered: string[] = [];
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: async (record) => {
						delivered.push(record.dispatchId);
					},
				},
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const drained = dispatcher.drainOnce();
			await vi.advanceTimersByTimeAsync(1_000);

			expect(await drained).toBe("drained");
			expect(delivered).toEqual(["evt-1"]);
		});

		it("delivers nothing and releases the batch if the process stopped after the poll for most of the lease", async () => {
			const outbox = new LeasingOutbox(510);
			await outbox.add([1, 2].map(makeCommitted));
			const claimPage = outbox.getPending.bind(outbox);
			const clock = performance.now.bind(performance);
			vi.spyOn(outbox, "getPending").mockImplementationOnce(async (limit) => {
				const page = await claimPage(limit);
				vi.spyOn(performance, "now").mockImplementation(() => clock() + 150);
				return page;
			});
			const pollErrors: unknown[] = [];
			const publish = vi.fn(async () => {});
			const dispatcher = fastDispatcher({
				outbox,
				sink: { publish },
				observers: { onPollError: (error) => pollErrors.push(error) },
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const result = await dispatcher.drainOnce();

			expect(result).toBe("stopped");
			expect(publish).not.toHaveBeenCalled();
			expect(pollErrors).toEqual([
				expect.objectContaining({
					name: "TimeoutError",
					message:
						"OutboxDispatcher: no time was left for a delivery after the poll. The claims last 510ms (claimLeaseMs), and one delivery with its acknowledgement needs up to 400ms. The process probably stopped for a time.",
				}),
			]);
			expect(
				(await outbox.getPending()).map((record) => record.dispatchId),
			).toEqual(["evt-1", "evt-2"]);
		});

		it("claims no further page after a batch that ended early and whose release failed", async () => {
			const outbox = new LeasingOutbox(1_100);
			await outbox.add([1, 2, 3, 4, 5, 6, 7, 8].map(makeCommitted));
			vi.spyOn(outbox, "releaseClaims").mockRejectedValue(
				new Error("store unavailable"),
			);
			const poll = vi.spyOn(outbox, "getPending");
			const dispatcher = fastDispatcher({
				outbox,
				sink: { publish: () => wait(250) },
				batchSize: 4,
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const drained = dispatcher.drainOnce();
			await vi.advanceTimersByTimeAsync(5_000);

			expect(await drained).toBe("stopped");
			expect(poll).toHaveBeenCalledTimes(1);
		});

		it("waits longer after each further pass whose release failed", async () => {
			const outbox = new LeasingOutbox(1_100);
			await outbox.add(
				Array.from({ length: 40 }, (_, index) => makeCommitted(index + 1)),
			);
			const releaseTimes: number[] = [];
			vi.spyOn(outbox, "releaseClaims").mockImplementation(async () => {
				releaseTimes.push(performance.now());
				throw new Error("store unavailable");
			});
			const pollTimes: number[] = [];
			const claimPage = outbox.getPending.bind(outbox);
			vi.spyOn(outbox, "getPending").mockImplementation((limit) => {
				pollTimes.push(performance.now());
				return claimPage(limit);
			});
			const dispatcher = fastDispatcher({
				outbox,
				sink: { publish: () => wait(250) },
				batchSize: 4,
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
				baseDelayMs: 100,
				maxDelayMs: 10_000,
			});
			const stop = new AbortController();

			const loop = dispatcher.run(stop.signal);
			await vi.advanceTimersByTimeAsync(4_000);
			stop.abort();
			await loop;

			const waits = releaseTimes
				.slice(0, 3)
				.map((releasedAt, index) => (pollTimes[index + 1] ?? 0) - releasedAt);
			expect(waits).toEqual([100, 200, 400]);
		});

		it("reports no drained backlog if the release of the other records fails", async () => {
			const outbox = new LeasingOutbox(1_100);
			await outbox.add([1, 2, 3, 4, 5, 6].map(makeCommitted));
			const storeFailure = new Error("store unavailable");
			vi.spyOn(outbox, "releaseClaims").mockRejectedValue(storeFailure);
			const delivered: string[] = [];
			const pollErrors: unknown[] = [];
			const dispatcher = fastDispatcher({
				outbox,
				sink: {
					publish: async (record) => {
						delivered.push(record.dispatchId);
						await wait(250);
					},
				},
				observers: { onPollError: (error) => pollErrors.push(error) },
				deliveryTimeoutMs: 300,
				storageTimeoutMs: 100,
			});

			const drained = dispatcher.drainOnce();
			await vi.advanceTimersByTimeAsync(5_000);

			expect(await drained).toBe("stopped");
			expect(delivered).toEqual(["evt-1", "evt-2", "evt-3"]);
			expect(pollErrors).toEqual([storeFailure]);
		});
	});

	it("calls no release for an outbox that does not claim", async () => {
		const outbox = new InMemoryOutbox<TestEvent>();
		await outbox.add([1, 2, 3].map(makeCommitted));
		const releaseClaims = vi.spyOn(outbox, "releaseClaims");
		const dispatcher = fastDispatcher({ outbox, sink: alwaysFailingSink });

		await dispatcher.drainOnce();

		expect(releaseClaims).not.toHaveBeenCalled();
	});
});
