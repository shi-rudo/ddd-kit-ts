import { createHash } from "node:crypto";
import {
	type AnyDomainEvent,
	ConcurrencyConflictError,
	classifyDeliveryFailure,
	createDomainEvent,
	createIntegrationMessage,
	type DeliveryFailureClassifier,
	DomainError,
	encodeIntegrationMessage,
	type IntegrationMessage,
	withIdempotentCommit,
} from "@shirudo/ddd-kit";
import type { Job } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { PgIdempotencyStore } from "../../src/pg-idempotency-store";
import { PgOutbox } from "../../src/pg-outbox";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import { integrationMessageJobHandler } from "./integration-message-job-handler";
import type { IntegrationMessageJob } from "./pg-boss-sink";
import { type RunningPgBoss, startPgBoss } from "./running-pg-boss";

class DigestClosedError extends DomainError<"DIGEST_CLOSED"> {
	constructor() {
		super({
			code: "DIGEST_CLOSED",
			message: "The digest is closed and takes no further entry",
		});
	}
}

describe("integrationMessageJobHandler", () => {
	let running: RunningPgBoss;
	let database: IsolatedSchema;
	let scope: PgTransactionScope;
	let outbox: PgOutbox<AnyDomainEvent>;

	beforeEach(async () => {
		running = await startPgBoss();
		await running.boss.createQueue("notes-dead");
		await running.boss.createQueue("notes", {
			deadLetter: "notes-dead",
			retryLimit: 2,
		});
		database = await openIsolatedSchema();
		await database.applySql("idempotency.sql");
		await database.applySql("outbox.sql");
		await database.pool.query("CREATE TABLE digest_entry (text text NOT NULL)");
		scope = new PgTransactionScope(database.pool);
		outbox = new PgOutbox<AnyDomainEvent>({ pool: database.pool });
	});

	afterEach(async () => {
		await running.teardown();
		await database.teardown();
	});

	const noteWritten = (text: string) =>
		createIntegrationMessage(
			{
				event: createDomainEvent("NoteWritten", { text }),
				source: { aggregateType: "Note", aggregateId: "note-1" },
				position: {
					aggregateVersion: 1,
					commitSequence: 0,
					commitSize: 1,
					previousEventfulAggregateVersion: null,
				},
			},
			(event) => ({
				type: "note.written",
				version: 1,
				payload: event.payload,
			}),
		);

	// #region idempotent-use-case
	/** Adds the text of a note to the digest, one time for a message. */
	const addToDigest = (message: IntegrationMessage, signal: AbortSignal) =>
		withIdempotentCommit(
			{ scope, outbox, idempotency: new PgIdempotencyStore(), signal },
			{
				key: `digest:${message.messageId}`,
				fingerprint: createHash("sha256")
					.update(JSON.stringify(message.payload))
					.digest("hex"),
			},
			async (tx) => {
				await tx.query("INSERT INTO digest_entry (text) VALUES ($1)", [
					(message.payload as { text: string }).text,
				]);
			},
		);
	// #endregion idempotent-use-case

	const digest = async () =>
		(await database.pool.query("SELECT text FROM digest_entry")).rows.map(
			(row) => row.text,
		);

	const startWorker = (
		react: (message: IntegrationMessage, signal: AbortSignal) => Promise<void>,
		classifyFailure?: DeliveryFailureClassifier,
	) =>
		running.boss.work<IntegrationMessageJob>(
			"notes",
			{ perJobResults: true, pollingIntervalSeconds: 0.5 },
			integrationMessageJobHandler(react, classifyFailure),
		);

	const send = (message: IntegrationMessage) =>
		running.boss.send(
			"notes",
			{ body: encodeIntegrationMessage(message) },
			{ id: message.messageId },
		);

	/** A job as pg-boss gives it to the handler, with the fields that the handler reads. */
	const jobOf = (message: IntegrationMessage) =>
		({
			id: message.messageId,
			data: { body: encodeIntegrationMessage(message) },
			signal: new AbortController().signal,
		}) as Job<IntegrationMessageJob>;

	const jobWithId = (id: string) => running.boss.getJobById("notes", id);
	const stateOfJob = async (id: string) => (await jobWithId(id))?.state;
	const deadLetters = () =>
		running.boss.findJobs<IntegrationMessageJob>("notes-dead");

	it("commits the write of a use case one time when pg-boss delivers its job two times", async () => {
		const message = noteWritten("first");
		const replays: boolean[] = [];
		await startWorker(async (delivered, signal) => {
			const { replayed } = await addToDigest(delivered, signal);
			replays.push(replayed);
			if (!replayed) {
				throw new Error("the worker failed after the commit of the use case");
			}
		});

		await send(message);

		await expect
			.poll(() => stateOfJob(message.messageId), { timeout: 4_000 })
			.toBe("completed");
		expect(replays).toEqual([false, true]);
		expect(await digest()).toEqual(["first"]);
	});

	it("delivers a job again after its use case failed with a retryable conflict", async () => {
		const message = noteWritten("first");
		let attempts = 0;
		await startWorker(async (delivered, signal) => {
			attempts += 1;
			if (attempts === 1) {
				throw new ConcurrencyConflictError({
					identity: { aggregateType: "Digest", aggregateId: "digest-1" },
					expectedVersion: 0,
					reason: "stale_version",
					actualVersion: 1,
				});
			}
			await addToDigest(delivered, signal);
		});

		await send(message);

		await expect
			.poll(() => stateOfJob(message.messageId), { timeout: 4_000 })
			.toBe("completed");
		expect(attempts).toBe(2);
		expect(await digest()).toEqual(["first"]);
	});

	it("delivers a job again after a timeout of its use case, also when the cause of the timeout is not retryable", async () => {
		const message = noteWritten("first");
		let attempts = 0;
		await startWorker(async (delivered, signal) => {
			attempts += 1;
			if (attempts === 1) {
				const timeout = new DOMException(
					"the digest timed out",
					"TimeoutError",
				);
				Object.defineProperty(timeout, "cause", {
					value: new DigestClosedError(),
				});
				throw timeout;
			}
			await addToDigest(delivered, signal);
		});

		await send(message);

		await expect
			.poll(() => stateOfJob(message.messageId), { timeout: 4_000 })
			.toBe("completed");
		expect(attempts).toBe(2);
		expect(await deadLetters()).toEqual([]);
	});

	it("delivers a job again after a failure that states retryable false and that no classifier calls permanent", async () => {
		const message = noteWritten("first");
		let attempts = 0;
		await startWorker(async (delivered, signal) => {
			attempts += 1;
			if (attempts === 1) throw new DigestClosedError();
			await addToDigest(delivered, signal);
		});

		await send(message);

		await expect
			.poll(() => stateOfJob(message.messageId), { timeout: 4_000 })
			.toBe("completed");
		expect(attempts).toBe(2);
		expect(await deadLetters()).toEqual([]);
	});

	it("moves a job to the dead letter queue after a failure that the classifier calls permanent, and makes no further attempt", async () => {
		const message = noteWritten("first");
		let attempts = 0;
		await startWorker(
			async () => {
				attempts += 1;
				throw new DigestClosedError();
			},
			(error) =>
				error instanceof DigestClosedError
					? "permanent"
					: classifyDeliveryFailure(error),
		);

		await send(message);

		await expect.poll(deadLetters, { timeout: 4_000 }).toHaveLength(1);
		expect(await deadLetters()).toMatchObject([
			{ data: { body: encodeIntegrationMessage(message) } },
		]);
		expect(await jobWithId(message.messageId)).toMatchObject({
			state: "failed",
			retryCount: 0,
			output: { code: "DIGEST_CLOSED" },
		});
		expect(attempts).toBe(1);
	});

	it("answers deadletter for a job after a failure for which the classifier gives a classification of the kind permanent", async () => {
		const message = noteWritten("first");
		const failure = new DigestClosedError();
		const handle = integrationMessageJobHandler(
			async () => {
				throw failure;
			},
			() => ({ kind: "permanent", redeliveryDelayMs: 90_000 }),
		);

		const results = await handle([jobOf(message)]);

		expect(results).toEqual([
			{ id: message.messageId, status: "deadletter", output: failure },
		]);
	});

	it("answers failed for a job whose classifier throws, and keeps the result of each other job of the batch", async () => {
		const first = noteWritten("first");
		const second = noteWritten("second");
		const failure = new DigestClosedError();
		const classifierError = new Error("the classifier has a fault");
		const handle = integrationMessageJobHandler(
			async (message) => {
				if (message.messageId === second.messageId) throw failure;
			},
			() => {
				throw classifierError;
			},
		);

		const results = await handle([jobOf(first), jobOf(second)]);

		expect(results).toEqual([
			{ id: first.messageId, status: "completed" },
			{
				id: second.messageId,
				status: "failed",
				output: { failure, classifierError },
			},
		]);
	});

	it("answers failed for a job whose classifier returns an invalid kind, and gives the error of the classifier in the output", async () => {
		const message = noteWritten("first");
		const failure = new DigestClosedError();
		const handle = integrationMessageJobHandler(
			async () => {
				throw failure;
			},
			(() => "fatal") as unknown as DeliveryFailureClassifier,
		);

		const results = await handle([jobOf(message)]);

		expect(results).toEqual([
			{
				id: message.messageId,
				status: "failed",
				output: {
					failure,
					classifierError: new TypeError(
						"Delivery failure classifier returned invalid kind: fatal",
					),
				},
			},
		]);
	});

	it("keeps the answer deadletter for a job whose classifier returns an invalid redelivery delay, and gives the error of the classifier in the output", async () => {
		const message = noteWritten("first");
		const failure = new DigestClosedError();
		const handle = integrationMessageJobHandler(
			async () => {
				throw failure;
			},
			() => ({ kind: "permanent", redeliveryDelayMs: Number.NaN }),
		);

		const results = await handle([jobOf(message)]);

		expect(results).toEqual([
			{
				id: message.messageId,
				status: "deadletter",
				output: {
					failure,
					classifierError: new TypeError(
						"Delivery failure classifier returned invalid redeliveryDelayMs: NaN",
					),
				},
			},
		]);
	});

	it("moves a job that holds no valid integration message to the dead letter queue, and does not run the use case", async () => {
		let attempts = 0;
		await startWorker(async () => {
			attempts += 1;
		});

		const jobId = await running.boss.send("notes", { body: "{" });

		await expect.poll(deadLetters, { timeout: 4_000 }).toHaveLength(1);
		expect(await jobWithId(jobId ?? "")).toMatchObject({
			state: "failed",
			retryCount: 0,
			output: { code: "INVALID_INTEGRATION_MESSAGE" },
		});
		expect(attempts).toBe(0);
	});
});
