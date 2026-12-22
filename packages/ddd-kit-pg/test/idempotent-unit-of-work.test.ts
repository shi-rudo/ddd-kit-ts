import {
	type AggregateConfig,
	type AggregateIdentity,
	AggregateNotFoundError,
	type AggregatePersistence,
	type DomainEvent,
	defineRepository,
	EventSourcedAggregate,
	type Id,
	IdempotentUnitOfWork,
	InfrastructureError,
	type PersistenceModel,
	type RepositoryTracking,
	RetryingTransactionScope,
	readStreamPages,
	reconstituteAggregateFromStreamPages,
	type TransactionScope,
	type UnstampedDomainEventOf,
	versionAtLoad,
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
import { PgEventStore } from "../src/pg-event-store";
import { PgIdempotencyStore } from "../src/pg-idempotency-store";
import { PgOutbox } from "../src/pg-outbox";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";
import {
	openPostgresFaultProxy,
	type PostgresFaultProxy,
} from "./postgres-fault-proxy";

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

describe("IdempotentUnitOfWork on PostgreSQL", () => {
	let database: IsolatedSchema;
	let outbox: PgOutbox<NoteWritten>;

	beforeEach(async () => {
		database = await openIsolatedSchema();
		await database.applySql("event-stream.sql");
		await database.applySql("outbox.sql");
		await database.applySql("idempotency.sql");
		outbox = new PgOutbox<NoteWritten>({ pool: database.pool });
	});

	afterEach(async () => {
		await database.teardown();
	});

	const unitOfWork = (
		scope: TransactionScope<PgQueryExecutor> = new PgTransactionScope(
			database.pool,
		),
	) =>
		new IdempotentUnitOfWork({
			scope,
			outbox,
			idempotency: new PgIdempotencyStore(),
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

	const startNote = (id: NoteId, text: string, fingerprint = "start") =>
		unitOfWork().run(
			{ key: `start-note:${id}`, fingerprint },
			async ({ repositories }) => {
				repositories.notes.add(Note.start(id, text));
				return { noteId: id };
			},
		);

	const storedTexts = async () =>
		(
			await database.pool.query(
				"SELECT payload->>'text' AS text FROM ddd_kit_event_stream ORDER BY position",
			)
		).rows.map((row) => row.text);

	const pendingTexts = async () =>
		(await outbox.getPending()).map((record) => record.event.payload.text);

	const idempotencyRecords = async () =>
		(
			await database.pool.query(
				"SELECT key, status FROM ddd_kit_idempotency ORDER BY key",
			)
		).rows;

	it("commits the events, the outbox records, and the outcome of a first run", async () => {
		const id = "note-1" as NoteId;

		const outcome = await startNote(id, "first");

		expect(outcome).toEqual({ replayed: false, result: { noteId: id } });
		expect(await storedTexts()).toEqual(["first"]);
		expect(await pendingTexts()).toEqual(["first"]);
		expect(await idempotencyRecords()).toEqual([
			{ key: "start-note:note-1", status: "completed" },
		]);
	});

	it("replays the outcome of a completed key and writes nothing", async () => {
		const id = "note-1" as NoteId;
		await startNote(id, "first");

		const outcome = await startNote(id, "first");

		expect(outcome).toEqual({ replayed: true, result: { noteId: id } });
		expect(await storedTexts()).toEqual(["first"]);
		expect(await pendingTexts()).toEqual(["first"]);
	});

	it("rejects a completed key that arrives with another fingerprint", async () => {
		const id = "note-1" as NoteId;
		await startNote(id, "first");

		const run = startNote(id, "changed", "start-with-other-content");

		await expect(run).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSE" });
		expect(await storedTexts()).toEqual(["first"]);
	});

	it("runs a second command on a loaded aggregate under a key of its own", async () => {
		const id = "note-1" as NoteId;
		await startNote(id, "first");

		const outcome = await unitOfWork().run(
			{ key: `write-note:${id}:2`, fingerprint: "second" },
			async ({ repositories }) => {
				const note = await repositories.notes.getById(id);
				note.write("second");
				repositories.notes.update(note, { expectedVersion: versionAtLoad });
				return note.version;
			},
		);

		expect(outcome).toEqual({ replayed: false, result: 2 });
		expect(await storedTexts()).toEqual(["first", "second"]);
		expect(await pendingTexts()).toEqual(["first", "second"]);
	});

	it("rolls the events back when the outcome is not JSON, and leaves the key free", async () => {
		const id = "note-1" as NoteId;
		const key = `start-note:${id}`;

		const run = unitOfWork().run(
			{ key, fingerprint: "start" },
			async ({ repositories }) => {
				repositories.notes.add(Note.start(id, "first"));
				return { startedAt: new Date(0) };
			},
		);

		await expect(run).rejects.toBeInstanceOf(TypeError);
		expect(await storedTexts()).toEqual([]);
		expect(await pendingTexts()).toEqual([]);
		expect(await idempotencyRecords()).toEqual([]);
		expect(await startNote(id, "first")).toMatchObject({ replayed: false });
	});

	it("rolls the claim back when the work fails, so the next run does the work", async () => {
		const id = "note-1" as NoteId;
		const failure = new Error("the work failed");

		const run = unitOfWork().run(
			{ key: `start-note:${id}`, fingerprint: "start" },
			async ({ repositories }) => {
				repositories.notes.add(Note.start(id, "first"));
				throw failure;
			},
		);

		await expect(run).rejects.toBe(failure);
		expect(await idempotencyRecords()).toEqual([]);
		expect(await startNote(id, "first")).toMatchObject({ replayed: false });
		expect(await storedTexts()).toEqual(["first"]);
	});

	it("rejects a run of a key that an open run holds, and replays after that run commits", async () => {
		const id = "note-1" as NoteId;
		const request = { key: `start-note:${id}`, fingerprint: "start" };
		let releaseFirstRun = () => {};
		const firstRunMayFinish = new Promise<void>((resolve) => {
			releaseFirstRun = resolve;
		});
		let firstRunHoldsTheKey = () => {};
		const firstRunClaimed = new Promise<void>((resolve) => {
			firstRunHoldsTheKey = resolve;
		});
		const firstRun = unitOfWork().run(request, async ({ repositories }) => {
			repositories.notes.add(Note.start(id, "first"));
			firstRunHoldsTheKey();
			await firstRunMayFinish;
			return { noteId: id };
		});
		await firstRunClaimed;

		const runWhileOpen = startNote(id, "first");

		await expect(runWhileOpen).rejects.toMatchObject({
			code: "IDEMPOTENCY_IN_FLIGHT",
		});
		releaseFirstRun();
		await firstRun;
		expect(await startNote(id, "first")).toEqual({
			replayed: true,
			result: { noteId: id },
		});
		expect(await storedTexts()).toEqual(["first"]);
	});

	describe("when the socket fails at the COMMIT", () => {
		let proxy: PostgresFaultProxy;
		let pool: Pool;

		beforeEach(async () => {
			proxy = await openPostgresFaultProxy(inject("postgresUri"));
			pool = new Pool({
				connectionString: proxy.uri,
				options: `-c search_path=${database.name}`,
				max: 1,
			});
		});

		afterEach(async () => {
			await pool.end();
			await proxy.close();
		});

		it.each([
			["replays the durable outcome when the reply is lost", "reply", true],
			["runs the work when the request is lost", "request", false],
		] as const)(
			"does not retry blindly, and a run with the same key %s",
			async (_behavior, side, replayed) => {
				const id = "note-1" as NoteId;
				const cut =
					side === "reply"
						? proxy.loseNextReply("COMMIT", "reset")
						: proxy.loseNextRequest("COMMIT", "reset");
				const work = vi.fn(() => Note.start(id, "first"));
				const start = () =>
					unitOfWork(
						new RetryingTransactionScope(new PgTransactionScope(pool)),
					).run(
						{ key: `start-note:${id}`, fingerprint: "start" },
						async ({ repositories }) => {
							repositories.notes.add(work());
							return { noteId: id };
						},
					);

				await expect(start()).rejects.toMatchObject({
					code: "COMMIT_FAILED",
					commitOutcome: "unknown",
				});
				await cut;
				expect(work).toHaveBeenCalledTimes(1);

				expect(await start()).toEqual({ replayed, result: { noteId: id } });
				expect(await storedTexts()).toEqual(["first"]);
				expect(await pendingTexts()).toEqual(["first"]);
			},
		);
	});
});
