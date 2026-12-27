import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { ExecutionContext } from "../../internal/async/execution";
import { InMemoryDeadlineStore } from "./adapters/in-memory-deadline-store";
import {
	DeadlineProcessor,
	type DeadlineProcessorObservers,
	type DeadlineProcessorOptions,
} from "./deadline-processor";
import type { DeadLetterDeadline, DeadlineStore } from "./deadline-store";

type Payload = { kind: string };
type TestProcessorOptions = DeadlineProcessorOptions<Payload>;

// @ts-expect-error legacy optional callbacks must not bypass the required bundle
type RemovedDeadlinePollObserver = TestProcessorOptions["onPollError"];
// @ts-expect-error legacy optional callbacks must not bypass the required bundle
type RemovedDeadlineDeliveryObserver = TestProcessorOptions["onDeliveryError"];
void (undefined as unknown as RemovedDeadlinePollObserver);
void (undefined as unknown as RemovedDeadlineDeliveryObserver);

const at = (iso: string): Date => new Date(iso);
const T0 = "2026-03-01T10:00:00.000Z";
const T1 = "2026-03-01T10:05:00.000Z";

function fastProcessor(
	options: Omit<DeadlineProcessorOptions<Payload>, "observers"> & {
		observers?: Partial<DeadlineProcessorObservers<Payload>>;
	},
): DeadlineProcessor<Payload> {
	const { observers, ...processorOptions } = options;
	return new DeadlineProcessor({
		pollIntervalMs: 1,
		baseDelayMs: 1,
		maxDelayMs: 2,
		redeliveryDelayMs: 0,
		random: () => 0.5,
		clock: () => at(T1),
		...processorOptions,
		observers: {
			onDeliveryError: () => {},
			onPollError: () => {},
			onDeadLetter: () => {},
			...observers,
		},
	});
}

/** Runs the processor until `until` resolves, then stops it. */
async function runUntil(
	processor: DeadlineProcessor<Payload>,
	until: () => Promise<void> | void,
): Promise<void> {
	const stop = new AbortController();
	const loop = processor.run(stop.signal);
	try {
		await until();
	} finally {
		stop.abort();
		await loop;
	}
}

/** Polls a (possibly async) condition; fails the test after ~500ms. */
function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
	return vi.waitFor(async () => expect(await check()).toBe(true), {
		interval: 1,
		timeout: 500,
	});
}

async function seeded(
	entries: Array<{ key: string; dueAt?: Date; kind?: string }>,
	storeOptions: { maxDeliveryAttempts?: number } = {},
): Promise<InMemoryDeadlineStore<Payload>> {
	const store = new InMemoryDeadlineStore<Payload>(storeOptions);
	for (const entry of entries) {
		await store.schedule({
			processName: "s",
			key: entry.key,
			dueAt: entry.dueAt ?? at(T0),
			payload: { kind: entry.kind ?? entry.key },
		});
	}
	return store;
}

function countingStore(
	inner: DeadlineStore<Payload>,
): DeadlineStore<Payload> & { readonly dueCalls: () => number } {
	let dueCalls = 0;
	return {
		schedule: (deadline) => inner.schedule(deadline),
		cancel: (processName, key) => inner.cancel(processName, key),
		due: (now, limit, context) => {
			dueCalls += 1;
			return inner.due(now, limit, context);
		},
		markDelivered: (ids, context) => inner.markDelivered(ids, context),
		markFailed: (id, error, context) => inner.markFailed(id, error, context),
		postpone: (id, until, context) => inner.postpone(id, until, context),
		moveToDeadLetters: (id, error, context) =>
			inner.moveToDeadLetters(id, error, context),
		deadLetters: () => inner.deadLetters(),
		dueCalls: () => dueCalls,
	};
}

