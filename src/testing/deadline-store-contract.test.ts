import { describe, expect, it } from "vite-plus/test";
import { InMemoryDeadlineStore } from "../application/deadlines/adapters/in-memory-deadline-store";
import type {
	DeadLetterDeadline,
	DueDeadline,
} from "../application/deadlines/deadline-store";
import { InMemoryTransactionScope } from "../persistence/repository/adapters/in-memory-transaction-scope";
import type { InMemoryTransaction } from "../persistence/repository/in-memory-transaction";
import {
	createDeadlineStoreContractTests,
	type DeadlineStoreContractEnvironment,
	type DeadlineStoreContractHarness,
	type DeadlineStoreContractPayload,
} from "./deadline-store-contract";

const CEILING = 3;
const ROLLBACK = Symbol("rollback");

/** A store whose rollback keeps the writes: the rollback tests must reject it. */
class DeadlineStoreKeepingRolledBackWrites extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override beginTransaction(): InMemoryTransaction {
		const transaction = super.beginTransaction();
		return {
			commit: () => transaction.commit(),
			rollback: () => transaction.commit(),
		};
	}
}

/** A store whose rollback never ends the transaction: the rollback tests must reject it. */
class DeadlineStoreLeavingRollbackOpen extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override beginTransaction(): InMemoryTransaction {
		const transaction = super.beginTransaction();
		return { commit: () => transaction.commit(), rollback: () => {} };
	}
}

/** A store that drops each postponement: the postponement tests must reject it. */
class DeadlineStoreIgnoringPostponements extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override async postpone(): Promise<void> {}
}

/** A store that keeps the later of two postponements: the replacement test must reject it. */
class DeadlineStoreKeepingTheLaterPostponement extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	private readonly postponedUntil = new Map<string, Date>();

	override async postpone(deliveryId: string, until: Date): Promise<void> {
		const earlier = this.postponedUntil.get(deliveryId);
		const later =
			earlier !== undefined && earlier.getTime() > until.getTime()
				? earlier
				: until;
		this.postponedUntil.set(deliveryId, later);
		await super.postpone(deliveryId, later);
	}
}

/** A store that returns a count of 0 for each deadline: the count tests must reject it. */
class DeadlineStoreNotCountingPostponements extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override async due(
		now: Date,
		limit: number,
	): Promise<ReadonlyArray<DueDeadline<DeadlineStoreContractPayload>>> {
		const page = await super.due(now, limit);
		return page.map((deadline) => ({ ...deadline, postponements: 0 }));
	}

	override async deadLetters(): Promise<
		ReadonlyArray<DeadLetterDeadline<DeadlineStoreContractPayload>>
	> {
		const deadLetters = await super.deadLetters();
		return deadLetters.map((deadline) => ({ ...deadline, postponements: 0 }));
	}
}

/** A store that counts for the address, not for the incarnation: the reschedule test must reject it. */
class DeadlineStoreCountingPostponementsByAddress extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	private readonly addressByDeliveryId = new Map<string, string>();
	private readonly countByAddress = new Map<string, number>();

	override async due(
		now: Date,
		limit: number,
	): Promise<ReadonlyArray<DueDeadline<DeadlineStoreContractPayload>>> {
		const page = await super.due(now, limit);
		return page.map((deadline) => {
			const address = `${deadline.processName}/${deadline.key}`;
			this.addressByDeliveryId.set(deadline.deliveryId, address);
			return {
				...deadline,
				postponements: this.countByAddress.get(address) ?? 0,
			};
		});
	}

	override async postpone(deliveryId: string, until: Date): Promise<void> {
		await super.postpone(deliveryId, until);
		const address = this.addressByDeliveryId.get(deliveryId);
		if (address !== undefined) {
			this.countByAddress.set(
				address,
				(this.countByAddress.get(address) ?? 0) + 1,
			);
		}
	}
}

/** A store whose `due` orders by `dueAt` alone: the rejoin test must reject it. */
class DeadlineStoreOrderingByDueTime extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override async due(
		now: Date,
		limit: number,
	): Promise<ReadonlyArray<DueDeadline<DeadlineStoreContractPayload>>> {
		const deliverable = await super.due(now, Number.MAX_SAFE_INTEGER);
		return [...deliverable]
			.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
			.slice(0, limit);
	}
}

