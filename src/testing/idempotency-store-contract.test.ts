import { describe, expect, it } from "vite-plus/test";
import { InMemoryIdempotencyStore } from "../application/idempotency/adapters/in-memory-idempotency-store";
import type {
	IdempotencyClaim,
	IdempotencyClaimHandle,
	IdempotencyStore,
} from "../application/idempotency/idempotency";
import { IdempotencyInFlightError } from "../errors/kit-errors";
import { InMemoryTransactionScope } from "../persistence/repository/adapters/in-memory-transaction-scope";
import type { InMemoryTransaction } from "../persistence/repository/in-memory-transaction";
import {
	createIdempotencyStoreContractTests,
	type IdempotencyStoreContractHarness,
} from "./idempotency-store-contract";

const ROLLBACK = Symbol("rollback");

/** A store whose rollback keeps the writes: the rollback test must reject it. */
class IdempotencyStoreKeepingRolledBackWrites extends InMemoryIdempotencyStore<undefined> {
	override beginTransaction(): InMemoryTransaction {
		const transaction = super.beginTransaction();
		return {
			commit: () => transaction.commit(),
			rollback: () => transaction.commit(),
		};
	}
}

const CONCURRENT_CLAIM_TEST =
	"a claim of a key that an open transaction holds does not claim the key again";

interface OverlappingTransaction {
	readonly ended: Promise<void>;
	readonly outcomes: Map<string, unknown>;
}

/**
 * A store whose transactions overlap. It has only what the concurrent-claim
 * proof needs: it does not compare fingerprints or tokens.
 */
class StoreOfOverlappingTransactions
	implements IdempotencyStore<OverlappingTransaction>
{
	readonly family = "transactional";
	private readonly committed = new Map<string, unknown>();
	private readonly holders = new Map<string, OverlappingTransaction>();

	constructor(
		private readonly claimOfHeldKey: "rejects" | "waits" | "claims again",
	) {}

	async run<R>(
		work: (transaction: OverlappingTransaction) => Promise<R>,
	): Promise<R> {
		let end!: () => void;
		const transaction: OverlappingTransaction = {
			ended: new Promise((resolve) => {
				end = resolve;
			}),
			outcomes: new Map(),
		};
		try {
			const result = await work(transaction);
			for (const [key, outcome] of transaction.outcomes) {
				this.committed.set(key, outcome);
			}
			return result;
		} finally {
			for (const [key, holder] of this.holders) {
				if (holder === transaction) this.holders.delete(key);
			}
			end();
		}
	}

	async claim(
		transaction: OverlappingTransaction,
		key: string,
	): Promise<IdempotencyClaim> {
		const holder = this.holders.get(key);
		if (holder !== undefined) {
			if (this.claimOfHeldKey === "rejects") {
				throw new IdempotencyInFlightError({ key });
			}
			if (this.claimOfHeldKey === "waits") await holder.ended;
		}
		if (this.committed.has(key)) {
			return { status: "completed", outcome: this.committed.get(key) };
		}
		this.holders.set(key, transaction);
		return { status: "claimed", claim: { key, token: "token" } };
	}

	async complete(
		transaction: OverlappingTransaction,
		claim: IdempotencyClaimHandle,
		outcome: unknown,
	): Promise<void> {
		transaction.outcomes.set(claim.key, outcome);
	}
}

function createOverlappingHarness(
	claimOfHeldKey: "rejects" | "waits" | "claims again",
): IdempotencyStoreContractHarness<OverlappingTransaction> {
	return {
		createEnvironment: async () => {
			const store = new StoreOfOverlappingTransactions(claimOfHeldKey);
			return {
				store,
				run: (work) => store.run(work),
				runRolledBack: (work) =>
					store.run(async (transaction) => {
						await work(transaction);
						throw ROLLBACK;
					}),
			};
		},
		providesOverlappingRuns: true,
		overlappingCallsBoundMs: 20,
	};
}

function createInMemoryHarness(
	createStore = () => new InMemoryIdempotencyStore<undefined>(),
): IdempotencyStoreContractHarness<undefined> {
	return {
		createEnvironment: async () => {
			const store = createStore();
			const scope = new InMemoryTransactionScope([store]);
			return {
				store,
				run: (work) => scope.transactional(work),
				runRolledBack: (work) =>
					scope.transactional(async (ctx) => {
						await work(ctx);
						throw ROLLBACK;
					}),
			};
		},
	};
}

describe("idempotency-store contract suite against InMemoryIdempotencyStore", () => {
	const tests = createIdempotencyStoreContractTests(createInMemoryHarness());

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("the in-memory reference skips only the concurrent-claim proof, because its scope runs one transaction at a time", () => {
		const skipped = tests.filter((test) => test.skipped);

		expect(skipped.map((test) => test.name)).toEqual([CONCURRENT_CLAIM_TEST]);
		expect(skipped.map((test) => test.skipped?.capability)).toEqual([
			"providesOverlappingRuns",
		]);
	});

	it("the rollback test rejects a store whose rollback keeps the writes", async () => {
		const rollbackTest = createIdempotencyStoreContractTests(
			createInMemoryHarness(
				() => new IdempotencyStoreKeepingRolledBackWrites(),
			),
		).find(
			(test) => test.name === "a rolled-back transaction releases the claim",
		);

		await expect(rollbackTest?.run()).rejects.toThrow(
			"a rolled-back claim and complete must leave the key claimable",
		);
	});
});

describe("the concurrent-claim proof of the idempotency-store contract suite", () => {
	const concurrentClaimTest = <TCtx>(
		harness: IdempotencyStoreContractHarness<TCtx>,
	) =>
		createIdempotencyStoreContractTests(harness).find(
			(test) => test.name === CONCURRENT_CLAIM_TEST,
		);

	it.each(["rejects", "waits"] as const)(
		"accepts a store whose claim of a held key %s",
		async (claimOfHeldKey) => {
			const test = concurrentClaimTest(
				createOverlappingHarness(claimOfHeldKey),
			);

			expect(test?.skipped).toBeUndefined();
			await expect(test?.run()).resolves.toBeUndefined();
		},
	);

	it("rejects a store that lets two open transactions claim one key", async () => {
		const test = concurrentClaimTest(createOverlappingHarness("claims again"));

		await expect(test?.run()).rejects.toThrow(
			"claim must be atomic for concurrent claimers",
		);
	});

	it("rejects a harness that declares overlapping runs over an environment that runs one transaction at a time", async () => {
		const test = concurrentClaimTest({
			...createInMemoryHarness(),
			providesOverlappingRuns: true,
			overlappingCallsBoundMs: 20,
		});

		await expect(test?.run()).rejects.toThrow(
			"run must permit overlapping calls",
		);
	});
});
