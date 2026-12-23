import {
	afterEach,
	beforeEach,
	describe,
	expect,
	inject,
	it,
} from "vite-plus/test";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import {
	type CommandMessageJob,
	pgBossCommandTransport,
} from "../pg-boss/pg-boss-command-transport";
import { type RunningPgBoss, startPgBoss } from "../pg-boss/running-pg-boss";
import { RecoveryDiagnostics } from "../recovery-diagnostics";
import { WorkerProcess } from "../worker-process/worker-process";
import type { HoldPoint } from "../worker-process/worker-protocol";
import {
	type FakePaymentProvider,
	startFakePaymentProvider,
} from "./fake-payment-provider";
import { httpPaymentProvider } from "./http-payment-provider";
import { operationKeyOf, type PaymentId } from "./provider-payment";
import {
	PROVIDER_QUEUE,
	type ProviderCommand,
	ProviderPayments,
} from "./provider-payments";
import { reconcileEffects } from "./reconcile-effects";

const PAYMENT = "payment-1" as PaymentId;
const PAYMENT_KEY = operationKeyOf(PAYMENT, "RequestPayment");
const REFUND_KEY = operationKeyOf(PAYMENT, "RefundPayment");
const UNKNOWN_KEY = operationKeyOf(
	"payment-unknown" as PaymentId,
	"RequestPayment",
);
const LONG_EVIDENCE_MS = 3_600_000;
/** Long enough to reach the first request, and short enough to wait for. */
const SHORT_EVIDENCE_MS = 3_000;

