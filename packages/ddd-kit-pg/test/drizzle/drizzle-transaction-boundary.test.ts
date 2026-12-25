import { type EventEmitter, errorMonitor } from "node:events";
import {
	classifyDeliveryFailure,
	IdempotentUnitOfWork,
	outboxWriterAcceptingEventLoss,
	RetryingTransactionScope,
	type TransactionScope,
	withIdempotentCommit,
} from "@shirudo/ddd-kit";
import { createTransactionScopeContractTests } from "@shirudo/ddd-kit/testing";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text } from "drizzle-orm/pg-core";
import { type DatabaseError, Pool, type PoolClient, type PoolConfig } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	inject,
	it,
	vi,
} from "vite-plus/test";
import { PgIdempotencyStore } from "../../src/pg-idempotency-store";
import { fromPg, type PgQueryExecutor } from "../../src/pg-query-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { openIsolatedSchema } from "../isolated-schema";
import { onExecutor } from "../pg-boss/pg-boss-db";
import { type RunningPgBoss, startPgBoss } from "../pg-boss/running-pg-boss";
import {
	openPostgresFaultProxy,
	type SocketLoss,
} from "../postgres-fault-proxy";
import {
	DrizzleOnPgTransactionScope,
	type DrizzlePgTransaction,
} from "./drizzle-on-pg-transaction-scope";
import { DrizzleTransactionScope } from "./drizzle-transaction-scope";

const losses: SocketLoss[] = ["closed", "reset"];

async function openEnvironment(poolOptions: PoolConfig = {}) {
	const database = await openIsolatedSchema();
	await database.applySql("idempotency.sql");
	await database.pool.query("CREATE TABLE probe (id text PRIMARY KEY)");
	const proxy = await openPostgresFaultProxy(inject("postgresUri"));
	const poolBehindProxy = new Pool({
		...proxy.poolConfig,
		options: `-c search_path=${database.name}`,
		max: 1,
		...poolOptions,
	});
	const errorsWithoutListener: Error[] = [];
	poolBehindProxy.on("error", (error) => errorsWithoutListener.push(error));
	poolBehindProxy.on("connect", (connected) => {
		// `@types/pg` declares only the events of the driver.
		const client: EventEmitter = connected;
		client.on(errorMonitor, (error: Error) => {
			if (client.listenerCount("error") > 0) return;
			errorsWithoutListener.push(error);
			// Without this listener, the event ends the test process.
			client.once("error", () => {});
		});
	});
	return {
		pool: poolBehindProxy,
		proxy,
		errorsWithoutListener,
		isDurable: async (id: string) =>
			(await database.pool.query("SELECT FROM probe WHERE id = $1", [id]))
				.rowCount === 1,
		durableProbes: async () =>
			(await database.pool.query("SELECT id FROM probe")).rows.map(
				({ id }) => id,
			),
		teardown: async () => {
			await poolBehindProxy.end();
			await proxy.close();
			await database.teardown();
		},
	};
}
type Environment = Awaited<ReturnType<typeof openEnvironment>>;

const insertProbe = (id: string) => sql`INSERT INTO probe VALUES (${id})`;
const failSerialization = sql`DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$`;

/** Gives the transaction of a scope as an executor, for the adapters of this package. */
function withExecutor<TCtx>(
	scope: TransactionScope<TCtx>,
	executorOf: (tx: TCtx) => PgQueryExecutor,
): TransactionScope<PgQueryExecutor> {
	return {
		transactional: (fn, options) =>
			scope.transactional((tx) => fn(executorOf(tx)), options),
	};
}

const scopes: [
	string,
	{
		readonly open: (pool: Pool) => TransactionScope<PgQueryExecutor>;
		readonly statesCommitOutcome: boolean;
		readonly failureOf: "commit" | "rollback";
	},
][] = [
	[
		"PgTransactionScope",
		{
			open: (pool) => new PgTransactionScope(pool),
			statesCommitOutcome: true,
			failureOf: "commit",
		},
	],
	[
		"DrizzleOnPgTransactionScope",
		{
			open: (pool) =>
				withExecutor(
					new DrizzleOnPgTransactionScope(pool),
					({ executor }) => executor,
				),
			statesCommitOutcome: true,
			failureOf: "commit",
		},
	],
	[
		"DrizzleTransactionScope",
		{
			open: (pool) =>
				withExecutor(new DrizzleTransactionScope(pool), (tx) =>
					// Drizzle does not publish the client of a transaction.
					fromPg(
						(tx as unknown as { session: { client: PoolClient } }).session
							.client,
					),
				),
			statesCommitOutcome: false,
			failureOf: "rollback",
		},
	],
];

