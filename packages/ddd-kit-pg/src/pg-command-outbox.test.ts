import {
	type AggregateIdentity,
	type CommandOutboxCommitCandidate,
	createDomainEvent,
	type DomainEvent,
	type DurableCommandMessage,
	type PublishedCommand,
} from "@shirudo/ddd-kit";
import { createCommandOutboxContractTests } from "@shirudo/ddd-kit/testing";
import { describe, expect, it } from "vite-plus/test";
import { openIsolatedSchema } from "../test/isolated-schema";
import { PgCommandOutbox, type PgCommandTransport } from "./pg-command-outbox";
import { PgOutbox } from "./pg-outbox";
import type { PgQueryExecutor } from "./pg-query-executor";
import { PgTransactionScope } from "./pg-transaction-scope";

type RequestPayment = PublishedCommand<
	"RequestPayment",
	{ [field: string]: string | number }
>;
type Commit = CommandOutboxCommitCandidate<RequestPayment>;

const ROLLBACK = new Error("the test asked for a rollback");
const rejection = { code: "EVENT_COLLECTION_FAILED" };
const checkout: AggregateIdentity = {
	aggregateType: "Checkout",
	aggregateId: "order-1",
};

function requestPayment(payload: RequestPayment["payload"]): RequestPayment {
	return { type: "RequestPayment", version: 1, payload };
}

function messageOf(
	originEventId: string,
	command: RequestPayment,
	index = 0,
): DurableCommandMessage<RequestPayment> {
	return {
		messageId: `${originEventId}:command:${index}`,
		recordedAt: "2027-04-05T06:07:08.000Z",
		destination: "payment-commands",
		command,
		causationId: originEventId,
	};
}

/** One commit of the checkout with one command, at the given aggregate version. */
function commitAt(
	aggregateVersion: number,
	{
		eventId = `event-${aggregateVersion}`,
		payload = { amountMinor: aggregateVersion },
	}: { eventId?: string; payload?: RequestPayment["payload"] } = {},
): Commit {
	return {
		origin: {
			eventId,
			source: checkout,
			position: { aggregateVersion, commitSequence: 0, commitSize: 1 },
		},
		messages: [messageOf(eventId, requestPayment(payload))],
	};
}

/** A transport that keeps each command in a table of the test. */
const tableTransport: PgCommandTransport<RequestPayment> = {
	send: async (commits, tx) => {
		for (const { origin, messages } of commits) {
			for (const message of messages) {
				await tx.query(
					"INSERT INTO sent_command (origin_event_id, message) VALUES ($1, $2::jsonb)",
					[origin.eventId, JSON.stringify(message)],
				);
			}
		}
	},
};

async function openCommandOutbox(
	transport: PgCommandTransport<RequestPayment> = tableTransport,
) {
	const database = await openIsolatedSchema();
	await database.applySql("command-outbox.sql");
	await database.pool.query(
		`CREATE TABLE sent_command (
			position bigserial PRIMARY KEY,
			origin_event_id text NOT NULL,
			message jsonb NOT NULL
		)`,
	);
	const scope = new PgTransactionScope(database.pool);
	const outbox = new PgCommandOutbox<RequestPayment>({ transport });
	const rolledBack = (write: (tx: PgQueryExecutor) => Promise<void>) =>
		scope
			.transactional(async (tx) => {
				await write(tx);
				throw ROLLBACK;
			})
			.catch((error: unknown) => {
				if (error !== ROLLBACK) throw error;
			});
	const sentCommands = async () =>
		(
			await database.pool.query<{
				origin_event_id: string;
				message: DurableCommandMessage<RequestPayment>;
			}>("SELECT origin_event_id, message FROM sent_command ORDER BY position")
		).rows;
	return {
		database,
		scope,
		outbox,
		rolledBack,
		sentCommands,
		add: (commits: ReadonlyArray<Commit>) =>
			scope.transactional((tx) => outbox.add(commits, tx)),
		end: (sources: ReadonlyArray<AggregateIdentity>) =>
			scope.transactional((tx) => outbox.endEventSources(sources, tx)),
		receipts: async () =>
			(
				await database.pool.query(
					`SELECT
						origin_event_id,
						aggregate_type,
						aggregate_id,
						aggregate_version::int AS aggregate_version,
						commit_sequence,
						commit_size,
						previous_eventful_aggregate_version::int AS previous
					FROM ddd_kit_command_outbox_receipt
					ORDER BY position`,
				)
			).rows,
		teardown: database.teardown,
	};
}

