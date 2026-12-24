import { describe, expect, it } from "vite-plus/test";
import {
	type AnyDomainEvent,
	captureAggregateSnapshot,
	createDomainEvent,
	createDomainEventFactory,
	createIntegrationMessage,
	createStampedDomainEvent,
	type DomainEvent,
	defineDomainEvent,
	type EventMetadata,
	type Id,
	type JsonObject,
	type PublishedCommand,
	routeEventsToCommandOutbox,
	StateStoredAggregate,
	type UnstampedDomainEvent,
	valueObject,
	valueObjectEquals,
} from "../../src";
import { stampDomainEvent } from "../../src/domain/event/domain-event";
import {
	createReplayableStreamPages,
	InMemoryEventStore,
	InMemorySnapshotStore,
} from "../../src/testing";
import { recordingCommandOutbox } from "../../src/testing/recording-command-outbox";

type Nested = { readonly [key: string]: unknown };
type NoteWritten = DomainEvent<"NoteWritten", Nested>;

/** A value with `levels` levels of nested records: 1 level is a flat record. */
function nestedRecords(levels: number, leaf: unknown = "leaf"): Nested {
	let value: Nested = { leaf };
	for (let level = 1; level < levels; level += 1) value = { c: value };
	return value;
}

function containersOf(value: unknown): object[] {
	if (typeof value !== "object" || value === null) return [];
	return [value, ...Object.values(value).flatMap(containersOf)];
}

class Note extends StateStoredAggregate<
	Record<string, never>,
	Id<"NoteId">,
	NoteWritten
> {
	protected readonly aggregateType = "Note";

	constructor() {
		super("note-1" as Id<"NoteId">, {});
	}

	decide(payload: Nested): UnstampedDomainEvent<"NoteWritten", Nested> {
		return this.createEvent("NoteWritten", payload);
	}
}

const anySchema = {
	"~standard": {
		version: 1 as const,
		vendor: "test",
		validate: (value: unknown) => ({ value: value as Nested }),
	},
};
const NoteDefined = defineDomainEvent("NoteDefined", { payload: anySchema });

const stream = { aggregateType: "Note", aggregateId: "note-1" };
const stampFacts = { eventId: "e-1", occurredAt: new Date(0) };

const snapshotOf = (state: Nested) =>
	captureAggregateSnapshot(
		{
			aggregateType: "Note",
			schemaVersion: 1,
			capture: () => state,
			reconstitute: () => new Note(),
		},
		new Note(),
		new Date(0),
	);

const owners: ReadonlyArray<
	[name: string, own: (value: Nested) => unknown, subject: string]
> = [
	["valueObject", (value) => valueObject(value), "valueObject(): props"],
	[
		"the payload of createDomainEvent",
		(value) => createDomainEvent("NoteWritten", value).payload,
		"createDomainEvent: payload",
	],
	[
		"the payload of a defined event",
		(value) => createDomainEvent(NoteDefined, value).payload,
		"createDomainEvent: payload",
	],
	[
		"the payload of createStampedDomainEvent",
		(value) =>
			createStampedDomainEvent("NoteWritten", value, stampFacts).payload,
		"createStampedDomainEvent: payload",
	],
	[
		"the payload of createEvent",
		(value) => new Note().decide(value).payload,
		"createEvent: payload",
	],
	[
		"the metadata of createDomainEvent",
		(metadata) => createDomainEvent("NoteWritten", {}, { metadata }).metadata,
		"createDomainEvent: metadata",
	],
	[
		"the metadata of createStamp",
		(metadata) => createDomainEventFactory().createStamp({ metadata }).metadata,
		"DomainEventFactory.createStamp: metadata",
	],
	[
		"the metadata of stampDomainEvent",
		(metadata) =>
			stampDomainEvent(new Note().decide({}), { ...stampFacts, metadata })
				.metadata,
		"stampDomainEvent: metadata",
	],
	[
		"the state of captureAggregateSnapshot",
		(state) => snapshotOf(state).state,
		"captureAggregateSnapshot: state",
	],
];

describe.each(owners)("the nesting limit of %s", (_name, own, subject) => {
	it.each([99, 100])("accepts and freezes %i levels", (levels) => {
		const owned = own(nestedRecords(levels));

		expect(owned).toEqual(nestedRecords(levels));
		expect(containersOf(owned)).toHaveLength(levels);
		expect(containersOf(owned).every(Object.isFrozen)).toBe(true);
	});

	it("accepts a Date in the 100th level", () => {
		const at = new Date(0);

		expect(own(nestedRecords(100, at))).toEqual(nestedRecords(100, at));
	});

	it("rejects 101 levels with an error that names the path", () => {
		expect(() => own(nestedRecords(101))).toThrow(
			new TypeError(
				`${subject}${".c".repeat(100)} is nested deeper than 100 levels; flatten the data`,
			),
		);
	});
});