describe("a transaction of Drizzle without the guards of a scope", () => {
	let env: Environment;

	beforeEach(async () => {
		env = await openEnvironment();
	});

	afterEach(() => env.teardown());

	it("resolves although nothing committed, when the callback catches a failed statement", async () => {
		const result = await drizzle({ client: env.pool }).transaction(
			async (tx) => {
				await tx.execute(insertProbe("probe-1"));
				await tx.execute(insertProbe("probe-1")).catch(() => {});
				return "resolved";
			},
		);

		expect(result).toBe("resolved");
		expect(await env.isDurable("probe-1")).toBe(false);
	});

	it("has no listener for the error event of a lost connection", async () => {
		const cut = env.proxy.loseNextReply("COMMIT", "closed");

		await expect(
			drizzle({ client: env.pool }).transaction((tx) =>
				tx.execute(insertProbe("probe-1")),
			),
		).rejects.toThrow();

		await cut;
		expect(env.errorsWithoutListener).toHaveLength(1);
	});
});

describe("DrizzleTransactionScope", () => {
	describe.each(losses)("contract suite with a socket that is %s", (loss) => {
		const tests = createTransactionScopeContractTests({
			createEnvironment: async () => {
				const env = await openEnvironment();
				return {
					scope: new DrizzleTransactionScope(env.pool),
					write: async (tx, id) => {
						await tx.execute(insertProbe(id));
					},
					isDurable: env.isDurable,
					loseNextCommitReply: () => {
						void env.proxy.loseNextReply("COMMIT", loss);
					},
					teardown: env.teardown,
				};
			},
			providesLostCommitReply: true,
		});

		for (const test of tests) {
			(test.skipped ? it.skip : it)(test.name, test.run);
		}
	});

	it("rejects when the callback catches a failed statement", async () => {
		const env = await openEnvironment();
		const run = new DrizzleTransactionScope(env.pool).transactional(
			async (tx) => {
				await tx.execute(insertProbe("probe-1"));
				await tx.execute(insertProbe("probe-1")).catch(() => {});
			},
		);

		await expect(run).rejects.toMatchObject({ cause: { code: "25P02" } });
		await env.teardown();
	});
});

describe("the Drizzle configuration of a scope", () => {
	const orders = pgTable("orders", {
		id: text().primaryKey(),
		placedBy: text(),
	});
	const config = { schema: { orders }, casing: "snake_case" } as const;
	const order = { id: "order-1", placedBy: "customer-1" };
	let env: Environment;

	beforeEach(async () => {
		env = await openEnvironment();
		await env.pool.query(
			"CREATE TABLE orders (id text PRIMARY KEY, placed_by text)",
		);
	});

	afterEach(() => env.teardown());

	it("applies in a transaction of DrizzleTransactionScope", async () => {
		const read = await new DrizzleTransactionScope(
			env.pool,
			config,
		).transactional(async (tx) => {
			await tx.insert(orders).values(order);
			return tx.query.orders.findFirst();
		});

		expect(read).toEqual(order);
	});

	it("applies in a transaction of DrizzleOnPgTransactionScope", async () => {
		const read = await new DrizzleOnPgTransactionScope(
			env.pool,
			config,
		).transactional(async ({ db }) => {
			await db.insert(orders).values(order);
			return db.query.orders.findFirst();
		});

		expect(read).toEqual(order);
	});
});

