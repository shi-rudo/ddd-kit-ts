import { randomUUID } from "node:crypto";
import {
	type AnyDomainEvent,
	outboxWriterAcceptingEventLoss,
	type TransactionScope,
	withCommit,
} from "@shirudo/ddd-kit";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import { onExecutor } from "./pg-boss-db";
import { type RunningPgBoss, startPgBoss } from "./running-pg-boss";

describe("the behavior of pg-boss that the wirings rely on", () => {
	let running: RunningPgBoss;

	beforeEach(async () => {
		running = await startPgBoss();
		await running.boss.createQueue("events", { retryLimit: 0 });
	});

	afterEach(async () => {
		await running.teardown();
	});

	describe("a job id that the sender supplies", () => {
		it("send with the id of a queued job creates no second job and resolves with null", async () => {
			const id = randomUUID();
			await running.boss.send("events", { attempt: 1 }, { id });

			const second = await running.boss.send("events", { attempt: 2 }, { id });

			expect(second).toBeNull();
			const jobs = await running.boss.findJobs<{ attempt: number }>("events");
			expect(jobs.map((job) => job.data)).toEqual([{ attempt: 1 }]);
		});

		it("send with the id of a completed job creates no second job", async () => {
			const id = randomUUID();
			await running.boss.send("events", { attempt: 1 }, { id });
			const [job] = await running.boss.fetch("events");
			await running.boss.complete("events", job?.id ?? "");

			const second = await running.boss.send("events", { attempt: 2 }, { id });

			expect(second).toBeNull();
			const jobs = await running.boss.findJobs("events");
			expect(jobs.map((job) => job.state)).toEqual(["completed"]);
		});

		it("send rejects a job id that is not a UUID", async () => {
			const send = running.boss.send("events", {}, { id: "order-1:3" });

			await expect(send).rejects.toMatchObject({ code: "22P02" });
		});
	});

	describe("a worker with the option transactional", () => {
		let isolated: IsolatedSchema;
		let writes: string;

		beforeEach(async () => {
			isolated = await openIsolatedSchema();
			writes = `${isolated.name}.handler_write`;
			await isolated.pool.query(`CREATE TABLE ${writes} (job_id uuid)`);
		});

		afterEach(async () => {
			await isolated.teardown();
		});

		const writeCount = async () =>
			(
				await isolated.pool.query(
					`SELECT count(*)::int AS count FROM ${writes}`,
				)
			).rows[0].count;

		const stateOfTheJob = async () =>
			(await running.boss.findJobs("events")).map((job) => job.state);

		it("gives its handler an executor and no control of the transaction", async () => {
			await running.boss.send("events", {});
			const members: string[][] = [];

			await running.boss.work(
				"events",
				{ transactional: true, pollingIntervalSeconds: 0.5 },
				async (_jobs, tx) => {
					members.push(Object.keys(tx));
				},
			);

			await expect
				.poll(stateOfTheJob, { timeout: 4_000 })
				.toEqual(["completed"]);
			expect(members).toEqual([["executeSql"]]);
		});

		it("commits a write of its handler when the handler resolves, and not before", async () => {
			await running.boss.send("events", {});
			const countsInsideTheHandler: number[] = [];

			await running.boss.work(
				"events",
				{ transactional: true, pollingIntervalSeconds: 0.5 },
				async ([job], tx) => {
					await tx.executeSql(`INSERT INTO ${writes} VALUES ($1)`, [job?.id]);
					countsInsideTheHandler.push(await writeCount());
				},
			);

			await expect
				.poll(stateOfTheJob, { timeout: 4_000 })
				.toEqual(["completed"]);
			expect(countsInsideTheHandler).toEqual([0]);
			expect(await writeCount()).toBe(1);
		});

		it("rolls a write of its handler back when the handler rejects", async () => {
			await running.boss.send("events", {});

			await running.boss.work(
				"events",
				{ transactional: true, pollingIntervalSeconds: 0.5 },
				async ([job], tx) => {
					await tx.executeSql(`INSERT INTO ${writes} VALUES ($1)`, [job?.id]);
					throw new Error("the handler failed");
				},
			);

			await expect.poll(stateOfTheJob, { timeout: 4_000 }).toEqual(["failed"]);
			expect(await writeCount()).toBe(0);
		});

		it("discards the write of a kit commit that resolved in its handler, when the commit of pg-boss fails", async () => {
			const checkedAtCommit = `${isolated.name}.checked_at_commit`;
			await isolated.pool.query(
				`CREATE TABLE ${checkedAtCommit} (id int UNIQUE DEFERRABLE INITIALLY DEFERRED)`,
			);
			await running.boss.send("events", {});
			const resolvedCommits: string[] = [];

			await running.boss.work(
				"events",
				{ transactional: true, pollingIntervalSeconds: 0.5 },
				async (_jobs, tx) => {
					const transactionOfTheJob: TransactionScope<PgQueryExecutor> = {
						transactional: (work) =>
							work({
								query: (text, values) =>
									tx.executeSql(text, values && [...values]),
							}),
					};
					await withCommit(
						{
							scope: transactionOfTheJob,
							outbox: outboxWriterAcceptingEventLoss<AnyDomainEvent>(),
						},
						async (executor) => {
							await executor.query(
								`INSERT INTO ${checkedAtCommit} VALUES (1), (1)`,
							);
							return "written";
						},
					).then((written) => resolvedCommits.push(written));
				},
			);

			await expect.poll(stateOfTheJob, { timeout: 4_000 }).toEqual(["failed"]);
			expect(await running.boss.findJobs("events")).toMatchObject([
				{ output: { code: "23505", constraint: "checked_at_commit_id_key" } },
			]);
			expect(resolvedCommits).toEqual(["written"]);
			const { rows } = await isolated.pool.query(
				`SELECT id FROM ${checkedAtCommit}`,
			);
			expect(rows).toEqual([]);
		});
	});

	describe("a queue with the policy key_strict_fifo", () => {
		let isolated: IsolatedSchema;
		let scope: PgTransactionScope;

		beforeEach(async () => {
			isolated = await openIsolatedSchema();
			scope = new PgTransactionScope(isolated.pool);
			await running.boss.createQueue("ordered", { policy: "key_strict_fifo" });
		});

		afterEach(async () => {
			await isolated.teardown();
		});

		const headOfTheKey = async () =>
			(await running.boss.fetch<{ sent: string }>("ordered"))[0]?.data.sent;

		it("hands the jobs of one key over in the order of the sends when each send commits alone", async () => {
			await running.boss.send(
				"ordered",
				{ sent: "first" },
				{ singletonKey: "a" },
			);
			await running.boss.send(
				"ordered",
				{ sent: "second" },
				{ singletonKey: "a" },
			);

			expect(await headOfTheKey()).toBe("first");
		});

		it("hands the jobs of one key over in the order of the transaction starts, not of the commits", async () => {
			await scope.transactional(async (tx) => {
				await tx.query("SELECT 1");
				await running.boss.send(
					"ordered",
					{ sent: "in the transaction that commits first" },
					{ singletonKey: "a" },
				);
				await running.boss.send(
					"ordered",
					{ sent: "in the transaction that started first" },
					{ singletonKey: "a", db: onExecutor(tx) },
				);
			});

			expect(await headOfTheKey()).toBe(
				"in the transaction that started first",
			);
		});

		it("hands the jobs of one key and one transaction over in the order of the job ids, not of the sends", async () => {
			await scope.transactional(async (tx) => {
				await running.boss.send(
					"ordered",
					{ sent: "first" },
					{
						id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
						singletonKey: "a",
						db: onExecutor(tx),
					},
				);
				await running.boss.send(
					"ordered",
					{ sent: "second" },
					{
						id: "00000000-0000-4000-8000-000000000000",
						singletonKey: "a",
						db: onExecutor(tx),
					},
				);
			});

			expect(await headOfTheKey()).toBe("second");
		});

		it("hands one job of each key over in a batch, and the next job of a key after the first one completed", async () => {
			for (const [sent, singletonKey] of [
				["first of a", "a"],
				["second of a", "a"],
				["first of b", "b"],
			]) {
				await running.boss.send("ordered", { sent }, { singletonKey });
			}
			const batch = () =>
				running.boss.fetch<{ sent: string }>("ordered", { batchSize: 3 });

			const first = await batch();
			const whileTheFirstBatchIsActive = await batch();
			await running.boss.complete(
				"ordered",
				first.map((job) => job.id),
			);
			const afterTheFirstBatch = await batch();

			// pg-boss states no order between the keys of one batch.
			expect(first.map((job) => job.data.sent).sort()).toEqual([
				"first of a",
				"first of b",
			]);
			expect(whileTheFirstBatchIsActive).toEqual([]);
			expect(afterTheFirstBatch.map((job) => job.data.sent)).toEqual([
				"second of a",
			]);
		});
	});

	describe("a queue with the policy key_strict_fifo and no retry", () => {
		beforeEach(async () => {
			await running.boss.createQueue("ordered-dead");
			await running.boss.createQueue("ordered", {
				policy: "key_strict_fifo",
				retryLimit: 0,
				deadLetter: "ordered-dead",
			});
			for (const sent of ["first", "second"]) {
				await running.boss.send("ordered", { sent }, { singletonKey: "a" });
			}
		});

		const next = async () =>
			(await running.boss.fetch<{ sent: string }>("ordered")).map(
				(job) => job.data.sent,
			);

		async function failTheFirstJob(): Promise<string> {
			const [first] = await running.boss.fetch("ordered");
			if (first === undefined) throw new Error("the queue has no job");
			await running.boss.fail("ordered", first.id);
			return first.id;
		}

		it("holds the later jobs of a key back after a job failed, also when the job has a copy in the dead letter queue", async () => {
			await failTheFirstJob();

			const afterTheFailure = await next();

			expect(afterTheFailure).toEqual([]);
			expect(await running.boss.getBlockedKeys("ordered")).toEqual(["a"]);
			expect(await running.boss.findJobs("ordered-dead")).toHaveLength(1);
		});

		it("hands the next job of a key over after the failed job was deleted", async () => {
			const failed = await failTheFirstJob();

			await running.boss.deleteJob("ordered", failed);

			expect(await next()).toEqual(["second"]);
		});

		it("hands the failed job over again, before the next job of its key, after a retry of the failed job", async () => {
			const failed = await failTheFirstJob();

			await running.boss.retry("ordered", failed);

			expect(await next()).toEqual(["first"]);
		});
	});

	describe("a queue with the policy singleton", () => {
		beforeEach(async () => {
			await running.boss.createQueue("one-active", { policy: "singleton" });
		});

		const batch = () =>
			running.boss.fetch<{ sent: string }>("one-active", { batchSize: 2 });

		it("accepts each job, and hands no second job over while one job is active", async () => {
			const first = await running.boss.send("one-active", { sent: "first" });
			const second = await running.boss.send("one-active", { sent: "second" });

			const active = await batch();
			const whileOneJobIsActive = await batch();
			await running.boss.complete(
				"one-active",
				active.map((job) => job.id),
			);
			const afterTheFirstJob = await batch();

			expect([first, second]).not.toContain(null);
			expect(active.map((job) => job.data.sent)).toEqual(["first"]);
			expect(whileOneJobIsActive).toEqual([]);
			expect(afterTheFirstJob.map((job) => job.data.sent)).toEqual(["second"]);
		});
	});
});