describe("a remote effect of a worker that dies", { timeout: 60_000 }, () => {
	let database: IsolatedSchema;
	let running: RunningPgBoss;
	let provider: FakePaymentProvider;
	let payments: ProviderPayments;
	let workers: WorkerProcess[];
	let diagnostics: RecoveryDiagnostics;
	let answersAllowed: Promise<void>;
	let sessionsDuringRequests: { all: number; inTransaction: number }[];

	beforeEach(async () => {
		workers = [];
		sessionsDuringRequests = [];
		answersAllowed = Promise.resolve();
		diagnostics = new RecoveryDiagnostics();
		database = await openIsolatedSchema();
		await database.applySql("event-stream.sql");
		await database.applySql("command-outbox.sql");
		running = await startPgBoss({
			superviseIntervalSeconds: 1,
			monitorIntervalSeconds: 1,
		});
		await running.boss.createQueue(PROVIDER_QUEUE, {
			expireInSeconds: 2,
			retryLimit: 30,
			retryDelay: 1,
		});
		provider = await startFakePaymentProvider(async () => {
			const { rows } = await database.pool.query(
				`SELECT
					count(*)::int AS all,
					count(xact_start)::int AS "inTransaction"
				FROM pg_stat_activity
				WHERE application_name = $1`,
				[`worker_${database.name}`],
			);
			sessionsDuringRequests.push(rows[0]);
			await answersAllowed;
		});
		payments = new ProviderPayments({
			pool: database.pool,
			transport: pgBossCommandTransport(running.boss),
		});
	});

	afterEach(async ({ task }) => {
		await Promise.all(workers.map((worker) => worker.kill()));
		await diagnostics.writeTo(`${task.name.replaceAll(/\W+/g, "-")}.json`, {
			state: task.result?.state,
			requests: provider.requests,
			effects: provider.effects,
			reports: workers.map((worker) => worker.reports),
		});
		await provider.stop();
		await running.teardown();
		await database.teardown();
	});

	function startOperator({
		hold,
		evidenceMs = LONG_EVIDENCE_MS,
	}: {
		hold?: HoldPoint;
		evidenceMs?: number;
	} = {}): WorkerProcess {
		const worker = new WorkerProcess({
			role: "payment operator",
			postgresUri: inject("postgresUri"),
			schema: database.name,
			bossSchema: running.schema,
			providerUrl: provider.url,
			evidenceMs,
			...(hold && { hold }),
		});
		workers.push(worker);
		return worker;
	}

	async function startHeldOperator(
		hold: HoldPoint,
		options: { evidenceMs?: number } = {},
	): Promise<WorkerProcess> {
		const worker = startOperator({ ...options, hold });
		await diagnostics.waitFor(
			`a worker holds ${hold.delivery} ${hold.at}`,
			async () => worker.hasReported({ type: "holds" }),
			Boolean,
		);
		return worker;
	}

	const untilPerformed = (worker: WorkerProcess, delivery: string) =>
		diagnostics.waitFor(
			`a worker performed ${delivery}`,
			async () => worker.hasReported({ type: "performed", delivery }),
			Boolean,
		);

	/** The start of a held operation is older than the hold. */
	const untilEvidenceRanOut = (heldAt: number) =>
		diagnostics.waitFor(
			"the evidence time ends",
			async () => Date.now() >= heldAt + SHORT_EVIDENCE_MS,
			Boolean,
		);

	const reconcile = (acceptedSince = 0) =>
		reconcileEffects(acceptedSince, {
			payments,
			provider: httpPaymentProvider(provider.url),
		});

	const progress = (operation: "RequestPayment" | "RefundPayment") =>
		payments.change(PAYMENT, (payment) => payment.progressOf(operation));

	/** What the endpoint for the notifications of the provider calls. */
	const notify = (
		operation: "RequestPayment" | "RefundPayment",
		receiptId: string,
	) =>
		payments.change(PAYMENT, (payment) =>
			payment.recordAcceptance(operation, receiptId),
		);

	const storedAcceptances = async (): Promise<string[]> =>
		(
			await database.pool.query(
				`SELECT payload->>'receiptId' AS receipt
				FROM ddd_kit_event_stream
				WHERE event_type = 'OperationAccepted'
				ORDER BY position`,
			)
		).rows.map(({ receipt }) => receipt);

	const storedEventTypes = async (): Promise<string[]> =>
		(
			await database.pool.query(
				`SELECT event_type AS type
				FROM ddd_kit_event_stream
				ORDER BY position`,
			)
		).rows.map(({ type }) => type);

	/** Sends the stored command again, as a second delivery of the queue. */
	async function sendCommandAgain(): Promise<void> {
		const [job] =
			await running.boss.findJobs<CommandMessageJob<ProviderCommand>>(
				PROVIDER_QUEUE,
			);
		if (job === undefined) throw new Error("the queue holds no command");
		await running.boss.send(PROVIDER_QUEUE, job.data);
	}

	describe.each([
		{
			operation: "RequestPayment",
			key: PAYMENT_KEY,
			issue: () => payments.request(PAYMENT, 4_200),
			earlier: [],
		},
		{
			operation: "RefundPayment",
			key: REFUND_KEY,
			issue: async () => {
				await payments.request(PAYMENT, 4_200);
				const worker = startOperator();
				await untilPerformed(worker, PAYMENT_KEY);
				await worker.kill();
				await payments.change(PAYMENT, (payment) => payment.refund());
			},
			earlier: [PAYMENT_KEY],
		},
	] as const)("$operation", ({ operation, key, issue, earlier }) => {
		it.each([
			["before the request", 0],
			["after the answer", 1],
			["after the record", 1],
		] as const)(
			"has one effect when the worker dies %s",
			async (at, effectsAtDeath) => {
				await issue();
				const worker = await startHeldOperator({ delivery: key, at });
				expect(provider.effects).toHaveLength(earlier.length + effectsAtDeath);

				await worker.kill();
				await untilPerformed(startOperator(), key);

				expect(provider.effects.map((effect) => effect.key)).toEqual([
					...earlier,
					key,
				]);
				expect(await progress(operation)).toEqual({
					step: "accepted",
					receiptId: provider.effects.at(-1)?.receiptId,
				});
			},
		);

		it("becomes unresolved, and sends nothing, when the provider forgot an effect that no worker recorded", async () => {
			await issue();
			const worker = await startHeldOperator({
				delivery: key,
				at: "after the answer",
			});
			await worker.kill();
			provider.forget(key);

			await untilPerformed(startOperator({ evidenceMs: 1 }), key);

			expect(await progress(operation)).toEqual({ step: "unresolved" });
			expect(provider.effects).toHaveLength(earlier.length + 1);
			expect(
				provider.requests.filter((request) => request === `send ${key}`),
			).toHaveLength(1);
		});
	});

	it("holds no transaction open while a request runs", async () => {
		await payments.request(PAYMENT, 4_200);
		const worker = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "after the answer",
		});
		await worker.kill();

		await untilPerformed(startOperator(), PAYMENT_KEY);

		expect(provider.requests).toEqual([
			`send ${PAYMENT_KEY}`,
			`find ${PAYMENT_KEY}`,
		]);
		expect(sessionsDuringRequests).toHaveLength(2);
		for (const sessions of sessionsDuringRequests) {
			expect(sessions.all).toBeGreaterThan(0);
			expect(sessions.inTransaction).toBe(0);
		}
	});

	it("has one effect when a suspended worker sends its request after its replacement", async () => {
		await payments.request(PAYMENT, 4_200);
		const suspended = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "before the request",
		});
		suspended.suspend();
		await untilPerformed(startOperator(), PAYMENT_KEY);

		suspended.resume();
		suspended.release();
		await untilPerformed(suspended, PAYMENT_KEY);

		expect(
			provider.requests.filter((request) => request === `send ${PAYMENT_KEY}`),
		).toHaveLength(2);
		expect(provider.effects).toHaveLength(1);
		expect(await storedAcceptances()).toEqual(["receipt-1"]);
	});

	it("keeps the receipt of a second effect that a suspended worker caused after the provider forgot the key", async () => {
		await payments.request(PAYMENT, 4_200);
		const suspended = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "before the request",
		});
		suspended.suspend();
		await untilPerformed(startOperator(), PAYMENT_KEY);
		provider.forget(PAYMENT_KEY);

		suspended.resume();
		suspended.release();
		await untilPerformed(suspended, PAYMENT_KEY);

		expect(provider.effects).toHaveLength(2);
		expect(await progress("RequestPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-1",
			secondReceiptIds: ["receipt-2"],
		});
	});

	describe("an operation that the provider rejects", () => {
		beforeEach(async () => {
			provider.reject(PAYMENT_KEY, "card declined");
			await payments.request(PAYMENT, 4_200);
		});

		it("ends as rejected, after one request", async () => {
			await untilPerformed(startOperator(), PAYMENT_KEY);

			expect(await progress("RequestPayment")).toEqual({
				step: "rejected",
				reason: "card declined",
			});
			expect(provider.requests).toEqual([`send ${PAYMENT_KEY}`]);
			expect(provider.effects).toEqual([]);
			await expect(
				payments.change(PAYMENT, (payment) => payment.refund()),
			).rejects.toMatchObject({ code: "OPERATION_NOT_POSSIBLE" });
		});

		it("ends as rejected when the worker dies before it records the answer", async () => {
			const worker = await startHeldOperator({
				delivery: PAYMENT_KEY,
				at: "after the answer",
			});
			await worker.kill();

			await untilPerformed(startOperator(), PAYMENT_KEY);

			expect(await progress("RequestPayment")).toEqual({
				step: "rejected",
				reason: "card declined",
			});
			expect(provider.requests).toEqual([
				`send ${PAYMENT_KEY}`,
				`find ${PAYMENT_KEY}`,
			]);
		});
	});

	it("stays unresolved when a late request is rejected after the provider forgot an accepted one", async () => {
		await payments.request(PAYMENT, 4_200);
		const suspended = await startHeldOperator(
			{ delivery: PAYMENT_KEY, at: "before the request" },
			{ evidenceMs: SHORT_EVIDENCE_MS },
		);
		const heldAt = Date.now();
		suspended.suspend();
		const accepted = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "after the answer",
		});
		await accepted.kill();
		provider.forget(PAYMENT_KEY);
		provider.reject(PAYMENT_KEY, "insufficient funds");
		await untilPerformed(startOperator({ evidenceMs: 1 }), PAYMENT_KEY);
		await untilEvidenceRanOut(heldAt);

		suspended.resume();
		suspended.release();
		await untilPerformed(suspended, PAYMENT_KEY);

		expect(provider.effects).toHaveLength(1);
		expect(provider.requests.at(-1)).toBe(`send ${PAYMENT_KEY}`);
		expect(await progress("RequestPayment")).toEqual({ step: "unresolved" });
	});

	it("reports an effect that a suspended worker caused after the provider rejected the operation", async () => {
		await payments.request(PAYMENT, 4_200);
		const suspended = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "before the request",
		});
		suspended.suspend();
		provider.reject(PAYMENT_KEY, "card declined");
		await untilPerformed(startOperator(), PAYMENT_KEY);
		expect((await progress("RequestPayment")).step).toBe("rejected");
		provider.forget(PAYMENT_KEY);

		suspended.resume();
		suspended.release();
		await untilPerformed(suspended, PAYMENT_KEY);

		expect(provider.effects).toHaveLength(1);
		expect(await storedEventTypes()).toEqual([
			"OperationIssued",
			"OperationStarted",
			"OperationRejected",
			"EffectFoundAfterRejection",
		]);
		expect(await progress("RequestPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-1",
		});
	});

	it("reports a possible earlier effect when a late request is accepted", async () => {
		await payments.request(PAYMENT, 4_200);
		const suspended = await startHeldOperator(
			{ delivery: PAYMENT_KEY, at: "before the request" },
			{ evidenceMs: SHORT_EVIDENCE_MS },
		);
		const heldAt = Date.now();
		suspended.suspend();
		const accepted = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "after the answer",
		});
		await accepted.kill();
		provider.forget(PAYMENT_KEY);
		await untilEvidenceRanOut(heldAt);

		suspended.resume();
		suspended.release();
		await untilPerformed(suspended, PAYMENT_KEY);

		expect(provider.effects).toHaveLength(2);
		expect(await storedEventTypes()).toEqual([
			"OperationIssued",
			"OperationStarted",
			"OperationUnresolved",
			"OperationAccepted",
		]);
	});

	it("sends nothing when the evidence time ends before the first request", async () => {
		await payments.request(PAYMENT, 4_200);

		await untilPerformed(startOperator({ evidenceMs: 0 }), PAYMENT_KEY);

		expect(provider.requests).toEqual([]);
		expect(await progress("RequestPayment")).toEqual({ step: "unresolved" });
	});

	describe("the reconciliation with the provider", () => {
		it.each([
			{
				recorded: "OperationAccepted",
				found: "SecondReceiptFound",
				prepare: () => {},
			},
			{
				recorded: "OperationRejected",
				found: "EffectFoundAfterRejection",
				prepare: () => provider.reject(PAYMENT_KEY, "card declined"),
			},
		])(
			"records $found for a late effect of a worker that died without a record, after $recorded",
			async ({ recorded, found, prepare }) => {
				await payments.request(PAYMENT, 4_200);
				const suspended = await startHeldOperator({
					delivery: PAYMENT_KEY,
					at: "before the request",
				});
				suspended.suspend();
				prepare();
				await untilPerformed(startOperator(), PAYMENT_KEY);
				provider.forget(PAYMENT_KEY);
				const effects = provider.effects.length;
				answersAllowed = new Promise(() => {});
				suspended.resume();
				suspended.release();
				await diagnostics.waitFor(
					"the provider accepts the late request",
					async () => provider.effects.length,
					(count) => count === effects + 1,
				);
				await suspended.kill();
				answersAllowed = Promise.resolve();
				const eventsWithoutTrace = [
					"OperationIssued",
					"OperationStarted",
					recorded,
				];
				expect(await storedEventTypes()).toEqual(eventsWithoutTrace);

				expect(await reconcile()).toEqual([]);
				expect(await reconcile()).toEqual([]);

				expect(await storedEventTypes()).toEqual([
					...eventsWithoutTrace,
					found,
				]);
			},
		);

		it("returns the effects that match no operation, and records the others", async () => {
			const client = httpPaymentProvider(provider.url);
			const sendDirectly = (key: string) =>
				client.send({ key, operation: "RequestPayment", amountMinor: 1 });
			await sendDirectly("a key of another system");
			await sendDirectly(UNKNOWN_KEY);
			await payments.request(PAYMENT, 4_200);
			await sendDirectly(REFUND_KEY);
			const worker = await startHeldOperator({
				delivery: PAYMENT_KEY,
				at: "after the answer",
			});
			await worker.kill();

			const unmatched = await reconcile();

			expect(unmatched.map(({ key }) => key)).toEqual([
				"a key of another system",
				UNKNOWN_KEY,
				REFUND_KEY,
			]);
			expect(await progress("RequestPayment")).toEqual({
				step: "accepted",
				receiptId: "receipt-4",
			});
		});

		it("asks only for the effects since the given time", async () => {
			await httpPaymentProvider(provider.url).send({
				key: "a key of another system",
				operation: "RequestPayment",
				amountMinor: 1,
			});

			expect(await reconcile(Date.now() + 60_000)).toEqual([]);
			expect(await reconcile()).toHaveLength(1);
		});
	});

	it("refuses a second refund after the provider rejected the first one", async () => {
		provider.reject(REFUND_KEY, "refund period ended");
		await payments.request(PAYMENT, 4_200);
		const worker = startOperator();
		await untilPerformed(worker, PAYMENT_KEY);
		const refund = () =>
			payments.change(PAYMENT, (payment) => payment.refund());
		await refund();
		await refund();
		await untilPerformed(worker, REFUND_KEY);

		await expect(refund()).rejects.toMatchObject({
			code: "OPERATION_NOT_POSSIBLE",
		});
		expect(await progress("RefundPayment")).toEqual({
			step: "rejected",
			reason: "refund period ended",
		});
	});

	it("lets an operator end an unresolved operation that had no effect, and later evidence of an effect wins", async () => {
		await payments.request(PAYMENT, 4_200);
		const worker = await startHeldOperator({
			delivery: PAYMENT_KEY,
			at: "before the request",
		});
		await worker.kill();
		await untilPerformed(startOperator({ evidenceMs: 1 }), PAYMENT_KEY);
		expect(await progress("RequestPayment")).toEqual({ step: "unresolved" });

		await payments.change(PAYMENT, (payment) =>
			payment.confirmNoEffect("RequestPayment", "no payment at the provider"),
		);

		expect(await progress("RequestPayment")).toEqual({
			step: "rejected",
			reason: "no payment at the provider",
		});
		await notify("RequestPayment", "receipt-1");
		expect(await progress("RequestPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-1",
		});
	});

	it("asks the provider nothing for a second delivery of a finished command", async () => {
		await payments.request(PAYMENT, 4_200);
		const worker = startOperator();
		await untilPerformed(worker, PAYMENT_KEY);
		await worker.kill();
		const requests = [...provider.requests];

		await sendCommandAgain();
		await untilPerformed(startOperator(), PAYMENT_KEY);

		expect(provider.requests).toEqual(requests);
		expect(await storedAcceptances()).toEqual(["receipt-1"]);
	});

	describe("a notification of the provider", () => {
		it("is recorded one time when it comes before the record of the worker, and again after it", async () => {
			await payments.request(PAYMENT, 4_200);
			const worker = await startHeldOperator({
				delivery: PAYMENT_KEY,
				at: "after the answer",
			});

			await notify("RequestPayment", "receipt-1");
			worker.release();
			await untilPerformed(worker, PAYMENT_KEY);
			await notify("RequestPayment", "receipt-1");

			expect(await storedAcceptances()).toEqual(["receipt-1"]);
			expect(await progress("RequestPayment")).toEqual({
				step: "accepted",
				receiptId: "receipt-1",
			});
		});

		it("changes nothing when it comes late, after the refund", async () => {
			await payments.request(PAYMENT, 4_200);
			const worker = startOperator();
			await untilPerformed(worker, PAYMENT_KEY);
			await payments.change(PAYMENT, (payment) => payment.refund());
			await untilPerformed(worker, REFUND_KEY);

			await notify("RefundPayment", "receipt-2");
			await notify("RequestPayment", "receipt-1");

			expect(await storedAcceptances()).toEqual(["receipt-1", "receipt-2"]);
			expect(provider.effects).toEqual([
				{ key: PAYMENT_KEY, receiptId: "receipt-1", amountMinor: 4_200 },
				{ key: REFUND_KEY, receiptId: "receipt-2", amountMinor: 4_200 },
			]);
		});

		it("resolves an unresolved payment, which only then accepts a refund", async () => {
			await payments.request(PAYMENT, 4_200);
			const worker = await startHeldOperator({
				delivery: PAYMENT_KEY,
				at: "after the answer",
			});
			await worker.kill();
			provider.forget(PAYMENT_KEY);
			const replacement = startOperator({ evidenceMs: 1 });
			await untilPerformed(replacement, PAYMENT_KEY);
			await replacement.kill();
			const refund = () =>
				payments.change(PAYMENT, (payment) => payment.refund());
			await expect(refund()).rejects.toMatchObject({
				code: "OPERATION_NOT_POSSIBLE",
			});

			await notify("RequestPayment", "receipt-1");
			await refund();
			await untilPerformed(startOperator(), REFUND_KEY);

			expect(provider.effects.map(({ key }) => key)).toEqual([
				PAYMENT_KEY,
				REFUND_KEY,
			]);
		});

		it("keeps a second receipt for one operation, one time", async () => {
			await payments.request(PAYMENT, 4_200);
			await untilPerformed(startOperator(), PAYMENT_KEY);

			await notify("RequestPayment", "receipt-of-a-second-effect");
			await notify("RequestPayment", "receipt-of-a-second-effect");
			await notify("RequestPayment", "receipt-1");

			expect(await progress("RequestPayment")).toEqual({
				step: "accepted",
				receiptId: "receipt-1",
				secondReceiptIds: ["receipt-of-a-second-effect"],
			});
		});
	});
});
