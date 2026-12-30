import type { AggregateIdentity } from "../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../domain/event/domain-event";
import { deepEqual } from "../internal/structural/deep-equal";
import type { EventCommitCandidate } from "../messaging/committed-event";
import type {
	DeadLetterRecord,
	DispatchTrackingOutbox,
	FailedOutboxDelivery,
	Outbox,
	OutboxRecord,
} from "../messaging/outbox/ports";
import { isDispatchTrackingOutbox } from "../messaging/outbox/ports";
import {
	applicableContractTests,
	assert,
	assertEqual,
	assertKeptOrRejected,
	bindContractEnvironment,
	type ContractTest,
	ContractViolation,
	captureRejection,
	describeError,
	errorWithoutText,
	gatedContractTest,
	namedDeliveryError,
	plainValuesThatJsonDoesNotKeep,
} from "./contract-assertions";

/** A record with this redelivery delay waits for longer than a run of the suite. */
const REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS = 60 * 60 * 1000;

/** One contract test; bind with `(test.skipped ? it.skip : it)(test.name, test.run)`. */
export type OutboxContractTest = ContractTest;

/**
 * One isolated test environment: a fresh outbox store. The suite
 * creates one per test and tears it down afterwards.
 */
export interface OutboxContractEnvironment<Evt extends AnyDomainEvent> {
	/** The adapter under test. `never` accepts any transaction type. */
	outbox: Outbox<Evt, never> | DispatchTrackingOutbox<Evt, never>;

	/**
	 * Runs `outbox.add(candidates, tx)` inside a transaction that COMMITS, the
	 * way `withCommit` calls it in production. The suite supplies complete
	 * candidates with explicit source, aggregate version, zero-based commit
	 * sequence, and commit size. For a non-transactional store this is simply
	 * `outbox.add(candidates)`.
	 */
	addCommitted(events: ReadonlyArray<EventCommitCandidate<Evt>>): Promise<void>;

	/**
	 * Optional capability: runs `outbox.add(candidates, tx)` inside a
	 * transaction that ROLLS BACK. Enables the rollback-purity test: a
	 * rolled-back add must leave nothing behind. Transactional adapters
	 * should always provide this.
	 */
	addRolledBack?(
		events: ReadonlyArray<EventCommitCandidate<Evt>>,
	): Promise<void>;

	/**
	 * Runs `outbox.endEventSources(sources, tx)` inside a transaction that
	 * COMMITS, the way `withCommit` calls it for a removal. For a
	 * non-transactional store this is simply `outbox.endEventSources(sources)`.
	 */
	endEventSourcesCommitted(
		sources: ReadonlyArray<AggregateIdentity>,
	): Promise<void>;

	/**
	 * Optional capability: runs `outbox.endEventSources(sources, tx)` inside a
	 * transaction that ROLLS BACK. Enables the test that a rolled-back
	 * removal leaves its event source open.
	 */
	endEventSourcesRolledBack?(
		sources: ReadonlyArray<AggregateIdentity>,
	): Promise<void>;

	/**
	 * Optional capability for a claiming adapter: ends every claim that
	 * `getPending` holds, as if each lease ran out. Enables the tests that
	 * re-poll records that an earlier poll returned without resolving them.
	 */
	expireClaims?(): Promise<void>;

	/** Release connections, drop schemas, etc. Called in a finally. */
	teardown?(): Promise<void>;
}

/**
 * What an adapter supplies to run the outbox contract suite.
 *
 * For SQL adapters, run against a real database (testcontainers or
 * equivalent): the commit-order and rollback tests prove YOUR schema
 * and transaction wiring, not the kit's.
 *
 * Note on claiming: the tests for a harness that declares
 * `claimsOnGetPending` run their polls one after the other. They do not
 * prove the rules of the port for polls that run at the same time: a
 * generic suite cannot prove concurrency portably. If you run more than
 * one dispatcher, test concurrent polls in the suite of your adapter.
 *
 * Note on time: two tests of a `DispatchTrackingOutbox` report a
 * redelivery delay of 1 ms and then poll for up to 2 s of real time. The
 * outbox of the harness must measure the delay with a clock that runs.
 */
export interface OutboxContractHarness<Evt extends AnyDomainEvent> {
	createEnvironment(): Promise<OutboxContractEnvironment<Evt>>;

	/**
	 * Deterministic event factory: the same `seed` yields an event with
	 * the SAME `eventId` (the suite uses this for the dedupe test), and
	 * different seeds yield distinct `eventId`s.
	 */
	createEvent(seed: number): Evt;

	/**
	 * For a `DispatchTrackingOutbox` adapter: how many `markFailed`
	 * reports move a record to the dead-letter set (the adapter's
	 * configured attempt ceiling). Omit for plain `Outbox` adapters;
	 * the suite then leaves out the dispatch-tracking tests, because they do
	 * not apply. The suite fails when the value is present for a plain
	 * `Outbox` or absent for a `DispatchTrackingOutbox`. With a
	 * ceiling of 1 the tests that observe a failed record that stays pending
	 * (attempts surfacing, the four tests of a redelivery delay, the counts
	 * after a failure report and a postponement, a requeue of a pending
	 * record) are marked skipped too: they need a record that survives one
	 * failure.
	 */
	failuresToDeadLetter?: number;

	/**
	 * Declare `true` when environments provide {@link
	 * OutboxContractEnvironment.addRolledBack}. Without it, the
	 * rollback-purity test is marked skipped: the honest state of a store
	 * without a rollback, and a loud gap for a transactional adapter.
	 */
	providesRolledBackAdds?: boolean;

	/**
	 * Declare `true` when environments provide {@link
	 * OutboxContractEnvironment.endEventSourcesRolledBack}. Without it, the
	 * test that a rolled-back end leaves the source open is marked skipped.
	 */
	providesRolledBackEnds?: boolean;

	/**
	 * Declare `true` when the adapter's `getPending` CLAIMS the returned
	 * records for competing dispatchers (lease, visibility timeout, row
	 * lock), as the port sanctions. Every test that re-polls records a
	 * previous poll returned without resolving them
	 * (head stability, re-ack non-disturbance, attempts surfacing, the four
	 * tests of a redelivery delay, a failure report, a move to the dead
	 * letters, and a release for a replaced claim, the tests of a postponement, a requeue of
	 * a pending record) ends the claims with
	 * {@link OutboxContractEnvironment.expireClaims} before the re-poll.
	 * Without {@link providesClaimExpiry}, those tests are marked skipped.
	 * Eleven tests apply only with this declaration. Four are for a replaced
	 * claim: the failure report, the postponement, the move to the dead
	 * letters, and the release. Two are for the time after the end of a claim: the failure
	 * report and the move to the dead letters. Three are for a claim that a
	 * requeue ended: the failure report, the postponement, and the move to the
	 * dead letters. The last two are the end of a claim by a postponement and
	 * the later record of a source that a claim holds.
	 *
	 * A claim of the harness must last longer than one test. A claim that
	 * ends between two polls of a test gives a false contract violation.
	 */
	claimsOnGetPending?: boolean;

	/**
	 * Declare `true` when environments provide {@link
	 * OutboxContractEnvironment.expireClaims}. A claiming adapter without it
	 * gets the re-poll tests marked skipped: they apply, but the suite
	 * cannot see the records that the claims hold back. The tests of a failure
	 * report and of a move to the dead letters after the end of a claim are
	 * marked skipped too.
	 */
	providesClaimExpiry?: boolean;

	/**
	 * Declare `true` when `add()` dedupes on `eventId` (the unique-key
	 * constraint the port RECOMMENDS). The dedupe tests of a pending record and
	 * of an ended source, and the test of a reused `eventId`, are gated on this: an adapter without the constraint satisfies the port's normative
	 * requirements and must not fail the suite, but the skip stays
	 * visible as the unproven recommendation it is.
	 */
	dedupesOnEventId?: boolean;
}

/**
 * `isDispatchTrackingOutbox` checks only two methods. A tracking adapter also
 * owes the dispatcher `postpone`, `moveToDeadLetters`, `releaseClaims`, and
 * `claimLeaseMs`,
 * and the operator the requeue, so the suite names each gap.
 */
function assertTrackingOutbox<Evt extends AnyDomainEvent>(
	outbox: Outbox<Evt, never> | DispatchTrackingOutbox<Evt, never>,
): asserts outbox is DispatchTrackingOutbox<Evt, never> {
	assert(
		isDispatchTrackingOutbox(outbox),
		"harness declared a tracking outbox",
	);
	assert(
		typeof (outbox as DispatchTrackingOutbox<Evt, never>).postpone ===
			"function",
		"a DispatchTrackingOutbox must implement postpone",
	);
	assert(
		typeof (outbox as DispatchTrackingOutbox<Evt, never>).moveToDeadLetters ===
			"function",
		"a DispatchTrackingOutbox must implement moveToDeadLetters",
	);
	assert(
		typeof (outbox as DispatchTrackingOutbox<Evt, never>).releaseClaims ===
			"function",
		"a DispatchTrackingOutbox must implement releaseClaims",
	);
	assert(
		"claimLeaseMs" in outbox,
		"a DispatchTrackingOutbox must state claimLeaseMs",
	);
	assert(
		typeof (outbox as DispatchTrackingOutbox<Evt, never>).requeueDeadLetters ===
			"function",
		"a DispatchTrackingOutbox must implement requeueDeadLetters",
	);
}