describe("DeadlineProcessor", () => {
	it.each([
		"due",
		"markDelivered",
		"markFailed",
		"postpone",
		"moveToDeadLetters",
	] as const)("rejects a store without %s at construction", (method) => {
		const store = {
			...countingStore(new InMemoryDeadlineStore<Payload>()),
			[method]: undefined,
		} as unknown as DeadlineStore<Payload>;

		expect(() => fastProcessor({ store, handler: () => {} })).toThrow(
			new TypeError(
				`DeadlineProcessor: the store has no ${method}. ` +
					`A deadline store must implement ${method}, and a wrapper must forward it.`,
			),
		);
	});

	it("rejects options without a store at construction", () => {
		const noStore = undefined as unknown as DeadlineStore<Payload>;

		expect(() => fastProcessor({ store: noStore, handler: () => {} })).toThrow(
			new TypeError(
				"DeadlineProcessor: the store has no due. " +
					"A deadline store must implement due, and a wrapper must forward it.",
			),
		);
	});

	it("requires a complete observer bundle at type and runtime boundaries", () => {
		const store = new InMemoryDeadlineStore<Payload>();

		expect(
			() =>
				// @ts-expect-error productive pollers require explicit operability observers
				new DeadlineProcessor({ store, handler: () => {} }),
		).toThrow(/observers/);
		expect(
			() =>
				new DeadlineProcessor({
					store,
					handler: () => {},
					// @ts-expect-error every operational channel is required
					observers: { onDeliveryError: () => {}, onPollError: () => {} },
				}),
		).toThrow(/onDeadLetter/);
	});

	it("reports the exact dead-letter transition through observers captured at construction", async () => {
		const store = await seeded([{ key: "poison" }], {
			maxDeliveryAttempts: 1,
		});
		const observed: DeadLetterDeadline<Payload>[] = [];
		const options = {
			store,
			handler: () => {
				throw new Error("poison");
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: (deadline: DeadLetterDeadline<Payload>) => {
					observed.push(deadline);
				},
			},
		};
		const processor = new DeadlineProcessor(options);
		options.observers.onDeadLetter = () => {};

		await expect(processor.drainOnce()).resolves.toBe("drained");

		expect(observed).toMatchObject([
			{
				processName: "s",
				key: "poison",
				attempts: 1,
				payload: { kind: "poison" },
			},
		]);
	});

	it("calls the observers of a class instance on that instance", async () => {
		class RecordingObservers implements DeadlineProcessorObservers<Payload> {
			readonly signals: string[] = [];
			onDeliveryError(): void {
				this.signals.push("delivery error");
			}
			onPollError(): void {
				this.signals.push("poll error");
			}
			onDeadLetter(): void {
				this.signals.push("dead letter");
			}
		}
		const observers = new RecordingObservers();
		const store = await seeded([{ key: "poison" }], {
			maxDeliveryAttempts: 1,
		});
		const handler = () => {
			throw new Error("poison");
		};

		await new DeadlineProcessor({
			store,
			handler,
			observers,
			clock: () => at(T1),
		}).drainOnce();
		await new DeadlineProcessor({
			store,
			handler,
			observers,
			clock: () => {
				throw new Error("clock failure");
			},
		}).drainOnce();

		expect(observers.signals).toEqual([
			"delivery error",
			"dead letter",
			"poll error",
		]);
	});

	it("delivers due deadlines to the handler and acknowledges them", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }]);
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
		});

		expect(await processor.drainOnce()).toBe("drained");
		expect(handled.sort()).toEqual(["a", "b"]);
		expect(await store.due(at(T1), 10)).toHaveLength(0);
	});

	it("does not deliver deadlines that are not yet due under the injected clock", async () => {
		const store = await seeded([
			{ key: "now", dueAt: at(T0) },
			{ key: "later", dueAt: at("2026-03-01T11:00:00.000Z") },
		]);
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
		});

		expect(await processor.drainOnce()).toBe("drained");
		expect(handled).toEqual(["now"]);
	});

	it("reports a throwing injected clock before reading the deadline store", async () => {
		const inner = await seeded([{ key: "a" }]);
		const store = countingStore(inner);
		const clockError = new Error("clock unavailable");
		const pollErrors: unknown[] = [];
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
			clock: () => {
				throw clockError;
			},
			observers: {
				onPollError: (error) => {
					pollErrors.push(error);
				},
			},
		});

		expect(await processor.drainOnce()).toBe("stopped");
		expect(store.dueCalls()).toBe(0);
		expect(handled).toEqual([]);
		expect(pollErrors).toEqual([clockError]);
	});

	it("backs off repeated clock failures and recovers when the clock becomes valid", async () => {
		vi.useFakeTimers();
		const inner = await seeded([{ key: "a" }]);
		const store = countingStore(inner);
		const clockError = new Error("clock unavailable");
		let clockReads = 0;
		const pollErrors: unknown[] = [];
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
			baseDelayMs: 10,
			maxDelayMs: 20,
			pollIntervalMs: 1_000,
			clock: () => {
				clockReads += 1;
				if (clockReads <= 2) throw clockError;
				return at(T1);
			},
			observers: {
				onPollError: (error) => {
					pollErrors.push(error);
				},
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(clockReads).toBe(1);
			expect(store.dueCalls()).toBe(0);
			expect(pollErrors).toEqual([clockError]);

			await vi.advanceTimersByTimeAsync(9);
			expect(clockReads).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(clockReads).toBe(2);
			expect(store.dueCalls()).toBe(0);
			expect(pollErrors).toEqual([clockError, clockError]);

			await vi.advanceTimersByTimeAsync(19);
			expect(clockReads).toBe(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(handled).toEqual(["a"]);
			expect(store.dueCalls()).toBe(2);
		} finally {
			stop.abort();
			await loop;
			vi.useRealTimers();
		}
	});

	it("a failing deadline is reported to markFailed and does not block its neighbors", async () => {
		const store = await seeded([{ key: "poison" }, { key: "healthy" }], {
			maxDeliveryAttempts: 2,
		});
		const handled: string[] = [];
		const errors: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				if (deadline.key === "poison") throw new Error("boom");
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: (_error, deadline) => {
					errors.push(deadline.key);
				},
			},
		});

		await runUntil(processor, () =>
			eventually(
				async () =>
					handled.includes("healthy") &&
					(await store.deadLetters()).length === 1,
			),
		);

		expect(handled).toEqual(["healthy"]);
		expect(errors.filter((k) => k === "poison").length).toBeGreaterThanOrEqual(
			2,
		);
	});

	it("delivers a healthy deadline in the pass in which a full batch fails as transient", async () => {
		const store = await seeded([
			{ key: "sick-1" },
			{ key: "sick-2" },
			{ key: "healthy" },
		]);
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			batchSize: 2,
			redeliveryDelayMs: 1_000,
			classifyFailure: () => "transient",
			handler: (deadline) => {
				if (deadline.key !== "healthy") {
					throw new Error("dependency unavailable");
				}
				handled.push(deadline.key);
			},
		});

		const outcome = await processor.drainOnce();

		expect(handled).toEqual(["healthy"]);
		expect(outcome).toBe("drained");
	});

	it("ends a pass after 10000 failed deadlines and delivers the healthy deadline behind them in the next pass", async () => {
		const store = await seeded([
			...Array.from({ length: 10_000 }, (_, n) => ({ key: `failing-${n}` })),
			{ key: "healthy" },
		]);
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			batchSize: 1_000,
			classifyFailure: () => "permanent",
			handler: (deadline) => {
				handled.push(deadline.key);
				if (deadline.key !== "healthy") throw new Error("invalid payload");
			},
		});

		const first = await processor.drainOnce();
		const handledInFirstPass = [...handled];
		const second = await processor.drainOnce();

		expect(first).toBe("stopped");
		expect(handledInFirstPass).toHaveLength(10_000);
		expect(second).toBe("drained");
		expect(handled.slice(10_000)).toEqual(["healthy"]);
		const deadLetters = await store.deadLetters();
		expect(new Set(deadLetters.map(({ key }) => key)).size).toBe(10_000);
		expect(deadLetters.every(({ attempts }) => attempts === 1)).toBe(true);
	});

	it("keeps the poll interval after a pass that ends at its limit of failed deadlines", async () => {
		const store = await seeded([
			...Array.from({ length: 10_000 }, (_, n) => ({ key: `failing-${n}` })),
			{ key: "healthy" },
		]);
		let healthyDelivered = false;
		const processor = fastProcessor({
			store,
			batchSize: 1_000,
			// A failure backoff would keep the healthy deadline waiting.
			baseDelayMs: 60_000,
			maxDelayMs: 60_000,
			classifyFailure: () => "permanent",
			handler: (deadline) => {
				if (deadline.key !== "healthy") throw new Error("invalid payload");
				healthyDelivered = true;
			},
		});

		await runUntil(processor, () =>
			vi.waitFor(() => expect(healthyDelivered).toBe(true), {
				interval: 1,
				timeout: 4_000,
			}),
		);
	});

	it("keeps the poll interval for a healthy deadline while another deadline keeps failing as transient", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "sick" }]);
		const handled: string[] = [];
		let sickFailures = 0;
		const processor = fastProcessor({
			store,
			pollIntervalMs: 10,
			baseDelayMs: 1_000,
			maxDelayMs: 8_000,
			redeliveryDelayMs: 100,
			maxTransientRedeliveryDelayMs: 100,
			clock: () => new Date(),
			classifyFailure: () => "transient",
			handler: (deadline) => {
				if (deadline.key === "sick") {
					sickFailures += 1;
					throw new Error("dependency unavailable");
				}
				handled.push(deadline.key);
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(500);
			await store.schedule({
				processName: "s",
				key: "healthy",
				dueAt: new Date(),
				payload: { kind: "healthy" },
			});
			await vi.advanceTimersByTimeAsync(20);

			expect(sickFailures).toBeGreaterThanOrEqual(4);
			expect(handled).toEqual(["healthy"]);
		} finally {
			stop.abort();
			await loop;
			vi.useRealTimers();
		}
	});

	it("keeps the poll interval when a postponement ends while the pass runs", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "sick" }]);
		const postpone = store.postpone.bind(store);
		// The store answers after the redelivery delay, so the deadline is due
		// again at the next read of the same pass.
		store.postpone = async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			return postpone(...args);
		};
		const handled: string[] = [];
		let sickFailures = 0;
		const processor = fastProcessor({
			store,
			pollIntervalMs: 10,
			baseDelayMs: 1_000,
			maxDelayMs: 8_000,
			redeliveryDelayMs: 20,
			maxTransientRedeliveryDelayMs: 20,
			clock: () => new Date(),
			classifyFailure: () => "transient",
			handler: (deadline) => {
				if (deadline.key === "sick") {
					sickFailures += 1;
					throw new Error("dependency unavailable");
				}
				handled.push(deadline.key);
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(500);
			await store.schedule({
				processName: "s",
				key: "healthy",
				dueAt: new Date(),
				payload: { kind: "healthy" },
			});
			await vi.advanceTimersByTimeAsync(100);

			expect(sickFailures).toBeGreaterThanOrEqual(10);
			expect(handled).toEqual(["healthy"]);
		} finally {
			stop.abort();
			await loop;
			vi.useRealTimers();
		}
	});

	it("redelivers a failed deadline when its redelivery delay is over", async () => {
		const store = await seeded([{ key: "a" }]);
		let now = at(T1);
		let attempts = 0;
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			clock: () => now,
			classifyFailure: () => "transient",
			handler: () => {
				attempts += 1;
				throw new Error("dependency unavailable");
			},
		});

		await processor.drainOnce();
		now = new Date(at(T1).getTime() + 999);
		await processor.drainOnce();
		const attemptsBeforeTheDelayEnds = attempts;
		now = new Date(at(T1).getTime() + 1_000);
		await processor.drainOnce();

		expect(attemptsBeforeTheDelayEnds).toBe(1);
		expect(attempts).toBe(2);
	});

	/** The delay after each of `deliveries` failed deliveries of one deadline. */
	async function redeliveryDelaysOf(
		deliveries: number,
		options: Pick<
			DeadlineProcessorOptions<Payload>,
			| "classifyFailure"
			| "maxRedeliveryDelayMs"
			| "maxTransientRedeliveryDelayMs"
		>,
	): Promise<number[]> {
		const store = await seeded([{ key: "sick" }], { maxDeliveryAttempts: 100 });
		let now = at(T1);
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - now.getTime());
			return postpone(deliveryId, until);
		};
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			clock: () => now,
			handler: () => {
				throw new Error("dependency unavailable");
			},
			...options,
		});
		for (let delivery = 0; delivery < deliveries; delivery += 1) {
			await processor.drainOnce();
			now = new Date(now.getTime() + (delays.at(-1) ?? 0));
		}
		return delays;
	}

	it("doubles the redelivery delay for each counted failure of a deadline, up to maxRedeliveryDelayMs", async () => {
		const delays = await redeliveryDelaysOf(6, {
			classifyFailure: () => "unknown",
			maxRedeliveryDelayMs: 8_000,
		});

		expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
	});

	it("doubles the redelivery delay for each transient failure of a deadline, up to maxTransientRedeliveryDelayMs", async () => {
		const delays = await redeliveryDelaysOf(6, {
			classifyFailure: () => "transient",
			maxTransientRedeliveryDelayMs: 8_000,
		});

		expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
	});

	it("stops the growth of the redelivery delay at one hour after counted failures by default", async () => {
		const delays = await redeliveryDelaysOf(14, {
			classifyFailure: () => "unknown",
		});

		expect(delays.slice(11)).toEqual([2_048_000, 3_600_000, 3_600_000]);
	});

	it("stops the growth of the redelivery delay at 30 seconds after transient failures by default", async () => {
		const delays = await redeliveryDelaysOf(7, {
			classifyFailure: () => "transient",
		});

		expect(delays.slice(4)).toEqual([16_000, 30_000, 30_000]);
	});

	it("starts the redelivery delay at redeliveryDelayMs for the first counted failure after an outage", async () => {
		let failures = 0;

		const delays = await redeliveryDelaysOf(8, {
			classifyFailure: () => {
				failures += 1;
				return failures <= 6 ? "transient" : "unknown";
			},
		});

		expect(delays.slice(5)).toEqual([30_000, 1_000, 2_000]);
	});

	it("starts the redelivery delay at redeliveryDelayMs for the first transient failure after counted failures", async () => {
		let failures = 0;

		const delays = await redeliveryDelaysOf(5, {
			classifyFailure: () => {
				failures += 1;
				return failures <= 3 ? "unknown" : "transient";
			},
		});

		expect(delays).toEqual([1_000, 2_000, 4_000, 1_000, 2_000]);
	});

	it("keeps the redelivery delay fixed when the ceiling equals the first delay", async () => {
		const store = await seeded([{ key: "sick" }]);
		let now = at(T1);
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - now.getTime());
			return postpone(deliveryId, until);
		};
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			maxTransientRedeliveryDelayMs: 1_000,
			clock: () => now,
			classifyFailure: () => "transient",
			handler: () => {
				throw new Error("dependency unavailable");
			},
		});

		for (let delivery = 0; delivery < 3; delivery += 1) {
			await processor.drainOnce();
			now = new Date(now.getTime() + (delays.at(-1) ?? 0));
		}

		expect(delays).toEqual([1_000, 1_000, 1_000]);
	});

	it("applies the jitter of `random` to the redelivery delay", async () => {
		const store = await seeded([{ key: "sick" }]);
		let now = at(T1);
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - now.getTime());
			return postpone(deliveryId, until);
		};
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			maxRedeliveryDelayMs: 8_000,
			random: () => 0,
			clock: () => now,
			classifyFailure: () => "transient",
			handler: () => {
				throw new Error("dependency unavailable");
			},
		});

		for (let delivery = 0; delivery < 2; delivery += 1) {
			await processor.drainOnce();
			now = new Date(now.getTime() + (delays.at(-1) ?? 0));
		}

		expect(delays).toEqual([800, 1_600]);
	});

	it("starts again at the first redelivery delay after a reschedule", async () => {
		const store = await seeded([{ key: "sick" }]);
		let now = at(T1);
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - now.getTime());
			return postpone(deliveryId, until);
		};
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			maxRedeliveryDelayMs: 8_000,
			clock: () => now,
			classifyFailure: () => "transient",
			handler: () => {
				throw new Error("dependency unavailable");
			},
		});
		for (let delivery = 0; delivery < 3; delivery += 1) {
			await processor.drainOnce();
			now = new Date(now.getTime() + (delays.at(-1) ?? 0));
		}

		await store.schedule({
			processName: "s",
			key: "sick",
			dueAt: now,
			payload: { kind: "sick" },
		});
		await processor.drainOnce();

		expect(delays).toEqual([1_000, 2_000, 4_000, 1_000]);
	});

	it("starts again at the first redelivery delay for a deadline that follows a delivered one", async () => {
		const store = await seeded([{ key: "a" }]);
		let now = at(T1);
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - now.getTime());
			return postpone(deliveryId, until);
		};
		let dependencyIsUp = false;
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			maxRedeliveryDelayMs: 8_000,
			clock: () => now,
			classifyFailure: () => "transient",
			handler: () => {
				if (!dependencyIsUp) throw new Error("dependency unavailable");
			},
		});
		for (let delivery = 0; delivery < 2; delivery += 1) {
			await processor.drainOnce();
			now = new Date(now.getTime() + (delays.at(-1) ?? 0));
		}
		dependencyIsUp = true;
		await processor.drainOnce();

		dependencyIsUp = false;
		await store.schedule({
			processName: "s",
			key: "a",
			dueAt: now,
			payload: { kind: "a" },
		});
		await processor.drainOnce();

		expect(delays).toEqual([1_000, 2_000, 1_000]);
	});

	it.each([
		// 32 handlers of 10 seconds take 320 seconds, longer than the default ceiling.
		["330 s with the default ceiling", undefined, 330_000],
		["30 s with a ceiling of one hour", 3_600_000, 30_000],
	])(
		"delivers a healthy deadline while 32 deadlines fail slowly as transient, within %s",
		async (_wait, maxTransientRedeliveryDelayMs, longestWaitMs) => {
			const start = at(T0).getTime();
			const handlerTimeoutMs = 10_000;
			const growthPhaseMs = 60 * 60_000;
			let nowMs = start;
			const store = new InMemoryDeadlineStore<Payload>();
			for (let index = 0; index < 32; index += 1) {
				await store.schedule({
					processName: "s",
					key: `sick-${index}`,
					dueAt: new Date(start),
					payload: { kind: "sick" },
				});
			}
			for (let minute = 1; minute <= 180; minute += 1) {
				await store.schedule({
					processName: "s",
					key: `healthy-${minute}`,
					dueAt: new Date(start + minute * 60_000),
					payload: { kind: "healthy" },
				});
			}
			const waitsAfterTheGrowthPhaseMs: number[] = [];
			let healthyDeliveries = 0;
			const processor = fastProcessor({
				store,
				redeliveryDelayMs: 1_000,
				maxTransientRedeliveryDelayMs,
				clock: () => new Date(nowMs),
				classifyFailure: () => "transient",
				handler: (deadline) => {
					if (deadline.payload.kind === "sick") {
						nowMs += handlerTimeoutMs;
						throw new Error("dependency timed out");
					}
					healthyDeliveries += 1;
					if (deadline.dueAt.getTime() > start + growthPhaseMs) {
						waitsAfterTheGrowthPhaseMs.push(nowMs - deadline.dueAt.getTime());
					}
				},
			});

			while (healthyDeliveries < 180) {
				await processor.drainOnce();
				nowMs += 250;
			}

			expect(waitsAfterTheGrowthPhaseMs).toHaveLength(120);
			expect(Math.max(...waitsAfterTheGrowthPhaseMs)).toBeLessThanOrEqual(
				longestWaitMs,
			);
		},
	);

	it.each([
		["postponements", "transient"],
		["postponements", "unknown"],
		["attempts", "transient"],
		["attempts", "unknown"],
	] as const)(
		"stops the pass when the store returns a deadline without the count %s and the failure is %s",
		async (count, kind) => {
			const store = await seeded([{ key: "a" }]);
			const due = store.due.bind(store);
			store.due = async (...args) =>
				(await due(...args)).map((deadline) => ({
					...deadline,
					[count]: undefined,
				})) as never;
			const postpone = vi.spyOn(store, "postpone");
			const markFailed = vi.spyOn(store, "markFailed");
			const deliveryErrors: unknown[] = [];
			const processor = fastProcessor({
				store,
				redeliveryDelayMs: 1_000,
				classifyFailure: () => kind,
				handler: () => {
					throw new Error("dependency unavailable");
				},
				observers: {
					onDeliveryError: (error) => {
						deliveryErrors.push(error);
					},
				},
			});

			const outcome = await processor.drainOnce();

			expect(outcome).toBe("stopped");
			expect(postpone).not.toHaveBeenCalled();
			// A counted attempt without a postponement is due again at once.
			expect(markFailed).not.toHaveBeenCalled();
			expect(deliveryErrors.at(-1)).toBeInstanceOf(TypeError);
		},
	);

	it("postpones a deadline whose failure counts, and keeps the counted attempt", async () => {
		const store = await seeded([{ key: "a" }], { maxDeliveryAttempts: 3 });
		let attempts = 0;
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 1_000,
			handler: () => {
				attempts += 1;
				throw new Error("boom");
			},
		});

		await processor.drainOnce();
		await processor.drainOnce();

		expect(attempts).toBe(1);
		expect(await store.due(at(T1), 10)).toEqual([]);
		expect(
			await store.due(new Date(at(T1).getTime() + 1_000), 10),
		).toMatchObject([{ key: "a", attempts: 1 }]);
	});

	it("does not postpone a deadline that the failure moved to the dead letters", async () => {
		const store = await seeded([{ key: "a" }], { maxDeliveryAttempts: 1 });
		const postponed: string[] = [];
		store.postpone = async (deliveryId) => {
			postponed.push(deliveryId);
		};
		const processor = fastProcessor({
			store,
			handler: () => {
				throw new Error("boom");
			},
		});

		await processor.drainOnce();

		expect(await store.deadLetters()).toHaveLength(1);
		expect(postponed).toEqual([]);
	});

	it("moves a deadline to the dead letters at its first permanent failure", async () => {
		const store = await seeded([{ key: "a" }]);
		const failureReports: string[] = [];
		const postponed: string[] = [];
		const markFailed = store.markFailed.bind(store);
		store.markFailed = async (deliveryId, error) => {
			failureReports.push(deliveryId);
			return markFailed(deliveryId, error);
		};
		store.postpone = async (deliveryId) => {
			postponed.push(deliveryId);
		};
		const deadLetters: Array<DeadLetterDeadline<Payload>> = [];
		const processor = fastProcessor({
			store,
			classifyFailure: () => "permanent",
			handler: () => {
				throw new Error("rejected");
			},
			observers: { onDeadLetter: (deadline) => deadLetters.push(deadline) },
		});

		const outcome = await processor.drainOnce();

		expect(outcome).toBe("drained");
		expect(await store.deadLetters()).toMatchObject([
			{ key: "a", attempts: 1, lastError: "Error: rejected" },
		]);
		expect(deadLetters).toEqual(await store.deadLetters());
		expect(failureReports).toEqual([]);
		expect(postponed).toEqual([]);
	});

	it("a permanent failure does not stop the other deadlines of the pass", async () => {
		const store = await seeded([{ key: "poison" }, { key: "healthy" }]);
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			classifyFailure: () => "permanent",
			handler: (deadline) => {
				if (deadline.key === "poison") throw new Error("rejected");
				handled.push(deadline.key);
			},
		});

		const outcome = await processor.drainOnce();

		expect(outcome).toBe("drained");
		expect(handled).toEqual(["healthy"]);
		expect(await store.deadLetters()).toMatchObject([{ key: "poison" }]);
	});

	it("moves a deadline to the dead letters after a permanent failure that used the full delivery timeout", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "a" }]);
		const processor = fastProcessor({
			store,
			deliveryTimeoutMs: 5,
			classifyFailure: () => "permanent",
			handler: () => new Promise<void>(() => {}),
		});

		try {
			const pass = processor.drainOnce();
			await vi.advanceTimersByTimeAsync(5);
			await pass;

			expect(await store.deadLetters()).toMatchObject([
				{ key: "a", attempts: 1 },
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not postpone a deadline that the store did not move to the dead letters", async () => {
		const store = await seeded([{ key: "a" }]);
		const failureReports: string[] = [];
		const postponed: string[] = [];
		const deadLetters: Array<DeadLetterDeadline<Payload>> = [];
		store.moveToDeadLetters = async () => undefined;
		store.markFailed = async (deliveryId) => {
			failureReports.push(deliveryId);
			return undefined;
		};
		store.postpone = async (deliveryId) => {
			postponed.push(deliveryId);
		};
		const processor = fastProcessor({
			store,
			classifyFailure: () => "permanent",
			handler: () => {
				throw new Error("rejected");
			},
			observers: { onDeadLetter: (deadline) => deadLetters.push(deadline) },
		});

		await processor.drainOnce();

		expect(deadLetters).toEqual([]);
		expect(failureReports).toEqual([]);
		expect(postponed).toEqual([]);
	});

	it("a move to the dead letters that fails ends the pass and leaves the other deadlines for the next pass", async () => {
		const store = await seeded([{ key: "poison" }, { key: "healthy" }]);
		const moveError = new Error("write path down");
		const postponed: string[] = [];
		store.moveToDeadLetters = async () => {
			throw moveError;
		};
		store.postpone = async (deliveryId) => {
			postponed.push(deliveryId);
		};
		const handled: string[] = [];
		const reported: Array<{ error: unknown; assessment: unknown }> = [];
		const processor = fastProcessor({
			store,
			classifyFailure: () => "permanent",
			handler: (deadline) => {
				if (deadline.key === "poison") throw new Error("rejected");
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: (error, _deadline, assessment) => {
					reported.push({ error, assessment });
				},
			},
		});

		const outcome = await processor.drainOnce();

		expect(outcome).toBe("stopped");
		expect(handled).toEqual([]);
		expect(postponed).toEqual([]);
		expect(reported.at(-1)).toEqual({
			error: moveError,
			assessment: undefined,
		});
	});

	it("bounds a never-settling move to the dead letters with the storage timeout", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "a" }]);
		let context: ExecutionContext | undefined;
		let moveStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			moveStarted = resolve;
		});
		store.moveToDeadLetters = (_id, _error, received?: ExecutionContext) => {
			context = received;
			moveStarted();
			return new Promise(() => {});
		};
		const reported: unknown[] = [];
		const processor = fastProcessor({
			store,
			storageTimeoutMs: 5,
			classifyFailure: () => "permanent",
			handler: () => {
				throw new Error("rejected");
			},
			observers: { onDeliveryError: (error) => reported.push(error) },
		});

		try {
			const pass = processor.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);

			await expect(pass).resolves.toBe("stopped");
			expect(context?.signal.aborted).toBe(true);
			expect(reported.at(-1)).toMatchObject({ name: "TimeoutError" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("a postponement that fails ends the pass and leaves the other deadlines for the next pass", async () => {
		const store = await seeded([{ key: "sick" }, { key: "healthy" }]);
		const postponeError = new Error("write path down");
		store.postpone = async () => {
			throw postponeError;
		};
		const handled: string[] = [];
		const reported: Array<{ error: unknown; assessment: unknown }> = [];
		const processor = fastProcessor({
			store,
			classifyFailure: () => "transient",
			handler: (deadline) => {
				if (deadline.key === "sick") throw new Error("dependency unavailable");
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: (error, _deadline, assessment) => {
					reported.push({ error, assessment });
				},
			},
		});

		const outcome = await processor.drainOnce();

		expect(outcome).toBe("stopped");
		expect(handled).toEqual([]);
		expect(reported.at(-1)).toEqual({
			error: postponeError,
			assessment: undefined,
		});
	});

	it("grows the backoff while the postponements fail", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "sick" }]);
		store.postpone = async () => {
			throw new Error("write path down");
		};
		let attempts = 0;
		const processor = fastProcessor({
			store,
			pollIntervalMs: 1_000,
			baseDelayMs: 10,
			maxDelayMs: 40,
			classifyFailure: () => "transient",
			handler: () => {
				attempts += 1;
				throw new Error("dependency unavailable");
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(attempts).toBe(1);

			await vi.advanceTimersByTimeAsync(10);
			expect(attempts).toBe(2);

			await vi.advanceTimersByTimeAsync(19);
			expect(attempts).toBe(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(attempts).toBe(3);
		} finally {
			stop.abort();
			await loop;
			vi.useRealTimers();
		}
	});

	it("a failure update that fails ends the pass and does not postpone the deadline", async () => {
		const store = await seeded([{ key: "poison" }, { key: "healthy" }]);
		store.markFailed = async () => {
			throw new Error("write path down");
		};
		const postponed: string[] = [];
		store.postpone = async (deliveryId) => {
			postponed.push(deliveryId);
		};
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				if (deadline.key === "poison") throw new Error("boom");
				handled.push(deadline.key);
			},
		});

		const outcome = await processor.drainOnce();

		expect(outcome).toBe("stopped");
		expect(handled).toEqual([]);
		expect(postponed).toEqual([]);
	});

	it("attempts a deadline one time per pass when its redelivery delay is already over", async () => {
		const store = await seeded([{ key: "a" }]);
		let attempts = 0;
		const processor = fastProcessor({
			store,
			redeliveryDelayMs: 0,
			classifyFailure: () => "transient",
			handler: () => {
				attempts += 1;
				throw new Error("dependency unavailable");
			},
		});

		const outcome = await processor.drainOnce();

		expect(attempts).toBe(1);
		expect(outcome).toBe("stopped");
	});

	it("bounds a never-settling postponement with the storage timeout", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "a" }]);
		let context: ExecutionContext | undefined;
		let postponementStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			postponementStarted = resolve;
		});
		store.postpone = (_id, _until, received?: ExecutionContext) => {
			context = received;
			postponementStarted();
			return new Promise(() => {});
		};
		const reported: unknown[] = [];
		const processor = fastProcessor({
			store,
			storageTimeoutMs: 5,
			classifyFailure: () => "transient",
			handler: () => {
				throw new Error("dependency unavailable");
			},
			observers: { onDeliveryError: (error) => reported.push(error) },
		});

		try {
			const pass = processor.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);

			await expect(pass).resolves.toBe("stopped");
			expect(context?.signal.aborted).toBe(true);
			expect(reported.at(-1)).toMatchObject({ name: "TimeoutError" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("an ack failure counts as an at-least-once duplicate, never as poison", async () => {
		const inner = await seeded([{ key: "a" }], { maxDeliveryAttempts: 1 });
		let failAcks = 1;
		const store: DeadlineStore<Payload> = {
			schedule: (d) => inner.schedule(d),
			cancel: (s, k) => inner.cancel(s, k),
			due: (now, limit) => inner.due(now, limit),
			markDelivered: async (ids) => {
				if (failAcks > 0) {
					failAcks--;
					throw new Error("ack failed");
				}
				return inner.markDelivered(ids);
			},
			markFailed: (id, e) => inner.markFailed(id, e),
			postpone: (id, until) => inner.postpone(id, until),
			moveToDeadLetters: (id, error) => inner.moveToDeadLetters(id, error),
			deadLetters: () => inner.deadLetters(),
		};
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
		});

		await runUntil(processor, () => eventually(() => handled.length >= 2));

		// Handled twice (the documented duplicate), never dead-lettered:
		// the ceiling of 1 would have tripped on a single markFailed.
		expect(handled.slice(0, 2)).toEqual(["a", "a"]);
		expect(await inner.deadLetters()).toHaveLength(0);
	});

	it("survives transient due() failures, reports them, and backs off", async () => {
		const inner = await seeded([{ key: "a" }]);
		let pollFailures = 2;
		const store: DeadlineStore<Payload> = {
			schedule: (d) => inner.schedule(d),
			cancel: (s, k) => inner.cancel(s, k),
			due: async (now, limit) => {
				if (pollFailures > 0) {
					pollFailures--;
					throw new Error("storage blip");
				}
				return inner.due(now, limit);
			},
			markDelivered: (ids) => inner.markDelivered(ids),
			markFailed: (id, e) => inner.markFailed(id, e),
			postpone: (id, until) => inner.postpone(id, until),
			moveToDeadLetters: (id, error) => inner.moveToDeadLetters(id, error),
			deadLetters: () => inner.deadLetters(),
		};
		const handled: string[] = [];
		const pollErrors: unknown[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
			observers: {
				onPollError: (error) => {
					pollErrors.push(error);
				},
			},
		});

		await runUntil(processor, () => eventually(() => handled.length === 1));

		expect(pollErrors).toHaveLength(2);
	});

	it("aborts a never-settling due call through the storage execution context", async () => {
		const inner = await seeded([]);
		let context: ExecutionContext | undefined;
		const store: DeadlineStore<Payload> = {
			schedule: (deadline) => inner.schedule(deadline),
			cancel: (processName, key) => inner.cancel(processName, key),
			due: (_now, _limit, received?: ExecutionContext) => {
				context = received;
				return new Promise(() => {});
			},
			markDelivered: (ids) => inner.markDelivered(ids),
			markFailed: (id, error) => inner.markFailed(id, error),
			postpone: (id, until) => inner.postpone(id, until),
			moveToDeadLetters: (id, error) => inner.moveToDeadLetters(id, error),
			deadLetters: () => inner.deadLetters(),
		};
		const options = {
			store,
			handler: () => {},
			storageTimeoutMs: 1_000,
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const processor = new DeadlineProcessor(options);
		const stop = new AbortController();
		const reason = new Error("worker stopping");
		const loop = processor.run(stop.signal);

		stop.abort(reason);
		const outcome = await loop.then(() => "stopped" as const);

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toBe(reason);
		expect(context?.deadlineAt).toBeTypeOf("number");
	});

	it("aborts a never-settling deadline acknowledgement without consuming the deadline", async () => {
		const inner = await seeded([{ key: "a" }]);
		let context: ExecutionContext | undefined;
		let ackStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			ackStarted = resolve;
		});
		const store: DeadlineStore<Payload> = {
			schedule: (deadline) => inner.schedule(deadline),
			cancel: (processName, key) => inner.cancel(processName, key),
			due: (now, limit) => inner.due(now, limit),
			markDelivered: (_ids, received?: ExecutionContext) => {
				context = received;
				ackStarted();
				return new Promise<void>(() => {});
			},
			markFailed: (id, error) => inner.markFailed(id, error),
			postpone: (id, until) => inner.postpone(id, until),
			moveToDeadLetters: (id, error) => inner.moveToDeadLetters(id, error),
			deadLetters: () => inner.deadLetters(),
		};
		const options = {
			store,
			handler: () => {},
			storageTimeoutMs: 1_000,
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const processor = new DeadlineProcessor(options);
		const stop = new AbortController();
		const reason = new Error("worker stopping during ack");
		const loop = processor.run(stop.signal);
		await started;

		stop.abort(reason);
		const outcome = await loop.then(() => "stopped" as const);

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toBe(reason);
		expect(await inner.due(at(T1), 10)).toHaveLength(1);
	});

	it("observes one idempotent acknowledgement that completes after its storage timeout", async () => {
		vi.useFakeTimers();
		const inner = await seeded([{ key: "a" }]);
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
		const store: DeadlineStore<Payload> = {
			schedule: (deadline) => inner.schedule(deadline),
			cancel: (processName, key) => inner.cancel(processName, key),
			due: (now, limit) => inner.due(now, limit),
			markDelivered: async (ids) => {
				ackCalls += 1;
				ackStarted();
				await ackGate;
				await inner.markDelivered(ids);
				ackCompleted();
			},
			markFailed: (id, error) => inner.markFailed(id, error),
			postpone: (id, until) => inner.postpone(id, until),
			moveToDeadLetters: (id, error) => inner.moveToDeadLetters(id, error),
			deadLetters: () => inner.deadLetters(),
		};
		const processor = fastProcessor({
			store,
			handler: () => {},
			storageTimeoutMs: 5,
			clock: () => at(T1),
		});

		try {
			const execution = processor.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);
			await expect(execution).resolves.toBe("stopped");
			expect(await inner.due(at(T1), 10)).toHaveLength(1);

			releaseAck();
			await completed;
			expect(await inner.due(at(T1), 10)).toHaveLength(0);
			expect(ackCalls).toBe(1);
		} finally {
			releaseAck();
			vi.useRealTimers();
		}
	});

	it("aborts a never-settling deadline failure update without hiding the handler error", async () => {
		const store = await seeded([{ key: "a" }], { maxDeliveryAttempts: 9 });
		let context: ExecutionContext | undefined;
		let updateStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			updateStarted = resolve;
		});
		store.markFailed = (_id, _error, received?: ExecutionContext) => {
			context = received;
			updateStarted();
			return new Promise(() => {});
		};
		const handlerError = new Error("permanent handler rejection");
		const reported: unknown[] = [];
		const options = {
			store,
			handler: () => {
				throw handlerError;
			},
			storageTimeoutMs: 1_000,
			observers: {
				onDeliveryError: (error: unknown) => reported.push(error),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const processor = new DeadlineProcessor(options);
		const stop = new AbortController();
		const reason = new Error("worker stopping during failure update");
		const loop = processor.run(stop.signal);
		await started;

		stop.abort(reason);
		const outcome = await loop.then(() => "stopped" as const);

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toBe(reason);
		expect(reported).toContain(handlerError);
	});

	it("a drainOnce call during an in-flight pass waits for the next pass instead of double-delivering", async () => {
		const store = await seeded([{ key: "a" }]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: async (deadline) => {
				await gate;
				handled.push(deadline.key);
			},
		});

		const first = processor.drainOnce();
		const second = processor.drainOnce();
		release();

		expect(await first).toBe("drained");
		expect(await second).toBe("drained");
		expect(handled).toEqual(["a"]);
	});

	it("delivers a deadline that became due after the last read of a pass, before a call that arrived after it answers", async () => {
		const inner = new InMemoryDeadlineStore<Payload>();
		let reads = 0;
		let releaseFirstRead = () => {};
		const firstReadMayReturn = new Promise<void>((resolve) => {
			releaseFirstRead = resolve;
		});
		let firstReadTookItsPage = () => {};
		const firstReadTaken = new Promise<void>((resolve) => {
			firstReadTookItsPage = resolve;
		});
		const store: DeadlineStore<Payload> = {
			...countingStore(inner),
			due: async (now, limit) => {
				reads += 1;
				const page = await inner.due(now, limit);
				if (reads === 1) {
					firstReadTookItsPage();
					await firstReadMayReturn;
				}
				return page;
			},
		};
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: async (deadline) => {
				handled.push(deadline.key);
			},
		});
		const passThatReadBeforeTheSchedule = processor.drainOnce();
		await firstReadTaken;
		await inner.schedule({
			processName: "s",
			key: "a",
			dueAt: at(T0),
			payload: { kind: "a" },
		});

		const callAfterTheSchedule = processor.drainOnce();
		releaseFirstRead();

		expect(await callAfterTheSchedule).toBe("drained");
		expect(handled).toEqual(["a"]);
		expect(await passThatReadBeforeTheSchedule).toBe("drained");
	});

	it("run(signal) shuts down gracefully even while a joined signal-less pass is mid-flight", async () => {
		const store = await seeded([{ key: "a" }]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const processor = fastProcessor({
			store,
			handler: async () => {
				await gate;
			},
		});

		const cronPass = processor.drainOnce();
		const stop = new AbortController();
		const loop = processor.run(stop.signal);
		stop.abort();

		await loop;
		release();
		expect(await cronPass).toBe("drained");
	});

	it("times out a never-settling handler and consumes a poison attempt", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "a" }], { maxDeliveryAttempts: 99 });
		let context: ExecutionContext | undefined;
		let handlerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			handlerStarted = resolve;
		});
		const errors: unknown[] = [];
		const handler: DeadlineProcessorOptions<Payload>["handler"] = async (
			_deadline,
			received,
		) => {
			context = received;
			handlerStarted();
			await new Promise<void>(() => {});
		};
		const options = {
			store,
			handler,
			deliveryTimeoutMs: 5,
			redeliveryDelayMs: 1_000,
			random: () => 0.5,
			clock: () => at(T1),
			observers: {
				onDeliveryError: (error: unknown) => errors.push(error),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const processor = new DeadlineProcessor(options);

		try {
			const execution = processor.drainOnce();
			await started;
			await vi.advanceTimersByTimeAsync(5);
			await expect(execution).resolves.toBe("drained");

			expect(context?.signal.aborted).toBe(true);
			expect(context?.deadlineAt).toBeTypeOf("number");
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatchObject({ name: "TimeoutError" });
			// The processor's own delivery budget consumes an attempt: a
			// handler that permanently ignores context.signal must reach the
			// dead letter instead of spawning a zombie execution per poll.
			const [pending] = await store.due(new Date(at(T1).getTime() + 1_000), 10);
			expect(pending).toMatchObject({ key: "a", attempts: 1 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("counts an attempt when the timer of the handler ends at the delivery deadline before the timer of the processor", async () => {
		vi.useFakeTimers();
		const store = await seeded([{ key: "a" }], { maxDeliveryAttempts: 1 });
		const processor = fastProcessor({
			store,
			handler: async (_deadline, context) => {
				vi.setSystemTime(context.deadlineAt);
				expect(context.signal.aborted).toBe(false);
				throw new DOMException("handler timed out", "TimeoutError");
			},
		});

		try {
			await processor.drainOnce();

			expect(await store.deadLetters()).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("aborts a never-settling handler without counting shutdown as a delivery failure", async () => {
		const store = await seeded([{ key: "a" }], { maxDeliveryAttempts: 1 });
		let context: ExecutionContext | undefined;
		const errors: unknown[] = [];
		const handler: DeadlineProcessorOptions<Payload>["handler"] = async (
			_deadline,
			received,
		) => {
			context = received;
			await new Promise<void>(() => {});
		};
		const processor = fastProcessor({
			store,
			handler,
			observers: { onDeliveryError: (error) => errors.push(error) },
		});
		const stop = new AbortController();
		const pass = processor.drainOnce(stop.signal);
		await vi.waitFor(() => expect(context).toBeDefined());

		stop.abort(new Error("worker stopping"));
		const outcome = await pass;

		expect(outcome).toBe("stopped");
		expect(context?.signal.reason).toMatchObject({
			message: "worker stopping",
		});
		expect(errors).toEqual([]);
		const [pending] = await store.due(at(T1), 10);
		expect(pending).toMatchObject({ key: "a", attempts: 0 });
		expect(await store.deadLetters()).toEqual([]);
	});

	it("transient handler failures do not consume the deadline poison ceiling", async () => {
		const store = await seeded([{ key: "transient" }], {
			maxDeliveryAttempts: 1,
		});
		const assessments: unknown[] = [];
		const options = {
			store,
			handler: () => {
				throw new Error("dependency unavailable");
			},
			classifyFailure: () => "transient" as const,
			redeliveryDelayMs: 1_000,
			random: () => 0.5,
			clock: () => at(T1),
			observers: {
				onDeliveryError: (
					_error: unknown,
					_deadline: unknown,
					assessment?: unknown,
				) => assessments.push(assessment),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const processor = new DeadlineProcessor(options);

		await expect(processor.drainOnce()).resolves.toBe("drained");

		const [pending] = await store.due(new Date(at(T1).getTime() + 1_000), 10);
		expect(pending).toMatchObject({ key: "transient", attempts: 0 });
		expect(await store.deadLetters()).toEqual([]);
		expect(assessments).toEqual([{ kind: "transient" }]);
	});

	it("the default classifier counts one attempt for a failure that states retryable false, and the deadline stays pending below the ceiling", async () => {
		const store = await seeded([{ key: "not-retryable" }], {
			maxDeliveryAttempts: 2,
		});
		const assessments: unknown[] = [];
		const processor = new DeadlineProcessor({
			store,
			clock: () => at(T1),
			handler: () => {
				throw Object.assign(new Error("invalid deadline payload"), {
					retryable: false,
				});
			},
			observers: {
				onDeliveryError: (_error, _deadline, assessment) =>
					assessments.push(assessment),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await expect(processor.drainOnce()).resolves.toBe("drained");

		const [pending] = await store.due(new Date(at(T1).getTime() + 60_000), 10);
		expect(pending).toMatchObject({ key: "not-retryable", attempts: 1 });
		expect(await store.deadLetters()).toEqual([]);
		expect(assessments).toEqual([{ kind: "unknown" }]);
	});

	it("a throwing deadline classifier is reported as unknown and safely counts", async () => {
		const store = await seeded([{ key: "unknown" }], {
			maxDeliveryAttempts: 1,
		});
		const classifierError = new Error("classifier failed");
		const assessments: unknown[] = [];
		const options = {
			store,
			handler: () => {
				throw new Error("handler failed");
			},
			classifyFailure: () => {
				throw classifierError;
			},
			observers: {
				onDeliveryError: (
					_error: unknown,
					_deadline: unknown,
					assessment?: unknown,
				) => assessments.push(assessment),
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		};
		const processor = new DeadlineProcessor(options);

		await expect(processor.drainOnce()).resolves.toBe("drained");

		expect(await store.deadLetters()).toHaveLength(1);
		expect(assessments[0]).toMatchObject({
			kind: "unknown",
			classifierError,
		});
	});

	it("postpones a deadline for the redelivery delay that the classifier gives after a transient failure", async () => {
		const store = await seeded([{ key: "throttled" }]);
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - at(T1).getTime());
			return postpone(deliveryId, until);
		};
		const processor = fastProcessor({
			store,
			random: () => 1,
			classifyFailure: () => ({ kind: "transient", redeliveryDelayMs: 90_000 }),
			handler: () => {
				throw new Error("throttled");
			},
		});

		await processor.drainOnce();

		expect(delays).toEqual([90_000]);
	});

	it("postpones a deadline whose failure counts for the redelivery delay that the classifier gives", async () => {
		const store = await seeded([{ key: "throttled" }], {
			maxDeliveryAttempts: 3,
		});
		const delays: number[] = [];
		const postpone = store.postpone.bind(store);
		store.postpone = async (deliveryId, until) => {
			delays.push(until.getTime() - at(T1).getTime());
			return postpone(deliveryId, until);
		};
		const processor = fastProcessor({
			store,
			random: () => 1,
			classifyFailure: () => ({ kind: "unknown", redeliveryDelayMs: 90_000 }),
			handler: () => {
				throw new Error("throttled");
			},
		});

		await processor.drainOnce();

		expect(delays).toEqual([90_000]);
		expect(
			await store.due(new Date(at(T1).getTime() + 90_000), 10),
		).toMatchObject([{ key: "throttled", attempts: 1 }]);
	});

	it.each(["transient", "unknown"] as const)(
		"uses the computed redelivery delay when the classifier gives a smaller delay for a failure of the kind %s",
		async (kind) => {
			const store = await seeded([{ key: "throttled" }], {
				maxDeliveryAttempts: 3,
			});
			const delays: number[] = [];
			const postpone = store.postpone.bind(store);
			store.postpone = async (deliveryId, until) => {
				delays.push(until.getTime() - at(T1).getTime());
				return postpone(deliveryId, until);
			};
			const processor = fastProcessor({
				store,
				redeliveryDelayMs: 4_000,
				classifyFailure: () => ({ kind, redeliveryDelayMs: 0 }),
				handler: () => {
					throw new Error("throttled");
				},
			});

			await processor.drainOnce();

			expect(delays).toEqual([4_000]);
		},
	);

	it.each(["transient", "unknown"] as const)(
		"keeps a redelivery delay of the classifier above the computed delay for a failure of the kind %s, and adds no jitter",
		async (kind) => {
			const store = await seeded([{ key: "throttled" }], {
				maxDeliveryAttempts: 3,
			});
			const delays: number[] = [];
			const postpone = store.postpone.bind(store);
			store.postpone = async (deliveryId, until) => {
				delays.push(until.getTime() - at(T1).getTime());
				return postpone(deliveryId, until);
			};
			const processor = fastProcessor({
				store,
				redeliveryDelayMs: 4_000,
				random: () => 1,
				classifyFailure: () => ({ kind, redeliveryDelayMs: 90_000 }),
				handler: () => {
					throw new Error("throttled");
				},
			});

			await processor.drainOnce();

			expect(delays).toEqual([90_000]);
		},
	);

	it.each(["transient", "unknown"] as const)(
		"stops the redelivery delay that the classifier gives for a failure of the kind %s at maxRedeliveryDelayMs",
		async (kind) => {
			const store = await seeded([{ key: "throttled" }], {
				maxDeliveryAttempts: 3,
			});
			const delays: number[] = [];
			const postpone = store.postpone.bind(store);
			store.postpone = async (deliveryId, until) => {
				delays.push(until.getTime() - at(T1).getTime());
				return postpone(deliveryId, until);
			};
			const processor = fastProcessor({
				store,
				maxRedeliveryDelayMs: 60_000,
				classifyFailure: () => ({ kind, redeliveryDelayMs: 90_000 }),
				handler: () => {
					throw new Error("throttled");
				},
			});

			await processor.drainOnce();

			expect(delays).toEqual([60_000]);
		},
	);

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, "90"])(
		"uses the computed redelivery delay and reports a classifier error when the classifier gives the redelivery delay %s",
		async (redeliveryDelayMs) => {
			const store = await seeded([{ key: "throttled" }, { key: "healthy" }]);
			const delays: number[] = [];
			const postpone = store.postpone.bind(store);
			store.postpone = async (deliveryId, until) => {
				delays.push(until.getTime() - at(T1).getTime());
				return postpone(deliveryId, until);
			};
			const handled: string[] = [];
			const assessments: unknown[] = [];
			const processor = fastProcessor({
				store,
				redeliveryDelayMs: 1_000,
				classifyFailure: () => ({
					kind: "transient",
					redeliveryDelayMs: redeliveryDelayMs as number,
				}),
				handler: (deadline) => {
					if (deadline.key === "throttled") throw new Error("throttled");
					handled.push(deadline.key);
				},
				observers: {
					onDeliveryError: (_error, _deadline, assessment) =>
						assessments.push(assessment),
				},
			});

			await processor.drainOnce();

			expect(delays).toEqual([1_000]);
			expect(assessments).toEqual([
				{
					kind: "transient",
					classifierError: new TypeError(
						`Delivery failure classifier returned invalid redeliveryDelayMs: ${redeliveryDelayMs}`,
					),
				},
			]);
			expect(handled).toEqual(["healthy"]);
		},
	);

	it("moves a deadline to the dead letters after a permanent failure for which the classifier gives a redelivery delay", async () => {
		const store = await seeded([{ key: "rejected" }]);
		const postponed: string[] = [];
		store.postpone = async (deliveryId) => {
			postponed.push(deliveryId);
		};
		const processor = fastProcessor({
			store,
			classifyFailure: () => ({ kind: "permanent", redeliveryDelayMs: 90_000 }),
			handler: () => {
				throw new Error("rejected");
			},
		});

		await processor.drainOnce();

		expect(await store.deadLetters()).toMatchObject([
			{ key: "rejected", attempts: 1 },
		]);
		expect(postponed).toEqual([]);
	});

	it("throwing observers are neutralized", async () => {
		const store = await seeded([{ key: "poison" }, { key: "healthy" }], {
			maxDeliveryAttempts: 1,
		});
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				if (deadline.key === "poison") throw new Error("boom");
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: () => {
					throw new Error("observer bug");
				},
			},
		});

		await runUntil(processor, () => eventually(() => handled.length === 1));

		expect(handled).toEqual(["healthy"]);
		expect(await store.deadLetters()).toHaveLength(1);
	});

	it("acknowledges a cycle's deliveries in one batch call, and an ack failure ends the cycle reporting every handled deadline", async () => {
		const inner = await seeded([{ key: "a" }, { key: "b" }], {
			maxDeliveryAttempts: 1,
		});
		const ackCalls: ReadonlyArray<string>[] = [];
		let failAcks = 1;
		const store: DeadlineStore<Payload> = {
			schedule: (d) => inner.schedule(d),
			cancel: (s, k) => inner.cancel(s, k),
			due: (now, limit) => inner.due(now, limit),
			markDelivered: async (ids) => {
				ackCalls.push(ids);
				if (failAcks > 0) {
					failAcks--;
					throw new Error("write path down");
				}
				return inner.markDelivered(ids);
			},
			markFailed: (id, e) => inner.markFailed(id, e),
			postpone: (id, until) => inner.postpone(id, until),
			moveToDeadLetters: (id, error) => inner.moveToDeadLetters(id, error),
			deadLetters: () => inner.deadLetters(),
		};
		const handled: string[] = [];
		const reported: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: (_error, deadline) => {
					reported.push(deadline.key);
				},
			},
		});

		await runUntil(processor, () => eventually(() => handled.length >= 4));

		// One markDelivered call per cycle carrying BOTH ids.
		expect(ackCalls[0]).toHaveLength(2);
		// The failed ack reported every handled deadline of the cycle, and
		// nothing was dead-lettered (ceiling 1 would have tripped).
		expect(reported.slice(0, 2).sort()).toEqual(["a", "b"]);
		expect(await inner.deadLetters()).toHaveLength(0);
	});

	it("reports a non-Date injected clock before reading the deadline store", async () => {
		const inner = await seeded([{ key: "a" }]);
		const store = countingStore(inner);
		const pollErrors: unknown[] = [];
		const processor = fastProcessor({
			store,
			handler: () => {},
			clock: () => 1 as unknown as Date,
			observers: {
				onPollError: (error) => {
					pollErrors.push(error);
				},
			},
		});

		expect(await processor.drainOnce()).toBe("stopped");
		expect(store.dueCalls()).toBe(0);
		expect(pollErrors).toEqual([
			new TypeError("DeadlineProcessor: clock must return a valid Date"),
		]);
	});

	it("reports an invalid injected clock before reading the deadline store", async () => {
		const inner = await seeded([{ key: "a" }]);
		const store = countingStore(inner);
		const pollErrors: unknown[] = [];
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
			},
			clock: () => new Date(Number.NaN),
			observers: {
				onPollError: (error) => {
					pollErrors.push(error);
				},
			},
		});

		expect(await processor.drainOnce()).toBe("stopped");
		expect(store.dueCalls()).toBe(0);
		expect(handled).toEqual([]);
		expect(pollErrors).toHaveLength(1);
		expect(pollErrors[0]).toEqual(
			new TypeError("DeadlineProcessor: clock must return a valid Date"),
		);
	});

	it("rejects invalid numeric options at construction", () => {
		const store = new InMemoryDeadlineStore<Payload>();
		const handler = (): void => {};
		expect(() => fastProcessor({ store, handler, batchSize: 0 })).toThrow(
			/batchSize/,
		);
		expect(() => fastProcessor({ store, handler, pollIntervalMs: -1 })).toThrow(
			/pollIntervalMs/,
		);
		expect(() =>
			fastProcessor({
				store,
				handler,
				deliveryTimeoutMs: Number.POSITIVE_INFINITY,
			}),
		).toThrow(/deliveryTimeoutMs/);
		expect(() =>
			fastProcessor({ store, handler, storageTimeoutMs: -1 }),
		).toThrow(/storageTimeoutMs/);
		expect(() =>
			fastProcessor({ store, handler, redeliveryDelayMs: -1 }),
		).toThrow(/redeliveryDelayMs/);
		expect(() =>
			fastProcessor({ store, handler, maxRedeliveryDelayMs: -1 }),
		).toThrow(/maxRedeliveryDelayMs/);
		expect(() =>
			fastProcessor({ store, handler, maxTransientRedeliveryDelayMs: -1 }),
		).toThrow(/maxTransientRedeliveryDelayMs/);
	});

	it("rejects a delay above the largest timer delay at construction", () => {
		const store = new InMemoryDeadlineStore<Payload>();
		const handler = (): void => {};
		expect(() =>
			fastProcessor({ store, handler, pollIntervalMs: 2 ** 31 }),
		).toThrow(/pollIntervalMs/);
		expect(() =>
			fastProcessor({ store, handler, deliveryTimeoutMs: 2 ** 31 }),
		).toThrow(/deliveryTimeoutMs/);
		expect(() =>
			fastProcessor({ store, handler, storageTimeoutMs: 2 ** 31 }),
		).toThrow(/storageTimeoutMs/);
		expect(() =>
			fastProcessor({ store, handler, redeliveryDelayMs: 2 ** 31 }),
		).toThrow(/redeliveryDelayMs/);
		expect(() =>
			fastProcessor({ store, handler, maxRedeliveryDelayMs: 2 ** 31 }),
		).toThrow(/maxRedeliveryDelayMs/);
	});

	it("rejects a first redelivery delay above the ceiling at construction", () => {
		const store = new InMemoryDeadlineStore<Payload>();
		const handler = (): void => {};

		expect(() =>
			fastProcessor({
				store,
				handler,
				redeliveryDelayMs: 2_000,
				maxRedeliveryDelayMs: 1_000,
			}),
		).toThrow(RangeError);
		expect(() =>
			fastProcessor({ store, handler, redeliveryDelayMs: 3_600_001 }),
		).toThrow(RangeError);
		expect(() =>
			fastProcessor({ store, handler, redeliveryDelayMs: 60_000 }),
		).toThrow(
			new RangeError(
				"DeadlineProcessor: redeliveryDelayMs (60000) must not be above maxTransientRedeliveryDelayMs (30000, the default)",
			),
		);
	});

	it("dead-letters a deadline that always fails 511 seconds after its first attempt, with all defaults", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		const store = new InMemoryDeadlineStore<Payload>();
		await store.schedule({
			processName: "s",
			key: "sick",
			dueAt: new Date(),
			payload: { kind: "sick" },
		});
		const startedAt = Date.now();
		const deadLetteredAfterMs: number[] = [];
		const processor = new DeadlineProcessor<Payload>({
			store,
			handler: () => {
				throw new Error("dependency unavailable");
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => deadLetteredAfterMs.push(Date.now() - startedAt),
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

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

	it("dead-letters nothing in an outage of 60 seconds and delivers the deadline after it, with all defaults and the shortest jitter", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0);
		const store = new InMemoryDeadlineStore<Payload>();
		await store.schedule({
			processName: "s",
			key: "waits",
			dueAt: new Date(),
			payload: { kind: "waits" },
		});
		const outageEndsAt = Date.now() + 60_000;
		const handled: string[] = [];
		const processor = new DeadlineProcessor<Payload>({
			store,
			handler: (deadline) => {
				if (Date.now() < outageEndsAt) {
					throw new Error("dependency unavailable");
				}
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(60_000);
			const deadLettersAtTheEndOfTheOutage = await store.deadLetters();
			await vi.advanceTimersByTimeAsync(60_000);

			expect(deadLettersAtTheEndOfTheOutage).toEqual([]);
			expect(handled).toEqual(["waits"]);
			expect(await store.deadLetters()).toEqual([]);
		} finally {
			stop.abort();
			await loop;
			random.mockRestore();
			vi.useRealTimers();
		}
	});

	it("dead-letters nothing while the handler fails with a refused connection for 20 minutes, and delivers the deadline after it, with all defaults", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		const store = new InMemoryDeadlineStore<Payload>();
		await store.schedule({
			processName: "s",
			key: "waits",
			dueAt: new Date(),
			payload: { kind: "waits" },
		});
		const outageEndsAt = Date.now() + 1_200_000;
		const handled: string[] = [];
		const processor = new DeadlineProcessor<Payload>({
			store,
			handler: (deadline) => {
				if (Date.now() < outageEndsAt) {
					throw new TypeError("fetch failed", {
						cause: Object.assign(
							new Error("connect ECONNREFUSED 127.0.0.1:5672"),
							{ code: "ECONNREFUSED" },
						),
					});
				}
				handled.push(deadline.key);
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.advanceTimersByTimeAsync(1_200_000);
			const deadLettersAtTheEndOfTheOutage = await store.deadLetters();
			const handledAtTheEndOfTheOutage = [...handled];
			// The longest postponement, and the next poll.
			await vi.advanceTimersByTimeAsync(30_000 + 250);

			expect(deadLettersAtTheEndOfTheOutage).toEqual([]);
			expect(handledAtTheEndOfTheOutage).toEqual([]);
			expect(handled).toEqual(["waits"]);
		} finally {
			stop.abort();
			await loop;
			random.mockRestore();
			vi.useRealTimers();
		}
		// The fake clock yields to the real event loop for each of more than 2000
		// polls, so a busy computer needs more than the default 5 seconds.
	}, 60_000);
});

describe("DeadlineProcessor pause for a throttled receiver", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: at(T1) });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const now = () => new Date();
	const throttled = () => {
		throw new Error("429");
	};

	it("delivers no other due deadline until the time that the receiver named ends", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }, { key: "c" }]);
		const handler = vi.fn(throttled);
		const processor = fastProcessor({
			store,
			handler,
			clock: now,
			classifyFailure: () => ({
				kind: "transient",
				redeliveryDelayMs: 30_000,
				pausesWorker: true,
			}),
		});

		const stop = new AbortController();
		const loop = processor.run(stop.signal);
		await vi.advanceTimersByTimeAsync(29_900);
		const callsDuringThePause = handler.mock.calls.length;
		await vi.advanceTimersByTimeAsync(200);
		const callsAfterThePause = handler.mock.calls.length;
		stop.abort();
		await loop;

		expect(callsDuringThePause).toBe(1);
		expect(callsAfterThePause).toBe(2);
	});

	it("does not read the store in a drainOnce call during the pause", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }]);
		const due = vi.spyOn(store, "due");
		const delivered: string[] = [];
		let isThrottled = true;
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				if (isThrottled) throttled();
				delivered.push(deadline.key);
			},
			clock: now,
			classifyFailure: () => ({
				kind: "transient",
				redeliveryDelayMs: 30_000,
				pausesWorker: true,
			}),
		});

		await processor.drainOnce();
		isThrottled = false;
		due.mockClear();
		const duringThePause = await processor.drainOnce();
		const readsDuringThePause = due.mock.calls.length;
		await vi.advanceTimersByTimeAsync(30_000);
		const afterThePause = await processor.drainOnce();

		expect(duringThePause).toBe("paused");
		expect(readsDuringThePause).toBe(0);
		expect(afterThePause).toBe("drained");
		expect(delivered.sort()).toEqual(["a", "b"]);
	});

	it("acknowledges the deadlines that it delivered before the pause", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }, { key: "c" }]);
		const handled: string[] = [];
		const processor = fastProcessor({
			store,
			handler: (deadline) => {
				handled.push(deadline.key);
				if (handled.length === 2) throttled();
			},
			clock: now,
			classifyFailure: () => ({
				kind: "transient",
				redeliveryDelayMs: 30_000,
				pausesWorker: true,
			}),
		});

		await processor.drainOnce();

		const pending = await store.due(new Date(Date.now() + 60_000), 10);
		expect(handled).toHaveLength(2);
		expect(pending.map((deadline) => deadline.key)).not.toContain(handled[0]);
		expect(pending).toHaveLength(2);
	});

	it("ends the pause at maxRedeliveryDelayMs when the receiver names a longer time", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }]);
		const handler = vi.fn(throttled);
		const processor = fastProcessor({
			store,
			handler,
			clock: now,
			maxRedeliveryDelayMs: 10_000,
			classifyFailure: () => ({
				kind: "transient",
				redeliveryDelayMs: 86_400_000,
				pausesWorker: true,
			}),
		});

		await processor.drainOnce();
		await vi.advanceTimersByTimeAsync(9_900);
		await processor.drainOnce();
		const callsBeforeTheCeiling = handler.mock.calls.length;
		await vi.advanceTimersByTimeAsync(100);
		await processor.drainOnce();

		expect(callsBeforeTheCeiling).toBe(1);
		expect(handler).toHaveBeenCalledTimes(2);
	});

	it.each([undefined, 0])(
		"pauses for a growing failure backoff when the classifier gives the delay %s",
		async (redeliveryDelayMs) => {
			const store = await seeded(
				Array.from({ length: 50 }, (_, n) => ({ key: `${n}` })),
			);
			const handler = vi.fn(throttled);
			const processor = fastProcessor({
				store,
				handler,
				clock: now,
				baseDelayMs: 1_000,
				maxDelayMs: 8_000,
				random: () => 1,
				classifyFailure: () => ({
					kind: "transient",
					redeliveryDelayMs,
					pausesWorker: true,
				}),
			});

			const stop = new AbortController();
			const loop = processor.run(stop.signal);
			await vi.advanceTimersByTimeAsync(60_000);
			stop.abort();
			await loop;

			expect(handler.mock.calls.length).toBeGreaterThan(5);
			expect(handler.mock.calls.length).toBeLessThan(20);
		},
	);

	it("pauses only for the time that the receiver named when each pass delivers a part of the backlog", async () => {
		const store = await seeded(
			Array.from({ length: 40 }, (_, n) => ({ key: `${n}` })),
		);
		let calls = 0;
		const processor = fastProcessor({
			store,
			handler: () => {
				calls += 1;
				if (calls % 3 === 0) throttled();
			},
			clock: now,
			baseDelayMs: 500,
			maxDelayMs: 60_000,
			random: () => 1,
			classifyFailure: () => ({
				kind: "transient",
				redeliveryDelayMs: 1_000,
				pausesWorker: true,
			}),
		});

		const stop = new AbortController();
		const loop = processor.run(stop.signal);
		await vi.advanceTimersByTimeAsync(9_500);
		stop.abort();
		await loop;

		expect(calls).toBe(30);
	});

	it("pauses after a permanent failure too", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }]);
		const handler = vi.fn(throttled);
		const processor = fastProcessor({
			store,
			handler,
			clock: now,
			classifyFailure: () => ({
				kind: "permanent",
				redeliveryDelayMs: 30_000,
				pausesWorker: true,
			}),
		});

		await processor.drainOnce();
		await processor.drainOnce();

		expect(await store.deadLetters()).toHaveLength(1);
		expect(handler).toHaveBeenCalledTimes(1);
	});

	it("delivers the other due deadlines when the classifier gives a delay without a pause", async () => {
		const store = await seeded([{ key: "a" }, { key: "b" }, { key: "c" }]);
		const handler = vi.fn(throttled);
		const processor = fastProcessor({
			store,
			handler,
			clock: now,
			classifyFailure: () => ({ kind: "transient", redeliveryDelayMs: 30_000 }),
		});

		await processor.drainOnce();

		expect(handler).toHaveBeenCalledTimes(3);
	});
});
