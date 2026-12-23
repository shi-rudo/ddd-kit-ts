import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { pgBossCommandTransport } from "../pg-boss/pg-boss-command-transport";
import { RecoveryDiagnostics } from "../recovery-diagnostics";
import {
	openRestorableDatabase,
	type RestorableDatabase,
} from "../restorable-database";
import { WorkerProcess } from "../worker-process/worker-process";
import type { HoldPoint } from "../worker-process/worker-protocol";
import {
	type FakePaymentProvider,
	startFakePaymentProvider,
} from "./fake-payment-provider";
import { httpPaymentProvider } from "./http-payment-provider";
import { operationKeyOf, type PaymentId } from "./provider-payment";
import { PROVIDER_QUEUE, ProviderPayments } from "./provider-payments";
import {
	type RestoreReconcilerOptions,
	reconcileAfterRestore,
} from "./reconcile-after-restore";

const PAYMENT = "payment-1" as PaymentId;
const PAYMENT_KEY = operationKeyOf(PAYMENT, "RequestPayment");
const REFUND_KEY = operationKeyOf(PAYMENT, "RefundPayment");
const LONG_EVIDENCE_MS = 3_600_000;

interface Application {
	readonly pool: Pool;
	readonly boss: PgBoss;
	readonly payments: ProviderPayments;
}

