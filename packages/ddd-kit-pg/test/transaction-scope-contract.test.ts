import {
	RetryingTransactionScope,
	type TransactionScope,
} from "@shirudo/ddd-kit";
import {
	createTransactionScopeContractTests,
	type TransactionScopeContractHarness,
} from "@shirudo/ddd-kit/testing";
import { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { openIsolatedSchema } from "./isolated-schema";
import { openPostgresFaultProxy } from "./postgres-fault-proxy";

async function openEnvironment() {
	const database = await openIsolatedSchema();
	await database.pool.query("CREATE TABLE probe (id text PRIMARY KEY)");
	const proxy = await openPostgresFaultProxy(inject("postgresUri"));
	const poolBehindProxy = new Pool({
		connectionString: proxy.uri,
		options: `-c search_path=${database.name}`,
		max: 1,
	});
	return {
		scope: new PgTransactionScope(poolBehindProxy),
		write: async (executor: PgQueryExecutor, id: string) => {
			await executor.query("INSERT INTO probe VALUES ($1)", [id]);
		},
		isDurable: async (id: string) =>
			(await database.pool.query("SELECT FROM probe WHERE id = $1", [id]))
				.rowCount === 1,
		loseNextCommitReply: () => {
			// A reset gives the driver ECONNRESET, a code that is transient elsewhere.
			void proxy.loseNextReply("COMMIT", "reset");
		},
		teardown: async () => {
			await poolBehindProxy.end();
			await proxy.close();
			await database.teardown();
		},
	};
}

const retrying = (inner: TransactionScope<PgQueryExecutor>) =>
	new RetryingTransactionScope(inner);

describe.each<[string, TransactionScopeContractHarness<PgQueryExecutor>]>([
	[
		"PgTransactionScope",
		{ createEnvironment: openEnvironment, providesLostCommitReply: true },
	],
	[
		"RetryingTransactionScope over PgTransactionScope",
		{
			createEnvironment: async () => {
				const environment = await openEnvironment();
				return { ...environment, scope: retrying(environment.scope) };
			},
			providesLostCommitReply: true,
			wrap: retrying,
		},
	],
])("%s contract suite", (_scope, harness) => {
	const tests = createTransactionScopeContractTests(harness);

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});
});