/**
 * The outbox contract test suite: the proof that an adapter delivers
 * the guarantees `withCommit` and `OutboxDispatcher` document. The kit
 * is store-agnostic, so commit-order reads, qualified source-position
 * identity, eventful-predecessor linkage, idempotent acks, and rollback
 * purity are an **adapter contract, not a kit guarantee**; this suite is how
 * an adapter demonstrates them. Its source-law tests also prove that colliding
 * raw ids stay isolated by aggregate type and aggregate id.
 *
 * Framework-agnostic: bind with
 * `(test.skipped ? it.skip : it)(test.name, test.run)`.
 */
export function createOutboxContractTests<Evt extends AnyDomainEvent>(
	harness: OutboxContractHarness<Evt>,
): OutboxContractTest[] {
	type Env = OutboxContractEnvironment<Evt>;
	const inEnv = bindContractEnvironment(() => harness.createEnvironment());
	const defaultSource: AggregateIdentity = {
		aggregateType: "ContractAggregate",
		aggregateId: "contract-aggregate",
	};
	const commit = (
		events: ReadonlyArray<Evt>,
		aggregateVersion = 1,
		source: AggregateIdentity = defaultSource,
	): ReadonlyArray<EventCommitCandidate<Evt>> =>
		events.map((event, commitSequence) => ({
			event,
			source,
			position: {
				aggregateVersion,
				commitSequence,
				commitSize: events.length,
			},
		}));
	const takeAndAck = async (
		env: Env,
		count: number,
	): Promise<ReadonlyArray<OutboxRecord<Evt>>> => {
		const records: Array<OutboxRecord<Evt>> = [];
		for (let index = 0; index < count; index += 1) {
			const [record] = await env.outbox.getPending(1);
			assert(
				record !== undefined,
				`expected committed outbox record ${index + 1} of ${count}`,
			);
			records.push(record);
			await env.outbox.markDispatched([record.dispatchId]);
		}
		return records;
	};

	/** Adds `conflict`, and proves that the outbox rejects it and keeps `stored`. */
	const assertRejectedWithoutATrace = async (
		env: Env,
		conflict: EventCommitCandidate<Evt>,
		stored: ReadonlyArray<EventCommitCandidate<Evt>>,
		rule: string,
	): Promise<void> => {
		const rejection = await captureRejection(env.addCommitted([conflict]));
		assert(rejection !== undefined, `${rule} must reject`);

		const records = await takeAndAck(env, stored.length);
		const identityOf = ({
			event,
			source,
			position,
		}: Pick<OutboxRecord<Evt>, "event" | "source"> & {
			readonly position: EventCommitCandidate<Evt>["position"];
		}) => [
			event.eventId,
			source.aggregateType,
			source.aggregateId,
			position.aggregateVersion,
			position.commitSequence,
			position.commitSize,
		];
		assert(
			deepEqual(records.map(identityOf), stored.map(identityOf)),
			`${rule} must leave the stored records unchanged`,
		);
		assertEqual(
			(await env.outbox.getPending(10)).length,
			0,
			`${rule} must leave no record of the rejected event`,
		);
	};
	const assertHead = async (
		env: Env,
		next: ReadonlyArray<EventCommitCandidate<Evt>>,
		head: number | null,
		rule: string,
	): Promise<void> => {
		await env.addCommitted(next);
		const [record] = await takeAndAck(env, 1);
		assertEqual(
			record?.position.previousEventfulAggregateVersion,
			head,
			`${rule} must leave the source head unchanged`,
		);
	};

	const trackingEnabled = harness.failuresToDeadLetter !== undefined;
	const claimExpiryGate = {
		capability: "providesClaimExpiry",
		satisfiedBy:
			!harness.claimsOnGetPending || harness.providesClaimExpiry === true,
	};
	// A non-claiming adapter returns un-acked records anyway.
	const expireClaims = async (env: Env): Promise<void> => {
		if (!harness.claimsOnGetPending) return;
		if (!env.expireClaims) {
			throw new ContractViolation(
				"Contract violated: harness declared providesClaimExpiry but the environment lacks expireClaims",
			);
		}
		await env.expireClaims();
	};

	const tests: OutboxContractTest[] = [
		{
			name: "the harness declares failuresToDeadLetter exactly when the outbox tracks dispatches",
			run: inEnv(async (env) => {
				// The suite leaves out the tracking tests when the harness
				// declares no ceiling. A wrong declaration would drop them
				// silently, so it fails here.
				assertEqual(
					isDispatchTrackingOutbox(env.outbox),
					trackingEnabled,
					"failuresToDeadLetter must be declared exactly when the outbox is a DispatchTrackingOutbox",
				);
			}),
		},
		...(["payload", "metadata"] as const).flatMap((field) =>
			plainValuesThatJsonDoesNotKeep().map(
				({ name, data }): OutboxContractTest => {
					const valueName = `${name} in ${field === "payload" ? "a payload" : "metadata"}`;
					return {
						name: `fidelity: ${valueName} is stored exactly or rejected`,
						run: inEnv(async (env) => {
							const event = {
								...harness.createEvent(70),
								[field]: data,
							} as Evt;
							await assertKeptOrRejected({
								subject: "An outbox",
								valueName,
								write: () => env.addCommitted(commit([event])),
								read: async () =>
									(await env.outbox.getPending(1))[0]?.event[field],
								expected: data,
							});
						}),
					};
				},
			),
		),
		{
			name: "finalizes complete commit receipts and links the next eventful commit",
			run: inEnv(async (env) => {
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)], 1),
				);
				// Version 2 may have been a state-only commit; the event-source
				// predecessor is still the previous EVENTFUL version 1.
				await env.addCommitted(commit([harness.createEvent(3)], 3));
				const records = await takeAndAck(env, 3);

				assert(
					deepEqual(
						records.map(({ position }) => position),
						[
							{
								aggregateVersion: 1,
								commitSequence: 0,
								commitSize: 2,
								previousEventfulAggregateVersion: null,
							},
							{
								aggregateVersion: 1,
								commitSequence: 1,
								commitSize: 2,
								previousEventfulAggregateVersion: null,
							},
							{
								aggregateVersion: 3,
								commitSequence: 0,
								commitSize: 1,
								previousEventfulAggregateVersion: 1,
							},
						],
					),
					"the source must preserve zero-based commit completeness and link the next eventful commit to version 1",
				);
			}),
		},
		{
			name: "links the candidates of one add that hold successive versions of one source",
			run: inEnv(async (env) => {
				// The commit of an event-sourced aggregate: each event holds its
				// own stream position.
				await env.addCommitted([
					...commit([harness.createEvent(1)], 1),
					...commit([harness.createEvent(2)], 2),
					...commit([harness.createEvent(3)], 3),
				]);
				const records = await takeAndAck(env, 3);

				assert(
					deepEqual(
						records.map(({ position }) => position),
						[
							{
								aggregateVersion: 1,
								commitSequence: 0,
								commitSize: 1,
								previousEventfulAggregateVersion: null,
							},
							{
								aggregateVersion: 2,
								commitSequence: 0,
								commitSize: 1,
								previousEventfulAggregateVersion: 1,
							},
							{
								aggregateVersion: 3,
								commitSequence: 0,
								commitSize: 1,
								previousEventfulAggregateVersion: 2,
							},
						],
					),
					"each candidate must link to the candidate before it in the same add",
				);
			}),
		},
		{
			name: "rejects different event identities at one qualified source position",
			run: inEnv(async (env) => {
				const original = commit([harness.createEvent(1)], 1);
				const collision = commit([harness.createEvent(2)], 1);
				await env.addCommitted(original);
				const rejection = await captureRejection(env.addCommitted(collision));
				assert(
					rejection !== undefined,
					"a different eventId at one qualified source position must reject",
				);

				const [record] = await takeAndAck(env, 1);
				assertEqual(
					record?.event.eventId,
					original[0]?.event.eventId,
					"the rejected collision must not replace the original record",
				);
				await env.addCommitted(commit([harness.createEvent(3)], 2));
				const [next] = await takeAndAck(env, 1);
				assertEqual(
					next?.position.previousEventfulAggregateVersion,
					1,
					"the rejected collision must not change the source head",
				);
			}),
		},
		{
			name: "rejects an event whose commit size differs from the stored events of its commit",
			run: inEnv(async (env) => {
				const rule = "an event with another commitSize than its stored commit";
				const stored = commit([harness.createEvent(1), harness.createEvent(2)]);
				await env.addCommitted(stored);

				await assertRejectedWithoutATrace(
					env,
					{
						event: harness.createEvent(3),
						source: defaultSource,
						position: { aggregateVersion: 1, commitSequence: 2, commitSize: 3 },
					},
					stored,
					rule,
				);
				await assertHead(env, commit([harness.createEvent(4)], 2), 1, rule);
			}),
		},
		{
			name: "rejects a new event below the source head",
			run: inEnv(async (env) => {
				const rule = "a new event below the source head";
				const stored = commit([harness.createEvent(1)], 3);
				await env.addCommitted(stored);

				for (const conflict of commit([harness.createEvent(2)], 2)) {
					await assertRejectedWithoutATrace(env, conflict, stored, rule);
				}
				await assertHead(env, commit([harness.createEvent(3)], 4), 3, rule);
			}),
		},
		{
			name: "keeps event-source heads isolated by aggregate type and id",
			run: inEnv(async (env) => {
				const sources: ReadonlyArray<AggregateIdentity> = [
					{ aggregateType: "Order", aggregateId: "1" },
					{ aggregateType: "Payment", aggregateId: "1" },
					{ aggregateType: "Order", aggregateId: "2" },
				];
				for (const [index, source] of sources.entries()) {
					await env.addCommitted(
						commit([harness.createEvent(index + 1)], 1, source),
					);
				}
				const records = await takeAndAck(env, sources.length);
				assert(
					records.every(
						(record, index) =>
							record.source.aggregateType === sources[index]?.aggregateType &&
							record.source.aggregateId === sources[index]?.aggregateId &&
							record.position.previousEventfulAggregateVersion === null,
					),
					"colliding raw ids or aggregate types must each retain an independent genesis head",
				);
			}),
		},
		{
			name: "rejects a new event of an ended event source",
			run: inEnv(async (env) => {
				const removed: AggregateIdentity = {
					aggregateType: "Order",
					aggregateId: "1",
				};
				const sibling: AggregateIdentity = {
					aggregateType: "Payment",
					aggregateId: "1",
				};
				const sameType: AggregateIdentity = {
					aggregateType: "Order",
					aggregateId: "2",
				};
				const first = harness.createEvent(1);
				const siblingFirst = harness.createEvent(2);
				const siblingNext = harness.createEvent(4);
				const sameTypeFirst = harness.createEvent(5);
				const sameTypeNext = harness.createEvent(6);
				await env.addCommitted(commit([first], 1, removed));
				await env.addCommitted(commit([siblingFirst], 1, sibling));
				await env.addCommitted(commit([sameTypeFirst], 1, sameType));
				await env.endEventSourcesCommitted([removed]);
				const secondEnd = await captureRejection(
					env.endEventSourcesCommitted([removed]),
				);
				assert(
					secondEnd === undefined,
					`ending an event source twice must not be an error. Got: ${describeError(secondEnd)}`,
				);

				const rejection = await captureRejection(
					env.addCommitted(commit([harness.createEvent(3)], 5, removed)),
				);
				assert(
					rejection !== undefined,
					"a new event of an ended event source must reject, also above its head",
				);
				for (const [event, source] of [
					[siblingNext, sibling],
					[sameTypeNext, sameType],
				] as const) {
					const siblingRejection = await captureRejection(
						env.addCommitted(commit([event], 2, source)),
					);
					assert(
						siblingRejection === undefined,
						"ending one source must not end another with the same id or the same type. " +
							`Got: ${describeError(siblingRejection)}`,
					);
				}
				const records = await takeAndAck(env, 5);
				assert(
					deepEqual(
						records.map(({ event }) => event.eventId),
						[
							first.eventId,
							siblingFirst.eventId,
							sameTypeFirst.eventId,
							siblingNext.eventId,
							sameTypeNext.eventId,
						],
					),
					"the rejected event must leave no record, and ending one source must not end another with the same id or the same type",
				);
			}),
		},
		{
			name: "ending an event source without events leaves it open for its first event",
			run: inEnv(async (env) => {
				await env.endEventSourcesCommitted([defaultSource]);
				await env.addCommitted(commit([harness.createEvent(1)], 1));

				const [record] = await takeAndAck(env, 1);
				assertEqual(
					record?.position.previousEventfulAggregateVersion,
					null,
					"a source without a head has no events to protect, so its first event starts a genesis head",
				);
			}),
		},
		{
			name: "getPending returns records in commit order, across separate committed adds",
			run: inEnv(async (env) => {
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)], 1),
				);
				await env.addCommitted(commit([harness.createEvent(3)], 2));
				// Explicit limit: the port leaves the no-argument page size to
				// the implementation, so the suite never relies on it.
				const pending = await env.outbox.getPending(10);
				// "Up to limit": short pages are port-legal, so the assertion
				// is a non-empty PREFIX of commit order, not the full page.
				const expectedIds = [1, 2, 3].map(
					(seed) => harness.createEvent(seed).eventId,
				);
				assert(
					pending.length >= 1,
					"a non-empty backlog must surface at least one record",
				);
				assert(
					deepEqual(
						pending.map((record) => record.event.eventId),
						expectedIds.slice(0, pending.length),
					),
					"records must come back in the order add() persisted them",
				);
			}),
		},
		{
			name: "getPending returns sequential commits of two sources in commit order, not in the order of versions",
			run: inEnv(async (env) => {
				const committedFirst: AggregateIdentity = {
					aggregateType: "Order",
					aggregateId: "committed-first",
				};
				const committedSecond: AggregateIdentity = {
					aggregateType: "Order",
					aggregateId: "committed-second",
				};
				const first = harness.createEvent(1);
				const second = harness.createEvent(2);
				await env.addCommitted(commit([first], 5, committedFirst));
				await env.addCommitted(commit([second], 1, committedSecond));

				const records = await takeAndAck(env, 2);

				assertEqual(
					records.map(({ event }) => event.eventId).join(),
					[first.eventId, second.eventId].join(),
					"getPending must order by commit, not by aggregate version",
				);
			}),
		},
		{
			name: "getPending respects the limit",
			run: inEnv(async (env) => {
				await env.addCommitted(
					commit([1, 2, 3, 4].map((s) => harness.createEvent(s))),
				);
				const firstPage = await env.outbox.getPending(2);
				// The port promises UP TO `limit` records; a shorter page is
				// legal, an empty one against a non-empty backlog is not (the
				// dispatcher would spin without progress).
				assert(
					firstPage.length >= 1 && firstPage.length <= 2,
					"limit must bound the page: up to `limit` records, at least one while the backlog is non-empty",
				);
			}),
		},
		// Head stability: an un-acked head comes back. The port sanctions
		// claiming reads (lease, visibility timeout, row lock)
		// for competing dispatchers, and those hold an un-acked head back
		// until the claim expires, so the test ends the claims first.
		gatedContractTest(claimExpiryGate, {
			name: "an un-acked head comes back on the next poll (no silent skipping)",
			run: inEnv(async (env) => {
				await env.addCommitted(
					commit([1, 2, 3, 4].map((s) => harness.createEvent(s))),
				);
				const firstPage = await env.outbox.getPending(2);
				await expireClaims(env);
				const again = await env.outbox.getPending(2);
				// Short pages are port-legal ("up to limit"), so compare
				// the overlapping prefix: what head stability forbids is
				// silently SKIPPING an un-acked record, not short pages.
				const overlap = Math.min(firstPage.length, again.length);
				assert(
					overlap >= 1,
					"a non-empty backlog must surface at least one record on every poll",
				);
				assert(
					deepEqual(
						again.slice(0, overlap).map((r) => r.dispatchId),
						firstPage.slice(0, overlap).map((r) => r.dispatchId),
					),
					"an un-acked head must come back on the next poll (no silent skipping)",
				);
			}),
		}),
		...applicableContractTests(harness.claimsOnGetPending === true, {
			name: "getPending holds back a later record of a source while a claim holds an earlier record",
			run: inEnv(async (env) => {
				// A hold that reads only the direct predecessor returns the record of
				// the later commit. A hold that compares the aggregate version returns
				// the second record of the first commit.
				const earliest = harness.createEvent(1);
				const sameCommit = harness.createEvent(2);
				const laterCommit = harness.createEvent(3);
				await env.addCommitted(commit([earliest, sameCommit], 1));
				await env.addCommitted(commit([laterCommit], 2));
				const laterEventIds = [sameCommit.eventId, laterCommit.eventId];
				const [claimed] = await env.outbox.getPending(1);
				assert(claimed !== undefined, "expected a pending record");
				assertEqual(
					claimed.event.eventId,
					earliest.eventId,
					"the first poll must claim the earliest record of the source",
				);

				const whileClaimed = await env.outbox.getPending(10);

				assert(
					!whileClaimed.some((record) =>
						laterEventIds.includes(record.event.eventId),
					),
					"a poll must not return a later record of a source while a claim holds an earlier record",
				);
				await env.outbox.markDispatched([claimed.dispatchId]);
				const afterAcknowledgement = await env.outbox.getPending(10);
				assert(
					deepEqual(
						afterAcknowledgement.map((record) => record.event.eventId),
						laterEventIds,
					),
					"the later records must come back in their order after the acknowledgement of the earlier record",
				);
			}),
		}),
		{
			name: "markDispatched removes records; re-acks and unknown acks are accepted",
			run: inEnv(async (env) => {
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)]),
				);
				const [first] = await env.outbox.getPending(1);
				assert(first !== undefined, "expected a pending record");
				await env.outbox.markDispatched([first.dispatchId]);
				// Idempotency: re-acking and acking unknown ids must be no-ops.
				await env.outbox.markDispatched([first.dispatchId]);
				await env.outbox.markDispatched(["no-such-dispatch-id"]);
				// Membership, not count: claiming adapters may hold back the
				// still-pending second record, but a dispatched record must
				// never come back for anyone.
				const remaining = await env.outbox.getPending(10);
				assert(
					!remaining.some((r) => r.dispatchId === first.dispatchId),
					"a dispatched record must never come back",
				);
			}),
		},
		// Observing that OTHER records survive a re-ack needs a re-poll of
		// records an earlier poll already returned un-acked. A claiming
		// adapter holds those back until the claim expires, so the test ends
		// the claims first.
		gatedContractTest(claimExpiryGate, {
			name: "idempotent re-acks do not disturb other pending records",
			run: inEnv(async (env) => {
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)]),
				);
				const [first] = await env.outbox.getPending(1);
				assert(first !== undefined, "expected a pending record");
				await env.outbox.markDispatched([first.dispatchId]);
				await env.outbox.markDispatched([first.dispatchId]);
				await env.outbox.markDispatched(["no-such-dispatch-id"]);
				await expireClaims(env);
				assertEqual(
					(await env.outbox.getPending(10)).length,
					1,
					"idempotent re-acks must not disturb other records",
				);
			}),
		}),
		// Dedupe on eventId is the port's RECOMMENDATION, not a normative
		// requirement; only adapters that declare the unique-key constraint
		// are held to it.
		gatedContractTest(
			{
				capability: "dedupesOnEventId",
				satisfiedBy: harness.dedupesOnEventId === true,
			},
			{
				name: "re-adding an event with the same eventId is deduped, not duplicated",
				run: inEnv(async (env) => {
					const original = commit([harness.createEvent(1)]);
					await env.addCommitted(original);
					try {
						await env.addCommitted(original);
					} catch (error) {
						// A bare UNIQUE(eventId) constraint makes the duplicate
						// INSERT throw; the contract wants an idempotent add.
						throw new ContractViolation(
							"Contract violated: add() must swallow a duplicate eventId, not throw. " +
								"Dedupe means an idempotent add (INSERT ... ON CONFLICT DO NOTHING or " +
								`equivalent), not a raised unique violation. Got: ${describeError(error)}`,
						);
					}
					const pending = await env.outbox.getPending(10);
					assertEqual(
						pending.length,
						1,
						"the same eventId must yield one record (unique-key dedupe)",
					);
				}),
			},
		),
		gatedContractTest(
			{
				capability: "dedupesOnEventId",
				satisfiedBy: harness.dedupesOnEventId === true,
			},
			{
				// A later version of the same source is not a case here: an outbox
				// that cannot see a rollback moves its pending record to that version.
				name: "rejects an event id that is reused for another source, sequence, or commit size",
				run: async () => {
					const otherSource: AggregateIdentity = {
						aggregateType: "OtherContractAggregate",
						aggregateId: defaultSource.aggregateId,
					};
					const reuses = [
						{
							place: "another source",
							source: otherSource,
							commitSequence: 0,
							commitSize: 2,
						},
						{
							place: "another commitSequence",
							source: defaultSource,
							commitSequence: 1,
							commitSize: 2,
						},
						{
							place: "another commitSize",
							source: defaultSource,
							commitSequence: 0,
							commitSize: 3,
						},
					];
					for (const { place, source, commitSequence, commitSize } of reuses) {
						await inEnv(async (env) => {
							const rule = `an eventId that is reused for ${place}`;
							const event = harness.createEvent(1);
							const stored = commit([event, harness.createEvent(2)]);
							await env.addCommitted(stored);

							await assertRejectedWithoutATrace(
								env,
								{
									event,
									source,
									position: { aggregateVersion: 1, commitSequence, commitSize },
								},
								stored,
								rule,
							);
							await assertHead(
								env,
								commit([harness.createEvent(3)], 2, source),
								source === defaultSource ? 1 : null,
								rule,
							);
						})();
					}
				},
			},
		),
		gatedContractTest(
			{
				capability: "dedupesOnEventId",
				satisfiedBy: harness.dedupesOnEventId === true,
			},
			{
				name: "an exact retry of a stored event of an ended source is deduped, not rejected",
				run: inEnv(async (env) => {
					const original = commit([harness.createEvent(1)]);
					await env.addCommitted(original);
					await env.endEventSourcesCommitted([defaultSource]);

					const rejection = await captureRejection(env.addCommitted(original));
					assert(
						rejection === undefined,
						`an exact retry of a stored event must stay idempotent after its source ended. Got: ${describeError(rejection)}`,
					);
					assertEqual(
						(await env.outbox.getPending(10)).length,
						1,
						"the retry must not add a second record",
					);
				}),
			},
		),
	];

	// Rollback purity: capability-gated (a store without a rollback cannot
	// keep it).
	tests.push(
		gatedContractTest(
			{
				capability: "providesRolledBackAdds",
				satisfiedBy: harness.providesRolledBackAdds === true,
			},
			{
				name: "a rolled-back add leaves nothing behind (transactional participation)",
				run: inEnv(async (env) => {
					if (!env.addRolledBack) {
						throw new ContractViolation(
							"Contract violated: harness declared providesRolledBackAdds but the environment lacks addRolledBack",
						);
					}
					await env.addRolledBack(commit([harness.createEvent(1)], 1));
					assertEqual(
						(await env.outbox.getPending(10)).length,
						0,
						"events added in a rolled-back transaction must not appear",
					);
					await env.addCommitted(commit([harness.createEvent(2)], 2));
					const [afterRollback] = await takeAndAck(env, 1);
					assertEqual(
						afterRollback?.event.eventId,
						harness.createEvent(2).eventId,
						"the only pending record after a rolled-back add must be the committed event",
					);
					assertEqual(
						afterRollback?.position.previousEventfulAggregateVersion,
						null,
						"a rolled-back add must not advance the event-source head",
					);
					assertEqual(
						(await env.outbox.getPending(10)).length,
						0,
						"a rolled-back add must leave no record behind",
					);
				}),
			},
		),
	);

	tests.push(
		gatedContractTest(
			{
				capability: "providesRolledBackEnds",
				satisfiedBy: harness.providesRolledBackEnds === true,
			},
			{
				name: "a rolled-back end leaves the event source open (transactional participation)",
				run: inEnv(async (env) => {
					if (!env.endEventSourcesRolledBack) {
						throw new ContractViolation(
							"Contract violated: harness declared providesRolledBackEnds but the environment lacks endEventSourcesRolledBack",
						);
					}
					await env.addCommitted(commit([harness.createEvent(1)], 1));
					await env.endEventSourcesRolledBack([defaultSource]);
					const rejection = await captureRejection(
						env.addCommitted(commit([harness.createEvent(2)], 2)),
					);
					assert(
						rejection === undefined,
						`an end in a rolled-back transaction must not end the event source, but the next event of the source was rejected: ${describeError(rejection)}`,
					);

					const [, next] = await takeAndAck(env, 2);
					assertEqual(
						next?.position.previousEventfulAggregateVersion,
						1,
						"an end in a rolled-back transaction must not end the event source",
					);
				}),
			},
		),
	);

	// Dispatch tracking exists only on a DispatchTrackingOutbox, and the
	// declaration check ties it to the declared ceiling. `attemptCeiling` is
	// only read inside the tracking tests, which exist only with a ceiling.
	const attemptCeiling = harness.failuresToDeadLetter ?? 0;
	// With a ceiling of 1, the first failure report dead-letters the record.
	const survivesOneFailureGate = {
		capability: "failuresToDeadLetter >= 2",
		satisfiedBy: attemptCeiling >= 2,
	};
	const failedWithoutDelay = (message: string): FailedOutboxDelivery => ({
		error: new Error(message),
		redeliveryDelayMs: 0,
	});
	const whenTracking = (test: ContractTest): ContractTest[] =>
		applicableContractTests(trackingEnabled, test);
	tests.push(
		...whenTracking(
			// Observing attempts needs the record back on a re-poll after an
			// un-acked poll (the test ends the claims of a claiming adapter)
			// AND a record that survives one failure (with a
			// ceiling of 1, the single markFailed dead-letters it before
			// the re-poll, exactly as the port requires).
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "markFailed increments attempts surfaced on pending records",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						await env.addCommitted(commit([harness.createEvent(1)]));
						const [record] = await outbox.getPending(1);
						assert(record !== undefined, "expected a pending record");
						await outbox.markFailed(record, failedWithoutDelay("boom"));
						await expireClaims(env);
						const [after] = await outbox.getPending(1);
						assertEqual(
							after?.attempts,
							1,
							"attempts must be surfaced on the record after markFailed",
						);
					}),
				}),
			),
		),
		...whenTracking({
			name: "reaching the attempt ceiling dead-letters the record and unblocks getPending",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)]),
				);
				const [poison] = await outbox.getPending(1);
				assert(poison !== undefined, "expected a pending record");
				let transition: DeadLetterRecord<Evt> | undefined;
				for (let i = 0; i < attemptCeiling; i++) {
					const current = await outbox.markFailed(
						poison,
						failedWithoutDelay("poison"),
					);
					if (i < attemptCeiling - 1) {
						assertEqual(
							current,
							undefined,
							"markFailed must not report a dead-letter transition below the ceiling",
						);
					}
					transition = current;
				}
				assertEqual(
					transition?.dispatchId,
					poison.dispatchId,
					"the ceiling-crossing markFailed call must return the exact dead-letter transition",
				);
				assertEqual(
					transition?.attempts,
					attemptCeiling,
					"the returned transition must carry the final attempt count",
				);
				assertEqual(
					await outbox.markFailed(poison, failedWithoutDelay("late")),
					undefined,
					"a late failure report must not repeat the dead-letter transition",
				);
				const pending = await outbox.getPending(10);
				assertEqual(
					pending.length,
					1,
					"the dead-lettered record must stop coming back; successors must flow",
				);
				assert(
					pending[0]?.dispatchId !== poison.dispatchId,
					"the surviving record must be the successor, not the poison one",
				);
				const dead = await outbox.deadLetters();
				assertEqual(dead.length, 1, "the record must appear in deadLetters()");
				assertEqual(
					dead[0]?.attempts,
					attemptCeiling,
					"the dead-letter record must carry its attempt count",
				);
			}),
		}),
		...whenTracking({
			name: "markFailed on unknown or dispatched ids never resurrects a record",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				await outbox.markDispatched([record.dispatchId]);
				await outbox.markFailed(record, failedWithoutDelay("late report"));
				// The port lets an adapter that claims reject a report without a
				// token, so the unknown id comes with the token of a claim.
				await outbox.markFailed(
					{ ...record, dispatchId: "no-such-id" },
					failedWithoutDelay("unknown"),
				);
				assertEqual(
					(await outbox.getPending(10)).length,
					0,
					"late or unknown failure reports must not resurrect records",
				);
				assertEqual(
					(await outbox.deadLetters()).length,
					0,
					"late or unknown failure reports must not dead-letter anything",
				);
			}),
		}),
		...whenTracking(
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "getPending holds back a failed record while its redelivery delay runs",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						await env.addCommitted(commit([harness.createEvent(1)]));
						const [record] = await outbox.getPending(1);
						assert(record !== undefined, "expected a pending record");

						await outbox.markFailed(record, {
							error: new Error("boom"),
							redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
						});
						await expireClaims(env);

						assertEqual(
							(await outbox.getPending(10)).length,
							0,
							"a poll must not return a failed record before its redelivery delay ends",
						);
					}),
				}),
			),
		),
		...whenTracking(
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "getPending returns a failed record after its redelivery delay ends",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						await env.addCommitted(commit([harness.createEvent(1)]));
						const [record] = await outbox.getPending(1);
						assert(record !== undefined, "expected a pending record");

						await outbox.markFailed(record, {
							error: new Error("boom"),
							redeliveryDelayMs: 1,
						});

						let returned: OutboxRecord<Evt> | undefined;
						for (let poll = 0; poll < 200 && returned === undefined; poll++) {
							await new Promise((resolve) => setTimeout(resolve, 10));
							await expireClaims(env);
							[returned] = await outbox.getPending(1);
						}
						assertEqual(
							returned?.dispatchId,
							record.dispatchId,
							"a poll must return a failed record after its redelivery delay ends",
						);
					}),
				}),
			),
		),
		...whenTracking(
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "getPending holds back a later record of a source while an earlier record waits for its redelivery delay",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						// The layout of the held-source test of a claim: a hold that reads
						// only the direct predecessor, or only the aggregate version,
						// returns one of the later records.
						const earliest = harness.createEvent(1);
						const sameCommit = harness.createEvent(2);
						const laterCommit = harness.createEvent(3);
						await env.addCommitted(commit([earliest, sameCommit], 1));
						await env.addCommitted(commit([laterCommit], 2));
						const laterEventIds = [sameCommit.eventId, laterCommit.eventId];
						const [failed] = await outbox.getPending(1);
						assertEqual(
							failed?.event.eventId,
							earliest.eventId,
							"the first poll must return the earliest record of the source",
						);
						assert(failed !== undefined, "expected a pending record");

						await outbox.markFailed(failed, {
							error: new Error("boom"),
							redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
						});
						await expireClaims(env);

						const whileDelayed = await outbox.getPending(10);
						assert(
							!whileDelayed.some((record) =>
								laterEventIds.includes(record.event.eventId),
							),
							"a poll must not return a later record of a source while an earlier record waits for its redelivery delay",
						);
					}),
				}),
			),
		),
		...whenTracking(
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "a redelivery delay does not hold back the record of another source",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						const otherSource: AggregateIdentity = {
							aggregateType: "ContractAggregate",
							aggregateId: "other-contract-aggregate",
						};
						const ofOtherSource = harness.createEvent(3);
						await env.addCommitted(commit([harness.createEvent(1)], 1));
						await env.addCommitted(commit([harness.createEvent(2)], 2));
						const [failed] = await outbox.getPending(1);
						assert(failed !== undefined, "expected a pending record");

						await outbox.markFailed(failed, {
							error: new Error("boom"),
							redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
						});
						await env.addCommitted(commit([ofOtherSource], 1, otherSource));
						await expireClaims(env);

						// A limit of 1: a poll that counts the two records of the first
						// source against its limit returns nothing.
						const [whileDelayed] = await outbox.getPending(1);
						assertEqual(
							whileDelayed?.event.eventId,
							ofOtherSource.eventId,
							"a redelivery delay must not hold back the record of another source",
						);
					}),
				}),
			),
		),
		...whenTracking({
			name: "markFailed rejects a failure report without a valid redelivery delay and counts no attempt",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");

				for (const redeliveryDelayMs of [
					undefined,
					Number.NaN,
					-1,
					Number.POSITIVE_INFINITY,
				]) {
					const rejection = await captureRejection(
						outbox.markFailed(record, {
							error: new Error("boom"),
							redeliveryDelayMs: redeliveryDelayMs as number,
						}),
					);
					assert(
						rejection !== undefined,
						`markFailed must reject the redelivery delay ${String(redeliveryDelayMs)}`,
					);
				}

				let transition: DeadLetterRecord<Evt> | undefined;
				for (let i = 0; i < attemptCeiling; i++) {
					assertEqual(
						transition,
						undefined,
						"a rejected failure report must count no attempt",
					);
					transition = await outbox.markFailed(
						record,
						failedWithoutDelay("poison"),
					);
				}
				assertEqual(
					transition?.attempts,
					attemptCeiling,
					"a rejected failure report must count no attempt",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			gatedContractTest(claimExpiryGate, {
				name: "markFailed ignores a failure report for a claim that a later claim replaced",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [replaced] = await outbox.getPending(1);
					assert(replaced !== undefined, "expected a pending record");
					await expireClaims(env);
					const [newest] = await outbox.getPending(1);
					assert(
						newest !== undefined,
						"expected the record again after the end of its claim",
					);

					for (let i = 0; i < attemptCeiling; i++) {
						assertEqual(
							await outbox.markFailed(replaced, failedWithoutDelay("late")),
							undefined,
							"a failure report for a replaced claim must not dead-letter the record",
						);
					}

					let transition: DeadLetterRecord<Evt> | undefined;
					for (let i = 0; i < attemptCeiling; i++) {
						transition = await outbox.markFailed(
							newest,
							failedWithoutDelay("poison"),
						);
					}
					assertEqual(
						transition?.attempts,
						attemptCeiling,
						"a failure report for a replaced claim must count no attempt, and each report for the newest claim must count one",
					);
				}),
			}),
		),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			gatedContractTest(claimExpiryGate, {
				name: "markFailed counts a failure report for the newest claim after the end of that claim",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");
					await expireClaims(env);

					let transition: DeadLetterRecord<Evt> | undefined;
					for (let i = 0; i < attemptCeiling; i++) {
						transition = await outbox.markFailed(
							record,
							failedWithoutDelay("poison"),
						);
					}

					assertEqual(
						transition?.attempts,
						attemptCeiling,
						"each failure report for the newest claim must count one attempt after the end of that claim",
					);
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(claimExpiryGate, {
				name: "getPending holds back a postponed record while its redelivery delay runs",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");

					await outbox.postpone(record, {
						redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
					});
					await expireClaims(env);

					assertEqual(
						(await outbox.getPending(10)).length,
						0,
						"a poll must not return a postponed record before its redelivery delay ends",
					);
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(claimExpiryGate, {
				name: "getPending returns a postponed record after its redelivery delay ends",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");

					await outbox.postpone(record, { redeliveryDelayMs: 1 });

					let returned: OutboxRecord<Evt> | undefined;
					for (let poll = 0; poll < 200 && returned === undefined; poll++) {
						await new Promise((resolve) => setTimeout(resolve, 10));
						await expireClaims(env);
						[returned] = await outbox.getPending(1);
					}
					assertEqual(
						returned?.dispatchId,
						record.dispatchId,
						"a poll must return a postponed record after its redelivery delay ends",
					);
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(claimExpiryGate, {
				name: "getPending holds back a later record of a source while an earlier record waits for the end of its postponement",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					const earliest = harness.createEvent(1);
					const sameCommit = harness.createEvent(2);
					const laterCommit = harness.createEvent(3);
					await env.addCommitted(commit([earliest, sameCommit], 1));
					await env.addCommitted(commit([laterCommit], 2));
					const laterEventIds = [sameCommit.eventId, laterCommit.eventId];
					const [postponed] = await outbox.getPending(1);
					assertEqual(
						postponed?.event.eventId,
						earliest.eventId,
						"the first poll must return the earliest record of the source",
					);
					assert(postponed !== undefined, "expected a pending record");

					await outbox.postpone(postponed, {
						redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
					});
					await expireClaims(env);

					const whilePostponed = await outbox.getPending(10);
					assert(
						!whilePostponed.some((record) =>
							laterEventIds.includes(record.event.eventId),
						),
						"a poll must not return a later record of a source while an earlier record waits for the end of its postponement",
					);
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(claimExpiryGate, {
				name: "a postponement does not hold back the record of another source",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					const otherSource: AggregateIdentity = {
						aggregateType: "ContractAggregate",
						aggregateId: "other-contract-aggregate",
					};
					const ofOtherSource = harness.createEvent(3);
					await env.addCommitted(commit([harness.createEvent(1)], 1));
					await env.addCommitted(commit([harness.createEvent(2)], 2));
					const [postponed] = await outbox.getPending(1);
					assert(postponed !== undefined, "expected a pending record");

					await outbox.postpone(postponed, {
						redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
					});
					await env.addCommitted(commit([ofOtherSource], 1, otherSource));
					await expireClaims(env);

					// A limit of 1: a poll that counts the two records of the first
					// source against its limit returns nothing.
					const [whilePostponed] = await outbox.getPending(1);
					assertEqual(
						whilePostponed?.event.eventId,
						ofOtherSource.eventId,
						"a postponement must not hold back the record of another source",
					);
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(claimExpiryGate, {
				name: "postpone counts one postponement and no attempt",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");
					assertEqual(
						record.postponements,
						0,
						"a record without a postponement must have the postponement count 0",
					);

					await outbox.postpone(record, { redeliveryDelayMs: 0 });
					await expireClaims(env);

					const [postponed] = await outbox.getPending(1);
					assertEqual(
						postponed?.postponements,
						1,
						"postpone must count one postponement",
					);
					assertEqual(postponed?.attempts, 0, "postpone must count no attempt");
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "markFailed keeps the postponement count, and postpone keeps the attempt count",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						await env.addCommitted(commit([harness.createEvent(1)]));
						const [record] = await outbox.getPending(1);
						assert(record !== undefined, "expected a pending record");
						await outbox.postpone(record, { redeliveryDelayMs: 0 });
						await expireClaims(env);
						const [postponed] = await outbox.getPending(1);
						assert(postponed !== undefined, "expected the postponed record");

						await outbox.markFailed(postponed, failedWithoutDelay("boom"));
						await expireClaims(env);
						const [failed] = await outbox.getPending(1);
						assert(failed !== undefined, "expected the failed record");
						await outbox.postpone(failed, { redeliveryDelayMs: 0 });
						await expireClaims(env);
						const [postponedAgain] = await outbox.getPending(1);

						assertEqual(
							failed.postponements,
							1,
							"a failure report must keep the postponement count",
						);
						assertEqual(
							postponedAgain?.attempts,
							1,
							"a postponement must keep the attempt count",
						);
					}),
				}),
			),
		),
		...whenTracking(
			gatedContractTest(claimExpiryGate, {
				name: "postpone rejects a postponement without a valid redelivery delay and counts nothing",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");

					for (const redeliveryDelayMs of [
						undefined,
						Number.NaN,
						-1,
						Number.POSITIVE_INFINITY,
					]) {
						const rejection = await captureRejection(
							outbox.postpone(record, {
								redeliveryDelayMs: redeliveryDelayMs as number,
							}),
						);
						assert(
							rejection !== undefined,
							`postpone must reject the redelivery delay ${String(redeliveryDelayMs)}`,
						);
					}
					await expireClaims(env);

					const [after] = await outbox.getPending(1);
					assertEqual(
						after?.dispatchId,
						record.dispatchId,
						"a rejected postponement must hold back nothing",
					);
					assertEqual(
						after?.postponements,
						0,
						"a rejected postponement must count nothing",
					);
				}),
			}),
		),
		...whenTracking({
			name: "postpone on unknown, dispatched, or dead-lettered ids changes nothing",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)], 1));
				const [dispatched] = await outbox.getPending(1);
				assert(dispatched !== undefined, "expected a pending record");
				await outbox.markDispatched([dispatched.dispatchId]);
				await env.addCommitted(commit([harness.createEvent(2)], 2));
				const [deadLettered] = await outbox.getPending(1);
				assert(deadLettered !== undefined, "expected a pending record");
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(deadLettered, failedWithoutDelay("poison"));
				}

				// A delay of 0: a record that returns to pending shows in the poll.
				await outbox.postpone(dispatched, { redeliveryDelayMs: 0 });
				await outbox.postpone(deadLettered, { redeliveryDelayMs: 0 });
				// The port lets an adapter that claims reject a postponement
				// without a token, so the unknown id comes with the token of a
				// claim.
				await outbox.postpone(
					{ ...dispatched, dispatchId: "no-such-id" },
					{ redeliveryDelayMs: 0 },
				);

				assertEqual(
					(await outbox.getPending(10)).length,
					0,
					"a postponement must not return a dispatched or dead-lettered record to pending",
				);
				const dead = await outbox.deadLetters();
				assertEqual(
					dead.map((record) => record.dispatchId).join(),
					deadLettered.dispatchId,
					"a postponement must leave a dead letter dead and add no dead letter",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			{
				name: "postpone ends the claim of the record",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");

					await outbox.postpone(record, { redeliveryDelayMs: 0 });

					const [returned] = await outbox.getPending(1);
					assertEqual(
						returned?.dispatchId,
						record.dispatchId,
						"a postponed record must return after its redelivery delay, not after the end of its claim",
					);
				}),
			},
		),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			gatedContractTest(claimExpiryGate, {
				name: "postpone ignores a postponement for a claim that a later claim replaced",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [replaced] = await outbox.getPending(1);
					assert(replaced !== undefined, "expected a pending record");
					await expireClaims(env);
					const [newest] = await outbox.getPending(1);
					assert(
						newest !== undefined,
						"expected the record again after the end of its claim",
					);

					await outbox.postpone(replaced, {
						redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
					});

					assertEqual(
						(await outbox.getPending(1)).length,
						0,
						"a postponement for a replaced claim must not end the newest claim",
					);
					await expireClaims(env);
					const [after] = await outbox.getPending(1);
					assertEqual(
						after?.dispatchId,
						newest.dispatchId,
						"a postponement for a replaced claim must hold back nothing",
					);
					assertEqual(
						after?.postponements,
						0,
						"a postponement for a replaced claim must count nothing",
					);
				}),
			}),
		),
		...whenTracking({
			name: "moveToDeadLetters dead-letters a pending record below the attempt ceiling and unblocks getPending",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)]),
				);
				const [poison] = await outbox.getPending(1);
				assert(poison !== undefined, "expected a pending record");

				const transition = await outbox.moveToDeadLetters(poison, {
					error: new Error("poison"),
				});

				assertEqual(
					transition?.dispatchId,
					poison.dispatchId,
					"moveToDeadLetters must return the dead-letter record of a pending record, whatever its attempt count",
				);
				assertEqual(
					transition?.attempts,
					1,
					"moveToDeadLetters must count the failed delivery as one attempt",
				);
				const pending = await outbox.getPending(10);
				assertEqual(
					pending.length,
					1,
					"the dead-lettered record must stop coming back; successors must flow",
				);
				assert(
					pending[0]?.dispatchId !== poison.dispatchId,
					"the surviving record must be the successor, not the poison one",
				);
				const dead = await outbox.deadLetters();
				assertEqual(
					dead.map((record) => record.dispatchId).join(),
					poison.dispatchId,
					"the record must appear in deadLetters()",
				);
				assertEqual(
					dead[0]?.attempts,
					1,
					"the dead-letter record must carry its attempt count",
				);
			}),
		}),
		...whenTracking(
			gatedContractTest(survivesOneFailureGate, {
				name: "moveToDeadLetters counts the failed delivery as one attempt on top of the earlier attempts",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");
					// The end of a claim does not replace it, so the call can use
					// the record of the first poll.
					await outbox.markFailed(record, failedWithoutDelay("boom"));

					const transition = await outbox.moveToDeadLetters(record, {
						error: new Error("poison"),
					});

					assertEqual(
						transition?.attempts,
						2,
						"moveToDeadLetters must add one attempt to the attempts of the earlier failure reports",
					);
				}),
			}),
		),
		...whenTracking(
			gatedContractTest(survivesOneFailureGate, {
				name: "a dead letter keeps the name and the message of the error, and later calls without an error keep that text",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");
					const { error, lastError } = namedDeliveryError();
					await outbox.markFailed(record, { error, redeliveryDelayMs: 0 });

					await outbox.moveToDeadLetters(record, {});

					assertEqual(
						(await outbox.deadLetters())[0]?.lastError,
						lastError,
						"lastError must be the text that lastErrorText returns for the last reported error",
					);
				}),
			}),
		),
		...whenTracking({
			name: "a requeue clears the last error, and a dead letter without a reported error has none",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				await outbox.moveToDeadLetters(record, { error: new Error("poison") });
				await outbox.requeueDeadLetters([record.dispatchId]);
				const [requeued] = await outbox.getPending(1);
				assert(requeued !== undefined, "expected the requeued record");

				await outbox.moveToDeadLetters(requeued, {});

				const [dead] = await outbox.deadLetters();
				assert(dead !== undefined, "expected the dead letter");
				assertEqual(
					dead.lastError,
					undefined,
					"the error of an earlier attempt budget must not explain a later dead letter",
				);
			}),
		}),
		...whenTracking({
			name: "moveToDeadLetters accepts an error that has no text form",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");

				const dead = await outbox.moveToDeadLetters(record, {
					error: errorWithoutText(),
				});

				assert(
					dead?.lastError !== undefined && dead.lastError !== "",
					"a sink can throw any value; the dead letter must state that an error was reported",
				);
			}),
		}),
		...whenTracking({
			name: "moveToDeadLetters on unknown, dispatched, or dead-lettered ids changes nothing",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)], 1));
				const [dispatched] = await outbox.getPending(1);
				assert(dispatched !== undefined, "expected a pending record");
				await outbox.markDispatched([dispatched.dispatchId]);
				await env.addCommitted(commit([harness.createEvent(2)], 2));
				const [deadLettered] = await outbox.getPending(1);
				assert(deadLettered !== undefined, "expected a pending record");
				await outbox.moveToDeadLetters(deadLettered, {
					error: new Error("poison"),
				});

				const late = { error: new Error("late") };
				assertEqual(
					await outbox.moveToDeadLetters(dispatched, late),
					undefined,
					"moveToDeadLetters must not dead-letter a dispatched record",
				);
				assertEqual(
					await outbox.moveToDeadLetters(deadLettered, late),
					undefined,
					"moveToDeadLetters must not repeat the dead-letter transition",
				);
				// The port lets an adapter that claims reject a call without a
				// token, so the unknown id comes with the token of a claim.
				assertEqual(
					await outbox.moveToDeadLetters(
						{ ...dispatched, dispatchId: "no-such-id" },
						late,
					),
					undefined,
					"moveToDeadLetters must not dead-letter an unknown id",
				);

				assertEqual(
					(await outbox.getPending(10)).length,
					0,
					"moveToDeadLetters must not return a dispatched or dead-lettered record to pending",
				);
				const dead = await outbox.deadLetters();
				assertEqual(
					dead.map((record) => record.dispatchId).join(),
					deadLettered.dispatchId,
					"moveToDeadLetters must add no dead letter for a dispatched or unknown id",
				);
				assertEqual(
					dead[0]?.attempts,
					1,
					"moveToDeadLetters must count no attempt for a dead-lettered record",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			gatedContractTest(claimExpiryGate, {
				name: "moveToDeadLetters ignores a call for a claim that a later claim replaced",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [replaced] = await outbox.getPending(1);
					assert(replaced !== undefined, "expected a pending record");
					await expireClaims(env);
					const [newest] = await outbox.getPending(1);
					assert(
						newest !== undefined,
						"expected the record again after the end of its claim",
					);

					assertEqual(
						await outbox.moveToDeadLetters(replaced, {
							error: new Error("late"),
						}),
						undefined,
						"a call for a replaced claim must not dead-letter the record",
					);

					assertEqual(
						(await outbox.deadLetters()).length,
						0,
						"a call for a replaced claim must add no dead letter",
					);
					const transition = await outbox.moveToDeadLetters(newest, {
						error: new Error("poison"),
					});
					assertEqual(
						transition?.attempts,
						1,
						"a call for a replaced claim must count no attempt, and the call for the newest claim must count one",
					);
				}),
			}),
		),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			gatedContractTest(claimExpiryGate, {
				name: "moveToDeadLetters dead-letters for the newest claim after the end of that claim",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");
					await expireClaims(env);

					const transition = await outbox.moveToDeadLetters(record, {
						error: new Error("poison"),
					});

					assertEqual(
						transition?.dispatchId,
						record.dispatchId,
						"a call for the newest claim must dead-letter the record after the end of that claim",
					);
				}),
			}),
		),
		...whenTracking({
			name: "claimLeaseMs tells how long a claim lasts",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				const { claimLeaseMs } = outbox;
				if (harness.claimsOnGetPending !== true) {
					assert(
						claimLeaseMs === undefined,
						"an outbox that does not claim must state undefined as claimLeaseMs",
					);
					return;
				}
				assert(
					claimLeaseMs !== undefined && claimLeaseMs > 0,
					"an outbox that claims must state its lease as claimLeaseMs, or Infinity if no clock ends a claim",
				);
			}),
		}),
		...whenTracking({
			name: "releaseClaims returns the records to the next poll and counts nothing",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)], 1));
				await env.addCommitted(commit([harness.createEvent(2)], 2));
				const records = await outbox.getPending(10);
				assertEqual(records.length, 2, "expected two pending records");

				await outbox.releaseClaims(records);

				const returned = await outbox.getPending(10);
				assertEqual(
					returned.map((record) => record.dispatchId).join(),
					records.map((record) => record.dispatchId).join(),
					"the next poll must return each released record, before the end of its claim",
				);
				assert(
					returned.every(
						(record) => record.attempts === 0 && record.postponements === 0,
					),
					"releaseClaims must count no attempt and no postponement",
				);
			}),
		}),
		...whenTracking({
			name: "releaseClaims on unknown, dispatched, or dead-lettered ids changes nothing",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)], 1));
				const [dispatched] = await outbox.getPending(1);
				assert(dispatched !== undefined, "expected a pending record");
				await outbox.markDispatched([dispatched.dispatchId]);
				await env.addCommitted(commit([harness.createEvent(2)], 2));
				const [deadLettered] = await outbox.getPending(1);
				assert(deadLettered !== undefined, "expected a pending record");
				await outbox.moveToDeadLetters(deadLettered, {
					error: new Error("poison"),
				});

				await outbox.releaseClaims([
					dispatched,
					deadLettered,
					{ ...dispatched, dispatchId: "no-such-id" },
				]);

				assertEqual(
					(await outbox.getPending(10)).length,
					0,
					"releaseClaims must not return a dispatched or dead-lettered record to pending",
				);
				assertEqual(
					(await outbox.deadLetters())
						.map((record) => record.dispatchId)
						.join(),
					deadLettered.dispatchId,
					"releaseClaims must leave a dead letter dead and add no dead letter",
				);
			}),
		}),
		...whenTracking({
			name: "releaseClaims keeps the redelivery delay of a record",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				await outbox.postpone(record, {
					redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
				});

				await outbox.releaseClaims([record]);

				assertEqual(
					(await outbox.getPending(1)).length,
					0,
					"releaseClaims must not end the redelivery delay of a record",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			gatedContractTest(claimExpiryGate, {
				name: "releaseClaims ignores a claim that a later claim replaced",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [replaced] = await outbox.getPending(1);
					assert(replaced !== undefined, "expected a pending record");
					await expireClaims(env);
					const [newest] = await outbox.getPending(1);
					assert(
						newest !== undefined,
						"expected the record again after the end of its claim",
					);

					await outbox.releaseClaims([replaced]);

					assertEqual(
						(await outbox.getPending(1)).length,
						0,
						"the release of a replaced claim must not end the newest claim",
					);
				}),
			}),
		),
		...whenTracking({
			name: "markDispatched clears a dead-lettered record (manual redelivery then ack)",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(record, failedWithoutDelay("poison"));
				}
				await outbox.markDispatched([record.dispatchId]);
				assertEqual(
					(await outbox.deadLetters()).length,
					0,
					"acking a dead-lettered record must clear it",
				);
			}),
		}),
		...whenTracking({
			name: "requeueDeadLetters returns a dead letter to pending with a fresh attempt budget",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(record, failedWithoutDelay("poison"));
				}

				await outbox.requeueDeadLetters([record.dispatchId]);

				assertEqual(
					(await outbox.deadLetters()).length,
					0,
					"a requeued record must leave the dead-letter set",
				);
				const [requeued] = await outbox.getPending(1);
				assert(
					requeued !== undefined,
					"a requeued record must return to pending",
				);
				assertEqual(
					requeued.dispatchId,
					record.dispatchId,
					"a requeued record must keep its dispatchId",
				);
				assertEqual(
					requeued.event.eventId,
					record.event.eventId,
					"a requeued record must keep its event",
				);
				assert(
					deepEqual(requeued.source, record.source),
					"a requeued record must keep its source",
				);
				assert(
					deepEqual(requeued.position, record.position),
					"a requeued record must keep its commit position: a dead letter is a delivery state, not a new commit",
				);
				let transition: DeadLetterRecord<Evt> | undefined;
				for (let i = 0; i < attemptCeiling; i++) {
					assertEqual(
						transition,
						undefined,
						"a requeued record must get a fresh attempt budget",
					);
					transition = await outbox.markFailed(
						requeued,
						failedWithoutDelay("still poison"),
					);
				}
				assertEqual(
					transition?.attempts,
					attemptCeiling,
					"a requeued record must dead-letter again at the attempt ceiling",
				);
			}),
		}),
		...whenTracking({
			name: "requeueDeadLetters ends the redelivery delay of the record",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(record, {
						error: new Error("poison"),
						redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
					});
				}

				await outbox.requeueDeadLetters([record.dispatchId]);

				const [requeued] = await outbox.getPending(1);
				assertEqual(
					requeued?.dispatchId,
					record.dispatchId,
					"a requeued record must return to pending without the redelivery delay of its last failure",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			{
				name: "markFailed ignores a failure report for a claim that a requeue ended",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [beforeRequeue] = await outbox.getPending(1);
					assert(beforeRequeue !== undefined, "expected a pending record");
					for (let i = 0; i < attemptCeiling; i++) {
						await outbox.markFailed(
							beforeRequeue,
							failedWithoutDelay("poison"),
						);
					}
					await outbox.requeueDeadLetters([beforeRequeue.dispatchId]);

					for (let i = 0; i < attemptCeiling; i++) {
						assertEqual(
							await outbox.markFailed(
								beforeRequeue,
								failedWithoutDelay("late"),
							),
							undefined,
							"a failure report for a claim that a requeue ended must not dead-letter the record",
						);
					}

					const [requeued] = await outbox.getPending(1);
					assert(
						requeued !== undefined,
						"a requeued record must return to pending",
					);
					let transition: DeadLetterRecord<Evt> | undefined;
					for (let i = 0; i < attemptCeiling; i++) {
						transition = await outbox.markFailed(
							requeued,
							failedWithoutDelay("still poison"),
						);
					}
					assertEqual(
						transition?.attempts,
						attemptCeiling,
						"a failure report for a claim that a requeue ended must count no attempt",
					);
				}),
			},
		),
		...whenTracking({
			name: "requeueDeadLetters sets the postponement count of the record to 0",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				await outbox.postpone(record, { redeliveryDelayMs: 0 });
				// The end of a claim does not replace it, so the reports can use
				// the record of the first poll.
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(record, failedWithoutDelay("poison"));
				}

				await outbox.requeueDeadLetters([record.dispatchId]);

				const [requeued] = await outbox.getPending(1);
				assert(
					requeued !== undefined,
					"a requeued record must return to pending",
				);
				assertEqual(
					requeued.postponements,
					0,
					"a requeued record must have the postponement count 0",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			{
				name: "postpone ignores a postponement for a claim that a requeue ended",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [beforeRequeue] = await outbox.getPending(1);
					assert(beforeRequeue !== undefined, "expected a pending record");
					for (let i = 0; i < attemptCeiling; i++) {
						await outbox.markFailed(
							beforeRequeue,
							failedWithoutDelay("poison"),
						);
					}
					await outbox.requeueDeadLetters([beforeRequeue.dispatchId]);

					await outbox.postpone(beforeRequeue, {
						redeliveryDelayMs: REDELIVERY_DELAY_LONGER_THAN_A_TEST_MS,
					});

					const [requeued] = await outbox.getPending(1);
					assertEqual(
						requeued?.dispatchId,
						beforeRequeue.dispatchId,
						"a postponement for a claim that a requeue ended must hold back nothing",
					);
					assertEqual(
						requeued?.postponements,
						0,
						"a postponement for a claim that a requeue ended must count nothing",
					);
				}),
			},
		),
		...whenTracking({
			name: "requeueDeadLetters returns a record that moveToDeadLetters dead-lettered to pending with a fresh attempt budget",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				await outbox.moveToDeadLetters(record, { error: new Error("poison") });

				await outbox.requeueDeadLetters([record.dispatchId]);

				assertEqual(
					(await outbox.deadLetters()).length,
					0,
					"a requeued record must leave the dead-letter set",
				);
				const [requeued] = await outbox.getPending(1);
				assertEqual(
					requeued?.dispatchId,
					record.dispatchId,
					"a requeued record must return to pending",
				);
				assert(requeued !== undefined, "expected the requeued record");
				let transition: DeadLetterRecord<Evt> | undefined;
				for (let i = 0; i < attemptCeiling; i++) {
					assertEqual(
						transition,
						undefined,
						"a requeued record must get a fresh attempt budget",
					);
					transition = await outbox.markFailed(
						requeued,
						failedWithoutDelay("still poison"),
					);
				}
				assertEqual(
					transition?.attempts,
					attemptCeiling,
					"a requeued record must dead-letter again at the attempt ceiling",
				);
			}),
		}),
		...applicableContractTests(
			trackingEnabled && harness.claimsOnGetPending === true,
			{
				name: "moveToDeadLetters ignores a call for a claim that a requeue ended",
				run: inEnv(async (env) => {
					const outbox = env.outbox;
					assertTrackingOutbox(outbox);
					await env.addCommitted(commit([harness.createEvent(1)]));
					const [beforeRequeue] = await outbox.getPending(1);
					assert(beforeRequeue !== undefined, "expected a pending record");
					for (let i = 0; i < attemptCeiling; i++) {
						await outbox.markFailed(
							beforeRequeue,
							failedWithoutDelay("poison"),
						);
					}
					await outbox.requeueDeadLetters([beforeRequeue.dispatchId]);

					assertEqual(
						await outbox.moveToDeadLetters(beforeRequeue, {
							error: new Error("late"),
						}),
						undefined,
						"a call for a claim that a requeue ended must not dead-letter the record",
					);

					const [requeued] = await outbox.getPending(1);
					assert(
						requeued !== undefined,
						"a call for a claim that a requeue ended must leave the record pending",
					);
					const transition = await outbox.moveToDeadLetters(requeued, {
						error: new Error("still poison"),
					});
					assertEqual(
						transition?.attempts,
						1,
						"a call for a claim that a requeue ended must count no attempt",
					);
				}),
			},
		),
		...whenTracking({
			name: "a requeued record returns to its commit-order place",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				const poison = harness.createEvent(1);
				const successor = harness.createEvent(2);
				await env.addCommitted(commit([poison, successor]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(record, failedWithoutDelay("poison"));
				}

				await outbox.requeueDeadLetters([record.dispatchId]);

				// "Up to limit": short pages are port-legal, so one record is enough.
				const [first] = await outbox.getPending(1);
				assertEqual(
					first?.event.eventId,
					poison.eventId,
					"getPending must return a requeued record before its successor",
				);
			}),
		}),
		...whenTracking({
			name: "requeueDeadLetters moves only the named dead letters",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(
					commit([harness.createEvent(1), harness.createEvent(2)]),
				);
				const deadLetterIds: string[] = [];
				for (let index = 0; index < 2; index += 1) {
					const [record] = await outbox.getPending(1);
					assert(record !== undefined, "expected a pending record");
					for (let i = 0; i < attemptCeiling; i++) {
						await outbox.markFailed(record, failedWithoutDelay("poison"));
					}
					deadLetterIds.push(record.dispatchId);
				}
				const [named, other] = deadLetterIds;
				assert(named !== undefined, "expected two dead letters");

				await outbox.requeueDeadLetters([named]);

				const dead = await outbox.deadLetters();
				assertEqual(
					dead.map((record) => record.dispatchId).join(),
					other,
					"a requeue of one id must leave every other dead letter dead",
				);
				assertEqual(
					(await outbox.getPending(10)).map((r) => r.dispatchId).join(),
					named,
					"only the named record may return to pending",
				);
			}),
		}),
		...whenTracking({
			name: "requeueDeadLetters ignores unknown and dispatched ids",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				await env.addCommitted(commit([harness.createEvent(1)]));
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				await outbox.markDispatched([record.dispatchId]);

				await outbox.requeueDeadLetters([record.dispatchId, "no-such-id"]);

				assertEqual(
					(await outbox.getPending(10)).length,
					0,
					"a requeue of a dispatched or unknown id must not resurrect a record",
				);
			}),
		}),
		...whenTracking(
			gatedContractTest(
				claimExpiryGate,
				gatedContractTest(survivesOneFailureGate, {
					name: "requeueDeadLetters leaves the attempts of a pending record untouched",
					run: inEnv(async (env) => {
						const outbox = env.outbox;
						assertTrackingOutbox(outbox);
						await env.addCommitted(commit([harness.createEvent(1)]));
						const [record] = await outbox.getPending(1);
						assert(record !== undefined, "expected a pending record");
						await outbox.markFailed(record, failedWithoutDelay("boom"));

						await outbox.requeueDeadLetters([record.dispatchId]);
						await expireClaims(env);

						const [after] = await outbox.getPending(1);
						assertEqual(
							after?.attempts,
							1,
							"a repeated requeue must not reset the budget of a pending record",
						);
					}),
				}),
			),
		),
		...whenTracking({
			name: "an exact retry of add leaves a dead letter dead",
			run: inEnv(async (env) => {
				const outbox = env.outbox;
				assertTrackingOutbox(outbox);
				const original = commit([harness.createEvent(1)]);
				await env.addCommitted(original);
				const [record] = await outbox.getPending(1);
				assert(record !== undefined, "expected a pending record");
				for (let i = 0; i < attemptCeiling; i++) {
					await outbox.markFailed(record, failedWithoutDelay("poison"));
				}

				const retry = env.addCommitted(original);
				// Without the recommended eventId dedupe, add may reject the retry.
				if (harness.dedupesOnEventId === true) await retry;
				else await captureRejection(retry);

				assertEqual(
					(await outbox.getPending(10)).length,
					0,
					"a late retry of add must not revive a dead letter",
				);
				assertEqual(
					(await outbox.deadLetters()).length,
					1,
					"a late retry of add must keep the dead letter",
				);
			}),
		}),
	);

	return tests;
}
