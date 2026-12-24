import {
	captureAggregateSnapshot,
	createDomainEvent,
	type DomainEvent,
	defineSnapshotModel,
	EventSourcedAggregate,
	type Id,
	readStreamPages,
	reconstituteAggregateFromHistory,
	reconstituteAggregateFromSnapshot,
	reconstituteAggregateFromStreamPages,
	type UnstampedDomainEventOf,
	type Version,
} from "@shirudo/ddd-kit";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { PgEventCodec } from "../src/pg-event-codec";
import { PgEventStore } from "../src/pg-event-store";
import { fromPgPool } from "../src/pg-pool-executor";
import { PgSnapshotStore } from "../src/pg-snapshot-store";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";

type NoteId = Id<"NoteId">;
type LineAdded = DomainEvent<"LineAdded", { readonly text: string }>;
interface NoteState {
	readonly lines: ReadonlyArray<string>;
}

class Note extends EventSourcedAggregate<NoteState, NoteId, LineAdded> {
	protected readonly aggregateType = "Note";

	static bare(id: NoteId): Note {
		return new Note(id, { lines: [] });
	}

	static fromSnapshot(id: NoteId, state: NoteState, version: Version): Note {
		const note = new Note(id, state, { trustInitialState: true });
		note.markReconstituted(version);
		return note;
	}

	get lines(): ReadonlyArray<string> {
		return this.state.lines;
	}

	protected readonly folds = {
		LineAdded: (
			state: NoteState,
			event: UnstampedDomainEventOf<LineAdded>,
		): NoteState => ({ lines: [...state.lines, event.payload.text] }),
	};
}

const noteSnapshots = defineSnapshotModel({
	aggregateType: "Note",
	schemaVersion: 1,
	capture: (note: Note): NoteState => ({ lines: note.lines }),
	reconstitute: (id: NoteId, state: NoteState, version) =>
		Note.fromSnapshot(id, state, version),
});

const id = "note-1" as NoteId;
const identity = { aggregateType: "Note", aggregateId: id };
const lineAdded = (text: string) =>
	createDomainEvent("LineAdded", { text }, identity);

describe("a snapshot whose events the restored stream does not have", () => {
	let database: IsolatedSchema;
	let snapshots: PgSnapshotStore;

	beforeEach(async () => {
		database = await openIsolatedSchema();
		await database.applySql("event-stream.sql");
		await database.applySql("snapshot.sql");
		snapshots = new PgSnapshotStore(fromPgPool(database.pool));
		const history = [lineAdded("a"), lineAdded("LOST")];
		await append(history, 0);
		const note = reconstituteAggregateFromHistory(() => Note.bare(id), history);
		if (note.isErr()) throw note.error;
		await snapshots.save(
			identity,
			captureAggregateSnapshot(noteSnapshots, note.value, new Date(0)),
		);
	});
	afterEach(() => database.teardown());

	const append = (events: LineAdded[], expectedVersion: number) =>
		new PgTransactionScope(database.pool).transactional((tx) =>
			new PgEventStore<LineAdded>(tx).append(identity, events, {
				expectedVersion,
			}),
		);

	/** Puts the event table back to its backup, which has one event. */
	const restoreTheEventTable = () =>
		database.pool.query("DELETE FROM ddd_kit_event_stream WHERE position > 1");

	async function loadThroughSnapshot(codec?: PgEventCodec<LineAdded>) {
		const snapshot = await snapshots.load(identity);
		if (snapshot === undefined) throw new Error("expected a snapshot");
		const restored = reconstituteAggregateFromSnapshot(
			noteSnapshots,
			id,
			snapshot,
		);
		const read = await readStreamPages(
			new PgEventStore<LineAdded>(fromPgPool(database.pool), { codec }),
			identity,
			{
				fromVersion: restored.version,
				fromEventId: snapshot.lastEventId,
				limit: 256,
			},
		);
		if (!read.reachable) return read;
		const loaded = await reconstituteAggregateFromStreamPages(
			() => restored,
			read,
		);
		if (loaded.isErr()) throw loaded.error;
		return loaded.value.lines;
	}

	it("loads while the stream has the last event of the snapshot", async () => {
		await append([lineAdded("c")], 2);

		expect(await loadThroughSnapshot()).toEqual(["a", "LOST", "c"]);
	});

	it.each([
		["at the head", ["b"]],
		["below the head", ["b", "c"]],
	])("is reported as diverged %s", async (_name, texts) => {
		await restoreTheEventTable();
		await append(texts.map(lineAdded), 1);

		expect(await loadThroughSnapshot()).toMatchObject({
			reachable: false,
			reason: "diverged",
		});
	});

	it("loads without the check through a snapshot row without an event id", async () => {
		await database.pool.query(
			"UPDATE ddd_kit_snapshot SET last_event_id = NULL",
		);

		expect(await loadThroughSnapshot()).toEqual(["a", "LOST"]);
	});

	it("propagates the error for an undecodable event at the snapshot version, and keeps the snapshot", async () => {
		const codec: PgEventCodec<LineAdded> = {
			encode: (event) => event,
			decode: () => {
				throw new Error("unknown event");
			},
		};

		await expect(loadThroughSnapshot(codec)).rejects.toMatchObject({
			name: "PG_EVENT_DECODE_FAILED",
		});

		expect(await snapshots.load(identity)).toBeDefined();
	});
});