describe("the connection of DrizzleTransactionScope", () => {
	let env: Environment;

	afterEach(() => env.teardown());

	it("has an error listener when the pool opened it before the scope", async () => {
		env = await openEnvironment();
		await env.pool.query("SELECT 1");
		const cut = env.proxy.loseNextReply("COMMIT", "closed");

		await expect(
			new DrizzleTransactionScope(env.pool).transactional((tx) =>
				tx.execute(insertProbe("probe-1")),
			),
		).rejects.toThrow();

		await cut;
		expect(env.errorsWithoutListener).toEqual([]);
	});

	it("leaves the pool when the BEGIN gets no answer", async () => {
		env = await openEnvironment({ connectionTimeoutMillis: 1_000 });
		const scope = new DrizzleTransactionScope(env.pool);
		void env.proxy.loseNextReply("BEGIN", "closed");
		await expect(scope.transactional(async () => {})).rejects.toThrow();

		await scope.transactional((tx) => tx.execute(insertProbe("probe-1")));

		expect(await env.isDurable("probe-1")).toBe(true);
	});

	it("leaves the pool when the ROLLBACK gets no answer in time", async () => {
		// The limit also applies to the second transaction, which must meet it on
		// a busy computer.
		env = await openEnvironment({ query_timeout: 1_000 });
		const scope = new DrizzleTransactionScope(env.pool);
		await expect(
			scope.transactional(async (tx) => {
				await tx.execute(insertProbe("probe-1"));
				await tx.execute(sql`SELECT pg_sleep(4)`);
			}),
		).rejects.toThrow();

		await scope.transactional((tx) => tx.execute(insertProbe("probe-2")));

		expect(await env.durableProbes()).toEqual(["probe-2"]);
	});

	it("stays in the pool when the callback rejects and the ROLLBACK succeeds", async () => {
		env = await openEnvironment();
		const rejection = new Error("the domain rejects");

		await expect(
			new DrizzleTransactionScope(env.pool).transactional(async () => {
				throw rejection;
			}),
		).rejects.toBe(rejection);

		expect(env.pool.idleCount).toBe(1);
	});
});

describe("a serialization failure of a Drizzle statement", () => {
	let env: Environment;

	beforeEach(async () => {
		env = await openEnvironment();
	});

	afterEach(() => env.teardown());

	it("is not retried over DrizzleTransactionScope by default", async () => {
		const work = vi.fn(() => failSerialization);
		const run = new RetryingTransactionScope(
			new DrizzleTransactionScope(env.pool),
		).transactional((tx) => tx.execute(work()));

		await expect(run).rejects.toMatchObject({ cause: { code: "40001" } });
		expect(work).toHaveBeenCalledTimes(1);
	});

	it("is retried over DrizzleOnPgTransactionScope", async () => {
		const work = vi
			.fn(() => insertProbe("probe-1"))
			.mockReturnValueOnce(failSerialization);

		await new RetryingTransactionScope(
			new DrizzleOnPgTransactionScope(env.pool),
		).transactional(({ db }) => db.execute(work()));

		expect(work).toHaveBeenCalledTimes(2);
		expect(await env.isDurable("probe-1")).toBe(true);
	});
});

