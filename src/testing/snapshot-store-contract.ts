import type { AggregateSnapshot, Version } from "../domain/aggregate/aggregate";
import type { AggregateIdentity } from "../domain/aggregate/aggregate-identity";
import type { Id } from "../domain/identity/id";
import { deepEqual } from "../internal/structural/deep-equal";
import type { SnapshotStore } from "../persistence/snapshot-store/snapshot-store";
import {
	assert,
	assertClassInstanceRejected,
	assertEqual,
	assertKeptOrRejected,
	bindContractEnvironment,
	type ContractTest,
	captureRejection,
	chainContainsErrorNamed,
	dataWithClassInstance,
	describeError,
	plainValuesThatJsonDoesNotKeep,
} from "./contract-assertions";

/** One contract test; bind with `(test.skipped ? it.skip : it)(test.name, test.run)`. */
export type SnapshotStoreContractTest = ContractTest;

/** The plain-data state shape the suite round-trips. */
export interface SnapshotStoreContractState {
	total: number;
	items: Array<{ sku: string; qty: number }>;
	note?: string;
}

/**
 * One isolated test environment: a fresh snapshot store. The suite
 * creates one per test and tears it down afterwards. No transaction
 * wrapper: the port is transaction-free by design (snapshots are
 * derived data written after the commit; see `SnapshotStore`).
 */
export interface SnapshotStoreContractEnvironment {
	/** The adapter under test. */
	store: SnapshotStore<SnapshotStoreContractState>;

	/** Release connections, drop schemas, etc. Called in a finally. */
	teardown?(): Promise<void>;
}

/**
 * What an adapter supplies to run the snapshot-store contract suite.
 * For SQL adapters, run against a real database (testcontainers or
 * equivalent). Note the fidelity demands the suite enforces:
 * `snapshotAt` must survive with millisecond precision (store it as
 * ISO-8601 text or epoch milliseconds; MySQL `DATETIME` without
 * fractional seconds truncates), and an ABSENT `schemaVersion` must
 * come back absent, not as `0` or `null`-coerced.
 */
export interface SnapshotStoreContractHarness {
	createEnvironment(): Promise<SnapshotStoreContractEnvironment>;
}

const AT = new Date("2026-01-05T10:20:30.456Z");

function snapshot(
	version: number,
	state: SnapshotStoreContractState,
	schemaVersion?: number,
): AggregateSnapshot<SnapshotStoreContractState> {
	return {
		state,
		version: version as Version,
		// A fresh Date per snapshot: an adapter that normalizes the input
		// Date IN PLACE must not be able to mutate the suite's expected
		// value into agreeing with it.
		snapshotAt: new Date(AT),
		...(schemaVersion === undefined ? {} : { schemaVersion }),
	};
}

const id = (value: string): Id<string> => value as Id<string>;
const identity = (
	aggregateType: string,
	aggregateId: string,
): AggregateIdentity<Id<string>> => ({
	aggregateType,
	aggregateId: id(aggregateId),
});

/**
 * The snapshot-store contract test suite: the proof that an adapter
 * delivers the round-trip and isolation semantics the
 * snapshot-plus-recent-events load path relies on. Store semantics are
 * an **adapter contract, not a kit guarantee**; this suite is how an
 * adapter demonstrates them.
 *
 * Framework-agnostic: bind with
 * `(test.skipped ? it.skip : it)(test.name, test.run)`.
 */
