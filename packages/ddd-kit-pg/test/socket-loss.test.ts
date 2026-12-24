import { type EventEmitter, errorMonitor } from "node:events";
import {
	classifyDeliveryFailure,
	outboxWriterAcceptingEventLoss,
	RetryingTransactionScope,
	UnitOfWork,
} from "@shirudo/ddd-kit";
import { Pool } from "pg";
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
	PgCommitOutcomeUnknownError,
	PgConnectionLostError,
	PgRollbackFailedError,
} from "../src/pg-errors";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";
import {
	openPostgresFaultProxy,
	type PostgresFaultProxy,
	type SocketLoss,
} from "./postgres-fault-proxy";

const losses: SocketLoss[] = ["closed", "reset"];

describe("PgTransactionScope when the socket fails", () => {
	/** Reaches PostgreSQL without the proxy. */
	let database: IsolatedSchema;
	let proxy: PostgresFaultProxy;
	let pool: Pool;
	let scope: PgTransactionScope;
	let connectionErrors: unknown[];
	/** Without a listener, an "error" event ends the process of the consumer. */
	let unhandledErrors: unknown[];

	beforeEach(async () => {
		database = await openIsolatedSchema();
		await database.pool.query(
			"CREATE TABLE counter (id int PRIMARY KEY, value int NOT NULL)",
		);
		await database.pool.query("INSERT INTO counter VALUES (1, 0)");
		proxy = await openPostgresFaultProxy(inject("postgresUri"));
		pool = new Pool({
			...proxy.poolConfig,
			options: `-c search_path=${database.name}`,
			max: 1,
		});
		connectionErrors = [];
		unhandledErrors = [];
		pool.on("error", (error) => unhandledErrors.push(error));
		pool.on("connect", (client) => {
			// `@types/pg` declares only the events of the driver.
			(client as EventEmitter).on(errorMonitor, (error) => {
				connectionErrors.push(error);
				if (client.listenerCount("error") === 0) unhandledErrors.push(error);
			});
		});
		scope = new PgTransactionScope(pool);
	});

	afterEach(async () => {
		await pool.end();
		await proxy.close();
		await database.teardown();
	});

	const increment = (executor: PgQueryExecutor) =>
		executor.query("UPDATE counter SET value = value + $1 WHERE id = 1", [1]);
	const durableValue = async () =>
		(await database.pool.query("SELECT value FROM counter WHERE id = 1"))
			.rows[0].value;
	const rejectionOf = (run: Promise<unknown>) =>
		run.then(
			() => expect.unreachable("the run did not reject"),
			(error: unknown) => error,
		);
	/**
	 * The pool has one connection, so the scope must release it. The commit waits
	 * if the lost session still holds its row lock.
	 */
	const expectNextBorrowerToCommit = async (valueBefore: number) => {
		expect(await durableValue()).toBe(valueBefore);
		await scope.transactional(increment);
		expect(await durableValue()).toBe(valueBefore + 1);
		expect(unhandledErrors).toEqual([]);
	};

	describe.each([
		["behind a first statement with values", increment],
		[
			"alone before a first statement without values",
			(executor: PgQueryExecutor) =>
				executor.query("UPDATE counter SET value = value + 1 WHERE id = 1"),
		],
	])("at a BEGIN that goes out %s", (_place, work) => {
		it.each([
			["request", "closed", "unknown"],
			["request", "reset", "transient"],
			["reply", "closed", "unknown"],
			["reply", "reset", "transient"],
		] as const)(
			"writes nothing when the %s is lost and the socket is %s, and the failure is %s",
			async (side, loss, kind) => {
				const cut =
					side === "request"
						? proxy.loseNextRequest("BEGIN", loss)
						: proxy.loseNextReply("BEGIN", loss);

				const failure = await rejectionOf(scope.transactional(work));

				await cut;
				expect(classifyDeliveryFailure(failure)).toBe(kind);
				await expectNextBorrowerToCommit(0);
			},
		);
	});

	describe("during the work", () => {
		it.each([
			["closed", "unknown"],
			["reset", "transient"],
		] as const)(
			"rolls back when the socket is %s under a statement, and the failure is %s",
			async (loss, kind) => {
				const cut = proxy.loseNextReply("UPDATE", loss);

				const failure = await rejectionOf(scope.transactional(increment));

				await cut;
				expect(classifyDeliveryFailure(failure)).toBe(kind);
				await expectNextBorrowerToCommit(0);
			},
		);

		it.each(losses)(
			"rolls back and permits a retry when the socket is %s after the last statement",
			async (loss) => {
				const failure = await rejectionOf(
					scope.transactional(async (executor) => {
						await increment(executor);
						proxy.cutOpenConnections(loss);
						await vi.waitFor(() => expect(connectionErrors).not.toEqual([]));
					}),
				);

				expect(failure).toBeInstanceOf(PgConnectionLostError);
				expect(classifyDeliveryFailure(failure)).toBe("transient");
				await expectNextBorrowerToCommit(0);
			},
		);
	});

	describe("at the COMMIT", () => {
		it.each([
			["request", "closed", 0],
			["request", "reset", 0],
			["reply", "closed", 1],
			["reply", "reset", 1],
		] as const)(
			"reports an unknown outcome without a retry when the %s is lost and the socket is %s",
			async (side, loss, durable) => {
				const cut =
					side === "request"
						? proxy.loseNextRequest("COMMIT", loss)
						: proxy.loseNextReply("COMMIT", loss);
				const work = vi.fn(increment);

				const failure = await rejectionOf(
					new RetryingTransactionScope(scope).transactional(work),
				);

				await cut;
				expect(failure).toBeInstanceOf(PgCommitOutcomeUnknownError);
				expect(failure).toMatchObject({
					commitOutcome: "unknown",
					cause: expect.any(Error),
				});
				expect(classifyDeliveryFailure(failure)).toBe("unknown");
				expect(work).toHaveBeenCalledTimes(1);
				await expectNextBorrowerToCommit(durable);
			},
		);

		it("gives a waiting borrower a new connection when PostgreSQL answers with the end of the session", async () => {
			const commitSent = proxy.discardNextRequest("COMMIT");
			let backendPid: unknown;
			const failure = rejectionOf(
				scope.transactional(async (executor) => {
					await increment(executor);
					const { rows } = await executor.query(
						"SELECT pg_backend_pid() AS pid",
					);
					backendPid = rows[0]?.pid;
				}),
			);
			await commitSent;
			const waitingBorrower = scope.transactional(increment);

			await database.pool.query("SELECT pg_terminate_backend($1)", [
				backendPid,
			]);

			expect(await failure).toMatchObject({
				code: "57P01",
				severity: "FATAL",
			});
			await waitingBorrower;
			expect(await durableValue()).toBe(1);
			expect(unhandledErrors).toEqual([]);
		});
	});

	describe("at the ROLLBACK", () => {
		it.each([
			["request", "closed"],
			["request", "reset"],
			["reply", "closed"],
			["reply", "reset"],
		] as const)(
			"keeps the failure of the work when the %s is lost and the socket is %s",
			async (side, loss) => {
				const cut =
					side === "request"
						? proxy.loseNextRequest("ROLLBACK", loss)
						: proxy.loseNextReply("ROLLBACK", loss);
				const workFailure = new Error("the work failed");

				const failure = await rejectionOf(
					scope.transactional(async (executor) => {
						await increment(executor);
						throw workFailure;
					}),
				);

				await cut;
				expect(failure).toBeInstanceOf(PgRollbackFailedError);
				expect(failure).toMatchObject({
					workFailure,
					cause: expect.any(Error),
				});
				await expectNextBorrowerToCommit(0);
			},
		);

		it("reaches UnitOfWork as a RollbackError that names the failure of the work", async () => {
			const cut = proxy.loseNextReply("ROLLBACK", "closed");
			const workFailure = new Error("the work failed");
			const unitOfWork = new UnitOfWork({
				scope: {
					transactional: <T>(work: (tx: PgQueryExecutor) => Promise<T>) =>
						scope.transactional(async (executor) => {
							await increment(executor);
							return work(executor);
						}),
				},
				outbox: outboxWriterAcceptingEventLoss(),
				repositories: {},
			});

			const failure = await rejectionOf(
				unitOfWork.run(async () => {
					throw workFailure;
				}),
			);

			await cut;
			expect(failure).toMatchObject({
				code: "ROLLBACK_FAILED",
				cause: workFailure,
				rollbackCause: { code: "PG_ROLLBACK_FAILED" },
			});
			await expectNextBorrowerToCommit(0);
		});
	});
});