describe("PgCommandOutbox contract suite", () => {
	const tests = createCommandOutboxContractTests<RequestPayment>({
		createEnvironment: async () => {
			const opened = await openCommandOutbox();
			return {
				outbox: opened.outbox,
				addCommitted: opened.add,
				addRolledBack: (commits) =>
					opened.rolledBack((tx) => opened.outbox.add(commits, tx)),
				endEventSourcesCommitted: opened.end,
				endEventSourcesRolledBack: (sources) =>
					opened.rolledBack((tx) => opened.outbox.endEventSources(sources, tx)),
				// The receipt holds the origin. The transport holds the commands.
				readAll: async () => {
					const sent = await opened.sentCommands();
					return (await opened.receipts()).map((receipt) => ({
						origin: {
							eventId: receipt.origin_event_id,
							source: {
								aggregateType: receipt.aggregate_type,
								aggregateId: receipt.aggregate_id,
							},
							position: {
								aggregateVersion: receipt.aggregate_version,
								commitSequence: receipt.commit_sequence,
								commitSize: receipt.commit_size,
							},
						},
						messages: sent
							.filter(
								(command) =>
									command.origin_event_id === receipt.origin_event_id,
							)
							.map((command) => command.message),
					}));
				},
				teardown: opened.teardown,
			};
		},
		createCommand: (seed) => requestPayment({ seed }),
		providesRolledBackAdds: true,
		providesRolledBackEnds: true,
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});
});