describe("DrizzleOnPgTransactionScope", () => {
	it("does not retry when the callback catches a statement that met transaction_timeout", async () => {
		const env = await openEnvironment();
		const work = vi.fn(async ({ db }: DrizzlePgTransaction) => {
			await db.execute(sql`SET LOCAL transaction_timeout = 200`);
			await db.execute(sql`SELECT pg_sleep(2)`).catch(() => {});
			// The client reports the closed connection after the statement failed.
			await new Promise((resolve) => setTimeout(resolve, 100));
		});

		const failure = await new RetryingTransactionScope(
			new DrizzleOnPgTransactionScope(env.pool),
		)
			.transactional(work)
			.catch((error: unknown) => error);

		expect(classifyDeliveryFailure(failure)).toBe("unknown");
		expect(work).toHaveBeenCalledTimes(1);
		await env.teardown();
	});

	it("recovers with a savepoint when the driver has another error class", async () => {
		const env = await openEnvironment();
		const pool = {
			connect: async () => withForeignErrorClass(await env.pool.connect()),
		};

		await new DrizzleOnPgTransactionScope(pool).transactional(
			async ({ db }) => {
				await db.execute(insertProbe("probe-1"));
				await db.execute(sql`SAVEPOINT before_duplicate`);
				await db.execute(insertProbe("probe-1")).catch(() => {});
				await db.execute(sql`ROLLBACK TO SAVEPOINT before_duplicate`);
			},
		);

		expect(await env.durableProbes()).toEqual(["probe-1"]);
		await env.teardown();
	});

	it.each(["db", "executor"] as const)(
		"refuses a statement of the %s after the transaction ended",
		async (handle) => {
			const env = await openEnvironment();
			const failure = new Error("the callback failed");
			let late: Promise<unknown> | undefined;

			await expect(
				new DrizzleOnPgTransactionScope(env.pool).transactional(
					async ({ db, executor }) => {
						const insertTwo = async () => {
							await db.execute(insertProbe("probe-1"));
							await (handle === "db"
								? db.execute(insertProbe("probe-2"))
								: executor.query("INSERT INTO probe VALUES ('probe-2')"));
						};
						late = insertTwo().catch((error: unknown) => error);
						throw failure;
					},
				),
			).rejects.toBe(failure);

			const refusal = (await late) as Error;
			expect(refusal.cause ?? refusal).toMatchObject({
				code: "TRANSACTION_CLOSED",
			});
			expect(await env.durableProbes()).toEqual([]);
			await env.teardown();
		},
	);

	it("gives a Drizzle write the row count of the driver", async () => {
		const env = await openEnvironment();

		const { rowCount } = await new DrizzleOnPgTransactionScope(
			env.pool,
		).transactional(({ db }) => db.execute(insertProbe("probe-1")));

		expect(rowCount).toBe(1);
		await env.teardown();
	});

	it.each([
		["resolves", async () => {}],
		[
			"runs a statement of the executor",
			async (executor: PgQueryExecutor) => {
				await executor.query("SELECT 1");
			},
		],
	] as const)(
		"does not retry when the callback catches a lost Drizzle statement and %s",
		async (_name, afterLoss) => {
			const env = await openEnvironment();
			const work = vi.fn(async ({ db, executor }: DrizzlePgTransaction) => {
				await db.execute(insertProbe("probe-1"));
				env.proxy.cutOpenConnections("closed");
				await db.execute(insertProbe("probe-2")).catch(() => {});
				await afterLoss(executor);
			});

			const failure = await new RetryingTransactionScope(
				new DrizzleOnPgTransactionScope(env.pool),
			)
				.transactional(work)
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({ code: "PG_ROLLBACK_FAILED" });
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
			expect(work).toHaveBeenCalledTimes(1);
			await env.teardown();
		},
	);

	it.each(losses)(
		"rejects with PgRollbackFailedError when the socket is %s under a Drizzle statement",
		async (loss) => {
			const env = await openEnvironment();
			const run = new DrizzleOnPgTransactionScope(env.pool).transactional(
				async ({ db }) => {
					await db.execute(insertProbe("probe-1"));
					env.proxy.cutOpenConnections(loss);
					await db.execute(insertProbe("probe-2"));
				},
			);

			await expect(run).rejects.toMatchObject({ code: "PG_ROLLBACK_FAILED" });
			expect(await env.durableProbes()).toEqual([]);
			await env.teardown();
		},
	);

	describe.each(losses)("contract suite with a socket that is %s", (loss) => {
		const tests = createTransactionScopeContractTests({
			createEnvironment: async () => {
				const env = await openEnvironment();
				return {
					scope: new DrizzleOnPgTransactionScope(env.pool),
					write: async ({ db }, id) => {
						await db.execute(insertProbe(id));
					},
					isDurable: env.isDurable,
					loseNextCommitReply: () => {
						void env.proxy.loseNextReply("COMMIT", loss);
					},
					teardown: env.teardown,
				};
			},
			providesLostCommitReply: true,
		});

		for (const test of tests) {
			(test.skipped ? it.skip : it)(test.name, test.run);
		}
	});

	it("does not run the work again after a lost COMMIT reply when Drizzle recovered from a failure of the executor", async () => {
		const env = await openEnvironment();
		const reports: unknown[] = [];
		void env.proxy.loseNextReply("COMMIT", "closed");
		const work = vi.fn(async ({ db, executor }: DrizzlePgTransaction) => {
			await db.execute(sql`SAVEPOINT remote`);
			// An error of a remote server, for example through postgres_fdw.
			await executor
				.query(
					"DO $$ BEGIN RAISE EXCEPTION 'remote' USING ERRCODE = '57P01'; END $$",
				)
				.catch(() => {});
			await db.execute(sql`ROLLBACK TO SAVEPOINT remote`);
			await db.execute(insertProbe(`probe-${work.mock.calls.length}`));
		});

		const failure = await new RetryingTransactionScope(
			new DrizzleOnPgTransactionScope(env.pool),
		)
			.transactional(work, {
				onNotCommitted: (transaction) => {
					reports.push(transaction);
				},
			})
			.catch((error: unknown) => error);

		expect(await env.durableProbes()).toEqual(["probe-1"]);
		expect(reports).toEqual([]);
		expect(failure).toMatchObject({ code: "PG_COMMIT_OUTCOME_UNKNOWN" });
		await env.teardown();
	});

	it("rejects when the callback catches a failed statement", async () => {
		const env = await openEnvironment();
		const reports: unknown[] = [];
		const work = async ({ db }: DrizzlePgTransaction) => {
			await db.execute(insertProbe("probe-1"));
			await db.execute(insertProbe("probe-1")).catch(() => {});
			return "result";
		};
		const run = new DrizzleOnPgTransactionScope(env.pool).transactional(work, {
			onNotCommitted: (transaction) => {
				reports.push(transaction);
			},
		});

		await expect(run).rejects.toMatchObject({ code: "PG_COMMIT_ROLLED_BACK" });
		expect(reports).toEqual([{ callback: work, result: "result" }]);
		await env.teardown();
	});
});