export function createSnapshotStoreContractTests(
	harness: SnapshotStoreContractHarness,
): SnapshotStoreContractTest[] {
	const inEnv = bindContractEnvironment(() => harness.createEnvironment());

	return [
		{
			name: "an aggregate without a snapshot loads undefined",
			run: inEnv(async (env) => {
				assertEqual(
					await env.store.load(identity("Order", "o-1")),
					undefined,
					"a fresh store must report no snapshot; the repository falls back to full replay",
				);
			}),
		},
		{
			name: "save/load round-trips state, version, snapshotAt (millisecond fidelity), and schemaVersion",
			run: inEnv(async (env) => {
				const stored = snapshot(
					42,
					{ total: 7, items: [{ sku: "a", qty: 2 }], note: "hi" },
					3,
				);
				await env.store.save(identity("Order", "o-1"), stored);
				const loaded = await env.store.load(identity("Order", "o-1"));
				assert(loaded !== undefined, "the saved snapshot must load");
				assert(
					deepEqual(loaded.state, stored.state),
					"the state must round-trip deep-equal as plain data",
				);
				assertEqual(
					loaded.version,
					42,
					"the aggregate version must round-trip",
				);
				assert(
					loaded.snapshotAt instanceof Date,
					"snapshotAt must round-trip as a Date; rehydrate your storage format (ISO-8601 text, epoch ms) on load",
				);
				assertEqual(
					loaded.snapshotAt.getTime(),
					AT.getTime(),
					"snapshotAt must survive with millisecond precision (store ISO-8601 text or epoch ms)",
				);
				assertEqual(
					loaded.schemaVersion,
					3,
					"schemaVersion must round-trip verbatim; the restore path compares it against the aggregate's declared schema",
				);
			}),
		},
		{
			name: "an absent schemaVersion round-trips as absent",
			run: inEnv(async (env) => {
				await env.store.save(
					identity("Order", "o-1"),
					snapshot(1, { total: 0, items: [] }),
				);
				const loaded = await env.store.load(identity("Order", "o-1"));
				assertEqual(
					loaded?.schemaVersion,
					undefined,
					"a snapshot stored without schemaVersion must not come back with a fabricated one; restore treats absence as schema 1",
				);
			}),
		},
		{
			name: "lastEventId round-trips, and its absence stays absent, also after a replacement",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				const withoutId = snapshot(1, { total: 0, items: [] });
				await env.store.save(order, { ...withoutId, lastEventId: "evt-1" });
				assertEqual(
					(await env.store.load(order))?.lastEventId,
					"evt-1",
					"lastEventId must round-trip verbatim; without it, the load path cannot detect a snapshot of a diverged history",
				);
				await env.store.save(order, withoutId);
				assertEqual(
					(await env.store.load(order))?.lastEventId,
					undefined,
					"a snapshot stored without lastEventId must not come back with one; the load path would discard it",
				);
			}),
		},
		{
			name: "save replaces the previous snapshot: latest wins, no history",
			run: inEnv(async (env) => {
				await env.store.save(
					identity("Order", "o-1"),
					snapshot(10, { total: 1, items: [] }),
				);
				await env.store.save(
					identity("Order", "o-1"),
					snapshot(20, { total: 2, items: [] }),
				);
				const loaded = await env.store.load(identity("Order", "o-1"));
				assert(
					loaded?.version === 20 && loaded.state.total === 2,
					"load must return the latest snapshot only",
				);
			}),
		},
		{
			name: "snapshots are isolated per aggregate type AND per aggregate id",
			run: inEnv(async (env) => {
				await env.store.save(
					identity("Order", "x-1"),
					snapshot(1, { total: 1, items: [] }),
				);
				await env.store.save(
					identity("Invoice", "x-1"),
					snapshot(2, { total: 2, items: [] }),
				);
				await env.store.save(
					identity("Order", "x-2"),
					snapshot(3, { total: 3, items: [] }),
				);
				const [orderX1, invoiceX1, orderX2] = await Promise.all([
					env.store.load(identity("Order", "x-1")),
					env.store.load(identity("Invoice", "x-1")),
					env.store.load(identity("Order", "x-2")),
				]);
				assert(
					orderX1?.version === 1 &&
						invoiceX1?.version === 2 &&
						orderX2?.version === 3,
					"the key is the (aggregateType, aggregateId) pair; neither half may bleed into the other",
				);
			}),
		},
		{
			name: "delete removes exactly the snapshot of the given aggregate identity and tolerates unknown keys",
			run: inEnv(async (env) => {
				await env.store.save(
					identity("Order", "o-1"),
					snapshot(1, { total: 1, items: [] }),
				);
				await env.store.save(
					identity("Order", "o-2"),
					snapshot(2, { total: 2, items: [] }),
				);
				await env.store.delete(identity("Order", "o-1"));
				await env.store.delete(identity("Order", "never-saved"));
				assertEqual(
					await env.store.load(identity("Order", "o-1")),
					undefined,
					"the deleted snapshot must be gone (schema-migration fallback and erasure both rely on it)",
				);
				assertEqual(
					(await env.store.load(identity("Order", "o-2")))?.version,
					2,
					"a sibling snapshot must survive the delete",
				);
			}),
		},
		{
			name: "a save after delete stores the snapshot again",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				await env.store.save(order, snapshot(1, { total: 1, items: [] }));
				await env.store.delete(order);
				await env.store.save(order, snapshot(2, { total: 2, items: [] }));
				assertEqual(
					(await env.store.load(order))?.version,
					2,
					"delete discards one snapshot; only endSnapshots ends the identity",
				);
			}),
		},
		{
			name: "endSnapshots removes the snapshot, and a later save stores nothing",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				await env.store.save(order, snapshot(1, { total: 1, items: [] }));
				await env.store.endSnapshots(order);
				assertEqual(
					await env.store.load(order),
					undefined,
					"the snapshot of a removed aggregate must be gone",
				);
				await env.store.save(order, snapshot(2, { total: 2, items: [] }));
				assertEqual(
					await env.store.load(order),
					undefined,
					"a save that lands after the removal must resolve and store nothing; it would bring back removed state",
				);
			}),
		},
		{
			name: "endSnapshots without a stored snapshot also stops a later save",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				await env.store.endSnapshots(order);
				await env.store.save(order, snapshot(1, { total: 1, items: [] }));
				assertEqual(
					await env.store.load(order),
					undefined,
					"the first save of an aggregate can land after its removal",
				);
			}),
		},
		{
			name: "delete and a repeated endSnapshots keep an identity ended",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				await env.store.endSnapshots(order);
				await env.store.endSnapshots(order);
				await env.store.delete(order);
				await env.store.save(order, snapshot(1, { total: 1, items: [] }));
				assertEqual(
					await env.store.load(order),
					undefined,
					"delete must not remove the mark of a removal; a load that discards a snapshot can run after it",
				);
			}),
		},
		{
			name: "endSnapshots ends exactly the given aggregate identity",
			run: inEnv(async (env) => {
				await env.store.save(
					identity("Order", "x-2"),
					snapshot(1, { total: 1, items: [] }),
				);
				await env.store.endSnapshots(identity("Order", "x-1"));
				await env.store.save(
					identity("Invoice", "x-1"),
					snapshot(2, { total: 2, items: [] }),
				);
				assertEqual(
					(await env.store.load(identity("Order", "x-2")))?.version,
					1,
					"the snapshot of another aggregate must survive the removal",
				);
				assertEqual(
					(await env.store.load(identity("Invoice", "x-1")))?.version,
					2,
					"the same id under another aggregate type must still accept a save",
				);
			}),
		},
		{
			name: "loads are copies and saves capture the input: later mutations touch nothing",
			run: inEnv(async (env) => {
				const input = snapshot(5, { total: 5, items: [{ sku: "a", qty: 1 }] });
				await env.store.save(identity("Order", "o-1"), input);
				// Mutating the caller's input AFTER save must not reach the store.
				input.state.items.push({ sku: "hacked", qty: 99 });

				const loaded = await env.store.load(identity("Order", "o-1"));
				assert(loaded !== undefined, "expected the saved snapshot");
				assertEqual(
					loaded.state.items.length,
					1,
					"save must capture the snapshot by value, not hold the caller's reference",
				);
				// Mutating the loaded copy must not corrupt the stored one.
				loaded.state.total = 999;
				const reloaded = await env.store.load(identity("Order", "o-1"));
				assertEqual(
					reloaded?.state.total,
					5,
					"load must hand out a copy, never live internal state",
				);
			}),
		},
		{
			name: "a save with an invalid snapshotAt is rejected with a TypeError, and the earlier snapshot stays",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				await env.store.save(order, snapshot(1, { total: 1, items: [] }));

				const rejection = await captureRejection(
					env.store.save(order, {
						...snapshot(2, { total: 2, items: [] }),
						snapshotAt: new Date("not a date"),
					}),
				);

				assert(
					chainContainsErrorNamed(rejection, "TypeError"),
					"save must reject an invalid snapshotAt with a TypeError. An adapter can call " +
						`assertValidDate. Got ${describeError(rejection)}`,
				);
				assertEqual(
					(await env.store.load(order))?.version,
					1,
					"a rejected save must keep the stored snapshot",
				);
			}),
		},
		{
			name: "a state with a class instance is rejected, and the earlier snapshot stays",
			run: inEnv(async (env) => {
				const order = identity("Order", "o-1");
				await env.store.save(order, snapshot(1, { total: 1, items: [] }));
				const state =
					dataWithClassInstance() as unknown as SnapshotStoreContractState;
				await assertClassInstanceRejected("A snapshot store", () =>
					env.store.save(order, snapshot(2, state)),
				);
				assertEqual(
					(await env.store.load(order))?.version,
					1,
					"a rejected save must keep the stored snapshot",
				);
			}),
		},
		...plainValuesThatJsonDoesNotKeep().map(({ name, data }) => ({
			name: `fidelity: ${name} is stored exactly or rejected`,
			run: inEnv(async (env) => {
				const state = data as SnapshotStoreContractState;
				await assertKeptOrRejected({
					subject: "A snapshot store",
					valueName: name,
					write: () =>
						env.store.save(identity("Order", "o-1"), snapshot(1, state)),
					read: async () =>
						(await env.store.load(identity("Order", "o-1")))?.state,
					expected: state,
				});
			}),
		})),
	];
}
