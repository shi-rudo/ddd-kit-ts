import { type AddressInfo, createServer } from "node:net";
import {
	classifyDeliveryFailure,
	DomainError,
	InfrastructureError,
	KitWiringError,
	nearestRetryableMarker,
	outboxWriterAcceptingEventLoss,
	RetryingTransactionScope,
	type TransactionScope,
	UnitOfWork,
	withIdempotentCommit,
} from "@shirudo/ddd-kit";
import { InMemoryLeasedIdempotencyStore } from "@shirudo/ddd-kit/testing";
import { Pool, type PoolClient } from "pg";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	inject,
	it,
	vi,
} from "vite-plus/test";
import {
	type IsolatedSchema,
	openIsolatedSchema,
} from "../test/isolated-schema";
import { countRoundTrips } from "../test/round-trips";
import {
	PgCommitConstraintViolationError,
	PgCommitOutcomeUnknownError,
	PgCommitRolledBackError,
	PgConnectionLostError,
	PgConnectionUnavailableError,
	PgRetryableTransactionFailureError,
	PgRollbackFailedError,
} from "./pg-errors";
import type { PgQueryExecutor } from "./pg-query-executor";
import { type PgClientPool, PgTransactionScope } from "./pg-transaction-scope";

/** A pool with a client that rejects one statement, for failures a test cannot provoke. */
function poolRejecting(statement: string, failure: Error) {
	const client = {
		query: vi.fn(async (text: string) => {
			if (text === statement) throw failure;
			return { command: text, rows: [] };
		}),
		on: vi.fn(),
		off: vi.fn(),
		release: vi.fn(),
	};
	return {
		client,
		pool: { connect: async () => client as unknown as PoolClient },
	};
}

/**
 * A pool whose connection fails after PostgreSQL ran the `COMMIT`, so the
 * answer does not arrive.
 */
function poolLosingTheAnswerToCommit(
	pool: PgClientPool,
	failure: Error,
): PgClientPool {
	return {
		connect: async () => {
			const client = await pool.connect();
			const query = client.query.bind(client) as (
				...statement: unknown[]
			) => Promise<unknown>;
			return Object.assign(client, {
				query: (...statement: unknown[]) =>
					statement[0] === "COMMIT"
						? query("COMMIT").then(() => {
								throw failure;
							})
						: query(...statement),
			});
		},
	};
}

/** A unit of work whose scope runs `statement` before the work. */
function unitOfWorkAfterStatement(
	scope: PgTransactionScope,
	statement: string,
) {
	const scopeWithStatement: TransactionScope<PgQueryExecutor> = {
		transactional: (work) =>
			scope.transactional(async (executor) => {
				await executor.query(statement).catch(() => {});
				return work(executor);
			}),
	};
	return new UnitOfWork({
		scope: scopeWithStatement,
		outbox: outboxWriterAcceptingEventLoss(),
		repositories: {},
	});
}

/**
 * The wiring error that the kit raises with the driver error as its cause when
 * the `mapError` function of a repository definition throws.
 */
function wiringErrorWithCause(cause: unknown): KitWiringError {
	return new KitWiringError({
		code: "REPOSITORY_ERROR_MAPPING_FAILED",
		message: "The mapError function of the repository definition threw.",
		cause,
	});
}

/** Counts the round trips of the one connection that `pool` gives. */
function countingRoundTrips(pool: PgClientPool) {
	let roundTrips = () => 0;
	return {
		pool: {
			connect: async () => {
				const client = await pool.connect();
				roundTrips = countRoundTrips(client);
				return client;
			},
		},
		roundTrips: () => roundTrips(),
	};
}