/** A store that dead-letters only at the attempt ceiling: the tests of the move must reject it. */
class DeadlineStoreMovingOnlyAtTheCeiling extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override moveToDeadLetters(
		deliveryId: string,
		error?: unknown,
	): Promise<DeadLetterDeadline<DeadlineStoreContractPayload> | undefined> {
		return this.markFailed(deliveryId, error);
	}
}

/** A store that returns the dead letter without the attempt of the move: the count tests must reject it. */
class DeadlineStoreNotCountingTheMove extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override async moveToDeadLetters(
		deliveryId: string,
		error?: unknown,
	): Promise<DeadLetterDeadline<DeadlineStoreContractPayload> | undefined> {
		const deadLetter = await super.moveToDeadLetters(deliveryId, error);
		return deadLetter === undefined
			? undefined
			: { ...deadLetter, attempts: deadLetter.attempts - 1 };
	}
}

/** A store whose move without an error erases the recorded reason: the reason test must reject it. */
class DeadlineStoreErasingTheReason extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	override moveToDeadLetters(
		deliveryId: string,
		error?: unknown,
	): Promise<DeadLetterDeadline<DeadlineStoreContractPayload> | undefined> {
		return super.moveToDeadLetters(deliveryId, error ?? "");
	}
}

/** A store that returns the dead letter for each move of one incarnation: the test of the late moves must reject it. */
class DeadlineStoreRepeatingTheTransition extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	private readonly moved = new Map<
		string,
		DeadLetterDeadline<DeadlineStoreContractPayload>
	>();

	override async moveToDeadLetters(
		deliveryId: string,
		error?: unknown,
	): Promise<DeadLetterDeadline<DeadlineStoreContractPayload> | undefined> {
		const deadLetter = await super.moveToDeadLetters(deliveryId, error);
		if (deadLetter !== undefined) this.moved.set(deliveryId, deadLetter);
		return this.moved.get(deliveryId);
	}
}

/** A store that moves the deadline of the address, not the incarnation: the replacement test must reject it. */
class DeadlineStoreMovingByAddress extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	private readonly addressByDeliveryId = new Map<string, string>();

	override async due(
		now: Date,
		limit: number,
	): Promise<ReadonlyArray<DueDeadline<DeadlineStoreContractPayload>>> {
		const page = await super.due(now, limit);
		for (const deadline of page) {
			this.addressByDeliveryId.set(
				deadline.deliveryId,
				`${deadline.processName}/${deadline.key}`,
			);
		}
		return page;
	}

	override async moveToDeadLetters(
		deliveryId: string,
		error?: unknown,
	): Promise<DeadLetterDeadline<DeadlineStoreContractPayload> | undefined> {
		const deadLetter = await super.moveToDeadLetters(deliveryId, error);
		if (deadLetter !== undefined) return deadLetter;
		const address = this.addressByDeliveryId.get(deliveryId);
		const pending = await super.due(new Date(8.64e15), Number.MAX_SAFE_INTEGER);
		const successor = pending.find(
			(deadline) => `${deadline.processName}/${deadline.key}` === address,
		);
		if (successor !== undefined) {
			await super.moveToDeadLetters(successor.deliveryId, error);
		}
		return undefined;
	}
}

/**
 * A claiming reference: `due` hides each deadline that it returned until
 * `expireClaims` runs, as a lease hides it until the lease ends.
 */
class ClaimingInMemoryDeadlineStore extends InMemoryDeadlineStore<DeadlineStoreContractPayload> {
	private readonly claimed = new Set<string>();

	override async due(
		now: Date,
		limit: number,
	): Promise<ReadonlyArray<DueDeadline<DeadlineStoreContractPayload>>> {
		const unclaimed = (await super.due(now, Number.MAX_SAFE_INTEGER)).filter(
			(deadline) => !this.claimed.has(deadline.deliveryId),
		);
		const page = unclaimed.slice(0, limit);
		for (const deadline of page) this.claimed.add(deadline.deliveryId);
		return page;
	}

	expireClaims(): void {
		this.claimed.clear();
	}
}