describe("equality at the nesting limit", () => {
	it("compares a Date in the 100th level", () => {
		const at = (time: number) =>
			valueObject(nestedRecords(100, new Date(time)));

		expect(valueObjectEquals(at(0), at(0))).toBe(true);
		expect(valueObjectEquals(at(0), at(1))).toBe(false);
	});
});

describe("an event whose payload and metadata have 100 levels", () => {
	const eventAtTheLimit = (): AnyDomainEvent =>
		createDomainEvent("NoteWritten", nestedRecords(100), {
			...stream,
			metadata: nestedRecords(100) as EventMetadata,
		});

	it("passes through the in-memory event store", async () => {
		const store = new InMemoryEventStore<AnyDomainEvent>();
		const event = eventAtTheLimit();

		await store.append(stream, [event], { expectedVersion: 0 });

		const read = await store.readStream(stream, { limit: 1 });
		expect(read.events).toEqual([event]);
	});

	it("passes through replayable stream pages, frozen", async () => {
		const event = eventAtTheLimit();
		const pages = createReplayableStreamPages(stream, {
			fromVersion: 0,
			targetVersion: 1,
			tail: [event],
		});

		for await (const page of pages.pages) {
			expect(page).toEqual([event]);
			expect(containersOf(page).every(Object.isFrozen)).toBe(true);
		}
	});
});

describe("the nesting limit of an integration message", () => {
	const messageWith = (levels: number) =>
		createIntegrationMessage(
			{
				event: createDomainEvent("NoteWritten", {}, stream),
				source: stream,
				position: {
					aggregateVersion: 1,
					commitSequence: 0,
					commitSize: 1,
					previousEventfulAggregateVersion: null,
				},
			},
			() => ({
				type: "note.written",
				version: 1,
				payload: nestedRecords(levels) as JsonObject,
			}),
		);

	it("counts the envelope as the first level", () => {
		expect(messageWith(99).payload).toEqual(nestedRecords(99));
		expect(() => messageWith(100)).toThrow(
			expect.objectContaining({
				code: "INVALID_INTEGRATION_MESSAGE",
				message: expect.stringContaining(`$.payload${".c".repeat(99)}`),
			}),
		);
	});
});

describe("a snapshot whose state has 100 levels", () => {
	it("passes through the in-memory snapshot store", async () => {
		const store = new InMemorySnapshotStore<Nested>();
		const snapshot = snapshotOf(nestedRecords(100, new Date(0)));

		await store.save(stream, snapshot);

		expect(await store.load(stream)).toEqual(snapshot);
	});

	it("is frozen with its envelope and its time", () => {
		const snapshot = snapshotOf(nestedRecords(100));

		expect(containersOf(snapshot).every(Object.isFrozen)).toBe(true);
		expect(() => snapshot.snapshotAt.setTime(1)).toThrow(TypeError);
	});
});

describe("the nesting limit of a command message", () => {
	const routeCommandWith = async (payloadLevels: number) => {
		const outbox = recordingCommandOutbox<PublishedCommand>();
		const writer = routeEventsToCommandOutbox(outbox, () => [
			{
				destination: "notes.commands",
				command: {
					type: "ArchiveNote",
					version: 1,
					payload: nestedRecords(payloadLevels) as JsonObject,
				},
			},
		]);
		await writer.add(
			[
				{
					event: createDomainEvent("NoteWritten", {}, stream),
					source: stream,
					position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
				},
			],
			undefined,
		);
		return outbox.added.flat();
	};

	it.each([98, 99])(
		"accepts and freezes a payload of %i levels",
		async (levels) => {
			const commits = await routeCommandWith(levels);

			expect(commits[0]?.messages[0]?.command.payload).toEqual(
				nestedRecords(levels),
			);
			expect(containersOf(commits[0]).every(Object.isFrozen)).toBe(true);
		},
	);

	it("counts the command as the first level", async () => {
		await expect(routeCommandWith(100)).rejects.toMatchObject({
			code: "INVALID_COMMAND_MESSAGE",
			message: expect.stringContaining(`$.command.payload${".c".repeat(99)}`),
		});
	});
});
