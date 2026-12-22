import {
	DeadlineProcessor,
	type DomainEvent,
	OutboxDispatcher,
	outboxWriterAcceptingEventLoss,
	withIdempotentCommit,
} from "@shirudo/ddd-kit";
import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { PgDeadlineStore } from "../../src/pg-deadline-store";
import { PgIdempotencyStore } from "../../src/pg-idempotency-store";
import { PgOutbox } from "../../src/pg-outbox";
import { fromPgPool } from "../../src/pg-pool-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { integrationMessageJobHandler } from "../pg-boss/integration-message-job-handler";
import type { IntegrationMessageJob } from "../pg-boss/pg-boss-sink";
import type { HoldPoint, WorkerReport, WorkerTask } from "./worker-protocol";

const task = JSON.parse(process.argv[2] ?? "") as WorkerTask;
const report = (message: WorkerReport) => process.send?.(message);

const idleTimeout = task.idleInTransactionTimeoutMs ?? 0;
const pool = new Pool({
	connectionString: task.postgresUri,
	options: `-c search_path=${task.schema} -c idle_in_transaction_session_timeout=${idleTimeout}`,
});
pool.on("error", () => {});
const scope = new PgTransactionScope(pool);

const released = new Promise<void>((resolve) =>
	process.once("message", () => resolve()),
);
let held = false;
async function holdAt(at: HoldPoint["at"], delivery: string): Promise<void> {
	if (held || task.hold?.at !== at || task.hold.delivery !== delivery) return;
	held = true;
	report({ type: "holds", delivery });
	await released;
}

/** Commits the effect of a delivery one time. The kit owns the commit. */
async function applyOnce(delivery: string): Promise<void> {
	const { replayed } = await withIdempotentCommit(
		{
			scope,
			outbox: outboxWriterAcceptingEventLoss(),
			idempotency: new PgIdempotencyStore(),
		},
		{ key: delivery, fingerprint: delivery },
		async (tx) => {
			await tx.query("INSERT INTO effect (delivery) VALUES ($1)", [delivery]);
			await holdAt("before the commit", delivery);
		},
	);
	report({ type: "applied", delivery, replayed });
	await holdAt("after the commit", delivery);
}

const reportFailure = (error: unknown) =>
	report({ type: "delivery failed", message: String(error) });
const observers = {
	onPollError: reportFailure,
	onDispatchError: reportFailure,
	onDeliveryError: reportFailure,
	onDeadLetter: () => {},
};

switch (task.role) {
	case "job consumer": {
		const boss = new PgBoss({
			connectionString: task.postgresUri,
			schema: task.bossSchema,
			supervise: false,
			schedule: false,
			migrate: false,
		});
		boss.on("error", reportFailure);
		await boss.start();
		for (const queue of task.queues) {
			await boss.work<IntegrationMessageJob>(
				queue,
				{ perJobResults: true, pollingIntervalSeconds: 0.5 },
				integrationMessageJobHandler(async (message) => {
					try {
						await applyOnce(`${queue}:${message.messageId}`);
					} catch (error) {
						reportFailure(error);
						throw error;
					}
				}),
			);
		}
		break;
	}
	case "outbox dispatcher": {
		const { failsHeldDelivery = false } = task;
		const dispatcher = new OutboxDispatcher<DomainEvent<string, unknown>>({
			outbox: new PgOutbox({ pool, claim: { leaseMs: task.leaseMs } }),
			sink: {
				publish: async ({ event }) => {
					await applyOnce(event.eventId);
					if (failsHeldDelivery && task.hold?.delivery === event.eventId) {
						throw new Error("the sink rejects the held delivery");
					}
				},
			},
			observers,
		});
		if (failsHeldDelivery) {
			await dispatcher.drainOnce();
			report({ type: "pass ended" });
		} else {
			await dispatcher.run(new AbortController().signal);
		}
		break;
	}
	case "deadline poller":
		await new DeadlineProcessor<string>({
			store: new PgDeadlineStore(fromPgPool(pool)),
			handler: ({ payload }) => applyOnce(payload),
			observers,
		}).run(new AbortController().signal);
}