function createInMemoryHarness(
	createStore = () =>
		new InMemoryDeadlineStore<DeadlineStoreContractPayload>({
			maxDeliveryAttempts: CEILING,
		}),
): DeadlineStoreContractHarness {
	return {
		createEnvironment: async () => {
			const store = createStore();
			const scope = new InMemoryTransactionScope([store]);
			return {
				store,
				run: (work) => scope.transactional(() => work()),
				runRolledBack: async (work) => {
					let result: Awaited<ReturnType<typeof work>> | undefined;
					await scope
						.transactional(async () => {
							result = await work();
							throw ROLLBACK;
						})
						.catch((error: unknown) => {
							if (error !== ROLLBACK) throw error;
						});
					return result as Awaited<ReturnType<typeof work>>;
				},
			};
		},
		failuresToDeadLetter: CEILING,
		providesRolledBackRuns: true,
	};
}

/** The claiming reference, with the hook that ends its claims. */
function createClaimingInMemoryHarness(): DeadlineStoreContractHarness {
	const harness = createInMemoryHarness(
		() => new ClaimingInMemoryDeadlineStore({ maxDeliveryAttempts: CEILING }),
	);
	return {
		...harness,
		createEnvironment: async () => {
			const environment = await harness.createEnvironment();
			const store = environment.store as ClaimingInMemoryDeadlineStore;
			return {
				...environment,
				expireClaims: async () => store.expireClaims(),
			};
		},
		claimsOnDue: true,
		providesClaimExpiry: true,
	};
}

/**
 * An adapter with one database connection, such as an embedded database. A
 * transaction holds the connection; the poll surface takes it outside a
 * transaction, as the port defines it.
 */
function onOneConnection(
	harness: DeadlineStoreContractHarness,
): DeadlineStoreContractHarness {
	return {
		...harness,
		createEnvironment: async () => {
			const environment = await harness.createEnvironment();
			const { store, runRolledBack } = environment;
			let connection: Promise<void> = Promise.resolve();
			const exclusive = async <R>(work: () => Promise<R>): Promise<R> => {
				const previous = connection;
				let release!: () => void;
				connection = new Promise<void>((resolve) => {
					release = resolve;
				});
				await previous;
				try {
					return await work();
				} finally {
					release();
				}
			};
			return {
				store: {
					schedule: (deadline) => store.schedule(deadline),
					cancel: (processName, key) => store.cancel(processName, key),
					due: (now, limit) => exclusive(() => store.due(now, limit)),
					markDelivered: (ids) => exclusive(() => store.markDelivered(ids)),
					markFailed: (id, error) =>
						exclusive(() => store.markFailed(id, error)),
					postpone: (id, until) => exclusive(() => store.postpone(id, until)),
					moveToDeadLetters: (id, error) =>
						exclusive(() => store.moveToDeadLetters(id, error)),
					deadLetters: () => exclusive(() => store.deadLetters()),
				},
				run: (work) => exclusive(() => environment.run(work)),
				runRolledBack: (work) =>
					exclusive(() => {
						if (runRolledBack === undefined) {
							throw new Error("the harness lacks runRolledBack");
						}
						return runRolledBack(work);
					}),
			};
		},
	};
}

/** Runs the postponement tests against the store and names those that reject it. */
function runPostponementTests(
	createStore: () => InMemoryDeadlineStore<DeadlineStoreContractPayload>,
): Promise<{ rejected: string[] }> {
	return runTestsNamed(createStore, (name) => name.includes("postpone"));
}

/** Runs the tests of `moveToDeadLetters` against the store and names those that reject it. */
function runMoveToDeadLettersTests(
	createStore: () => InMemoryDeadlineStore<DeadlineStoreContractPayload>,
): Promise<{ rejected: string[] }> {
	return runTestsNamed(createStore, (name) =>
		name.startsWith("moveToDeadLetters"),
	);
}

async function runTestsNamed(
	createStore: () => InMemoryDeadlineStore<DeadlineStoreContractPayload>,
	selects: (name: string) => boolean,
): Promise<{ rejected: string[] }> {
	const selectedTests = createDeadlineStoreContractTests(
		createInMemoryHarness(createStore),
	).filter((test) => selects(test.name));
	const rejected: string[] = [];
	for (const test of selectedTests) {
		const violation = await test.run().then(
			() => undefined,
			(error: unknown) => error,
		);
		if (violation === undefined) continue;
		expect(violation).toMatchObject({
			message: expect.stringMatching(/Contract violated/),
		});
		rejected.push(test.name);
	}
	return { rejected };
}

