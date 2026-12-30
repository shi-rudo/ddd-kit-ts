import {
	type AggregateConfig,
	type AggregateIdentity,
	AggregateNotFoundError,
	type AggregatePersistence,
	createDomainEvent,
	type DispatchTrackingOutbox,
	type DomainEvent,
	defineRepository,
	EventSourcedAggregate,
	type Id,
	InfrastructureError,
	OutboxDispatcher,
	type OutboxWriter,
	type PersistenceModel,
	type RepositoryTracking,
	readStreamPages,
	reconstituteAggregateFromStreamPages,
	UnitOfWork,
	type UnstampedDomainEventOf,
	versionAtLoad,
} from "@shirudo/ddd-kit";
import { createOutboxContractTests } from "@shirudo/ddd-kit/testing";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { PgEventStore } from "../../src/pg-event-store";
import { PgOutbox } from "../../src/pg-outbox";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import { withDrainJobOnCommit } from "./drain-job-on-commit";
import { drainOnJob } from "./drain-on-job";
import { type RunningPgBoss, startPgBoss } from "./running-pg-boss";

type NoteWritten = DomainEvent<"NoteWritten", { text: string }>;

type NoteId = Id<"NoteId">;
type NoteState = { readonly texts: ReadonlyArray<string> };

const noteStream = (id: NoteId): AggregateIdentity<NoteId> => ({
	aggregateType: "Note",
	aggregateId: id,
});

class Note extends EventSourcedAggregate<NoteState, NoteId, NoteWritten> {
	protected readonly aggregateType = "Note";

	protected constructor(
		id: NoteId,
		state: NoteState = { texts: [] },
		config?: AggregateConfig<NoteState>,
	) {
		super(id, state, config);
	}

	static start(id: NoteId, text: string): Note {
		const note = new Note(id);
		note.write(text);
		return note;
	}

	static bare(id: NoteId): Note {
		return new Note(id);
	}

	write(text: string): void {
		this.apply(this.createEvent("NoteWritten", { text }));
	}

	protected readonly folds = {
		NoteWritten: (
			state: NoteState,
			event: UnstampedDomainEventOf<NoteWritten>,
		): NoteState => ({ texts: [...state.texts, event.payload.text] }),
	};
}

const notePersistence: PersistenceModel<Note, number, number | undefined> = {
	capture: (note) => note.version,
	changes: (baseline, note, lifecycle) =>
		lifecycle === "loaded" && baseline === note.version
			? undefined
			: note.version,
	isEmpty: (change) => change === undefined,
};

class NoteStoreError extends InfrastructureError<"NOTE_STORE"> {
	constructor(cause: unknown) {
		super({ code: "NOTE_STORE", message: "The note store failed", cause });
	}
}

class PgNoteReadAdapter {
	constructor(
		private readonly store: PgEventStore<NoteWritten>,
		private readonly tracking: RepositoryTracking<Note>,
	) {}

	async findById(id: NoteId): Promise<Note | undefined> {
		const read = await readStreamPages(this.store, noteStream(id), {
			limit: 10,
		});
		if (!read.reachable) return undefined;
		const loaded = await reconstituteAggregateFromStreamPages(
			() => Note.bare(id),
			read,
		);
		if (loaded.isErr()) throw loaded.error;
		return this.tracking.trackLoaded(loaded.value);
	}

	async getById(id: NoteId): Promise<Note> {
		const note = await this.findById(id);
		if (note === undefined) {
			throw new AggregateNotFoundError({ identity: noteStream(id) });
		}
		return note;
	}
}

const ROLLBACK = new Error("the test asked for a rollback");
const silent = {
	onPollError: () => {},
	onDispatchError: () => {},
	onDeadLetter: () => {},
};
const fastPolling = { pollingIntervalSeconds: 0.5 };

function rolledBack(
	scope: PgTransactionScope,
	write: (tx: PgQueryExecutor) => Promise<void>,
): Promise<void> {
	return scope
		.transactional(async (tx) => {
			await write(tx);
			throw ROLLBACK;
		})
		.catch((error: unknown) => {
			if (error !== ROLLBACK) throw error;
		});
}

