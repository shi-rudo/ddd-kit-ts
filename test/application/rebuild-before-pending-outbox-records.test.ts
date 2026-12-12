import { describe, expect, it } from "vite-plus/test";
import {
	type DomainEvent,
	EventSourcedAggregate,
	type Id,
	OutboxDispatcher,
	type Projection,
	Projector,
	type TransactionScope,
	type UnstampedDomainEventOf,
	withCommit,
} from "../../src/index";
import {
	InMemoryEventStore,
	InMemoryOutbox,
	InMemoryProjectionCheckpointStore,
} from "../../src/testing/index";

type MatchScheduled = DomainEvent<"MatchScheduled", { readonly home: string }>;
type TryScored = DomainEvent<"TryScored", { readonly points: number }>;
type ConversionScored = DomainEvent<
	"ConversionScored",
	{ readonly points: number }
>;
type MatchEvent = MatchScheduled | TryScored | ConversionScored;
type MatchId = Id<"MatchId">;
type MatchState = { readonly home: string; readonly homeScore: number };

class Match extends EventSourcedAggregate<MatchState, MatchId, MatchEvent> {
	protected readonly aggregateType = "Match";

	static schedule(id: MatchId, home: string): Match {
		const match = new Match(id, { home, homeScore: 0 });
		match.apply(match.createEvent<MatchScheduled>("MatchScheduled", { home }));
		return match;
	}

	scoreTry(): void {
		this.apply(this.createEvent<TryScored>("TryScored", { points: 5 }));
	}

	scoreConversion(): void {
		this.apply(
			this.createEvent<ConversionScored>("ConversionScored", { points: 2 }),
		);
	}

	protected readonly folds = {
		MatchScheduled: (state: MatchState): MatchState => state,
		TryScored: (
			state: MatchState,
			event: UnstampedDomainEventOf<TryScored>,
		): MatchState => ({
			...state,
			homeScore: state.homeScore + event.payload.points,
		}),
		ConversionScored: (
			state: MatchState,
			event: UnstampedDomainEventOf<ConversionScored>,
		): MatchState => ({
			...state,
			homeScore: state.homeScore + event.payload.points,
		}),
	};
}

const scope: TransactionScope<undefined> = {
	transactional: (work) => work(undefined),
};

describe("a projection rebuilt from the event store before the outbox drained", () => {
	it("skips the pending outbox records of a commit with several events", async () => {
		const outbox = new InMemoryOutbox<MatchEvent>();
		const eventStore = new InMemoryEventStore<MatchEvent>();
		const readModel: string[] = [];
		const matchList: Projection<MatchEvent, undefined> = {
			name: "match-list",
			apply: async (_ctx, event) => {
				readModel.push(event.type);
			},
			truncate: async () => {
				readModel.length = 0;
			},
		};
		const projector = new Projector<MatchEvent, undefined>({
			scope,
			checkpoints: new InMemoryProjectionCheckpointStore(),
			projection: matchList,
		});
		const match = Match.schedule("match-1" as MatchId, "Germany");
		match.scoreTry();
		match.scoreConversion();
		const stream = match.aggregateIdentity;
		await withCommit({ outbox, scope }, async (_ctx, registration) => {
			registration.registerSaved(match);
			await eventStore.append(stream, match.pendingEvents as MatchEvent[], {
				expectedVersion: 0,
			});
		});
		const pendingRecords = await outbox.getPending(10);
		const cursorOfTheCommit = pendingRecords.at(-1)?.position;
		if (!cursorOfTheCommit) throw new Error("expected pending outbox records");

		await projector.reset();
		const history = await eventStore.readStream(stream, { limit: 10 });
		await projector.project(
			history.events.map((event, index) => ({
				event,
				source: stream,
				position: {
					aggregateVersion: index + 1,
					commitSequence: 0,
					commitSize: 1,
					previousEventfulAggregateVersion: index === 0 ? null : index,
				},
			})),
		);
		const dispatchErrorCodes: unknown[] = [];
		const deadLettered: string[] = [];
		const dispatcher = new OutboxDispatcher({
			outbox,
			sink: projector.toOutboxSink(),
			observers: {
				onDispatchError: (error) => {
					dispatchErrorCodes.push((error as { code?: unknown }).code);
				},
				onPollError: () => {},
				onDeadLetter: (record) => {
					deadLettered.push(record.event.type);
				},
			},
		});
		const outcome = await dispatcher.drainOnce();

		expect(dispatchErrorCodes).toEqual([]);
		expect(deadLettered).toEqual([]);
		expect(outcome).toBe("drained");
		expect(readModel).toEqual([
			"MatchScheduled",
			"TryScored",
			"ConversionScored",
		]);
		expect(await projector.hasProcessed(stream, cursorOfTheCommit)).toBe(true);
	});
});
