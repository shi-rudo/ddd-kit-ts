import { describe, expect, it } from "vite-plus/test";
import { InMemoryLeasedIdempotencyStore } from "../application/idempotency/adapters/in-memory-leased-idempotency-store";
import type {
	IdempotencyReconciliation,
	LeasedIdempotencyClaimHandle,
	LeasedIdempotencyStore,
} from "../application/idempotency/idempotency";
import {
	createLeasedIdempotencyStoreContractTests,
	type LeasedIdempotencyStoreContractHarness,
} from "./leased-idempotency-store-contract";

type TokenComparingOperation = "abandon" | "confirm" | "renew" | "reconcile";

/**
 * A store that finds the record of one operation by the key alone: the
 * operation acts on the latest receipt of the key, whatever receipt the
 * caller holds.
 */
function storeIgnoringTheTokenIn(
	operation: TokenComparingOperation,
	store: LeasedIdempotencyStore<undefined>,
): LeasedIdempotencyStore<undefined> {
	const latestClaims = new Map<string, LeasedIdempotencyClaimHandle>();
	const latestReconciliations = new Map<string, IdempotencyReconciliation>();
	const claimFor = (
		called: TokenComparingOperation,
		claim: LeasedIdempotencyClaimHandle,
	) => (called === operation ? (latestClaims.get(claim.key) ?? claim) : claim);

	return {
		family: "leased",
		claim: async (ctx, key, fingerprint) => {
			const claim = await store.claim(ctx, key, fingerprint);
			if (claim.status === "claimed") latestClaims.set(key, claim.claim);
			if (claim.status === "reconciliation-required") {
				latestReconciliations.set(key, claim.reconciliation);
			}
			return claim;
		},
		complete: (ctx, claim, outcome) => store.complete(ctx, claim, outcome),
		renew: (claim) => store.renew(claimFor("renew", claim)),
		confirm: (claim) => store.confirm(claimFor("confirm", claim)),
		abandon: (claim) => store.abandon(claimFor("abandon", claim)),
		reconcile: (reconciliation, decision) =>
			store.reconcile(
				operation === "reconcile"
					? (latestReconciliations.get(reconciliation.key) ?? reconciliation)
					: reconciliation,
				decision,
			),
	};
}

function createInMemoryHarness(
	adapt: (
		store: LeasedIdempotencyStore<undefined>,
	) => LeasedIdempotencyStore<undefined> = (store) => store,
): LeasedIdempotencyStoreContractHarness<undefined> {
	return {
		createEnvironment: async () => {
			let now = new Date("2026-07-14T10:00:00.000Z");
			let token = 0;
			return {
				store: adapt(
					new InMemoryLeasedIdempotencyStore<undefined>({
						clock: () => new Date(now),
						claimTokenFactory: () => `claim-${++token}`,
						leaseDurationMs: 100,
						renewAfterMs: 40,
					}),
				),
				run: (work) => work(undefined),
				expireLease: async (claim) => {
					now = new Date(new Date(claim.lease.expiresAt).getTime() + 1);
				},
				advanceTimeTo: async (instant) => {
					now = new Date(instant);
				},
			};
		},
	};
}

describe("leased idempotency-store contract suite against InMemoryLeasedIdempotencyStore", () => {
	const tests = createLeasedIdempotencyStoreContractTests(
		createInMemoryHarness(),
	);

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("no test is skipped for the in-memory reference", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});

	it.each([
		[
			"abandon",
			"a stale abandon does not release the pending claim of its successor",
			"a stale abandon must not release the pending claim of its successor",
		],
		[
			"abandon",
			"a stale abandon does not release the staged outcome of its successor",
			"a stale abandon must not release the staged outcome of its successor",
		],
		[
			"confirm",
			"a stale confirm does not confirm the staged outcome of its successor",
			"a stale confirm must not make the staged outcome of its successor replayable",
		],
		[
			"renew",
			"a stale renew rejects and does not extend the lease of its successor",
			"a stale renew must reject with IdempotencyClaimLostError",
		],
		[
			"reconcile",
			"a stale reconciliation receipt does not confirm the staged outcome of its successor",
			"a stale reconciliation receipt must not confirm the staged outcome of its successor",
		],
		[
			"reconcile",
			"a stale reconciliation receipt does not release the staged outcome of its successor",
			"a stale reconciliation receipt must not release the staged outcome of its successor",
		],
	] as const)(
		"rejects a store that ignores the token in %s: %s",
		async (operation, name, violation) => {
			const fencingTest = createLeasedIdempotencyStoreContractTests(
				createInMemoryHarness((store) =>
					storeIgnoringTheTokenIn(operation, store),
				),
			).find((test) => test.name === name);

			await expect(fencingTest?.run()).rejects.toThrow(violation);
		},
	);
});