describe("withDrainJobOnCommit", () => {
	let running: RunningPgBoss;
	let database: IsolatedSchema;
	let scope: PgTransactionScope;
	let outbox: PgOutbox<NoteWritten>;
	let writer: OutboxWriter<NoteWritten, PgQueryExecutor>;

	beforeEach(async () => {
		running = await startPgBoss();
		await running.boss.createQueue("drain-outbox");
		database = await openIsolatedSchema();
		await database.applySql("outbox.sql");
		scope = new PgTransactionScope(database.pool);
		outbox = new PgOutbox<NoteWritten>({ pool: database.pool });
		writer = withDrainJobOnCommit(outbox, {
			boss: running.boss,
			queue: "drain-outbox",
		});
	});

	afterEach(async () => {
		await running.teardown();
		await database.teardown();
	});

	const noteWritten = (aggregateId: string, text: string) => ({
		event: createDomainEvent("NoteWritten", { text }),
		source: { aggregateType: "Note", aggregateId },
		position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
	});

	const queuedJobs = () => running.boss.findJobs("drain-outbox");

	/** A worker that delivers to a list, and waits in each delivery for `release`. */
	async function startWorker(release: Promise<void> = Promise.resolve()) {
		const delivered: string[] = [];
		const dispatcher = new OutboxDispatcher<NoteWritten>({
			outbox,
			sink: {
				publish: async (record) => {
					delivered.push(record.event.payload.text);
					await release;
				},
			},
			observers: silent,
		});
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);
		return delivered;
	}

	it("delivers the events of a commit, and no schedule sends a job", async () => {
		const delivered = await startWorker();

		await scope.transactional((tx) =>
			writer.add([noteWritten("note-1", "first")], tx),
		);

		await expect.poll(() => delivered, { timeout: 4_000 }).toEqual(["first"]);
	});

	it("delivers the events of a commit that happens while an earlier job drains", async () => {
		let release = () => {};
		const delivered = await startWorker(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		await scope.transactional((tx) =>
			writer.add([noteWritten("note-1", "first")], tx),
		);
		await expect.poll(() => delivered, { timeout: 4_000 }).toEqual(["first"]);

		await scope.transactional((tx) =>
			writer.add([noteWritten("note-2", "second")], tx),
		);
		release();

		await expect
			.poll(() => delivered, { timeout: 4_000 })
			.toEqual(["first", "second"]);
	});

	it("shows the job to a worker at the commit, and not before", async () => {
		let jobsBeforeTheCommit: unknown[] | undefined;

		await scope.transactional(async (tx) => {
			await writer.add([noteWritten("note-1", "first")], tx);
			jobsBeforeTheCommit = await queuedJobs();
		});

		expect(jobsBeforeTheCommit).toEqual([]);
		expect(await queuedJobs()).toHaveLength(1);
	});

	it("sends no job when the transaction rolls back", async () => {
		await rolledBack(scope, (tx) =>
			writer.add([noteWritten("note-1", "first")], tx),
		);

		expect(await queuedJobs()).toEqual([]);
		expect(await outbox.getPending()).toEqual([]);
	});

	it("sends no job for an add without events", async () => {
		await scope.transactional((tx) => writer.add([], tx));

		expect(await queuedJobs()).toEqual([]);
	});

	it("rolls the events back when the queue refuses the job", async () => {
		// A queue with the policy short holds one queued job.
		await running.boss.createQueue("one-queued-job", { policy: "short" });
		const refusing = withDrainJobOnCommit(outbox, {
			boss: running.boss,
			queue: "one-queued-job",
		});
		await scope.transactional((tx) =>
			refusing.add([noteWritten("note-1", "first")], tx),
		);

		const secondCommit = scope.transactional((tx) =>
			refusing.add([noteWritten("note-2", "second")], tx),
		);

		await expect(secondCommit).rejects.toMatchObject({ code: "JOB_REFUSED" });
		const pending = await outbox.getPending();
		expect(pending.map((record) => record.event.payload.text)).toEqual([
			"first",
		]);
	});

	describe("as the outbox of a unit of work", () => {
		beforeEach(async () => {
			await database.applySql("event-stream.sql");
		});

		const unitOfWork = (
			outboxWriter: OutboxWriter<NoteWritten, PgQueryExecutor> = writer,
		) =>
			new UnitOfWork({
				scope,
				outbox: outboxWriter,
				repositories: {
					notes: defineRepository<AggregatePersistence<Note, NoteId>>()({
						aggregate: Note,
						persistence: notePersistence,
						create: (executor: PgQueryExecutor, tracking) =>
							new PgNoteReadAdapter(
								new PgEventStore<NoteWritten>(executor),
								tracking,
							),
						flush: (executor: PgQueryExecutor, write) =>
							new PgEventStore<NoteWritten>(executor).append(
								write.aggregateIdentity,
								write.events as ReadonlyArray<NoteWritten>,
								{ expectedVersion: write.expectedVersion ?? 0 },
							),
						mapError: (error) =>
							error instanceof InfrastructureError
								? error
								: new NoteStoreError(error),
					}),
				},
			});

		const storedEvents = async () =>
			(
				await database.pool.query(
					"SELECT count(*)::int AS count FROM ddd_kit_event_stream",
				)
			).rows[0].count;

		it("delivers the events that two units of work commit for one aggregate, in their order", async () => {
			const delivered = await startWorker();
			const id = "note-1" as NoteId;

			await unitOfWork().run(async ({ repositories }) => {
				repositories.notes.add(Note.start(id, "first"));
			});
			await unitOfWork().run(async ({ repositories }) => {
				const note = await repositories.notes.getById(id);
				note.write("second");
				repositories.notes.update(note, { expectedVersion: versionAtLoad });
			});

			await expect
				.poll(() => delivered, { timeout: 4_000 })
				.toEqual(["first", "second"]);
		});

		it("sends no job and stores no event when the transaction fails after the job is sent", async () => {
			const failure = new Error("a later write of the transaction failed");
			const failsAfterTheSend: OutboxWriter<NoteWritten, PgQueryExecutor> = {
				add: async (candidates, tx) => {
					await writer.add(candidates, tx);
					throw failure;
				},
				endEventSources: writer.endEventSources,
			};

			const run = unitOfWork(failsAfterTheSend).run(
				async ({ repositories }) => {
					repositories.notes.add(Note.start("note-1" as NoteId, "first"));
				},
			);

			await expect(run).rejects.toMatchObject({
				code: "COMMIT_FAILED",
				commitOutcome: "not-committed",
			});
			expect(await queuedJobs()).toEqual([]);
			expect(await storedEvents()).toBe(0);
			expect(await outbox.getPending()).toEqual([]);
		});
	});
});