describe("a database that is older than an effect at the provider", {
	timeout: 60_000,
}, () => {
	let database: RestorableDatabase;
	let provider: FakePaymentProvider;
	let application: Application | undefined;
	let workers: WorkerProcess[];
	let diagnostics: RecoveryDiagnostics;

	beforeEach(async () => {
		workers = [];
		diagnostics = new RecoveryDiagnostics();
		provider = await startFakePaymentProvider(async () => {});
		database = await openRestorableDatabase();
		const { pool, boss } = await startApplication();
		for (const file of ["event-stream.sql", "command-outbox.sql"]) {
			const ddl = new URL(`../../sql/${file}`, import.meta.url);
			await pool.query(await readFile(ddl, "utf8"));
		}
		await boss.createQueue(PROVIDER_QUEUE, {
			expireInSeconds: 2,
			retryLimit: 30,
			retryDelay: 1,
		});
	});

	afterEach(async ({ task }) => {
		await stopEverything();
		await diagnostics.writeTo(`${task.name.replaceAll(/\W+/g, "-")}.json`, {
			state: task.result?.state,
			requests: provider.requests,
			effects: provider.effects,
			reports: workers.map((worker) => worker.reports),
		});
		await provider.stop();
		await database.teardown();
	});

	/** The restore can end a session that still closes. */
	function openPool(connectionString: string): Pool {
		const pool = new Pool({ connectionString });
		pool.on("error", (error) => diagnostics.sawError("pool", error));
		return pool;
	}

	async function startApplication(): Promise<Application> {
		const pool = openPool(database.applicationUri);
		const boss = new PgBoss({
			connectionString: database.applicationUri,
			superviseIntervalSeconds: 1,
			monitorIntervalSeconds: 1,
		});
		boss.on("error", (error) => diagnostics.sawError("pg-boss", error));
		await boss.start();
		const payments = new ProviderPayments({
			pool,
			transport: pgBossCommandTransport(boss),
		});
		application = { pool, boss, payments };
		return application;
	}

	async function stopEverything(): Promise<void> {
		await Promise.all(workers.map((worker) => worker.kill()));
		await application?.boss.stop({ graceful: false });
		await application?.pool.end();
		application = undefined;
	}

	function running(): Application {
		if (application === undefined) throw new Error("no application runs");
		return application;
	}

	function startOperator(
		evidenceMs = LONG_EVIDENCE_MS,
		hold?: HoldPoint,
	): WorkerProcess {
		const worker = new WorkerProcess({
			role: "payment operator",
			postgresUri: database.applicationUri,
			schema: "public",
			bossSchema: "pgboss",
			providerUrl: provider.url,
			evidenceMs,
			...(hold && { hold }),
		});
		workers.push(worker);
		return worker;
	}

	const untilPerformed = (worker: WorkerProcess, delivery: string) =>
		diagnostics.waitFor(
			`a worker performed ${delivery}`,
			async () => worker.hasReported({ type: "performed", delivery }),
			Boolean,
		);

	/** Copies the database at this moment, and lets the application continue. */
	async function backUp(): Promise<number> {
		await stopEverything();
		const takenAt = await database.backUp();
		await startApplication();
		return takenAt;
	}

	async function restore(): Promise<void> {
		await stopEverything();
		await database.restore();
	}

	async function reconcile(
		backupTakenAt: number,
		options: Partial<RestoreReconcilerOptions> = {},
	) {
		const pool = openPool(database.operatorUri);
		const boss = new PgBoss({
			connectionString: database.operatorUri,
			supervise: false,
			schedule: false,
			migrate: false,
		});
		boss.on("error", (error) => diagnostics.sawError("pg-boss", error));
		await boss.start();
		try {
			return await reconcileAfterRestore({
				backupTakenAt,
				acceptedSince: backupTakenAt,
				applicationStoppedAt: Date.now(),
				listingDelayMs: 0,
				provider: httpPaymentProvider(provider.url),
				payments: new ProviderPayments({
					pool,
					transport: pgBossCommandTransport(boss),
				}),
				...options,
			});
		} finally {
			await boss.stop({ graceful: false });
			await pool.end();
		}
	}

	async function resume(): Promise<void> {
		await database.allowApplication();
		await startApplication();
	}

	const progress = (operation: "RequestPayment" | "RefundPayment") =>
		running().payments.change(PAYMENT, (payment) =>
			payment.progressOf(operation),
		);

	const storedEventTypes = async (): Promise<string[]> =>
		(
			await running().pool.query(
				`SELECT event_type AS type
				FROM ddd_kit_event_stream
				ORDER BY position`,
			)
		).rows.map(({ type }) => type);

	const sendsOf = (key: string) =>
		provider.requests.filter((request) => request === `send ${key}`).length;

	it.each([
		["still knows", () => {}],
		["forgot", () => provider.forget(PAYMENT_KEY)],
	] as const)(
		"records the effect, and sends nothing, when the provider %s the key",
		async (_, changeMemory) => {
			await running().payments.request(PAYMENT, 4_200);
			const backupTakenAt = await backUp();
			await untilPerformed(startOperator(), PAYMENT_KEY);
			await restore();
			changeMemory();

			expect(await reconcile(backupTakenAt)).toEqual([]);
			await resume();
			await untilPerformed(startOperator(), PAYMENT_KEY);

			expect(sendsOf(PAYMENT_KEY)).toBe(1);
			expect(provider.effects).toHaveLength(1);
			expect(await progress("RequestPayment")).toEqual({
				step: "accepted",
				receiptId: "receipt-1",
			});
		},
	);

	it("sends an operation without an effect one time, with the same key", async () => {
		await running().payments.request(PAYMENT, 4_200);
		const backupTakenAt = await backUp();
		await restore();

		await reconcile(backupTakenAt);
		await resume();
		await untilPerformed(startOperator(), PAYMENT_KEY);

		expect(provider.requests).toEqual([
			"list",
			`find ${PAYMENT_KEY}`,
			`send ${PAYMENT_KEY}`,
		]);
		expect(provider.effects).toHaveLength(1);
		expect((await progress("RequestPayment")).step).toBe("accepted");
	});

	it("becomes unresolved, and sends nothing, when the provider can prove nothing", async () => {
		await running().payments.request(PAYMENT, 4_200);
		const backupTakenAt = await backUp();
		await untilPerformed(startOperator(), PAYMENT_KEY);
		await restore();
		provider.forget(PAYMENT_KEY);
		provider.hideFromList(PAYMENT_KEY);

		await reconcile(backupTakenAt);
		await resume();
		await untilPerformed(startOperator(1), PAYMENT_KEY);

		expect(sendsOf(PAYMENT_KEY)).toBe(1);
		expect(await storedEventTypes()).toEqual([
			"OperationIssued",
			"OperationContinuedAfterRestore",
			"OperationUnresolved",
		]);
		const { rows } = await running().pool.query(
			`SELECT (payload->>'startedAt')::float8 AS "startedAt"
			FROM ddd_kit_event_stream
			WHERE event_type = 'OperationContinuedAfterRestore'`,
		);
		expect(rows).toEqual([{ startedAt: backupTakenAt }]);
	});

	it("refuses a worker until the reconciliation ends, also after a failed one", async () => {
		await running().payments.request(PAYMENT, 4_200);
		const backupTakenAt = await backUp();
		await restore();
		await provider.stop();

		await expect(reconcile(backupTakenAt)).rejects.toThrow();
		const tooEarly = startOperator();

		expect(await tooEarly.untilExit()).toContain("too many connections");
		expect(provider.requests).toEqual([]);
		provider = await startFakePaymentProvider(async () => {});
		await reconcile(backupTakenAt);
		await resume();
		await untilPerformed(startOperator(), PAYMENT_KEY);
		expect(provider.effects).toHaveLength(1);
	});

	it.each([
		["issued", async () => {}],
		[
			"started",
			async () => {
				const worker = startOperator(LONG_EVIDENCE_MS, {
					delivery: PAYMENT_KEY,
					at: "before the request",
				});
				await diagnostics.waitFor(
					"a worker started the operation",
					async () => worker.hasReported({ type: "holds" }),
					Boolean,
				);
			},
		],
	] as const)(
		"continues an operation that is %s when the queue deleted its command",
		async (step, reachStep) => {
			await running().payments.request(PAYMENT, 4_200);
			await reachStep();
			expect((await progress("RequestPayment")).step).toBe(step);
			// pg-boss does the same with a job that is older than its retention.
			await running().boss.deleteAllJobs(PROVIDER_QUEUE);
			const backupTakenAt = await backUp();
			await restore();

			await reconcile(backupTakenAt);
			await resume();
			await untilPerformed(startOperator(), PAYMENT_KEY);

			expect(sendsOf(PAYMENT_KEY)).toBe(1);
			expect((await progress("RequestPayment")).step).toBe("accepted");
		},
	);

	it("changes nothing while the list of the provider can be incomplete", async () => {
		await running().payments.request(PAYMENT, 4_200);
		const backupTakenAt = await backUp();
		await restore();

		await expect(
			reconcile(backupTakenAt, { listingDelayMs: 60_000 }),
		).rejects.toMatchObject({ code: "PROVIDER_LIST_INCOMPLETE" });

		expect(provider.requests).toEqual([]);
		await resume();
		expect(await storedEventTypes()).toEqual(["OperationIssued"]);
	});

	it("records an effect from before the backup that the copy does not know", async () => {
		await running().payments.request(PAYMENT, 4_200);
		await untilPerformed(startOperator(), PAYMENT_KEY);
		provider.forget(PAYMENT_KEY);
		const lastCompleteRun = Date.now();
		await httpPaymentProvider(provider.url).send({
			key: PAYMENT_KEY,
			operation: "RequestPayment",
			amountMinor: 4_200,
		});
		const backupTakenAt = await backUp();
		await restore();

		await reconcile(backupTakenAt, { acceptedSince: lastCompleteRun });
		await resume();

		expect(await progress("RequestPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-1",
			secondReceiptIds: ["receipt-2"],
		});
	});

	it("records a payment and a refund that the restore lost, so nobody can repeat them", async () => {
		const backupTakenAt = await backUp();
		await running().payments.request(PAYMENT, 4_200);
		const worker = startOperator();
		await untilPerformed(worker, PAYMENT_KEY);
		await running().payments.change(PAYMENT, (payment) => payment.refund());
		await untilPerformed(worker, REFUND_KEY);
		await restore();
		provider.forget(PAYMENT_KEY);
		provider.forget(REFUND_KEY);

		await reconcile(backupTakenAt);
		await reconcile(backupTakenAt);
		await resume();

		const found = ["OperationFoundAfterRestore", "OperationFoundAfterRestore"];
		expect(await storedEventTypes()).toEqual(found);
		await expect(running().payments.request(PAYMENT, 4_200)).rejects.toThrow();
		await running().payments.change(PAYMENT, (payment) => payment.refund());
		expect(await storedEventTypes()).toEqual(found);
		expect(await running().boss.findJobs(PROVIDER_QUEUE)).toEqual([]);
		expect(await progress("RefundPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-2",
		});
	});

	it("records a lost refund on a payment that the copy knows", async () => {
		await running().payments.request(PAYMENT, 4_200);
		const first = startOperator();
		await untilPerformed(first, PAYMENT_KEY);
		const backupTakenAt = await backUp();
		await running().payments.change(PAYMENT, (payment) => payment.refund());
		await untilPerformed(startOperator(), REFUND_KEY);
		await restore();

		await reconcile(backupTakenAt);
		await resume();

		expect((await storedEventTypes()).at(-1)).toBe(
			"OperationFoundAfterRestore",
		);
		expect(await progress("RefundPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-2",
		});
	});

	it("returns the effects of other systems, and records nothing for them", async () => {
		const backupTakenAt = await backUp();
		const foreignKeys = [
			"a key of another system",
			"another-installation:payment-1:RequestPayment",
			"payment-1:RequestPayment",
		];
		for (const key of foreignKeys) {
			await httpPaymentProvider(provider.url).send({
				key,
				operation: "RequestPayment",
				amountMinor: 1,
			});
		}
		await restore();

		const foreign = await reconcile(backupTakenAt);

		expect(foreign.map(({ key }) => key)).toEqual(foreignKeys);
		await resume();
		expect(await storedEventTypes()).toEqual([]);
	});
});
