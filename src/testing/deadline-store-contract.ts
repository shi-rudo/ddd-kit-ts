import type {
	DeadLetterDeadline,
	DeadlineStore,
} from "../application/deadlines/deadline-store";
import { deepEqual } from "../internal/structural/deep-equal";
import {
	assert,
	assertClassInstanceRejected,
	assertEqual,
	assertKeptOrRejected,
	bindContractEnvironment,
	type ContractTest,
	ContractViolation,
	captureRejection,
	chainContainsErrorNamed,
	dataWithClassInstance,
	describeError,
	errorWithoutText,
	gatedContractTest,
	namedDeliveryError,
	plainValuesThatJsonDoesNotKeep,
} from "./contract-assertions";

/** One contract test; bind with `(test.skipped ? it.skip : it)(test.name, test.run)`. */
export type DeadlineStoreContractTest = ContractTest;

/** The plain-data payload shape the suite round-trips. */
export interface DeadlineStoreContractPayload {
	kind: string;
	step?: number;
}

/**
 * One isolated test environment: a fresh deadline store. The suite
 * creates one per test and tears it down afterwards.
 */
export interface DeadlineStoreContractEnvironment {
	/** The adapter under test. */
	store: DeadlineStore<DeadlineStoreContractPayload>;

	/**
	 * Runs `work` (schedule/cancel calls) the way production does:
	 * inside a transaction that COMMITS. For a non-transactional store
	 * this simply invokes `work`.
	 */
	run<R>(work: () => Promise<R>): Promise<R>;

	/**
	 * Optional capability: runs `work` inside a transaction that ROLLS
	 * BACK. Enables the rollback tests: a rolled-back schedule must not
	 * leave a deadline behind (a ghost input for a state change that
	 * never happened), and a rolled-back cancel must not have removed
	 * one. Transactional adapters should always provide this.
	 */
	runRolledBack?<R>(work: () => Promise<R>): Promise<R>;

	/**
	 * Optional capability for a claiming adapter: ends every claim that `due`
	 * holds, as if each lease ran out. Enables the tests that re-poll
	 * deadlines that an earlier poll returned without resolving them.
	 */
	expireClaims?(): Promise<void>;

	/** Release connections, drop schemas, etc. Called in a finally. */
	teardown?(): Promise<void>;
}

/**
 * What an adapter supplies to run the deadline-store contract suite.
 * For SQL adapters, run against a real database (testcontainers or
 * equivalent): the rollback tests prove YOUR transaction wiring, and
 * schedule/cancel joining the write transaction is the port's central
 * correctness rule.
 */
export interface DeadlineStoreContractHarness {
	createEnvironment(): Promise<DeadlineStoreContractEnvironment>;

	/**
	 * The adapter's attempt ceiling: how many `markFailed` reports move
	 * a deadline to the dead-letter set. Must be at least 2 so the
	 * attempts-surfacing test can observe a survivor.
	 */
	failuresToDeadLetter: number;

	/**
	 * Declare `true` when environments provide {@link
	 * DeadlineStoreContractEnvironment.runRolledBack}. Without it, the
	 * rollback tests are marked skipped: the honest state of a store
	 * without a rollback, and a loud gap for a transactional adapter.
	 */
	providesRolledBackRuns?: boolean;

	/**
	 * Declare `true` when the adapter's `due` CLAIMS the returned
	 * records for competing pollers (lease, visibility timeout), as the
	 * port sanctions. Tests that re-poll records an earlier poll
	 * returned without resolving them (attempts surfacing, neighbor
	 * flow after a dead-letter, successor visibility during a
	 * reschedule race) end the claims with {@link
	 * DeadlineStoreContractEnvironment.expireClaims} before the re-poll.
	 * Without {@link providesClaimExpiry}, those tests are marked skipped.
	 */
	claimsOnDue?: boolean;

	/**
	 * Declare `true` when environments provide {@link
	 * DeadlineStoreContractEnvironment.expireClaims}. A claiming adapter
	 * without it gets the re-poll tests marked skipped: they apply, but the
	 * suite cannot see the deadlines that the claims hold back.
	 */
	providesClaimExpiry?: boolean;
}

const at = (iso: string): Date => new Date(iso);
const T0 = "2026-03-01T10:00:00.000Z";
const T1 = "2026-03-01T10:05:00.000Z";
const T2 = "2026-03-01T10:10:00.000Z";

/**
 * The deadline-store contract test suite: the proof that an adapter
 * delivers the schedule/cancel/due/acknowledge semantics the port
 * documents. Store semantics are an **adapter contract, not a kit
 * guarantee**; this suite is how an adapter demonstrates them.
 *
 * Framework-agnostic: bind with
 * `(test.skipped ? it.skip : it)(test.name, test.run)`.
 */