describe("PgOutbox with a drain job on each commit, in the outbox contract suite", () => {
	type ThingHappened = DomainEvent<"ThingHappened", unknown>;
	const ATTEMPT_CEILING = 3;
	let running: RunningPgBoss;

	beforeAll(async () => {
		running = await startPgBoss();
		await running.boss.createQueue("drain-outbox");
	});

	afterAll(async () => {
		await running.teardown();
	});

	const tests = createOutboxContractTests<ThingHappened>({
		createEnvironment: async () => {
			const database = await openIsolatedSchema();
			await database.applySql("outbox.sql");
			const scope = new PgTransactionScope(database.pool);
			const outbox = new PgOutbox<ThingHappened>({
				pool: database.pool,
				maxDeliveryAttempts: ATTEMPT_CEILING,
			});
			const writer = withDrainJobOnCommit(outbox, {
				boss: running.boss,
				queue: "drain-outbox",
			});
			const withDrainJob: DispatchTrackingOutbox<
				ThingHappened,
				PgQueryExecutor
			> = {
				claimLeaseMs: outbox.claimLeaseMs,
				add: writer.add,
				endEventSources: writer.endEventSources,
				getPending: (limit, context) => outbox.getPending(limit, context),
				markDispatched: (ids, context) => outbox.markDispatched(ids, context),
				markFailed: (record, failure, context) =>
					outbox.markFailed(record, failure, context),
				postpone: (record, postponement, context) =>
					outbox.postpone(record, postponement, context),
				moveToDeadLetters: (record, failure, context) =>
					outbox.moveToDeadLetters(record, failure, context),
				releaseClaims: (records, context) =>
					outbox.releaseClaims(records, context),
				deadLetters: () => outbox.deadLetters(),
				requeueDeadLetters: (ids, context) =>
					outbox.requeueDeadLetters(ids, context),
			};
			return {
				outbox: withDrainJob,
				addCommitted: (events) =>
					scope.transactional((tx) => withDrainJob.add(events, tx)),
				addRolledBack: (events) =>
					rolledBack(scope, (tx) => withDrainJob.add(events, tx)),
				endEventSourcesCommitted: (sources) =>
					scope.transactional((tx) =>
						withDrainJob.endEventSources(sources, tx),
					),
				endEventSourcesRolledBack: (sources) =>
					rolledBack(scope, (tx) => withDrainJob.endEventSources(sources, tx)),
				teardown: database.teardown,
			};
		},
		createEvent: (seed) =>
			createDomainEvent(
				"ThingHappened",
				{ seed },
				{ eventId: `event-${seed}` },
			),
		failuresToDeadLetter: ATTEMPT_CEILING,
		dedupesOnEventId: true,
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
