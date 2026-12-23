import { readdir, readFile } from "node:fs/promises";
import {
	type AnyDomainEvent,
	type CommandOutboxCommitCandidate,
	createDomainEvent,
	type EventCommitCandidate,
	type PublishedCommand,
} from "@shirudo/ddd-kit";
import {
	PostgreSqlContainer,
	type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { PgCommandOutbox } from "../src/pg-command-outbox";
import { PgDeadlineStore } from "../src/pg-deadline-store";
import { PgIdempotencyStore } from "../src/pg-idempotency-store";
import { PgOutbox } from "../src/pg-outbox";
import { fromPgPool } from "../src/pg-pool-executor";
import { assertPgSchema } from "../src/pg-schema";
import { PgSnapshotStore } from "../src/pg-snapshot-store";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";
import { tableShapesOf } from "./schema-upgrade/table-shapes";
import {
	readUpgradeFiles,
	type UpgradeFile,
} from "./schema-upgrade/upgrade-files";

/**
 * The package has no release yet, so no upgrade ships. The baseline is an
 * earlier state of three files of `sql/`, and the upgrades are the changes that
 * these files got after it.
 */
const FIXTURE = new URL("./schema-upgrade/", import.meta.url);
const UPGRADED = ["outbox", "deadline", "snapshot"] as const;
const UNCHANGED = ["idempotency", "command-outbox"] as const;

describe("the version of a file in sql/", () => {
	const directory = new URL("../sql/", import.meta.url);

	it("is the number of its last upgrade, so a new install knows what it contains", async () => {
		const entries = await readdir(directory, { withFileTypes: true });
		const files = entries.filter((entry) => entry.isFile());
		const upgrades = entries.some(({ name }) => name === "upgrades")
			? await readUpgradeFiles(new URL("upgrades/", directory))
			: [];

		const stated: Record<string, string | undefined> = {};
		const expected: Record<string, string> = {};
		for (const { name } of files) {
			const sql = await readFile(new URL(name, directory), "utf8");
			stated[name] = /^-- Version (\d{4})\./.exec(sql)?.[1];
			const last = upgrades
				.filter((upgrade) =>
					upgrade.name.startsWith(`${name.replace(".sql", "")}/`),
				)
				.at(-1);
			expected[name] = last?.name.split("/")[1]?.slice(0, 4) ?? "0001";
		}

		expect(files).not.toEqual([]);
		expect(stated).toEqual(expected);
	});
});

describe.each(["postgres:18-alpine", "postgres:19-alpine"])(
	"an upgrade of the tables on %s",
	(image) => {
		let container: StartedPostgreSqlContainer;
		let database: IsolatedSchema;
		let upgrades: UpgradeFile[];

		beforeAll(async () => {
			container = await new PostgreSqlContainer(image).start();
			upgrades = await readUpgradeFiles(new URL("upgrades/", FIXTURE));
		});
		afterAll(() => container.stop());

		beforeEach(async () => {
			database = await openSchema();
			for (const file of UPGRADED) {
				const baseline = new URL(`baseline/${file}.sql`, FIXTURE);
				await database.pool.query(await readFile(baseline, "utf8"));
			}
			for (const file of UNCHANGED) await database.applySql(`${file}.sql`);
		});
		afterEach(() => database.teardown());

		const openSchema = () =>
			openIsolatedSchema({ postgresUri: container.getConnectionUri() });

		/** Runs each file in a transaction of its own, as a migration tool does. */
		async function run(files: readonly UpgradeFile[]): Promise<void> {
			for (const { sql } of files) {
				const client = await database.pool.connect();
				// A session that PostgreSQL ends also emits an `error` event.
				client.on("error", () => {});
				let failure: Error | undefined;
				try {
					await client.query("BEGIN");
					await client.query(sql);
					await client.query("COMMIT");
				} catch (error) {
					failure = error as Error;
					throw error;
				} finally {
					client.release(failure);
				}
			}
		}

		async function shapesOfNewInstall(): Promise<string[]> {
			const install = await openSchema();
			for (const file of [...UPGRADED, ...UNCHANGED]) {
				await install.applySql(`${file}.sql`);
			}
			const shapes = await tableShapesOf(install);
			await install.teardown();
			return shapes;
		}

		const assertSchema = () =>
			assertPgSchema(fromPgPool(database.pool), [...UPGRADED, ...UNCHANGED]);

		it("gives the columns, constraints and indexes of a new install", async () => {
			await expect(assertSchema()).rejects.toMatchObject({
				missing: [
					"ddd_kit_outbox.postponements",
					"ddd_kit_outbox.claim_count",
					"ddd_kit_outbox.deliverable_at",
					"ddd_kit_deadline.postponements",
					"ddd_kit_snapshot.ended",
				],
			});

			await run(upgrades);

			expect(await tableShapesOf(database)).toEqual(await shapesOfNewInstall());
			await expect(assertSchema()).resolves.toBeUndefined();
		});

		it.each([
			["a statement fails", "SELECT 1 / 0"],
			["the session ends", "SELECT pg_terminate_backend(pg_backend_pid())"],
		])(
			"leaves no part of a file behind when %s, and continues at that file",
			async (_reason, interruption) => {
				const [first, second, ...rest] = upgrades as [
					UpgradeFile,
					UpgradeFile,
					...UpgradeFile[],
				];
				await run([first]);
				const before = await tableShapesOf(database);

				await expect(
					run([{ ...second, sql: `${second.sql}; ${interruption}` }]),
				).rejects.toThrow();

				expect(await tableShapesOf(database)).toEqual(before);
				await run([second, ...rest]);
				expect(await tableShapesOf(database)).toEqual(
					await shapesOfNewInstall(),
				);
			},
		);

		it("keeps the pending work, the claims, the receipts and the ended sources", async () => {
			const scope = new PgTransactionScope(database.pool);
			const outbox = new PgOutbox<AnyDomainEvent>({
				pool: database.pool,
				claim: { leaseMs: 60_000 },
			});
			const sent: string[] = [];
			const commandOutbox = new PgCommandOutbox<PublishedCommand>({
				transport: {
					send: async (commits) => {
						sent.push(...commits.map(({ origin }) => origin.eventId));
					},
				},
			});
			const removed = { aggregateType: "Order", aggregateId: "removed" };
			const command = { key: "command-1", fingerprint: "fingerprint-1" };
			const idempotency = new PgIdempotencyStore();
			// The calls in this transaction use only columns of the baseline.
			await scope.transactional(async (tx) => {
				await outbox.add(
					[
						eventOf("claimed", 1),
						eventOf("claimed", 2),
						eventOf("waiting", 1),
						eventOf("removed", 1),
					],
					tx,
				);
				await outbox.endEventSources([removed], tx);
				await commandOutbox.add([commandCommitOf("removed", 1)], tx);
				await commandOutbox.endEventSources([removed], tx);
				await commandOutbox.add([commandCommitOf("waiting", 1)], tx);
				const claim = await idempotency.claim(
					tx,
					command.key,
					command.fingerprint,
				);
				if (claim.status !== "claimed") throw new Error("the key is not new");
				await idempotency.complete(tx, claim.claim, { orderId: "order-1" });
			});
			await database.pool.query(`
			UPDATE ddd_kit_outbox SET claimed_until = now() + interval '1 hour'
			WHERE event_id = 'claimed-1';
			UPDATE ddd_kit_outbox SET attempts = 3, last_error = 'timeout'
			WHERE event_id = 'waiting-1';
			INSERT INTO ddd_kit_deadline
				(process_name, key, due_at, deliverable_at, payload, attempts)
			VALUES ('reminder', 'order-1', now(), now(), '"payload"', 2);
			INSERT INTO ddd_kit_snapshot
				(aggregate_type, aggregate_id, state, version, snapshot_at)
			VALUES ('Order', 'waiting', '{"total": 1}', 1, now());
		`);

			await run(upgrades);

			// The claim of the older dispatcher holds back the source until it ends.
			const pending = await outbox.getPending();
			expect(
				pending.map(({ dispatchId, attempts }) => [dispatchId, attempts]),
			).toEqual([
				["waiting-1", 3],
				["removed-1", 0],
			]);
			await database.pool.query(
				"UPDATE ddd_kit_outbox SET claimed_until = now() WHERE event_id = 'claimed-1'",
			);
			expect(
				(await outbox.getPending()).map(({ dispatchId }) => dispatchId),
			).toEqual(["claimed-1", "claimed-2"]);

			const deadlines = new PgDeadlineStore<string>(fromPgPool(database.pool));
			expect(
				await deadlines.due(new Date(Date.now() + 60_000), 10),
			).toMatchObject([{ key: "order-1", payload: "payload", attempts: 2 }]);

			const snapshots = new PgSnapshotStore(fromPgPool(database.pool));
			const waiting = { aggregateType: "Order", aggregateId: "waiting" };
			expect(await snapshots.load(waiting)).toMatchObject({
				state: { total: 1 },
				version: 1,
			});

			expect(
				await scope.transactional((tx) =>
					idempotency.claim(tx, command.key, command.fingerprint),
				),
			).toEqual({ status: "completed", outcome: { orderId: "order-1" } });

			// The receipt makes the commit a retry, so the transport gets no command.
			sent.length = 0;
			await scope.transactional((tx) =>
				commandOutbox.add([commandCommitOf("waiting", 1)], tx),
			);
			expect(sent).toEqual([]);

			await expect(
				scope.transactional((tx) => outbox.add([eventOf("removed", 2)], tx)),
			).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
			await expect(
				scope.transactional((tx) =>
					commandOutbox.add([commandCommitOf("removed", 2)], tx),
				),
			).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });
		});
	},
);

const originOf = (aggregateId: string, aggregateVersion: number) => ({
	source: { aggregateType: "Order", aggregateId },
	position: { aggregateVersion, commitSequence: 0, commitSize: 1 },
});

function eventOf(
	aggregateId: string,
	aggregateVersion: number,
): EventCommitCandidate<AnyDomainEvent> {
	return {
		event: createDomainEvent(
			"OrderChanged",
			{},
			{ eventId: `${aggregateId}-${aggregateVersion}` },
		),
		...originOf(aggregateId, aggregateVersion),
	};
}

function commandCommitOf(
	aggregateId: string,
	aggregateVersion: number,
): CommandOutboxCommitCandidate<PublishedCommand> {
	const eventId = `${aggregateId}-${aggregateVersion}`;
	return {
		origin: { eventId, ...originOf(aggregateId, aggregateVersion) },
		messages: [
			{
				messageId: `${eventId}:command:0`,
				recordedAt: "2027-04-05T06:07:08.000Z",
				destination: "payments",
				command: { type: "RequestPayment", version: 1, payload: {} },
				causationId: eventId,
			},
		],
	};
}