describe("PgTransactionScope", () => {
	let database: IsolatedSchema;
	let scope: PgTransactionScope;

	beforeEach(async () => {
		database = await openIsolatedSchema();
		scope = new PgTransactionScope(database.pool);
		await database.pool.query(
			"CREATE TABLE counter (id int PRIMARY KEY, value int NOT NULL)",
		);
		await database.pool.query("INSERT INTO counter VALUES (1, 0), (2, 0)");
	});

	afterEach(() => database.teardown());

	const counterValue = async (id: number) => {
		const { rows } = await database.pool.query(
			"SELECT value FROM counter WHERE id = $1",
			[id],
		);
		return rows[0].value;
	};
	const increment = (executor: PgQueryExecutor, id: number) =>
		executor.query("UPDATE counter SET value = value + 1 WHERE id = $1", [id]);

	it("commits the work of a resolved callback and returns its result", async () => {
		const result = await scope.transactional(async (executor) => {
			await increment(executor, 1);
			return "done";
		});

		expect(result).toBe("done");
		expect(await counterValue(1)).toBe(1);
	});

	it("rolls back the work of a rejected callback and rejects with the same error", async () => {
		const failure = new Error("the work failed");

		await expect(
			scope.transactional(async (executor) => {
				await increment(executor, 1);
				throw failure;
			}),
		).rejects.toBe(failure);

		expect(await counterValue(1)).toBe(0);
	});

	it("runs the statements that the callback starts together in call order", async () => {
		const [, read] = await scope.transactional((executor) =>
			Promise.all([
				increment(executor, 1),
				executor.query<{ value: number }>(
					"SELECT value FROM counter WHERE id = 1",
				),
			]),
		);

		expect(read.rows).toEqual([{ value: 1 }]);
		expect(await counterValue(1)).toBe(1);
	});

	it("rolls back after the statements that the callback started together, when one of them fails", async () => {
		await expect(
			scope.transactional((executor) =>
				Promise.all([
					executor.query("SELECT value FROM missing_table"),
					increment(executor, 1),
				]),
			),
		).rejects.toMatchObject({ code: "42P01" });

		expect(await counterValue(1)).toBe(0);
	});

	it("returns the connection to the pool after a commit and after a rollback", async () => {
		const single = await openIsolatedSchema({ max: 1 });
		const singleScope = new PgTransactionScope(single.pool);

		await singleScope.transactional((executor) => executor.query("SELECT 1"));
		await expect(
			singleScope.transactional(async (executor) => {
				await executor.query("SELECT 1");
				throw new Error("the work failed");
			}),
		).rejects.toThrow("the work failed");
		const { rows } = await singleScope.transactional((executor) =>
			executor.query("SELECT 'still open' AS state"),
		);

		expect(rows).toEqual([{ state: "still open" }]);
		await single.teardown();
	});

	const backendPid = (executor: PgQueryExecutor) =>
		executor
			.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
			.then(({ rows }) => rows[0]?.pid);

	it("keeps the connection open after a rollback", async () => {
		const single = await openIsolatedSchema({ max: 1 });
		const singleScope = new PgTransactionScope(single.pool);
		let pidOfRollback: number | undefined;

		await singleScope
			.transactional(async (executor) => {
				pidOfRollback = await backendPid(executor);
				throw new Error("the work failed");
			})
			.catch(() => {});
		const pidAfter = await singleScope.transactional(backendPid);

		expect(pidAfter).toBe(pidOfRollback);
		await single.teardown();
	});

	describe("the BEGIN of the transaction", () => {
		it("goes to PostgreSQL in one round trip with a first statement that has values", async () => {
			const counted = countingRoundTrips(database.pool);

			await new PgTransactionScope(counted.pool).transactional((executor) =>
				increment(executor, 1),
			);

			expect(counted.roundTrips()).toBe(2);
			expect(await counterValue(1)).toBe(1);
		});

		it("goes to PostgreSQL once when the callback starts statements together", async () => {
			const counted = countingRoundTrips(database.pool);

			await new PgTransactionScope(counted.pool).transactional((executor) =>
				Promise.all([increment(executor, 1), increment(executor, 2)]),
			);

			expect(counted.roundTrips()).toBe(3);
			expect(await counterValue(1)).toBe(1);
			expect(await counterValue(2)).toBe(1);
		});

		it("opens the transaction for a first statement that the callback does not await", async () => {
			await scope.transactional(async (executor) => {
				void increment(executor, 1);
			});

			expect(await counterValue(1)).toBe(1);
		});

		it("opens the transaction for a first statement with values that fails", async () => {
			const single = await openIsolatedSchema({ max: 1 });
			const singleScope = new PgTransactionScope(single.pool);

			await expect(
				singleScope.transactional((executor) =>
					executor.query("SELECT 1 / $1::int", [0]),
				),
			).rejects.toMatchObject({ code: "22012" });
			const { rows } = await singleScope.transactional((executor) =>
				executor.query("SELECT 'rolled back' AS state"),
			);

			expect(rows).toEqual([{ state: "rolled back" }]);
			await single.teardown();
		});

		it("goes to PostgreSQL alone before a first statement without values", async () => {
			const counted = countingRoundTrips(database.pool);

			await new PgTransactionScope(counted.pool).transactional((executor) =>
				executor.query("UPDATE counter SET value = value + 1 WHERE id = 1"),
			);

			expect(counted.roundTrips()).toBe(3);
			expect(await counterValue(1)).toBe(1);
		});

		it("goes to PostgreSQL alone on a client that is not the JavaScript client of pg", async () => {
			const { client, pool } = poolRejecting(
				"a statement that this test does not send",
				new Error(),
			);

			await new PgTransactionScope(pool).transactional((executor) =>
				increment(executor, 1),
			);

			expect(client.query.mock.calls.map(([text]) => text)).toEqual([
				"BEGIN",
				"UPDATE counter SET value = value + 1 WHERE id = $1",
				"COMMIT",
			]);
		});

		it("does not go to PostgreSQL when the callback resolves without a statement", async () => {
			const counted = countingRoundTrips(database.pool);

			const result = await new PgTransactionScope(counted.pool).transactional(
				async () => "done",
			);

			expect(result).toBe("done");
			expect(counted.roundTrips()).toBe(0);
		});

		it("does not go to PostgreSQL when the callback rejects without a statement", async () => {
			const counted = countingRoundTrips(database.pool);
			const failure = new Error("the work failed");

			await expect(
				new PgTransactionScope(counted.pool).transactional(async () => {
					throw failure;
				}),
			).rejects.toBe(failure);

			expect(counted.roundTrips()).toBe(0);
		});
	});

	describe("a BEGIN that PostgreSQL did not confirm", () => {
		const beginFailure = new Error("the BEGIN failed");
		const statementsOf = (client: {
			query: { mock: { calls: unknown[][] } };
		}) => client.query.mock.calls.map(([text]) => text);

		it("rejects with the failure of the BEGIN and destroys the connection", async () => {
			const { client, pool } = poolRejecting("BEGIN", beginFailure);

			await expect(
				new PgTransactionScope(pool).transactional((executor) =>
					increment(executor, 1),
				),
			).rejects.toBe(beginFailure);

			expect(statementsOf(client)).toEqual(["BEGIN"]);
			expect(client.release).toHaveBeenCalledWith(true);
		});

		it("rejects with the failure of the BEGIN when the callback caught it", async () => {
			const { client, pool } = poolRejecting("BEGIN", beginFailure);

			await expect(
				new PgTransactionScope(pool).transactional(async (executor) => {
					await increment(executor, 1).catch(() => {});
					return "done";
				}),
			).rejects.toBe(beginFailure);

			expect(statementsOf(client)).toEqual(["BEGIN"]);
			expect(client.release).toHaveBeenCalledWith(true);
		});

		it("rejects with the failure of the callback when the callback rejects", async () => {
			const { client, pool } = poolRejecting("BEGIN", beginFailure);
			const workFailure = new Error("the work failed", { cause: beginFailure });

			await expect(
				new PgTransactionScope(pool).transactional(async (executor) => {
					await increment(executor, 1).catch(() => {});
					throw workFailure;
				}),
			).rejects.toBe(workFailure);

			expect(statementsOf(client)).toEqual(["BEGIN"]);
			expect(client.release).toHaveBeenCalledWith(true);
		});

		it("reaches UnitOfWork as the failure of the work, and not as a RollbackError", async () => {
			const { pool } = poolRejecting("BEGIN", beginFailure);
			const scope = new PgTransactionScope(pool);
			const workFailure = new Error("the work failed", { cause: beginFailure });
			const scopeWithFailedStatement: TransactionScope<PgQueryExecutor> = {
				transactional: (work) =>
					scope.transactional(async (executor) => {
						await executor.query("SELECT 1").catch(() => {});
						return work(executor);
					}),
			};
			const unitOfWork = new UnitOfWork({
				scope: scopeWithFailedStatement,
				outbox: outboxWriterAcceptingEventLoss(),
				repositories: {},
			});

			await expect(
				unitOfWork.run(async () => {
					throw workFailure;
				}),
			).rejects.toBe(workFailure);
		});

		it("rejects each statement of the callback and sends none of them", async () => {
			const { client, pool } = poolRejecting("BEGIN", beginFailure);
			let statements: PromiseSettledResult<unknown>[] = [];

			await new PgTransactionScope(pool)
				.transactional(async (executor) => {
					statements = await Promise.allSettled([
						increment(executor, 1),
						increment(executor, 2),
					]);
					statements.push(
						...(await Promise.allSettled([increment(executor, 1)])),
					);
				})
				.catch(() => {});

			expect(statements).toEqual([
				{ status: "rejected", reason: beginFailure },
				{ status: "rejected", reason: beginFailure },
				{ status: "rejected", reason: beginFailure },
			]);
			expect(statementsOf(client)).toEqual(["BEGIN"]);
		});

		it("destroys the connection when the first statement fails before the answer to the BEGIN", async () => {
			const single = await openIsolatedSchema({ max: 1, query_timeout: 50 });

			const failure = await new PgTransactionScope(single.pool)
				.transactional((executor) =>
					executor.query("SELECT pg_sleep($1)", [0.3]),
				)
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({ message: "Query read timeout" });
			expect(single.pool.totalCount).toBe(0);
			await single.teardown();
		});
	});

	describe("the isolation level", () => {
		const isolationOf = (executor: PgQueryExecutor) =>
			executor
				.query<{ level: string }>(
					"SELECT current_setting('transaction_isolation') AS level",
				)
				.then(({ rows }) => rows[0]?.level);

		it("begins the transaction at the level of its options", async () => {
			const serializable = await openIsolatedSchema({
				defaultTransactionIsolation: "serializable",
			});

			const level = await new PgTransactionScope(serializable.pool, {
				isolationLevel: "read committed",
			}).transactional(isolationOf);

			expect(level).toBe("read committed");
			await serializable.teardown();
		});

		it("keeps the default level of the database without an option", async () => {
			const serializable = await openIsolatedSchema({
				defaultTransactionIsolation: "serializable",
			});

			const level = await new PgTransactionScope(
				serializable.pool,
			).transactional(isolationOf);

			expect(level).toBe("serializable");
			await serializable.teardown();
		});

		it("rejects an unknown level when it is constructed", () => {
			expect(
				() =>
					new PgTransactionScope(database.pool, {
						isolationLevel: "snapshot" as "serializable",
					}),
			).toThrow(RangeError);
		});
	});

	describe("a COMMIT that PostgreSQL answered with a failure", () => {
		it("returns the connection to the pool after a constraint fails at the COMMIT", async () => {
			const single = await openIsolatedSchema({ max: 1 });
			await single.pool.query(
				"CREATE TABLE ticket (id int UNIQUE DEFERRABLE INITIALLY DEFERRED)",
			);
			const singleScope = new PgTransactionScope(single.pool);
			let pidOfFailedCommit: number | undefined;

			const failure = await singleScope
				.transactional(async (executor) => {
					pidOfFailedCommit = await backendPid(executor);
					await executor.query("INSERT INTO ticket VALUES (1), (1)");
				})
				.catch((error: unknown) => error);
			const pidAfter = await singleScope.transactional(backendPid);

			expect(failure).toBeInstanceOf(PgCommitConstraintViolationError);
			expect(failure).toMatchObject({
				code: "PG_COMMIT_CONSTRAINT_VIOLATION",
				commitOutcome: "not-committed",
				retryable: false,
				sqlState: "23505",
				constraint: "ticket_id_key",
				cause: { code: "23505", constraint: "ticket_id_key" },
			});
			expect(pidAfter).toBe(pidOfFailedCommit);
			await single.teardown();
		});

		it("returns the connection to the pool after a COMMIT that rolled back", async () => {
			const single = await openIsolatedSchema({ max: 1 });
			const singleScope = new PgTransactionScope(single.pool);
			let pidOfFailedCommit: number | undefined;

			const failure = await singleScope
				.transactional(async (executor) => {
					pidOfFailedCommit = await backendPid(executor);
					await executor.query("SELECT 1 / 0").catch(() => {});
				})
				.catch((error: unknown) => error);
			const pidAfter = await singleScope.transactional(backendPid);

			expect(failure).toBeInstanceOf(PgCommitRolledBackError);
			expect(pidAfter).toBe(pidOfFailedCommit);
			await single.teardown();
		});

		it.each([
			["returns", "ERROR", "23505", false],
			["destroys", "FATAL", "57P01", true],
			["destroys", "PANIC", "XX000", true],
			["destroys", "FEHLER", "23505", true],
			["destroys", "ВАЖНО", "57P01", true],
		] as const)(
			"%s the connection after the severity %s and rejects with the answer",
			async (_action, severity, code, destroyed) => {
				const answer = Object.assign(new Error("the answer"), {
					code,
					severity,
				});
				const { client, pool } = poolRejecting("COMMIT", answer);

				const failure = await new PgTransactionScope(pool)
					.transactional((executor) => executor.query("SELECT 1"))
					.catch((error: unknown) => error);

				expect(failure).toBe(answer);
				expect(client.release.mock.calls).toEqual([[destroyed]]);
			},
		);
	});

	describe("a COMMIT that PostgreSQL did not answer", () => {
		const lostAnswer = new Error("Connection terminated unexpectedly");

		it("rejects with an unknown commit outcome and keeps the driver error", async () => {
			const { pool } = poolRejecting("COMMIT", lostAnswer);

			const failure = await new PgTransactionScope(pool)
				.transactional((executor) => executor.query("SELECT 1"))
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(PgCommitOutcomeUnknownError);
			expect(failure).toMatchObject({
				code: "PG_COMMIT_OUTCOME_UNKNOWN",
				commitOutcome: "unknown",
				retryable: false,
				cause: lostAnswer,
			});
		});

		it("rejects with an unknown commit outcome when the transaction is durable", async () => {
			const scopeWithoutAnswer = new PgTransactionScope(
				poolLosingTheAnswerToCommit(database.pool, lostAnswer),
			);

			const failure = await scopeWithoutAnswer
				.transactional((executor) => increment(executor, 1))
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({
				code: "PG_COMMIT_OUTCOME_UNKNOWN",
				commitOutcome: "unknown",
			});
			expect(await counterValue(1)).toBe(1);
		});

		it.each([
			["closes without a code", lostAnswer],
			[
				"is reset",
				Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
			],
		])("destroys the connection when the socket %s", async (_loss, loss) => {
			const { client, pool } = poolRejecting("COMMIT", loss);

			const failure = await new PgTransactionScope(pool)
				.transactional((executor) => executor.query("SELECT 1"))
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(PgCommitOutcomeUnknownError);
			expect(client.release).toHaveBeenCalledWith(true);
		});
	});

	describe("the commit outcome that UnitOfWork reports", () => {
		it("is unknown after a COMMIT without an answer", async () => {
			const lostAnswer = new Error("Connection terminated unexpectedly");
			const { pool } = poolRejecting("COMMIT", lostAnswer);
			const unitOfWork = unitOfWorkAfterStatement(
				new PgTransactionScope(pool),
				"SELECT 1",
			);

			await expect(unitOfWork.run(async () => {})).rejects.toMatchObject({
				code: "COMMIT_FAILED",
				commitOutcome: "unknown",
				cause: { code: "PG_COMMIT_OUTCOME_UNKNOWN", cause: lostAnswer },
			});
		});

		it("is not-committed after a COMMIT that rolled back", async () => {
			const unitOfWork = unitOfWorkAfterStatement(scope, "SELECT 1 / 0");

			await expect(unitOfWork.run(async () => {})).rejects.toMatchObject({
				code: "COMMIT_FAILED",
				commitOutcome: "not-committed",
				cause: { code: "PG_COMMIT_ROLLED_BACK" },
			});
		});

		it("is not-committed after a serialization failure at the COMMIT", async () => {
			const serializationFailure = Object.assign(
				new Error("could not serialize"),
				{ code: "40001", severity: "ERROR" },
			);
			const { pool } = poolRejecting("COMMIT", serializationFailure);
			const unitOfWork = unitOfWorkAfterStatement(
				new PgTransactionScope(pool),
				"SELECT 1",
			);

			await expect(unitOfWork.run(async () => {})).rejects.toMatchObject({
				code: "COMMIT_FAILED",
				commitOutcome: "not-committed",
				retryable: true,
				cause: {
					code: "PG_RETRYABLE_TRANSACTION_FAILURE",
					commitOutcome: "not-committed",
				},
			});
		});
	});

	describe("the commit outcome after a constraint that fails at the COMMIT", () => {
		const createTicket = () =>
			database.pool.query(
				"CREATE TABLE ticket (id int UNIQUE DEFERRABLE INITIALLY DEFERRED)",
			);

		it("is not-committed for a constraint of this database", async () => {
			await createTicket();
			const unitOfWork = unitOfWorkAfterStatement(
				scope,
				"INSERT INTO ticket VALUES (1), (1)",
			);

			await expect(unitOfWork.run(async () => {})).rejects.toMatchObject({
				code: "COMMIT_FAILED",
				commitOutcome: "not-committed",
				retryable: false,
				cause: { code: "PG_COMMIT_CONSTRAINT_VIOLATION" },
			});
		});

		it("stays unknown for a constraint of a foreign server, because another foreign server possibly committed", async () => {
			// postgres_fdw passes on the SQLSTATE, and not the name of the constraint.
			const { pool } = poolRejecting(
				"COMMIT",
				Object.assign(new Error("duplicate key value"), {
					code: "23505",
					severity: "ERROR",
					where: "remote SQL command: COMMIT TRANSACTION",
				}),
			);
			const onNotCommitted = vi.fn();
			const unitOfWork = unitOfWorkAfterStatement(
				new PgTransactionScope(pool),
				"SELECT 1",
			);

			await new PgTransactionScope(pool)
				.transactional((executor) => executor.query("SELECT 1"), {
					onNotCommitted,
				})
				.catch(() => {});

			expect(onNotCommitted).not.toHaveBeenCalled();
			await expect(unitOfWork.run(async () => {})).rejects.toMatchObject({
				code: "COMMIT_FAILED",
				commitOutcome: "unknown",
				cause: { code: "23505" },
			});
		});

		it("lets a later run take the leased key", async () => {
			await createTicket();
			const idempotency = new InMemoryLeasedIdempotencyStore<PgQueryExecutor>();
			const insertTickets = (values: string) =>
				withIdempotentCommit(
					{
						scope,
						outbox: outboxWriterAcceptingEventLoss(),
						idempotency,
						reconcileIdempotency: async () => "unknown" as const,
					},
					{ key: "ticket", fingerprint: "1" },
					async (executor) => {
						await executor.query(`INSERT INTO ticket VALUES ${values}`);
						return "inserted";
					},
				);

			const failure = await insertTickets("(1), (1)").catch(
				(error: unknown) => error,
			);
			const outcome = await insertTickets("(1)");

			expect(failure).toMatchObject({ commitOutcome: "not-committed" });
			expect(outcome).toEqual({ replayed: false, result: "inserted" });
		});
	});

	describe("the call of onNotCommitted", () => {
		/** The values that the scope reports for one transaction. */
		const reportsOf = async (
			reportingScope: PgTransactionScope,
			work: (executor: PgQueryExecutor) => Promise<unknown>,
		) => {
			const reports: unknown[] = [];
			await reportingScope
				.transactional(work, {
					onNotCommitted: ({ callback, result }) => {
						expect(callback).toBe(work);
						reports.push(result);
					},
				})
				.catch(() => {});
			return reports;
		};
		const selectsOne = async (executor: PgQueryExecutor) => {
			await executor.query("SELECT 1");
			return "result";
		};

		it("names the result of the callback after a COMMIT that rolled back", async () => {
			const reports = await reportsOf(scope, async (executor) => {
				await executor.query("SELECT 1 / 0").catch(() => {});
				return "result";
			});

			expect(reports).toEqual(["result"]);
		});

		it("names the result of the callback after a serialization failure at the COMMIT", async () => {
			const { pool } = poolRejecting(
				"COMMIT",
				Object.assign(new Error("could not serialize"), {
					code: "40001",
					severity: "ERROR",
				}),
			);

			expect(await reportsOf(new PgTransactionScope(pool), selectsOne)).toEqual(
				["result"],
			);
		});

		it("names the result of the callback when the connection failed after its last statement", async () => {
			const client = await database.pool.connect();
			const reports = await reportsOf(
				new PgTransactionScope({ connect: async () => client }),
				async (executor) => {
					const pid = await backendPid(executor);
					// The scope must know of the loss before it sends the COMMIT.
					const lossReported = new Promise((resolve) => {
						client.once("error", resolve);
					});
					await database.pool.query("SELECT pg_terminate_backend($1)", [pid]);
					await lossReported;
					return "result";
				},
			);

			expect(reports).toEqual(["result"]);
		});

		it("does not come when the callback caught a BEGIN that failed without a lost connection", async () => {
			const { pool } = poolRejecting("BEGIN", new Error("no BEGIN"));

			const reports = await reportsOf(
				new PgTransactionScope(pool),
				async (executor) => {
					await executor.query("SELECT 1").catch(() => {});
					return "result";
				},
			);

			expect(reports).toEqual([]);
		});

		it("does not come when the callback caught a statement that possibly ran outside of a transaction", async () => {
			const client = await database.pool.connect();
			// A version of pg whose client reports no open transaction.
			Object.assign(client, { getTransactionStatus: () => "I" });

			const reports = await reportsOf(
				new PgTransactionScope({ connect: async () => client }),
				async (executor) => {
					const failure = await executor
						.query("UPDATE counter SET value = $1 WHERE id = 1", [7])
						.catch((error: unknown) => error);
					expect(failure).toMatchObject({ code: "PG_TRANSACTION_NOT_OPEN" });
					return "result";
				},
			);

			expect(reports).toEqual([]);
		});

		it("does not come after a COMMIT without an answer", async () => {
			const { pool } = poolRejecting(
				"COMMIT",
				new Error("Connection terminated unexpectedly"),
			);

			expect(await reportsOf(new PgTransactionScope(pool), selectsOne)).toEqual(
				[],
			);
		});

		it("does not come after a commit, after a rejected callback, or without a connection", async () => {
			const refusing = new PgTransactionScope({
				connect: async () => {
					throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
				},
			});

			expect(await reportsOf(scope, selectsOne)).toEqual([]);
			expect(
				await reportsOf(scope, async () => {
					throw new Error("the work failed");
				}),
			).toEqual([]);
			expect(await reportsOf(refusing, selectsOne)).toEqual([]);
		});

		it("lets RetryingTransactionScope run a command with a leased key again", async () => {
			let commits = 0;
			const failsFirstCommit: PgClientPool = {
				connect: async () => {
					const client = await database.pool.connect();
					const query = client.query.bind(client) as (
						...statement: unknown[]
					) => Promise<unknown>;
					return new Proxy(client, {
						get(target, name) {
							if (name !== "query") {
								const member = Reflect.get(target, name);
								return typeof member === "function"
									? member.bind(target)
									: member;
							}
							return async (...statement: unknown[]) => {
								if (statement[0] !== "COMMIT" || ++commits > 1) {
									return query(...statement);
								}
								await query("ROLLBACK");
								throw Object.assign(new Error("could not serialize"), {
									code: "40001",
									severity: "ERROR",
								});
							};
						},
					});
				},
			};

			const outcome = await withIdempotentCommit(
				{
					scope: new RetryingTransactionScope(
						new PgTransactionScope(failsFirstCommit),
						{ sleep: async () => {} },
					),
					outbox: outboxWriterAcceptingEventLoss(),
					idempotency: new InMemoryLeasedIdempotencyStore<PgQueryExecutor>(),
					reconcileIdempotency: async () => "unknown" as const,
				},
				{ key: "increment", fingerprint: "1" },
				async (executor) => {
					await increment(executor, 1);
					return "incremented";
				},
			);

			expect(outcome).toEqual({ replayed: false, result: "incremented" });
			expect(await counterValue(1)).toBe(1);
		});
	});

	describe("a failure that a new attempt can resolve", () => {
		/** Loses the race of a REPEATABLE READ update once, which gives SQLSTATE 40001. */
		const loseSerializationRace = async (executor: PgQueryExecutor) => {
			await executor.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
			await executor.query("SELECT value FROM counter WHERE id = 1");
			await database.pool.query(
				"UPDATE counter SET value = value + 1 WHERE id = 1",
			);
			await increment(executor, 1);
		};

		it("marks a serialization failure as retryable and keeps the driver error", async () => {
			const failure = await scope
				.transactional(loseSerializationRace)
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(PgRetryableTransactionFailureError);
			expect(failure).toMatchObject({
				code: "PG_RETRYABLE_TRANSACTION_FAILURE",
				sqlState: "40001",
				retryable: true,
				cause: { code: "40001" },
			});
			expect(nearestRetryableMarker(failure)).toBe(true);
		});

		it("marks a deadlock as retryable", async () => {
			let lockedByFirst!: () => void;
			const firstHasLock = new Promise<void>((resolve) => {
				lockedByFirst = resolve;
			});
			let lockedBySecond!: () => void;
			const secondHasLock = new Promise<void>((resolve) => {
				lockedBySecond = resolve;
			});

			const results = await Promise.allSettled([
				scope.transactional(async (executor) => {
					await executor.query("SET LOCAL deadlock_timeout = '10ms'");
					await increment(executor, 1);
					lockedByFirst();
					await secondHasLock;
					await increment(executor, 2);
				}),
				scope.transactional(async (executor) => {
					await executor.query("SET LOCAL deadlock_timeout = '10ms'");
					await increment(executor, 2);
					lockedBySecond();
					await firstHasLock;
					await increment(executor, 1);
				}),
			]);

			const rejected = results.filter((result) => result.status === "rejected");
			expect(rejected).toHaveLength(1);
			expect(rejected[0]).toMatchObject({
				reason: { sqlState: "40P01", retryable: true },
			});
		});

		it("marks a deadlock in a deferred trigger at the COMMIT as retryable", async () => {
			await database.pool.query(`
				CREATE TABLE ticket (id int);
				CREATE FUNCTION fail_with_deadlock() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
				END $$;
				CREATE CONSTRAINT TRIGGER fail_with_deadlock AFTER INSERT ON ticket
					DEFERRABLE INITIALLY DEFERRED
					FOR EACH ROW EXECUTE FUNCTION fail_with_deadlock();
			`);

			const failure = await scope
				.transactional((executor) =>
					executor.query("INSERT INTO ticket VALUES (1)"),
				)
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({
				code: "PG_RETRYABLE_TRANSACTION_FAILURE",
				sqlState: "40P01",
				cause: { where: expect.stringContaining("fail_with_deadlock") },
			});
		});

		it("lets RetryingTransactionScope retry until the work commits", async () => {
			const retrying = new RetryingTransactionScope(scope, {
				baseDelayMs: 1,
			});
			let attempts = 0;

			await retrying.transactional(async (executor) => {
				attempts += 1;
				if (attempts === 1) {
					await loseSerializationRace(executor);
					return;
				}
				await increment(executor, 1);
			});

			expect(attempts).toBe(2);
			expect(await counterValue(1)).toBe(2);
		});

		it("marks a serialization failure as retryable when a store error that states retryable false wraps it", async () => {
			class CounterStoreError extends InfrastructureError<"COUNTER_STORE_FAILED"> {
				constructor(cause: unknown) {
					super({
						code: "COUNTER_STORE_FAILED",
						message: "The counter store failed.",
						cause,
					});
				}
			}

			const failure = await scope
				.transactional((executor) =>
					loseSerializationRace(executor).catch((driverError: unknown) => {
						throw new CounterStoreError(driverError);
					}),
				)
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({
				code: "PG_RETRYABLE_TRANSACTION_FAILURE",
				sqlState: "40001",
				cause: { code: "COUNTER_STORE_FAILED", retryable: false },
			});
			expect(nearestRetryableMarker(failure)).toBe(true);
		});

		it("rejects with the same wiring error when a serialization failure is its cause", async () => {
			let wiringError: KitWiringError | undefined;

			const failure = await scope
				.transactional((executor) =>
					loseSerializationRace(executor).catch((driverError: unknown) => {
						wiringError = wiringErrorWithCause(driverError);
						throw wiringError;
					}),
				)
				.catch((error: unknown) => error);

			expect(wiringError).toMatchObject({ cause: { code: "40001" } });
			expect(failure).toBe(wiringError);
		});

		it("does not let RetryingTransactionScope run the work again after a wiring error with a serialization failure as its cause", async () => {
			const retrying = new RetryingTransactionScope(scope, {
				baseDelayMs: 1,
			});
			let attempts = 0;

			const failure = await retrying
				.transactional(async (executor) => {
					attempts += 1;
					if (attempts > 1) return;
					await loseSerializationRace(executor).catch(
						(driverError: unknown) => {
							throw wiringErrorWithCause(driverError);
						},
					);
				})
				.catch((error: unknown) => error);

			expect(attempts).toBe(1);
			expect(failure).toMatchObject({
				code: "REPOSITORY_ERROR_MAPPING_FAILED",
				cause: { code: "40001" },
			});
		});

		it("marks a serialization failure that the COMMIT reports as retryable", async () => {
			const failure = Object.assign(new Error("could not serialize"), {
				code: "40001",
				severity: "ERROR",
			});
			const { pool } = poolRejecting("COMMIT", failure);

			await expect(
				new PgTransactionScope(pool).transactional((executor) =>
					executor.query("SELECT 1"),
				),
			).rejects.toMatchObject({ sqlState: "40001", cause: failure });
		});
	});

	it("rejects when the COMMIT rolled back, because the callback swallowed a failed statement", async () => {
		const failure = await scope
			.transactional(async (executor) => {
				await increment(executor, 1);
				await executor.query("SELECT 1 / 0").catch(() => {});
			})
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(PgCommitRolledBackError);
		expect(failure).toMatchObject({
			code: "PG_COMMIT_ROLLED_BACK",
			commitOutcome: "not-committed",
			retryable: false,
		});
		expect(await counterValue(1)).toBe(0);
	});

	it("rejects a statement on an executor that outlives its transaction", async () => {
		const leaked = await scope.transactional(async (executor) => executor);

		await expect(leaked.query("SELECT 1")).rejects.toMatchObject({
			code: "TRANSACTION_CLOSED",
		});
	});

	it.each([
		["the rollback", "rolled back", true],
		["the commit", "committed", false],
	])(
		"rejects a statement that arrives during %s, so it cannot run outside the transaction",
		async (_phase, _result, workFails) => {
			let late: Promise<unknown> = Promise.resolve();

			await scope
				.transactional(async (executor) => {
					await increment(executor, 1);
					late = new Promise((resolve) => setImmediate(resolve))
						.then(() => increment(executor, 2))
						.catch((error: unknown) => error);
					if (workFails) throw new Error("the work failed");
				})
				.catch(() => {});

			expect(await late).toMatchObject({ code: "TRANSACTION_CLOSED" });
			expect(await counterValue(2)).toBe(0);
		},
	);

	it.each([
		["a later statement", "SELECT pg_terminate_backend(pg_backend_pid())", []],
		[
			"the statement that carries the BEGIN",
			"SELECT pg_terminate_backend(pg_backend_pid()), $1::int",
			[1],
		],
	])(
		"survives a connection that %s loses, and rejects without ending the process",
		async (_statement, terminate, values) => {
			const single = await openIsolatedSchema({ max: 1 });
			const singleScope = new PgTransactionScope(single.pool);

			await expect(
				singleScope.transactional((executor) =>
					executor.query(terminate, values),
				),
			).rejects.toBeDefined();
			const { rows } = await singleScope.transactional((executor) =>
				executor.query("SELECT 'reconnected' AS state"),
			);

			expect(rows).toEqual([{ state: "reconnected" }]);
			await single.teardown();
		},
	);

	describe("a connection lost before the COMMIT", () => {
		class LimitReachedError extends DomainError<"LIMIT_REACHED"> {
			constructor() {
				super({ code: "LIMIT_REACHED", message: "The limit is reached." });
			}
		}

		const backendPid = async (executor: PgQueryExecutor) => {
			const { rows } = await executor.query<{ pid: number }>(
				"SELECT pg_backend_pid() AS pid",
			);
			return rows[0]?.pid;
		};
		/** Ends the session and waits until its client knows about it. */
		const endSession = async (pid: number | undefined) => {
			await database.pool.query("SELECT pg_terminate_backend($1)", [pid]);
			await new Promise((resolve) => setTimeout(resolve, 100));
		};
		const rejectionOf = (run: Promise<unknown>) =>
			run.then(
				() => undefined,
				(error: unknown) => error,
			);
		const losses: ReadonlyArray<
			[string, (executor: PgQueryExecutor) => Promise<unknown>]
		> = [
			[
				"the server ends the session during a statement",
				async (executor) => {
					await increment(executor, 1);
					await executor.query("SELECT pg_terminate_backend(pg_backend_pid())");
				},
			],
			[
				"the server ends the session during the statement that carries the BEGIN",
				(executor) =>
					executor.query(
						"SELECT pg_terminate_backend(pg_backend_pid()), $1::int",
						[1],
					),
			],
			[
				"the callback catches the lost statement that carries the BEGIN",
				(executor) =>
					rejectionOf(
						executor.query(
							"SELECT pg_terminate_backend(pg_backend_pid()), $1::int",
							[1],
						),
					),
			],
			[
				"the server ends the session between two statements",
				async (executor) => {
					await increment(executor, 1);
					await endSession(await backendPid(executor));
					await increment(executor, 1);
				},
			],
			[
				"the server ends the session after the last statement",
				async (executor) => {
					await increment(executor, 1);
					await endSession(await backendPid(executor));
				},
			],
		];

		it.each(losses)(
			"rejects with a retryable PgConnectionLostError when %s",
			async (_loss, work) => {
				const failure = await rejectionOf(scope.transactional(work));

				expect(failure).toBeInstanceOf(PgConnectionLostError);
				expect(failure).toMatchObject({
					code: "PG_CONNECTION_LOST",
					retryable: true,
					commitOutcome: "not-committed",
				});
				expect(classifyDeliveryFailure(failure)).toBe("transient");
				expect(await counterValue(1)).toBe(0);
			},
		);

		/** Runs a fast statement, then closes the socket under a slow one. */
		const closeSocketUnderStatement = async (
			reset: Error | undefined,
			afterLoss: (
				failure: unknown,
				executor: PgQueryExecutor,
			) => Promise<unknown>,
		) => {
			const client = await database.pool.connect();
			const socket = (
				client as unknown as {
					connection: { stream: { destroy(error?: Error): void } };
				}
			).connection.stream;
			return rejectionOf(
				new PgTransactionScope({ connect: async () => client }).transactional(
					async (executor) => {
						await increment(executor, 1);
						setTimeout(() => socket.destroy(reset), 50);
						const failure = await rejectionOf(
							executor.query("SELECT pg_sleep(1)"),
						);
						return afterLoss(failure, executor);
					},
				),
			);
		};

		it("recognizes a socket that closes under a statement with a connection code", async () => {
			const reset = Object.assign(new Error("read ECONNRESET"), {
				code: "ECONNRESET",
			});

			const failure = await closeSocketUnderStatement(reset, async (lost) => {
				throw lost;
			});

			expect(failure).toBeInstanceOf(PgConnectionLostError);
			expect(await counterValue(1)).toBe(0);
		});

		it.each<
			[
				string,
				(failure: unknown, executor: PgQueryExecutor) => Promise<unknown>,
			]
		>([
			[
				"rejects with the failure",
				async (failure) => {
					throw failure;
				},
			],
			[
				"runs another statement",
				(_failure, executor) => increment(executor, 1),
			],
			["resolves", async () => {}],
		])(
			"counts as an attempt when the socket closes under a statement without a code, and the callback %s",
			async (_reaction, afterLoss) => {
				const failure = await closeSocketUnderStatement(undefined, afterLoss);

				expect(failure).toBeInstanceOf(InfrastructureError);
				expect(classifyDeliveryFailure(failure)).toBe("unknown");
			},
		);

		it("counts as an attempt when a pipelining client closes its socket after query_timeout", async () => {
			const pool = new Pool({
				connectionString: inject("postgresUri"),
				max: 1,
				query_timeout: 200,
				...{ pipeline: true },
			});
			pool.on("error", () => {});

			const failure = await rejectionOf(
				new PgTransactionScope(pool).transactional(async (executor) => {
					await executor.query("SELECT 1");
					await executor.query("SELECT pg_sleep(1)");
				}),
			);
			await pool.end();

			expect(failure).toBeInstanceOf(PgRollbackFailedError);
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});

		it("keeps the failure of the work in the cause chain", async () => {
			const workFailure = new Error("the store failed");

			const failure = await rejectionOf(
				scope.transactional(async (executor) => {
					await increment(executor, 1);
					workFailure.cause = await rejectionOf(
						executor.query("SELECT pg_terminate_backend(pg_backend_pid())"),
					);
					throw workFailure;
				}),
			);

			expect(failure).toBeInstanceOf(PgConnectionLostError);
			expect(failure).toMatchObject({ cause: workFailure });
		});

		it.each(losses)(
			"is transient through UnitOfWork when %s",
			async (_loss, work) => {
				const executors: PgQueryExecutor[] = [];
				const unitOfWork = new UnitOfWork({
					scope: {
						transactional: <T>(fn: (tx: PgQueryExecutor) => Promise<T>) =>
							scope.transactional((executor) => {
								executors.push(executor);
								return fn(executor);
							}),
					},
					outbox: outboxWriterAcceptingEventLoss(),
					repositories: {},
				});

				const failure = await rejectionOf(
					unitOfWork.run(() => work(executors[0] as PgQueryExecutor)),
				);

				expect(classifyDeliveryFailure(failure)).toBe("transient");
			},
		);

		it("runs the work again on a new connection behind RetryingTransactionScope", async () => {
			let attempts = 0;

			await new RetryingTransactionScope(scope).transactional(
				async (executor) => {
					attempts += 1;
					await increment(executor, 1);
					if (attempts === 1) await endSession(await backendPid(executor));
				},
			);

			expect(attempts).toBe(2);
			expect(await counterValue(1)).toBe(1);
		});

		it("recognizes a server shutdown when the server translates the severity", async () => {
			const shutdown = Object.assign(new Error("закрытие подключения"), {
				code: "57P01",
				severity: "ВАЖНО",
			});
			const client = {
				query: vi.fn(async (text: string) => {
					if (text === "BEGIN") return { command: text, rows: [] };
					if (text === "ROLLBACK") throw new Error("not queryable");
					throw shutdown;
				}),
				on: vi.fn(),
				off: vi.fn(),
				release: vi.fn(),
			};

			const failure = await rejectionOf(
				new PgTransactionScope({
					connect: async () => client as unknown as PoolClient,
				}).transactional((executor) => executor.query("SELECT 1")),
			);

			expect(failure).toBeInstanceOf(PgConnectionLostError);
			expect(client.release).toHaveBeenCalledWith(true);
		});

		it("keeps both failures when a rejected statement precedes the lost connection", async () => {
			const failure = await rejectionOf(
				scope.transactional(async (executor) => {
					const pid = await backendPid(executor);
					const rejection = await rejectionOf(
						executor.query("INSERT INTO counter VALUES (1, 0)"),
					);
					await endSession(pid);
					throw rejection;
				}),
			);

			expect(failure).toBeInstanceOf(PgRollbackFailedError);
			expect(failure).toMatchObject({ workFailure: { code: "23505" } });
		});

		it.each<[string, (executor: PgQueryExecutor) => Promise<unknown>]>([
			[
				"transaction_timeout ends a statement",
				async (executor) => {
					await executor.query("SET LOCAL transaction_timeout = 50");
					await executor.query("SELECT pg_sleep(2)");
				},
			],
			[
				"the callback catches a statement that transaction_timeout ended",
				async (executor) => {
					await executor.query("SET LOCAL transaction_timeout = 50");
					await rejectionOf(executor.query("SELECT pg_sleep(2)"));
					await new Promise((resolve) => setTimeout(resolve, 50));
				},
			],
			[
				"idle_in_transaction_session_timeout ends the session before a statement",
				async (executor) => {
					await executor.query(
						"SET LOCAL idle_in_transaction_session_timeout = 50",
					);
					await new Promise((resolve) => setTimeout(resolve, 150));
					await increment(executor, 1);
				},
			],
			[
				"idle_in_transaction_session_timeout ends the session before the COMMIT",
				async (executor) => {
					await executor.query(
						"SET LOCAL idle_in_transaction_session_timeout = 50",
					);
					await new Promise((resolve) => setTimeout(resolve, 150));
				},
			],
		])("counts as an attempt when %s", async (_timeout, work) => {
			const failure = await rejectionOf(scope.transactional(work));

			expect(failure).toBeInstanceOf(InfrastructureError);
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});

		it("commits when the callback recovers in a savepoint from an error with the code of a shutdown", async () => {
			await scope.transactional(async (executor) => {
				await executor.query("SAVEPOINT remote");
				await rejectionOf(
					executor.query(
						"DO $$ BEGIN RAISE EXCEPTION 'remote' USING ERRCODE = '57P01'; END $$",
					),
				);
				await executor.query("ROLLBACK TO SAVEPOINT remote");
				await increment(executor, 1);
			});

			expect(await counterValue(1)).toBe(1);
		});

		it("reports the rolled-back COMMIT when the callback catches an error with the code of a shutdown", async () => {
			const failure = await rejectionOf(
				scope.transactional(async (executor) => {
					await rejectionOf(
						executor.query(
							"DO $$ BEGIN RAISE EXCEPTION 'remote' USING ERRCODE = '57P01'; END $$",
						),
					);
				}),
			);

			expect(failure).toBeInstanceOf(PgCommitRolledBackError);
		});

		it.each(["rejects with", "catches"] as const)(
			"does not run a statement again that possibly ran outside of the transaction, when the callback %s its failure",
			async (reaction) => {
				const client = await database.pool.connect();
				Object.assign(client, { getTransactionStatus: () => "I" });

				const failure = await rejectionOf(
					new PgTransactionScope({
						connect: async () => client,
					}).transactional(async (executor) => {
						const notOpen = await rejectionOf(increment(executor, 1));
						client.emit("error", new Error("the connection failed"));
						if (reaction === "rejects with") throw notOpen;
					}),
				);

				expect(failure).toMatchObject({
					code: "PG_TRANSACTION_NOT_OPEN",
					retryable: false,
				});
			},
		);

		it("does not hide a domain rejection", async () => {
			const rejection = new LimitReachedError();

			const failure = await rejectionOf(
				scope.transactional(async (executor) => {
					await endSession(await backendPid(executor));
					throw rejection;
				}),
			);

			expect(failure).toBeInstanceOf(PgRollbackFailedError);
			expect(failure).toMatchObject({ workFailure: rejection });
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});

		it("does not make a wiring error retryable", async () => {
			const failure = await rejectionOf(
				scope.transactional(async (executor) => {
					await increment(executor, 1);
					throw wiringErrorWithCause(
						await rejectionOf(
							executor.query("SELECT pg_terminate_backend(pg_backend_pid())"),
						),
					);
				}),
			);

			expect(failure).toBeInstanceOf(PgRollbackFailedError);
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});

		it("keeps the outcome unknown when the connection fails after the COMMIT went out", async () => {
			const client = await database.pool.connect();
			const { connection } = client as unknown as {
				connection: { stream: { destroy(): void } };
			};
			const query = client.query.bind(client) as (
				...statement: unknown[]
			) => Promise<unknown>;
			Object.assign(client, {
				query: (...statement: unknown[]) => {
					const sent = query(...statement);
					if (statement[0] === "COMMIT") connection.stream.destroy();
					return sent;
				},
			});

			const failure = await rejectionOf(
				new PgTransactionScope({ connect: async () => client }).transactional(
					(executor) => increment(executor, 1),
				),
			);

			expect(failure).toBeInstanceOf(PgCommitOutcomeUnknownError);
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});
	});

	describe("a connection that cannot open", () => {
		const connectFailure = async (connectionString: string) => {
			const pool = new Pool({ connectionString });
			const work = vi.fn(async () => {});
			const failure = await new PgTransactionScope(pool)
				.transactional(work)
				.catch((error: unknown) => error);
			await pool.end();
			expect(work).not.toHaveBeenCalled();
			return failure;
		};

		/** Runs `use` against a server that answers each connection with `sqlState`. */
		const withServerAnswering = async <T>(
			sqlState: string,
			use: (connectionString: string) => Promise<T>,
		): Promise<T> => {
			const fields = `SВАЖНО\0C${sqlState}\0Mno connection now\0\0`;
			const body = Buffer.from(fields);
			const length = Buffer.alloc(4);
			length.writeInt32BE(body.length + 4);
			const server = createServer((socket) => {
				socket.on("error", () => {});
				socket.once("data", () =>
					socket.end(Buffer.concat([Buffer.from("E"), length, body])),
				);
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const { port } = server.address() as AddressInfo;
			try {
				return await use(`postgres://user:secret@127.0.0.1:${port}/test`);
			} finally {
				await new Promise((resolve) => server.close(resolve));
			}
		};

		it.each([
			["starts or shuts down", "57P03"],
			["ends the session during the connect", "57P01"],
		])(
			"rejects with a retryable PgConnectionUnavailableError when the server %s",
			async (_state, sqlState) => {
				const failure = await withServerAnswering(sqlState, connectFailure);

				expect(failure).toBeInstanceOf(PgConnectionUnavailableError);
				expect(failure).toMatchObject({
					code: "PG_CONNECTION_UNAVAILABLE",
					retryable: true,
					commitOutcome: "not-committed",
					sqlState,
					cause: { code: sqlState },
				});
				expect(classifyDeliveryFailure(failure)).toBe("transient");
			},
		);

		/** Runs `use` against a port on which each connection fails. */
		const withFailingPort = async <T>(
			code: "ECONNREFUSED" | "ECONNRESET",
			use: (connectionString: string) => Promise<T>,
		): Promise<T> => {
			const server = createServer((socket) => {
				socket.on("error", () => {});
				socket.once("data", () => socket.resetAndDestroy());
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const { port } = server.address() as AddressInfo;
			const close = () => new Promise((resolve) => server.close(resolve));
			if (code === "ECONNREFUSED") await close();
			try {
				return await use(`postgres://user:secret@127.0.0.1:${port}/test`);
			} finally {
				if (code === "ECONNRESET") await close();
			}
		};

		it.each(["ECONNREFUSED", "ECONNRESET"] as const)(
			"rejects with a retryable PgConnectionUnavailableError when the connect fails with %s",
			async (code) => {
				const failure = await withFailingPort(code, connectFailure);

				expect(failure).toBeInstanceOf(PgConnectionUnavailableError);
				expect(failure).toMatchObject({
					retryable: true,
					commitOutcome: "not-committed",
					sqlState: undefined,
					cause: { code },
				});
				expect(classifyDeliveryFailure(failure)).toBe("transient");
			},
		);

		it("runs the work one time behind RetryingTransactionScope when PostgreSQL listens again", async () => {
			const work = vi.fn(async () => "done");
			let connects = 0;

			const result = await withFailingPort("ECONNREFUSED", async (url) => {
				const refusing = new Pool({ connectionString: url });
				const pool = {
					connect: () =>
						++connects === 1 ? refusing.connect() : database.pool.connect(),
				};
				return new RetryingTransactionScope(
					new PgTransactionScope(pool),
				).transactional(work);
			});

			expect(result).toBe("done");
			expect(connects).toBe(2);
			expect(work).toHaveBeenCalledTimes(1);
		});

		it("passes on the timeout of a pool, because the work can hold the connections", async () => {
			const pool = new Pool({
				connectionString: inject("postgresUri"),
				max: 1,
				connectionTimeoutMillis: 1_000,
			});
			const held = await pool.connect();

			const failure = await new PgTransactionScope(pool)
				.transactional(async () => {})
				.catch((error: unknown) => error);
			held.release();
			await pool.end();

			expect(failure).not.toBeInstanceOf(PgConnectionUnavailableError);
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});

		it("rejects with a retryable PgConnectionUnavailableError when each address of the host refuses", async () => {
			// Node reports the failures of several addresses in one error.
			const refused = Object.assign(new AggregateError([]), {
				code: "ECONNREFUSED",
			});
			const pool = { connect: () => Promise.reject(refused) };

			await expect(
				new PgTransactionScope(pool).transactional(async () => {}),
			).rejects.toMatchObject({
				code: "PG_CONNECTION_UNAVAILABLE",
				cause: refused,
			});
		});

		it("passes on a TimeoutError of the pool, because the work can hold the connections", async () => {
			const timeout = new DOMException("no free client", "TimeoutError");
			const pool = { connect: () => Promise.reject(timeout) };

			await expect(
				new PgTransactionScope(pool).transactional(async () => {}),
			).rejects.toBe(timeout);
		});

		it("passes on the failure of a password lookup, which is not a failure of PostgreSQL", async () => {
			const lookupFailure = new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			});
			const url = new URL(inject("postgresUri"));
			const pool = new Pool({
				host: url.hostname,
				port: Number(url.port),
				user: url.username,
				database: url.pathname.slice(1),
				password: () => Promise.reject(lookupFailure),
			});

			const failure = await new PgTransactionScope(pool)
				.transactional(async () => {})
				.catch((error: unknown) => error);
			await pool.end();

			expect(failure).toBe(lookupFailure);
		});

		it("passes on the refusal of a role without a free connection, because the work can hold the connections", async () => {
			const role = `${database.name}_full`;
			await database.pool.query(
				`CREATE ROLE ${role} LOGIN PASSWORD 'secret' CONNECTION LIMIT 0`,
			);
			const url = new URL(inject("postgresUri"));
			url.username = role;
			url.password = "secret";

			const failure = await connectFailure(url.href);
			await database.pool.query(`DROP ROLE ${role}`);

			expect(failure).toMatchObject({ code: "53300" });
			expect(classifyDeliveryFailure(failure)).toBe("unknown");
		});

		it("is transient through UnitOfWork", async () => {
			const failure = await withServerAnswering("57P03", async (url) => {
				const pool = new Pool({ connectionString: url });
				const error = await new UnitOfWork({
					scope: new PgTransactionScope(pool),
					outbox: outboxWriterAcceptingEventLoss(),
					repositories: {},
				})
					.run(async () => {})
					.catch((reason: unknown) => reason);
				await pool.end();
				return error;
			});

			expect(classifyDeliveryFailure(failure)).toBe("transient");
		});

		it.each([
			["database", (url: URL) => (url.pathname = "/no_such_database"), "3D000"],
			["password", (url: URL) => (url.password = "wrong"), "28P01"],
		])(
			"passes on the failure of a wrong %s, which no retry corrects",
			async (_setting, change, code) => {
				const url = new URL(inject("postgresUri"));
				change(url);

				const failure = await connectFailure(url.href);

				expect(failure).toMatchObject({ code });
				expect(classifyDeliveryFailure(failure)).toBe("unknown");
			},
		);
	});

	describe("a failed ROLLBACK", () => {
		const rollbackFailure = new Error("the ROLLBACK failed");
		const workFailure = new Error("the work failed");

		it("rejects with both failures and destroys the connection", async () => {
			const { client, pool } = poolRejecting("ROLLBACK", rollbackFailure);

			const failure = await new PgTransactionScope(pool)
				.transactional(async (executor) => {
					await executor.query("SELECT 1");
					throw workFailure;
				})
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(PgRollbackFailedError);
			expect(failure).toMatchObject({
				code: "PG_ROLLBACK_FAILED",
				cause: rollbackFailure,
				workFailure,
			});
			expect(client.release).toHaveBeenCalledWith(true);
		});

		it("still reaches UnitOfWork as a RollbackError that names the work failure", async () => {
			const { pool } = poolRejecting("ROLLBACK", rollbackFailure);
			const scope = new PgTransactionScope(pool);
			const scopeWithOpenTransaction: TransactionScope<PgQueryExecutor> = {
				transactional: (work) =>
					scope.transactional(async (executor) => {
						await executor.query("SELECT 1");
						return work(executor);
					}),
			};
			const unitOfWork = new UnitOfWork({
				scope: scopeWithOpenTransaction,
				outbox: outboxWriterAcceptingEventLoss(),
				repositories: {},
			});

			await expect(
				unitOfWork.run(async () => {
					throw workFailure;
				}),
			).rejects.toMatchObject({
				code: "ROLLBACK_FAILED",
				cause: workFailure,
				rollbackCause: { code: "PG_ROLLBACK_FAILED" },
			});
		});
	});
});
