import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
	captureAggregateSnapshot,
	createDomainEvent,
	type DomainEvent,
	defineSnapshotModel,
	EventSourcedAggregate,
	type Id,
	outboxWriterAcceptingEventLoss,
	reconstituteAggregateFromHistory,
	reconstituteAggregateFromSnapshot,
	StateStoredAggregate,
	stampPendingEvents,
	type UnstampedDomainEventOf,
	type Version,
	withCommit,
} from "../../src";
import {
	InMemoryEventStore,
	InMemoryTransactionScope,
} from "../../src/testing";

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

	addLine(text: string): void {
		this.apply(this.createEvent("LineAdded", { text }));
	}

	protected readonly folds = {
		LineAdded: (
			state: NoteState,
			event: UnstampedDomainEventOf<LineAdded>,
		): NoteState => {
			if (event.payload.text === "rejected") throw new Error("rejected line");
			return { lines: [...state.lines, event.payload.text] };
		},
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
const capture = (note: Note) =>
	captureAggregateSnapshot(noteSnapshots, note, new Date(0));

describe("the lastEventId of a snapshot", () => {
	let store: InMemoryEventStore<LineAdded>;
	let scope: InMemoryTransactionScope;

	beforeEach(() => {
		store = new InMemoryEventStore<LineAdded>();
		scope = new InMemoryTransactionScope([store]);
	});

	/** Appends the pending events, and fails the transaction after it if asked. */
	async function commit(note: Note, failure?: Error): Promise<void> {
		await withCommit(
			{
				scope,
				outbox: outboxWriterAcceptingEventLoss(),
			},
			async (_ctx, registration) => {
				const events = stampPendingEvents(note, () => ({
					eventId: crypto.randomUUID(),
					occurredAt: new Date(0),
				}));
				await store.append(identity, events as ReadonlyArray<LineAdded>, {
					expectedVersion: note.version - events.length,
				});
				registration.registerSaved(note);
				if (failure) throw failure;
			},
		);
	}

	const lastStoredEventId = async (): Promise<string | undefined> => {
		const page = await store.readStream(identity, { limit: 100 });
		return page.events.at(-1)?.eventId;
	};

	it("is absent before the first event", () => {
		expect(capture(Note.bare(id))).not.toHaveProperty("lastEventId");
	});

	it("names the last event of a replay in several pages", () => {
		const history = ["a", "b", "c"].map(lineAdded);
		const note = Note.bare(id);
		note.replayHistory(history.slice(0, 2));
		note.replayHistory(history.slice(2));
		note.replayHistory([]);

		expect(capture(note).lastEventId).toBe(history[2]?.eventId);
	});

	it("keeps the event before a replay that failed", () => {
		const history = ["a", "b"].map(lineAdded);
		const note = Note.bare(id);
		note.replayHistory(history);

		expect(() =>
			note.replayHistory([lineAdded("c"), lineAdded("rejected")]),
		).toThrow("rejected line");

		expect(capture(note).lastEventId).toBe(history[1]?.eventId);
	});

	it("names the last committed event after each commit of one instance", async () => {
		const note = Note.bare(id);
		note.addLine("a");
		note.addLine("b");
		await commit(note);
		const first = await lastStoredEventId();
		expect(capture(note).lastEventId).toBe(first);

		note.addLine("c");
		await commit(note);

		expect(await lastStoredEventId()).not.toBe(first);
		expect(capture(note).lastEventId).toBe(await lastStoredEventId());
	});

	it("names no event of a failed commit, and the committed event after a retry", async () => {
		const failure = new Error("commit failed");
		const note = Note.bare(id);
		note.addLine("a");

		await expect(commit(note, failure)).rejects.toThrow();
		expect(() => capture(note)).toThrow(
			expect.objectContaining({ code: "SNAPSHOT_WITH_PENDING_EVENTS" }),
		);
		await commit(note);

		expect(capture(note).lastEventId).toBe(await lastStoredEventId());
	});

	it("survives a restore from the snapshot without newer events", () => {
		const history = ["a", "b"].map(lineAdded);
		const loaded = reconstituteAggregateFromHistory(
			() => Note.bare(id),
			history,
		);
		if (loaded.isErr()) throw loaded.error;

		const restored = reconstituteAggregateFromSnapshot(
			noteSnapshots,
			id,
			capture(loaded.value),
		);

		expect(capture(restored).lastEventId).toBe(history[1]?.eventId);
	});

	it("stays absent after a restore from a snapshot without one", () => {
		const restored = reconstituteAggregateFromSnapshot(noteSnapshots, id, {
			state: { lines: ["a"] },
			version: 1 as Version,
			snapshotAt: new Date(0),
		});

		expect(capture(restored)).not.toHaveProperty("lastEventId");
	});

	it("is absent for a state-stored aggregate", async () => {
		type LabelChanged = DomainEvent<"LabelChanged", { readonly text: string }>;
		class Label extends StateStoredAggregate<
			{ readonly text: string },
			NoteId,
			LabelChanged
		> {
			protected readonly aggregateType = "Label";
			static restore(labelId: NoteId, text: string, version: Version): Label {
				const label = new Label(labelId, { text });
				label.markReconstituted(version);
				return label;
			}
			get text(): string {
				return this.state.text;
			}
			change(text: string): void {
				this.setState({ text }, this.createEvent("LabelChanged", { text }));
			}
		}
		const label = Label.restore(id, "old", 1 as Version);
		label.change("new");
		await withCommit(
			{
				scope: new InMemoryTransactionScope([]),
				outbox: outboxWriterAcceptingEventLoss(),
			},
			async (_ctx, registration) => {
				registration.registerSaved(label);
			},
		);

		const snapshot = captureAggregateSnapshot(
			defineSnapshotModel({
				aggregateType: "Label",
				schemaVersion: 1,
				capture: (captured: Label) => ({ text: captured.text }),
				reconstitute: (labelId: NoteId, state, version) =>
					Label.restore(labelId, state.text, version),
			}),
			label,
			new Date(0),
		);

		expect(snapshot.version).toBe(2);
		expect(snapshot).not.toHaveProperty("lastEventId");
	});
});