describe.each(scopes)(
	"a lost COMMIT reply behind an idempotency key, with %s",
	(_name, { open, statesCommitOutcome, failureOf }) => {
		const queue = "probe-jobs";
		let running: RunningPgBoss;
		let env: Environment;

		beforeAll(async () => {
			running = await startPgBoss();
			await running.boss.createQueue(queue);
		});

		afterAll(() => running.teardown());

		beforeEach(async () => {
			env = await openEnvironment();
		});

		afterEach(async () => {
			await env.teardown();
			await running.boss.deleteAllJobs(queue);
		});

		/** One write and one job in the transaction. */
		const writeProbeAndJob = async (tx: PgQueryExecutor) => {
			await tx.query("INSERT INTO probe VALUES ($1)", ["probe-1"]);
			await running.boss.send(queue, { probe: 1 }, { db: onExecutor(tx) });
			return "written";
		};
		const request = { key: "command-1", fingerprint: "command-1" };

		const entryPoints: [
			string,
			(
				scope: TransactionScope<PgQueryExecutor>,
				work: typeof writeProbeAndJob,
			) => Promise<{ replayed: boolean; result: string }>,
		][] = [
			[
				"withIdempotentCommit",
				(scope, work) =>
					withIdempotentCommit(
						{
							scope,
							outbox: outboxWriterAcceptingEventLoss(),
							idempotency: new PgIdempotencyStore(),
						},
						request,
						work,
					),
			],
			[
				"IdempotentUnitOfWork",
				(scope, work) => {
					let transaction: PgQueryExecutor;
					return new IdempotentUnitOfWork({
						scope: withExecutor(scope, (tx) => {
							transaction = tx;
							return tx;
						}),
						outbox: outboxWriterAcceptingEventLoss(),
						idempotency: new PgIdempotencyStore(),
						repositories: {},
					}).run(request, () => work(transaction));
				},
			],
		];

		it.each(
			entryPoints.flatMap(([name, run]) =>
				losses.map((loss) => [name, loss, run] as const),
			),
		)(
			"%s does not retry when the socket is %s, and the same key gives one write and one job",
			async (entryPoint, loss, run) => {
				const work = vi.fn(writeProbeAndJob);
				const scope = new RetryingTransactionScope(open(env.pool));
				const cut = env.proxy.loseNextReply("COMMIT", loss);

				const failure = await run(scope, work).then(
					() => expect.unreachable("the run did not reject"),
					(error: unknown) => error,
				);

				await cut;
				expect(work).toHaveBeenCalledTimes(1);
				if (entryPoint === "IdempotentUnitOfWork") {
					expect(failure).toMatchObject({
						code: "COMMIT_FAILED",
						commitOutcome: "unknown",
					});
				} else if (statesCommitOutcome) {
					expect(failure).toMatchObject({ commitOutcome: "unknown" });
				} else {
					expect(failure).not.toHaveProperty("commitOutcome");
				}
				expect(rootMessageOf(failure)).toMatch(
					failureOf === "commit"
						? /Connection terminated unexpectedly|ECONNRESET/
						: /not queryable/,
				);

				expect(await run(scope, work)).toEqual({
					replayed: true,
					result: "written",
				});
				expect(work).toHaveBeenCalledTimes(1);
				expect(await env.durableProbes()).toEqual(["probe-1"]);
				expect(await running.boss.findJobs(queue)).toHaveLength(1);
				expect(env.errorsWithoutListener).toEqual([]);
			},
		);
	},
);

function rootMessageOf(error: unknown): string {
	let root = error as Error;
	while (root.cause instanceof Error) root = root.cause;
	return root.message;
}

/** A native client, or one from a second copy of pg, has another error class. */
function withForeignErrorClass(client: PoolClient): PoolClient {
	return new Proxy(client, {
		get: (target, property) => {
			const member = Reflect.get(target, property);
			if (typeof member !== "function") return member;
			if (property !== "query") return member.bind(target);
			return async (...statement: unknown[]) => {
				try {
					return await Reflect.apply(member, target, statement);
				} catch (failure) {
					const { message, code, severity } = failure as DatabaseError;
					throw Object.assign(new Error(message), { code, severity });
				}
			};
		},
	});
}