describe("PgCommandOutbox", () => {
	it("rejects a commit below the head of its source", async () => {
		const { add, receipts, teardown } = await openCommandOutbox();
		await add([commitAt(5)]);

		await expect(add([commitAt(4)])).rejects.toMatchObject(rejection);

		expect(await receipts()).toHaveLength(1);
		await teardown();
	});

	it("rejects another commit size at one aggregate version", async () => {
		const { add, teardown } = await openCommandOutbox();
		await add([commitAt(1)]);
		const second = commitAt(1, { eventId: "event-1b" });

		await expect(
			add([
				{
					...second,
					origin: {
						...second.origin,
						position: { aggregateVersion: 1, commitSequence: 1, commitSize: 2 },
					},
				},
			]),
		).rejects.toMatchObject(rejection);

		await teardown();
	});

	it("rejects a second origin at one source position", async () => {
		const { add, sentCommands, teardown } = await openCommandOutbox();
		await add([commitAt(1)]);

		await expect(
			add([commitAt(1, { eventId: "event-other" })]),
		).rejects.toMatchObject(rejection);

		expect(await sentCommands()).toHaveLength(1);
		await teardown();
	});

	it("links each receipt to the commit before it, also when many transactions of one source run at once", async () => {
		const { add, receipts, teardown } = await openCommandOutbox();

		const results = await Promise.allSettled(
			Array.from({ length: 10 }, (_, index) => add([commitAt(index + 1)])),
		);

		const stored = await receipts();
		const committed = results.filter((result) => result.status === "fulfilled");
		expect(committed.length).toBeGreaterThan(0);
		expect(stored).toHaveLength(committed.length);
		stored.forEach((receipt, index) => {
			expect(receipt.previous).toBe(
				stored[index - 1]?.aggregate_version ?? null,
			);
		});
		await teardown();
	});

	it("names the two fingerprints when a stored origin comes with other commands", async () => {
		const { add, teardown } = await openCommandOutbox();
		await add([commitAt(1, { payload: { amountMinor: 100 } })]);

		const conflict = add([commitAt(1, { payload: { amountMinor: 999 } })]);

		await expect(conflict).rejects.toMatchObject({
			...rejection,
			details: {
				eventId: "event-1",
				storedFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
				receivedFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		});
		await teardown();
	});

	it("treats the same commands with another key order as an exact retry", async () => {
		const { add, sentCommands, teardown } = await openCommandOutbox();
		await add([
			commitAt(1, { payload: { amountMinor: 100, currency: "EUR" } }),
		]);

		await add([
			commitAt(1, { payload: { currency: "EUR", amountMinor: 100 } }),
		]);

		expect(await sentCommands()).toHaveLength(1);
		await teardown();
	});

	it("keeps no content of a command in its receipt", async () => {
		const { add, database, teardown } = await openCommandOutbox();

		await add([commitAt(1, { payload: { cardholder: "Ada Lovelace" } })]);

		const { rows } = await database.pool.query(
			"SELECT row_to_json(receipt)::text AS receipt FROM ddd_kit_command_outbox_receipt AS receipt",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].receipt).not.toContain("Ada Lovelace");
		expect(rows[0].receipt).not.toContain("payment-commands");
		await teardown();
	});

	it("rejects a command that JSON does not keep, and writes nothing", async () => {
		const { add, receipts, sentCommands, teardown } = await openCommandOutbox();
		const notJson = { at: new Date(0) } as unknown as RequestPayment["payload"];

		await expect(
			add([commitAt(1), commitAt(2, { payload: notJson })]),
		).rejects.toThrow(/commits\[1\].*is not JSON-safe/);

		expect([await receipts(), await sentCommands()]).toEqual([[], []]);
		await teardown();
	});

	it("accepts the commit of an event that PgOutbox holds too, in one transaction", async () => {
		const { database, outbox, receipts, scope, teardown } =
			await openCommandOutbox();
		await database.applySql("outbox.sql");
		type CheckoutStarted = DomainEvent<"CheckoutStarted", unknown>;
		const eventOutbox = new PgOutbox<CheckoutStarted>({ pool: database.pool });
		const commit = commitAt(1);

		await scope.transactional(async (tx) => {
			await eventOutbox.add(
				[
					{
						event: createDomainEvent(
							"CheckoutStarted",
							{},
							{ eventId: commit.origin.eventId },
						),
						source: commit.origin.source,
						position: commit.origin.position,
					},
				],
				tx,
			);
			await outbox.add([commit], tx);
		});

		expect(await receipts()).toHaveLength(1);
		expect(await eventOutbox.getPending()).toHaveLength(1);
		await teardown();
	});

	describe("the transport", () => {
		async function openWithRecordingTransport() {
			const calls: Array<{
				commits: ReadonlyArray<Commit>;
				tx: PgQueryExecutor;
			}> = [];
			const opened = await openCommandOutbox({
				send: async (commits, tx) => {
					calls.push({ commits, tx });
				},
			});
			return { ...opened, calls };
		}

		it("gets the new commits of an add in one call, in input order, on the transaction of the add", async () => {
			const { calls, outbox, scope, teardown } =
				await openWithRecordingTransport();
			const commits = [commitAt(1), commitAt(2)];
			let transactionOfTheAdd: PgQueryExecutor | undefined;

			await scope.transactional(async (tx) => {
				transactionOfTheAdd = tx;
				await outbox.add(commits, tx);
			});

			expect(calls.map((call) => call.commits)).toEqual([commits]);
			expect(calls[0]?.tx).toBe(transactionOfTheAdd);
			await teardown();
		});

		it("gets no commit that the outbox holds", async () => {
			const { add, calls, teardown } = await openWithRecordingTransport();
			await add([commitAt(1)]);

			await add([commitAt(1), commitAt(2)]);

			expect(calls.map(({ commits }) => commits)).toEqual([
				[commitAt(1)],
				[commitAt(2)],
			]);
			await teardown();
		});

		it("gets no call when the outbox holds each commit of an add", async () => {
			const { add, calls, teardown } = await openWithRecordingTransport();
			await add([commitAt(1)]);

			await add([commitAt(1)]);

			expect(calls).toHaveLength(1);
			await teardown();
		});

		it("gets a commit without commands, because the commit is new", async () => {
			const { add, calls, teardown } = await openWithRecordingTransport();
			const withoutCommands = { ...commitAt(1), messages: [] };

			await add([withoutCommands]);

			expect(calls.map(({ commits }) => commits)).toEqual([[withoutCommands]]);
			await teardown();
		});

		it("gets no second call for a retry at the head whose receipt an operator deleted", async () => {
			const { add, calls, database, teardown } =
				await openWithRecordingTransport();
			await add([commitAt(5)]);
			await database.pool.query("DELETE FROM ddd_kit_command_outbox_receipt");

			await add([commitAt(5)]);

			expect(calls).toHaveLength(1);
			await teardown();
		});

		it("rolls the receipts of an add back when it fails", async () => {
			const refused = new Error("the transport refused the commands");
			const { add, receipts, teardown } = await openCommandOutbox({
				send: async () => {
					throw refused;
				},
			});

			await expect(add([commitAt(1)])).rejects.toBe(refused);

			expect(await receipts()).toEqual([]);
			await teardown();
		});
	});

	describe("after the end of a source", () => {
		it("keeps the receipts of the source, so a retry of an old commit stays a retry", async () => {
			const { add, end, receipts, sentCommands, teardown } =
				await openCommandOutbox();
			await add([commitAt(1)]);
			await add([commitAt(2)]);
			await end([checkout]);

			await add([commitAt(1)]);

			expect(await receipts()).toHaveLength(2);
			expect(await sentCommands()).toHaveLength(2);
			await teardown();
		});
	});
});