export function createDeadlineStoreContractTests(
	harness: DeadlineStoreContractHarness,
): DeadlineStoreContractTest[] {
	const inEnv = bindContractEnvironment(() => harness.createEnvironment());
	const ceiling = harness.failuresToDeadLetter;
	if (!Number.isInteger(ceiling) || ceiling < 2) {
		throw new ContractViolation(
			"Contract violated: failuresToDeadLetter must be an integer >= 2; observing attempts on a pending deadline needs one that survives a failure",
		);
	}
	const claimExpiryGate = {
		capability: "providesClaimExpiry",
		satisfiedBy: !harness.claimsOnDue || harness.providesClaimExpiry === true,
	};
	// A non-claiming adapter returns un-acked deadlines anyway.
	const expireClaims = async (
		env: DeadlineStoreContractEnvironment,
	): Promise<void> => {
		if (!harness.claimsOnDue) return;
		if (!env.expireClaims) {
			throw new ContractViolation(
				"Contract violated: harness declared providesClaimExpiry but the environment lacks expireClaims",
			);
		}
		await env.expireClaims();
	};

	return [
		...plainValuesThatJsonDoesNotKeep().map(({ name, data }) => ({
			name: `fidelity: ${name} is stored exactly or rejected`,
			run: inEnv(async (env) => {
				const payload = data as DeadlineStoreContractPayload;
				await assertKeptOrRejected({
					subject: "A deadline store",
					valueName: name,
					write: () =>
						env.run(() =>
							env.store.schedule({
								processName: "checkout-saga",
								key: "order-1",
								dueAt: at(T1),
								payload,
							}),
						),
					read: async () => (await env.store.due(at(T1), 10))[0]?.payload,
					expected: payload,
				});
			}),
		})),
		{
			name: "a payload with a class instance is rejected, and nothing is scheduled",
			run: inEnv(async (env) => {
				const payload =
					dataWithClassInstance() as unknown as DeadlineStoreContractPayload;
				await assertClassInstanceRejected("A deadline store", () =>
					env.run(() =>
						env.store.schedule({
							processName: "checkout-saga",
							key: "order-1",
							dueAt: at(T1),
							payload,
						}),
					),
				);
				assertEqual(
					(await env.store.due(at(T1), 10)).length,
					0,
					"a rejected schedule must store no deadline",
				);
			}),
		},
		{
			name: "a poll with an invalid now is rejected with a TypeError",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);

				const rejection = await captureRejection(
					env.store.due(at("not a date"), 10),
				);

				assert(
					chainContainsErrorNamed(rejection, "TypeError"),
					"due must reject an invalid now with a TypeError: an empty page would hide each due deadline. " +
						`An adapter can call assertValidDate. Got ${describeError(rejection)}`,
				);
				const due = await env.store.due(at(T1), 10);
				assertEqual(
					due.length,
					1,
					"a rejected poll must leave the deadline due",
				);
			}),
		},
		{
			name: "a schedule with an invalid dueAt is rejected with a TypeError, and the earlier deadline stays",
			run: inEnv(async (env) => {
				const deadline = {
					processName: "checkout-saga",
					key: "order-1",
					payload: { kind: "payment-timeout" },
				};
				await env.run(() => env.store.schedule({ ...deadline, dueAt: at(T0) }));
				const rejection = await captureRejection(
					env.run(() =>
						env.store.schedule({ ...deadline, dueAt: at("not a date") }),
					),
				);
				assert(
					chainContainsErrorNamed(rejection, "TypeError"),
					"schedule must reject an invalid dueAt with a TypeError: no poll returns such a deadline, " +
						`so its process never wakes up. An adapter can call assertValidDate. Got ${describeError(rejection)}`,
				);
				const due = await env.store.due(at(T1), 10);
				assertEqual(
					due[0]?.dueAt.getTime(),
					at(T0).getTime(),
					"a rejected schedule must not replace the deadline of its address",
				);
			}),
		},
		{
			name: "a deadline is invisible before its due time and delivered from it onward",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "checkout-saga",
						key: "order-1",
						dueAt: at(T1),
						payload: { kind: "payment-timeout" },
					}),
				);
				assertEqual(
					(await env.store.due(at(T0), 10)).length,
					0,
					"a deadline must not fire early",
				);
				const dueExactly = await env.store.due(at(T1), 10);
				assertEqual(
					dueExactly.length,
					1,
					"a deadline is due AT its due time (dueAt <= now)",
				);
				const record = dueExactly[0];
				assert(record !== undefined, "expected the due deadline");
				assertEqual(
					record.processName,
					"checkout-saga",
					"processName must round-trip",
				);
				assertEqual(record.key, "order-1", "key must round-trip");
				assertEqual(
					record.dueAt.getTime(),
					at(T1).getTime(),
					"dueAt must round-trip with millisecond fidelity",
				);
				assert(
					deepEqual(record.payload, { kind: "payment-timeout" }),
					"the payload must round-trip as plain data",
				);
				assertEqual(record.attempts, 0, "a fresh deadline has no attempts");
			}),
		},
		{
			name: "due returns earliest first and respects the limit",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "s",
						key: "late",
						dueAt: at(T2),
						payload: { kind: "late" },
					});
					await env.store.schedule({
						processName: "s",
						key: "early",
						dueAt: at(T0),
						payload: { kind: "early" },
					});
					await env.store.schedule({
						processName: "s",
						key: "middle",
						dueAt: at(T1),
						payload: { kind: "middle" },
					});
				});
				const firstPage = await env.store.due(at(T2), 2);
				assert(
					firstPage.length >= 1 && firstPage.length <= 2,
					"limit must bound the page: up to limit records, at least one while deadlines are due",
				);
				assertEqual(
					firstPage[0]?.key,
					"early",
					"the earliest due deadline comes first",
				);
			}),
		},
		{
			name: "markDelivered consumes the deadline and is idempotent on unknown and repeated ids",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [record] = await env.store.due(at(T1), 10);
				assert(record !== undefined, "expected a due deadline");
				await env.store.markDelivered([record.deliveryId]);
				await env.store.markDelivered([record.deliveryId]);
				await env.store.markDelivered(["no-such-delivery-id"]);
				assert(
					!(await env.store.due(at(T2), 10)).some(
						(d) => d.deliveryId === record.deliveryId,
					),
					"a delivered deadline must never come back",
				);
			}),
		},
		{
			name: "cancel removes exactly the addressed deadline and tolerates unknown addresses",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "s",
						key: "keep",
						dueAt: at(T0),
						payload: { kind: "keep" },
					});
					await env.store.schedule({
						processName: "s",
						key: "drop",
						dueAt: at(T0),
						payload: { kind: "drop" },
					});
					await env.store.cancel("s", "drop");
					await env.store.cancel("s", "never-scheduled");
				});
				const due = await env.store.due(at(T1), 10);
				assert(
					deepEqual(
						due.map((d) => d.key),
						["keep"],
					),
					"cancel must remove the addressed deadline and nothing else",
				);
			}),
		},
		{
			name: "addresses are isolated per process name",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "reservation-hold",
						key: "id-1",
						dueAt: at(T0),
						payload: { kind: "hold" },
					});
					await env.store.schedule({
						processName: "checkout-saga",
						key: "id-1",
						dueAt: at(T0),
						payload: { kind: "timeout" },
					});
					await env.store.cancel("reservation-hold", "id-1");
				});
				const due = await env.store.due(at(T1), 10);
				assert(
					due.length === 1 && due[0]?.processName === "checkout-saga",
					"the same key under another process name is a different deadline",
				);
			}),
		},
		// The successor-visibility half of the race needs a re-poll while the
		// replaced incarnation is un-acked. An adapter claiming at address
		// granularity holds the address until the claim resolves, so the test
		// ends the claims first.
		gatedContractTest(claimExpiryGate, {
			name: "schedule on an occupied address replaces it, and a stale ack cannot consume the successor",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first", step: 1 },
					}),
				);
				const [first] = await env.store.due(at(T1), 10);
				assert(first !== undefined, "expected the first incarnation");

				// Reschedule while the first incarnation is in flight.
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T1),
						payload: { kind: "second", step: 2 },
					}),
				);
				// The late ack of the replaced incarnation must be a no-op.
				await env.store.markDelivered([first.deliveryId]);
				await expireClaims(env);

				const due = await env.store.due(at(T2), 10);
				assertEqual(
					due.length,
					1,
					"exactly one pending deadline exists per address",
				);
				const successor = due[0];
				assert(successor !== undefined, "expected the successor");
				assert(
					deepEqual(successor.payload, { kind: "second", step: 2 }),
					"the successor carries the rescheduled payload",
				);
				assert(
					successor.deliveryId !== first.deliveryId,
					"a reschedule is a fresh incarnation with a fresh deliveryId",
				);
			}),
		}),
		{
			name: "after delivery the address is free again for a fresh schedule",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first" },
					}),
				);
				const [first] = await env.store.due(at(T1), 10);
				assert(first !== undefined, "expected a due deadline");
				await env.store.markDelivered([first.deliveryId]);
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T1),
						payload: { kind: "again" },
					}),
				);
				const due = await env.store.due(at(T2), 10);
				assert(
					due.length === 1 && deepEqual(due[0]?.payload, { kind: "again" }),
					"a consumed address must accept a new deadline",
				);
			}),
		},
		{
			name: "the attempt ceiling dead-letters the deadline, visible in deadLetters with its attempt count",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "poison",
						dueAt: at(T0),
						payload: { kind: "poison" },
					}),
				);
				const [poison] = await env.store.due(at(T1), 1);
				assert(poison !== undefined, "expected the due deadline");
				let transition:
					| DeadLetterDeadline<DeadlineStoreContractPayload>
					| undefined;
				for (let i = 0; i < ceiling; i++) {
					const current = await env.store.markFailed(
						poison.deliveryId,
						new Error("boom"),
					);
					if (i < ceiling - 1) {
						assertEqual(
							current,
							undefined,
							"markFailed must not report a dead-letter transition below the ceiling",
						);
					}
					transition = current;
				}
				assertEqual(
					transition?.deliveryId,
					poison.deliveryId,
					"the ceiling-crossing markFailed call must return the exact dead-letter transition",
				);
				assertEqual(
					transition?.attempts,
					ceiling,
					"the returned transition must carry the final attempt count",
				);
				assertEqual(
					await env.store.markFailed(poison.deliveryId, new Error("late")),
					undefined,
					"a late failure report must not repeat the dead-letter transition",
				);
				// Membership, not count: dead-lettered is terminal for every
				// adapter, claiming or not.
				assert(
					!(await env.store.due(at(T2), 10)).some(
						(d) => d.deliveryId === poison.deliveryId,
					),
					"a dead-lettered deadline must stop coming back",
				);
				const dead = await env.store.deadLetters();
				assert(
					dead.length === 1 && dead[0]?.attempts === ceiling,
					"the dead-lettered deadline must appear in deadLetters() with its attempt count",
				);
			}),
		},
		{
			name: "a failure report without an error keeps the reason of an earlier report",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "poison",
						dueAt: at(T0),
						payload: { kind: "poison" },
					}),
				);
				const [poison] = await env.store.due(at(T1), 1);
				assert(poison !== undefined, "expected the due deadline");
				await env.store.markFailed(poison.deliveryId, new Error("broker down"));
				for (let i = 1; i < ceiling; i++) {
					await env.store.markFailed(poison.deliveryId);
				}
				const [dead] = await env.store.deadLetters();
				assert(
					dead?.lastError?.includes("broker down") === true,
					`a failure report without an error must not replace the recorded reason "broker down", got ${String(dead?.lastError)}`,
				);
			}),
		},
		// Observing attempts on a pending record, and a neighbor's continued
		// flow, both need re-polls of records an earlier poll returned
		// without resolving them. A claiming adapter holds those back until
		// the claim expires, so the test ends the claims before each re-poll.
		gatedContractTest(claimExpiryGate, {
			name: "attempts surface on redelivery, and a poison deadline does not block its neighbors",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "s",
						key: "poison",
						dueAt: at(T0),
						payload: { kind: "poison" },
					});
					await env.store.schedule({
						processName: "s",
						key: "healthy",
						dueAt: at(T0),
						payload: { kind: "healthy" },
					});
				});
				const [poison] = await env.store.due(at(T1), 1);
				assert(poison !== undefined, "expected the earliest due deadline");
				await env.store.markFailed(poison.deliveryId, new Error("boom"));
				await expireClaims(env);
				const afterOne = await env.store.due(at(T1), 10);
				assertEqual(
					afterOne.find((d) => d.deliveryId === poison.deliveryId)?.attempts,
					1,
					"attempts must be surfaced on the record after markFailed",
				);
				for (let i = 1; i < ceiling; i++) {
					await env.store.markFailed(poison.deliveryId, new Error("boom"));
				}
				await expireClaims(env);
				assert(
					(await env.store.due(at(T1), 10)).some((d) => d.key === "healthy"),
					"deadlines carry no cross-address ordering; a dead-lettered neighbor must not block delivery",
				);
			}),
		}),
		{
			name: "two dead-lettered incarnations of one address are both kept and individually clearable",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first" },
					}),
				);
				const [first] = await env.store.due(at(T1), 10);
				assert(first !== undefined, "expected the first incarnation");
				for (let i = 0; i < ceiling; i++) {
					await env.store.markFailed(first.deliveryId, new Error("boom"));
				}
				// The dead letter freed the address; the process schedules a
				// fresh incarnation, and it dead-letters too.
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T1),
						payload: { kind: "second" },
					}),
				);
				const [second] = await env.store.due(at(T2), 10);
				assert(second !== undefined, "expected the second incarnation");
				for (let i = 0; i < ceiling; i++) {
					await env.store.markFailed(second.deliveryId, new Error("boom"));
				}
				const dead = await env.store.deadLetters();
				assert(
					dead.length === 2 &&
						dead.some((d) => d.deliveryId === first.deliveryId) &&
						dead.some((d) => d.deliveryId === second.deliveryId),
					"dead letters are kept per incarnation; a later dead letter of the same address must not overwrite an earlier un-acked one",
				);
				await env.store.markDelivered([first.deliveryId]);
				const remaining = await env.store.deadLetters();
				assert(
					remaining.length === 1 &&
						remaining[0]?.deliveryId === second.deliveryId,
					"acknowledging one dead-lettered incarnation must not clear its sibling",
				);
			}),
		},
		{
			name: "late failure reports never resurrect or advance anything, and acking a dead letter clears it",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [record] = await env.store.due(at(T1), 10);
				assert(record !== undefined, "expected a due deadline");
				for (let i = 0; i < ceiling; i++) {
					await env.store.markFailed(record.deliveryId, new Error("boom"));
				}
				// Late reports against a dead-lettered incarnation: no-ops.
				await env.store.markFailed(record.deliveryId, new Error("late"));
				await env.store.markFailed("no-such-id", new Error("unknown"));
				assertEqual(
					(await env.store.deadLetters()).length,
					1,
					"late or unknown failure reports must not change the dead-letter set",
				);
				// Manual redelivery, then ack: the dead letter clears.
				await env.store.markDelivered([record.deliveryId]);
				assertEqual(
					(await env.store.deadLetters()).length,
					0,
					"acking a dead-lettered deadline must clear it",
				);
			}),
		},
		{
			name: "moveToDeadLetters dead-letters a deadline below the attempt ceiling, with one more attempt",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");

				const transition = await env.store.moveToDeadLetters(
					polled.deliveryId,
					new Error("rejected"),
				);

				assertEqual(
					transition?.deliveryId,
					polled.deliveryId,
					"moveToDeadLetters must return the dead-letter record of a pending incarnation, whatever its attempt count",
				);
				assertEqual(
					transition?.attempts,
					1,
					"moveToDeadLetters must count the failed delivery as one attempt",
				);
				assert(
					!(await env.store.due(at(T2), 10)).some(
						(d) => d.deliveryId === polled.deliveryId,
					),
					"a deadline that moveToDeadLetters dead-lettered must stop coming back",
				);
				const dead = await env.store.deadLetters();
				assert(
					dead.length === 1 &&
						dead[0]?.deliveryId === polled.deliveryId &&
						dead[0]?.attempts === 1,
					"the deadline must appear in deadLetters() with its attempt count",
				);
				assert(
					dead[0]?.lastError?.includes("rejected") === true,
					`the dead letter must record the reason "rejected", got ${String(dead[0]?.lastError)}`,
				);
			}),
		},
		{
			name: "a dead letter keeps the name and the message of the error, and later calls without an error keep that text",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");
				const { error, lastError } = namedDeliveryError();
				await env.store.markFailed(polled.deliveryId, error);

				await env.store.moveToDeadLetters(polled.deliveryId);

				assertEqual(
					(await env.store.deadLetters())[0]?.lastError,
					lastError,
					"lastError must be the text that lastErrorText returns for the last reported error",
				);
			}),
		},
		{
			name: "a dead letter without any reported error has no lastError",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");

				await env.store.moveToDeadLetters(polled.deliveryId);

				const [dead] = await env.store.deadLetters();
				assert(dead !== undefined, "expected the dead letter");
				assertEqual(
					dead.lastError,
					undefined,
					"a store must not invent an error text",
				);
			}),
		},
		{
			name: "a failure report whose error has no text form still counts",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");
				await env.store.markFailed(polled.deliveryId, errorWithoutText());

				const dead = await env.store.moveToDeadLetters(polled.deliveryId);

				assertEqual(
					dead?.attempts,
					2,
					"a handler can throw any value; a report that the store rejects counts no attempt, and the deadline never dead-letters",
				);
				assert(
					dead?.lastError !== undefined && dead.lastError !== "",
					"the dead letter must state that an error was reported",
				);
			}),
		},
		{
			name: "moveToDeadLetters counts on top of the attempts of earlier failure reports",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");
				await env.store.markFailed(polled.deliveryId, new Error("boom"));

				const transition = await env.store.moveToDeadLetters(
					polled.deliveryId,
					new Error("rejected"),
				);

				assertEqual(
					transition?.attempts,
					2,
					"moveToDeadLetters must add one attempt to the attempts that the store counted before",
				);
				assertEqual(
					(await env.store.deadLetters())[0]?.attempts,
					2,
					"deadLetters() must return the same attempt count",
				);
			}),
		},
		{
			name: "moveToDeadLetters without an error keeps the reason of an earlier failure report",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");
				await env.store.markFailed(polled.deliveryId, new Error("broker down"));

				await env.store.moveToDeadLetters(polled.deliveryId);

				const [dead] = await env.store.deadLetters();
				assert(
					dead?.lastError?.includes("broker down") === true,
					`a move without an error must not replace the recorded reason "broker down", got ${String(dead?.lastError)}`,
				);
			}),
		},
		{
			name: "moveToDeadLetters of an unknown, delivered, or dead-lettered incarnation changes nothing",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "s",
						key: "delivered",
						dueAt: at(T0),
						payload: { kind: "delivered" },
					});
					await env.store.schedule({
						processName: "s",
						key: "dead",
						dueAt: at(T0),
						payload: { kind: "dead" },
					});
				});
				const polled = await env.store.due(at(T0), 10);
				const delivered = polled.find((d) => d.key === "delivered");
				const dead = polled.find((d) => d.key === "dead");
				assert(
					delivered !== undefined && dead !== undefined,
					"expected both deadlines to be due",
				);
				await env.store.markDelivered([delivered.deliveryId]);
				await env.store.moveToDeadLetters(dead.deliveryId, new Error("boom"));

				const ofUnknown = await env.store.moveToDeadLetters(
					"no-such-id",
					new Error("late"),
				);
				const ofDelivered = await env.store.moveToDeadLetters(
					delivered.deliveryId,
					new Error("late"),
				);
				const ofDeadLettered = await env.store.moveToDeadLetters(
					dead.deliveryId,
					new Error("late"),
				);

				assertEqual(
					ofUnknown,
					undefined,
					"a move of an unknown incarnation must return undefined",
				);
				assertEqual(
					ofDelivered,
					undefined,
					"a move of a delivered incarnation must return undefined",
				);
				assertEqual(
					ofDeadLettered,
					undefined,
					"a second move must not repeat the dead-letter transition",
				);
				const deadLetters = await env.store.deadLetters();
				assert(
					deadLetters.length === 1 &&
						deadLetters[0]?.deliveryId === dead.deliveryId &&
						deadLetters[0]?.attempts === 1,
					"a late move must change neither the dead-letter set nor an attempt count",
				);
			}),
		},
		gatedContractTest(claimExpiryGate, {
			name: "moveToDeadLetters of a replaced incarnation does not dead-letter its successor",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first", step: 1 },
					}),
				);
				const [first] = await env.store.due(at(T0), 10);
				assert(first !== undefined, "expected the first incarnation");
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "second", step: 2 },
					}),
				);

				const transition = await env.store.moveToDeadLetters(
					first.deliveryId,
					new Error("rejected"),
				);
				await expireClaims(env);

				assertEqual(
					transition,
					undefined,
					"a move of a replaced incarnation must return undefined",
				);
				const [successor] = await env.store.due(at(T1), 10);
				assert(
					successor !== undefined &&
						deepEqual(successor.payload, { kind: "second", step: 2 }) &&
						successor.attempts === 0,
					"a late move of a replaced incarnation must not change the successor",
				);
				assertEqual(
					(await env.store.deadLetters()).length,
					0,
					"a late move of a replaced incarnation must not create a dead letter",
				);
			}),
		}),
		// Each postponement test polls a deadline and polls it again without
		// an acknowledgement. A claiming adapter holds it back until the
		// claim expires, so the tests end the claims before each re-poll.
		gatedContractTest(claimExpiryGate, {
			name: "a postponed deadline stays hidden until the postponement ends, and keeps its incarnation",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");

				await env.store.postpone(polled.deliveryId, at(T2));
				await expireClaims(env);

				assertEqual(
					(await env.store.due(new Date(at(T2).getTime() - 1), 10)).length,
					0,
					"a postponed deadline must not be due before the postponement ends",
				);
				const [redelivered] = await env.store.due(at(T2), 10);
				assert(
					redelivered !== undefined,
					"a postponed deadline must be due when the postponement ends",
				);
				assertEqual(
					redelivered.deliveryId,
					polled.deliveryId,
					"a postponement must keep the incarnation",
				);
				assertEqual(
					redelivered.dueAt.getTime(),
					at(T0).getTime(),
					"a postponement must keep dueAt",
				);
				assertEqual(
					redelivered.attempts,
					0,
					"a postponement must not count an attempt",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "each postponement counts, and due returns the count",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T0), 10);
				assert(polled !== undefined, "expected a due deadline");
				assertEqual(
					polled.postponements,
					0,
					"a scheduled deadline must start with a count of 0 postponements",
				);

				await env.store.postpone(polled.deliveryId, at(T1));
				await expireClaims(env);
				const [afterOne] = await env.store.due(at(T1), 10);
				await env.store.postpone(polled.deliveryId, at(T2));
				await expireClaims(env);
				const [afterTwo] = await env.store.due(at(T2), 10);

				assertEqual(
					afterOne?.postponements,
					1,
					"due must return the count after the first postponement",
				);
				assertEqual(
					afterTwo?.postponements,
					2,
					"each later postponement must count",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a reschedule starts the count of postponements at 0",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first", step: 1 },
					}),
				);
				const [first] = await env.store.due(at(T0), 10);
				assert(first !== undefined, "expected the first incarnation");
				await env.store.postpone(first.deliveryId, at(T1));

				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "second", step: 2 },
					}),
				);
				await expireClaims(env);

				const [successor] = await env.store.due(at(T1), 10);
				assertEqual(
					successor?.postponements,
					0,
					"a reschedule must create an incarnation with a count of 0 postponements",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a failure report keeps the count of postponements, also in the dead letter",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T0), 10);
				assert(polled !== undefined, "expected a due deadline");
				await env.store.postpone(polled.deliveryId, at(T1));

				await env.store.markFailed(polled.deliveryId, new Error("boom"));
				await expireClaims(env);
				const [redelivered] = await env.store.due(at(T1), 10);
				for (let i = 1; i < ceiling; i++) {
					await env.store.markFailed(polled.deliveryId, new Error("boom"));
				}
				const [deadLetter] = await env.store.deadLetters();

				assertEqual(
					redelivered?.postponements,
					1,
					"a failure report must not change the count of postponements",
				);
				assertEqual(
					deadLetter?.postponements,
					1,
					"the dead letter must keep the count of postponements",
				);
			}),
		}),
		{
			name: "moveToDeadLetters keeps the count of postponements in the dead letter",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T0), 10);
				assert(polled !== undefined, "expected a due deadline");
				await env.store.postpone(polled.deliveryId, at(T1));

				const transition = await env.store.moveToDeadLetters(
					polled.deliveryId,
					new Error("rejected"),
				);

				assertEqual(
					transition?.postponements,
					1,
					"the returned dead letter must keep the count of postponements",
				);
				assertEqual(
					(await env.store.deadLetters())[0]?.postponements,
					1,
					"deadLetters() must return the same count of postponements",
				);
			}),
		},
		gatedContractTest(claimExpiryGate, {
			name: "a postponed deadline rejoins behind a deadline that became due during the postponement",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "s",
						key: "postponed",
						dueAt: at(T0),
						payload: { kind: "postponed" },
					});
					await env.store.schedule({
						processName: "s",
						key: "later",
						dueAt: at(T1),
						payload: { kind: "later" },
					});
				});
				const [polled] = await env.store.due(at(T0), 10);
				assert(polled !== undefined, "expected the earliest due deadline");

				await env.store.postpone(polled.deliveryId, at(T2));
				await expireClaims(env);

				const [head] = await env.store.due(at(T2), 1);
				assertEqual(
					head?.key,
					"later",
					"due must order by the time at which each deadline became deliverable",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a postponement with an invalid until is rejected with a TypeError and counts nothing",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");

				const rejection = await captureRejection(
					env.store.postpone(polled.deliveryId, at("not a date")),
				);

				assert(
					chainContainsErrorNamed(rejection, "TypeError"),
					"postpone must reject an invalid until with a TypeError: no poll returns such a deadline " +
						`again. An adapter can call assertValidDate. Got ${describeError(rejection)}`,
				);
				await expireClaims(env);
				const [again] = await env.store.due(at(T1), 10);
				assertEqual(
					again?.deliveryId,
					polled.deliveryId,
					"a rejected postponement must not hold back the deadline",
				);
				assertEqual(
					again?.postponements,
					0,
					"a rejected postponement must not count",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a later postponement replaces the earlier one",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T0), 10);
				assert(polled !== undefined, "expected a due deadline");

				await env.store.postpone(polled.deliveryId, at(T2));
				await env.store.postpone(polled.deliveryId, at(T1));
				await expireClaims(env);

				assertEqual(
					(await env.store.due(at(T1), 10)).length,
					1,
					"the last postponement decides, also when it ends earlier",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a postponement cannot make a deadline due before its due time",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T1),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T1), 10);
				assert(polled !== undefined, "expected a due deadline");

				await env.store.postpone(polled.deliveryId, at(T0));
				await expireClaims(env);

				assertEqual(
					(await env.store.due(new Date(at(T1).getTime() - 1), 10)).length,
					0,
					"a postponement that ends before dueAt must not make the deadline due early",
				);
				assertEqual(
					(await env.store.due(at(T1), 10)).length,
					1,
					"a postponement that ends before dueAt must leave the deadline due at dueAt",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a postponement of a replaced incarnation does not hide its successor",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first", step: 1 },
					}),
				);
				const [first] = await env.store.due(at(T0), 10);
				assert(first !== undefined, "expected the first incarnation");
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "second", step: 2 },
					}),
				);

				await env.store.postpone(first.deliveryId, at(T2));
				await expireClaims(env);

				const [successor] = await env.store.due(at(T1), 10);
				assert(
					successor !== undefined &&
						deepEqual(successor.payload, { kind: "second", step: 2 }),
					"a late postponement of a replaced incarnation must not hide the successor",
				);
			}),
		}),
		{
			name: "a postponement of an unknown, delivered, or dead-lettered incarnation changes nothing",
			run: inEnv(async (env) => {
				await env.run(async () => {
					await env.store.schedule({
						processName: "s",
						key: "delivered",
						dueAt: at(T0),
						payload: { kind: "delivered" },
					});
					await env.store.schedule({
						processName: "s",
						key: "dead",
						dueAt: at(T0),
						payload: { kind: "dead" },
					});
				});
				const polled = await env.store.due(at(T0), 10);
				const delivered = polled.find((d) => d.key === "delivered");
				const dead = polled.find((d) => d.key === "dead");
				assert(
					delivered !== undefined && dead !== undefined,
					"expected both due deadlines",
				);
				await env.store.markDelivered([delivered.deliveryId]);
				for (let i = 0; i < ceiling; i++) {
					await env.store.markFailed(dead.deliveryId, new Error("boom"));
				}

				await env.store.postpone(delivered.deliveryId, at(T1));
				await env.store.postpone(dead.deliveryId, at(T1));
				await env.store.postpone("no-such-id", at(T1));

				assertEqual(
					(await env.store.due(at(T2), 10)).length,
					0,
					"a late postponement must not bring a deadline back",
				);
				const deadLetters = await env.store.deadLetters();
				assertEqual(
					deadLetters.length,
					1,
					"a late postponement must not change the dead-letter set",
				);
				assertEqual(
					deadLetters[0]?.deliveryId,
					dead.deliveryId,
					"the dead letter must stay the incarnation that failed",
				);
			}),
		},
		gatedContractTest(claimExpiryGate, {
			name: "a reschedule ends the postponement",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "first", step: 1 },
					}),
				);
				const [first] = await env.store.due(at(T0), 10);
				assert(first !== undefined, "expected the first incarnation");
				await env.store.postpone(first.deliveryId, at(T2));

				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "second", step: 2 },
					}),
				);
				await expireClaims(env);

				const [successor] = await env.store.due(at(T1), 10);
				assert(
					successor !== undefined && successor.deliveryId !== first.deliveryId,
					"a reschedule must create an incarnation without the postponement",
				);
			}),
		}),
		gatedContractTest(claimExpiryGate, {
			name: "a failure report keeps the postponement",
			run: inEnv(async (env) => {
				await env.run(() =>
					env.store.schedule({
						processName: "s",
						key: "k",
						dueAt: at(T0),
						payload: { kind: "x" },
					}),
				);
				const [polled] = await env.store.due(at(T0), 10);
				assert(polled !== undefined, "expected a due deadline");
				await env.store.postpone(polled.deliveryId, at(T2));

				await env.store.markFailed(polled.deliveryId, new Error("boom"));
				await expireClaims(env);

				assertEqual(
					(await env.store.due(at(T1), 10)).length,
					0,
					"a failure report must not end the postponement",
				);
				const [redelivered] = await env.store.due(at(T2), 10);
				assertEqual(
					redelivered?.attempts,
					1,
					"the failure report must count on the postponed deadline",
				);
			}),
		}),
		gatedContractTest(
			{
				capability: "providesRolledBackRuns",
				satisfiedBy: harness.providesRolledBackRuns === true,
			},
			{
				name: "a rolled-back schedule leaves no deadline behind",
				run: inEnv(async (env) => {
					if (!env.runRolledBack) {
						throw new ContractViolation(
							"Contract violated: harness declared providesRolledBackRuns but the environment lacks runRolledBack",
						);
					}
					await env
						.runRolledBack(() =>
							env.store.schedule({
								processName: "s",
								key: "ghost",
								dueAt: at(T0),
								payload: { kind: "ghost" },
							}),
						)
						.catch(() => {
							// The rollback mechanism may surface as a rejection; the
							// contract under test is the store state afterwards.
						});
					// An empty committed run ends a transaction that the rollback
					// left open, so a leaked write shows in the read below.
					await env.run(async () => {});
					assertEqual(
						(await env.store.due(at(T2), 10)).length,
						0,
						"a deadline from a rolled-back transaction is a ghost input and must not exist",
					);
				}),
			},
		),
		gatedContractTest(
			{
				capability: "providesRolledBackRuns",
				satisfiedBy: harness.providesRolledBackRuns === true,
			},
			{
				name: "a rolled-back cancel leaves the deadline in place",
				run: inEnv(async (env) => {
					if (!env.runRolledBack) {
						throw new ContractViolation(
							"Contract violated: harness declared providesRolledBackRuns but the environment lacks runRolledBack",
						);
					}
					await env.run(() =>
						env.store.schedule({
							processName: "s",
							key: "k",
							dueAt: at(T0),
							payload: { kind: "x" },
						}),
					);
					await env
						.runRolledBack(() => env.store.cancel("s", "k"))
						.catch(() => {
							// See above: only the state afterwards is the contract.
						});
					// An empty committed run ends a transaction that the rollback
					// left open, so a leaked write shows in the read below.
					await env.run(async () => {});
					assertEqual(
						(await env.store.due(at(T1), 10)).length,
						1,
						"a cancel from a rolled-back transaction must not have removed the deadline",
					);
				}),
			},
		),
	];
}