describe("deadline-store contract suite against the in-memory reference", () => {
	const tests = createDeadlineStoreContractTests(createInMemoryHarness());

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("no test is skipped for the in-memory reference", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});

	it("the rollback tests reject a store whose rollback keeps the writes", async () => {
		const mutantTests = createDeadlineStoreContractTests(
			createInMemoryHarness(
				() =>
					new DeadlineStoreKeepingRolledBackWrites({
						maxDeliveryAttempts: CEILING,
					}),
			),
		);
		const rollbackTests = mutantTests.filter((test) =>
			test.name.startsWith("a rolled-back"),
		);

		expect(rollbackTests).toHaveLength(2);
		for (const test of rollbackTests) {
			await expect(test.run()).rejects.toThrow(/Contract violated/);
		}
	});

	it("the rollback tests reject a store whose rollback never ends the transaction", async () => {
		const mutantTests = createDeadlineStoreContractTests(
			createInMemoryHarness(
				() =>
					new DeadlineStoreLeavingRollbackOpen({
						maxDeliveryAttempts: CEILING,
					}),
			),
		);
		const rollbackTests = mutantTests.filter((test) =>
			test.name.startsWith("a rolled-back"),
		);

		expect(rollbackTests).toHaveLength(2);
		for (const test of rollbackTests) {
			await expect(test.run()).rejects.toThrow(/Contract violated/);
		}
	});

	it("the rollback tests complete on an adapter with one connection", async () => {
		const rollbackTests = createDeadlineStoreContractTests(
			onOneConnection(createInMemoryHarness()),
		).filter((test) => test.name.startsWith("a rolled-back"));

		expect(rollbackTests).toHaveLength(2);
		for (const test of rollbackTests) {
			await test.run();
		}
	});

	it("the postponement tests reject a store that drops each postponement", async () => {
		const results = await runPostponementTests(
			() =>
				new DeadlineStoreIgnoringPostponements({
					maxDeliveryAttempts: CEILING,
				}),
		);

		expect(results.rejected).toEqual([
			"a postponed deadline stays hidden until the postponement ends, and keeps its incarnation",
			"each postponement counts, and due returns the count",
			"a failure report keeps the count of postponements, also in the dead letter",
			"moveToDeadLetters keeps the count of postponements in the dead letter",
			"a postponed deadline rejoins behind a deadline that became due during the postponement",
			"a postponement with an invalid until is rejected with a TypeError and counts nothing",
			"a failure report keeps the postponement",
		]);
	});

	it("the postponement tests reject a store that keeps the later of two postponements", async () => {
		const results = await runPostponementTests(
			() =>
				new DeadlineStoreKeepingTheLaterPostponement({
					maxDeliveryAttempts: CEILING,
				}),
		);

		expect(results.rejected).toEqual([
			"a later postponement replaces the earlier one",
		]);
	});

	it("the postponement tests reject a store that does not count the postponements", async () => {
		const results = await runPostponementTests(
			() =>
				new DeadlineStoreNotCountingPostponements({
					maxDeliveryAttempts: CEILING,
				}),
		);

		expect(results.rejected).toEqual([
			"each postponement counts, and due returns the count",
			"a failure report keeps the count of postponements, also in the dead letter",
			"moveToDeadLetters keeps the count of postponements in the dead letter",
		]);
	});

	it("the postponement tests reject a store that counts the postponements for the address", async () => {
		const results = await runPostponementTests(
			() =>
				new DeadlineStoreCountingPostponementsByAddress({
					maxDeliveryAttempts: CEILING,
				}),
		);

		expect(results.rejected).toEqual([
			"a reschedule starts the count of postponements at 0",
		]);
	});

	it("the postponement tests reject a store whose due orders by the due time alone", async () => {
		const results = await runPostponementTests(
			() =>
				new DeadlineStoreOrderingByDueTime({ maxDeliveryAttempts: CEILING }),
		);

		expect(results.rejected).toEqual([
			"a postponed deadline rejoins behind a deadline that became due during the postponement",
		]);
	});

	it("the tests of moveToDeadLetters reject a store that dead-letters only at the attempt ceiling", async () => {
		const results = await runMoveToDeadLettersTests(
			() =>
				new DeadlineStoreMovingOnlyAtTheCeiling({
					maxDeliveryAttempts: CEILING,
				}),
		);

		expect(results.rejected).toEqual([
			"moveToDeadLetters dead-letters a deadline below the attempt ceiling, with one more attempt",
			"moveToDeadLetters counts on top of the attempts of earlier failure reports",
			"moveToDeadLetters without an error keeps the reason of an earlier failure report",
			"moveToDeadLetters of an unknown, delivered, or dead-lettered incarnation changes nothing",
			"moveToDeadLetters keeps the count of postponements in the dead letter",
		]);
	});

	it("the tests of moveToDeadLetters reject a store that does not count the move as an attempt", async () => {
		const results = await runMoveToDeadLettersTests(
			() =>
				new DeadlineStoreNotCountingTheMove({ maxDeliveryAttempts: CEILING }),
		);

		expect(results.rejected).toEqual([
			"moveToDeadLetters dead-letters a deadline below the attempt ceiling, with one more attempt",
			"moveToDeadLetters counts on top of the attempts of earlier failure reports",
		]);
	});

	it("the tests of moveToDeadLetters reject a store whose move without an error erases the reason", async () => {
		const results = await runMoveToDeadLettersTests(
			() => new DeadlineStoreErasingTheReason({ maxDeliveryAttempts: CEILING }),
		);

		expect(results.rejected).toEqual([
			"moveToDeadLetters without an error keeps the reason of an earlier failure report",
		]);
	});

	it("the tests of moveToDeadLetters reject a store that repeats the dead-letter transition", async () => {
		const results = await runMoveToDeadLettersTests(
			() =>
				new DeadlineStoreRepeatingTheTransition({
					maxDeliveryAttempts: CEILING,
				}),
		);

		expect(results.rejected).toEqual([
			"moveToDeadLetters of an unknown, delivered, or dead-lettered incarnation changes nothing",
		]);
	});

	it("the tests of moveToDeadLetters reject a store that moves the successor of a replaced incarnation", async () => {
		const results = await runMoveToDeadLettersTests(
			() => new DeadlineStoreMovingByAddress({ maxDeliveryAttempts: CEILING }),
		);

		expect(results.rejected).toEqual([
			"moveToDeadLetters of a replaced incarnation does not dead-letter its successor",
		]);
	});

	it("a claiming harness without claim expiry skips every un-acked re-poll test", () => {
		const claiming = createInMemoryHarness();
		claiming.claimsOnDue = true;
		const claimingTests = createDeadlineStoreContractTests(claiming);
		const skipped = claimingTests.filter((test) => test.skipped);

		expect(skipped.map((test) => test.name)).toEqual([
			"schedule on an occupied address replaces it, and a stale ack cannot consume the successor",
			"attempts surface on redelivery, and a poison deadline does not block its neighbors",
			"moveToDeadLetters of a replaced incarnation does not dead-letter its successor",
			"a postponed deadline stays hidden until the postponement ends, and keeps its incarnation",
			"each postponement counts, and due returns the count",
			"a reschedule starts the count of postponements at 0",
			"a failure report keeps the count of postponements, also in the dead letter",
			"a postponed deadline rejoins behind a deadline that became due during the postponement",
			"a postponement with an invalid until is rejected with a TypeError and counts nothing",
			"a later postponement replaces the earlier one",
			"a postponement cannot make a deadline due before its due time",
			"a postponement of a replaced incarnation does not hide its successor",
			"a reschedule ends the postponement",
			"a failure report keeps the postponement",
		]);
		expect(
			skipped.every(
				(test) => test.skipped?.capability === "providesClaimExpiry",
			),
		).toBe(true);
	});

	it("a claiming harness with claim expiry runs every un-acked re-poll test", () => {
		const claimingTests = createDeadlineStoreContractTests(
			createClaimingInMemoryHarness(),
		);

		expect(claimingTests.filter((test) => test.skipped)).toEqual([]);
	});

	it("a ceiling below 2 is rejected at suite construction", () => {
		const harness = createInMemoryHarness();
		harness.failuresToDeadLetter = 1;
		expect(() => createDeadlineStoreContractTests(harness)).toThrow(
			/failuresToDeadLetter must be an integer >= 2/,
		);
	});
});

describe("deadline-store contract suite against a claiming store", () => {
	for (const test of createDeadlineStoreContractTests(
		createClaimingInMemoryHarness(),
	)) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}
});
