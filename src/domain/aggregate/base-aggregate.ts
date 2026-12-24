import {
	duplicateEventIdError,
	handBuiltEventError,
	invalidVersionError,
	misattributedEventError,
	pendingEventBatchMismatchError,
	pendingEventLimitExceededError,
	reentrantEventRecordingError,
	unreplayableAggregateError,
} from "../../errors/kit-errors";
import { assertPositiveSafeInteger } from "../../internal/validate";
import { Entity, type EntityConfig } from "../entity/entity";
import {
	type AnyDomainEvent,
	type AnyUnstampedDomainEvent,
	adoptStampedDomainEvent,
	adoptUnstampedDomainEvent,
	assertEventNotFromAnotherKitCopy,
	buildUnstampedDomainEvent,
	type CreateEventOptions,
	isStampedDomainEvent,
	isUnstampedDomainEvent,
	type PendingDomainEvent,
	stampDomainEvent,
	type UnstampedDomainEventOf,
} from "../event/domain-event";
import type {
	DomainEventDefinition,
	DomainEventPayloadInput,
} from "../event/domain-event-definition";
import type { Id } from "../identity/id";
import { type Aggregate, toVersion, type Version } from "./aggregate";
import type { AggregateIdentity } from "./aggregate-identity";
import { recordLastFoldedEvent } from "./last-folded-event";
import { registerPendingEventLifecycleCapability } from "./pending-event-lifecycle";
import {
	type PendingEventStampFactory,
	registerPendingEventRecordingCapability,
} from "./pending-event-recording";

/** Construction options shared by state-stored and event-sourced aggregates. */
export interface AggregateConfig<TState = unknown>
	extends EntityConfig<TState> {
	/**
	 * Limit on the pending list. A recording that would grow the list
	 * past it throws `PENDING_EVENT_LIMIT_EXCEEDED` before the
	 * state moves, so the rejected decision records nothing and moves
	 * nothing. Defaults to unlimited. The limit is a modelling signal: a
	 * decision that emits hundreds of facts points at a missing aggregate
	 * boundary, not at a limit that is too low. Must be a positive safe
	 * integer when given.
	 */
	readonly maxPendingEvents?: number;
}

/**
 * Shared base for both `StateStoredAggregate` (state-stored) and
 * `EventSourcedAggregate`. Carries the lifecycle machinery that's
 * identical across the two flavours: current version, pending-event
 * tracking, the kit-internal post-commit acknowledgement capability,
 * the `markReconstituted` post-load marker, and the `createEvent` helper
 * that auto-injects `aggregateId` + `aggregateType` on every event the
 * aggregate emits. The commit stamps the pending decisions when it
 * registers the aggregate, before persistence.
 *
 * Consumers do NOT extend this class directly; extend
 * `StateStoredAggregate` for state-stored aggregates or
 * `EventSourcedAggregate` for event-sourced ones. The split between
 * those two reflects the canonical Vernon §8 (state-stored) /
 * Vernon §11 + Greg Young (event-sourced) distinction in how state
 * is represented; the lifecycle machinery is the same for both.
 *
 * @template TState - The type of the aggregate state
 * @template TId    - The aggregate root identifier
 * @template TEvent - The domain-event union. Defaults to `never` so
 *   aggregates without a declared event type cannot emit events
 *   (emitting any event becomes a compile error).
 */
export abstract class BaseAggregate<
		TState,
		TId extends Id<string>,
		TEvent extends AnyDomainEvent = never,
	>
	extends Entity<TState, TId>
	implements Aggregate<TId, TEvent>
{
	/**
	 * The aggregate's domain type as a string, used to populate
	 * `aggregateType` on events created via {@link createEvent}.
	 *
	 * Subclasses MUST declare this as a string literal:
	 *
	 * ```ts
	 * class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
	 *   protected readonly aggregateType = "Order";
	 * }
	 * ```
	 *
	 * The string is *the* identifier downstream consumers (outbox
	 * dispatchers, projection handlers, audit logs) use to route by
	 * aggregate kind. Use the same canonical name across your system;
	 * matching the class name is the obvious choice, but the value
	 * comes from this explicit declaration, not `constructor.name`
	 * (which is fragile under minification, bundler transforms, and
	 * subclass renaming).
	 */
	protected abstract readonly aggregateType: string;

	// A private field, because Object.freeze on the aggregate does not block
	// it. Only a complete identity is kept: a subclass field initializer can
	// read the getter before the subclass sets aggregateType.
	#aggregateIdentity: AggregateIdentity<TId> | undefined;

	/**
	 * The full identity of the aggregate: its declared `aggregateType` and
	 * its `id`, as one frozen value. The id alone is unique only within the
	 * type, so this value names the aggregate unambiguously.
	 */
	public get aggregateIdentity(): AggregateIdentity<TId> {
		if (this.#aggregateIdentity !== undefined) return this.#aggregateIdentity;
		const identity = Object.freeze({
			aggregateType: this.aggregateType,
			aggregateId: this.id,
		});
		if (identity.aggregateType !== undefined)
			this.#aggregateIdentity = identity;
		return identity;
	}

	private _version: Version = 0 as Version;

	/**
	 * Version the persistence layer last confirmed for this instance:
	 * `undefined` until the aggregate is reconstituted (`markReconstituted`) or a
	 * commit is acknowledged. Kit-internal via the lifecycle capability; it
	 * grounds the application shell's unique-cursor guard, so an eventful
	 * commit that did not advance beyond the persisted row is rejected
	 * deterministically.
	 */
	private _persistedVersion: Version | undefined;

	private _pendingEvents: PendingDomainEvent<TEvent>[] = [];

	private readonly _maxPendingEvents: number | undefined;

	protected constructor(
		id: TId,
		initialState: TState,
		config?: AggregateConfig<TState>,
	) {
		// The entity constructor freezes the initial state in place under
		// deepFreezeState. The config check runs before super(), so a
		// rejected config leaves the caller's state graph open.
		if (config?.maxPendingEvents !== undefined) {
			assertPositiveSafeInteger(
				"Aggregate",
				"maxPendingEvents",
				config.maxPendingEvents,
			);
		}
		super(id, initialState, config);
		this._maxPendingEvents = config?.maxPendingEvents;
		registerPendingEventLifecycleCapability(this, {
			acknowledge: (events, committedVersion) => {
				this.acknowledgePendingEvents(events, committedVersion);
			},
			discardPendingEvents: (events) => {
				this.discardPendingEventsAfterDeletion(events);
			},
			persistedVersion: () => this._persistedVersion,
			pendingEventCount: () => this._pendingEvents.length,
		});
		registerPendingEventRecordingCapability(this, {
			record: (createStamp) => this.recordPendingDecisions(createStamp),
		});
	}

	/**
	 * Stamps every unstamped decision in the pending list with identity
	 * and time from `createStamp`, passes an already stamped event through,
	 * and replaces the list atomically. Three guards run before the
	 * assignment: an event that no kit constructor built is rejected
	 * (`HAND_BUILT_EVENT`); a stamp provider that recorded a new
	 * decision on this aggregate mid-map is rejected
	 * (`REENTRANT_EVENT_RECORDING`); and two decisions that
	 * received one eventId are rejected (`DUPLICATE_EVENT_ID`).
	 * When a guard fires, every decision stays unstamped.
	 */
	private recordPendingDecisions(
		createStamp: PendingEventStampFactory,
	): ReadonlyArray<AnyDomainEvent> {
		const stamped = this._pendingEvents;
		const stampedCount = stamped.length;
		const recorded: TEvent[] = stamped.map((event, index) => {
			const candidate = event as AnyDomainEvent | AnyUnstampedDomainEvent;
			if (isStampedDomainEvent(candidate)) return candidate as TEvent;
			if (!isUnstampedDomainEvent(candidate)) {
				assertEventNotFromAnotherKitCopy(candidate);
				throw handBuiltEventError((event as { readonly type: string }).type);
			}
			return stampDomainEvent(
				candidate,
				createStamp(candidate, index),
			) as TEvent;
		});
		// A stamp provider that triggers a new decision on this aggregate
		// grows or replaces the pending list mid-map; assigning `recorded`
		// would silently discard that decision.
		if (
			this._pendingEvents !== stamped ||
			this._pendingEvents.length !== stampedCount
		) {
			throw reentrantEventRecordingError({
				identity: this.aggregateIdentity,
			});
		}
		// One identity per decision: a reused stamp would create two facts
		// sharing one eventId, and idempotent consumers keyed on it would
		// silently drop one.
		const seenEventIds = new Set<string>();
		for (const event of recorded) {
			const eventId = (event as AnyDomainEvent).eventId;
			if (seenEventIds.has(eventId)) {
				throw duplicateEventIdError({
					identity: this.aggregateIdentity,
					eventId,
				});
			}
			seenEventIds.add(eventId);
		}
		this._pendingEvents = recorded;
		return Object.freeze(recorded.slice()) as ReadonlyArray<AnyDomainEvent>;
	}

	private acknowledgePendingEvents(
		events: ReadonlyArray<unknown>,
		committedVersion: Version,
	): void {
		// Validate before anything moves: a rejected version leaves the
		// pending list and the marker untouched.
		const persisted = toVersion(committedVersion);
		this.stripAcknowledgedPrefix(events);
		// The next eventful commit needs a cursor beyond the version this
		// commit persisted. The caller passes the registration-time version:
		// syncing from the live version instead would let un-awaited
		// concurrent work that mutates the instance in the post-commit window
		// desync the marker.
		this._persistedVersion = persisted;
		const last = events.at(-1) as AnyDomainEvent | undefined;
		recordLastFoldedEvent(this, persisted, last?.eventId);
	}

	/**
	 * Post-commit cleanup for the deleted disposition. The row is gone, so
	 * there is no persisted version to advance: stamping the marker from the
	 * live instance would make a later legitimate re-registration of this
	 * instance trip the unique-cursor guard for a row that does not exist.
	 */
	private discardPendingEventsAfterDeletion(
		events: ReadonlyArray<unknown>,
	): void {
		this.stripAcknowledgedPrefix(events);
	}

	private stripAcknowledgedPrefix(events: ReadonlyArray<unknown>): void {
		if (
			events.length > this._pendingEvents.length ||
			events.some((event, index) => event !== this._pendingEvents[index])
		) {
			throw pendingEventBatchMismatchError({
				identity: this.aggregateIdentity,
				batchLength: events.length,
				pendingLength: this._pendingEvents.length,
			});
		}
		this._pendingEvents = this._pendingEvents.slice(events.length);
	}

	public get version(): Version {
		return this._version;
	}

	/**
	 * Read-only list of domain events recorded on this aggregate that
	 * have not yet been flushed to the outbox / persistence layer.
	 */
	public get pendingEvents(): ReadonlyArray<PendingDomainEvent<TEvent>> {
		return Object.freeze(this._pendingEvents.slice());
	}

	/**
	 * The one write path of the version: every bump and every
	 * reconstitution goes through here, so a subclass that overrides it
	 * observes every write. Rejects anything but a safe integer of at least
	 * zero. An override must not throw: the callers write the version after
	 * they validated the change, and a throw then leaves a state-stored
	 * state already moved. The event-sourced `apply()` writes the version
	 * before it moves state, so a throw there leaves nothing changed.
	 */
	protected setVersion(version: Version): void {
		this._version = toVersion(version);
	}

	/**
	 * Advances the version by one. Used by the state-stored `setState()`
	 * path and by the event-sourced `apply()` path.
	 */
	protected bumpVersion(): void {
		this.setVersion(this.nextVersion());
	}

	/** The version the next change writes; throws before anything moves. */
	protected nextVersion(): Version {
		return toVersion(this._version + 1);
	}

	/**
	 * **Lifecycle marker, Post-Load.** Sets the current version and the
	 * persisted-version marker to the stored version. Used by
	 * `reconstitute(...)` factories to assemble an in-memory aggregate
	 * from a persisted row.
	 *
	 * Three guards keep the marker honest. The instance must carry no
	 * pending decisions, because a restore on a dirty instance would later
	 * commit facts against a baseline they were never part of
	 * (`UNREPLAYABLE_AGGREGATE`). The version must be a safe
	 * integer of at least zero, and it must not lie below the current
	 * version (`INVALID_VERSION`); a catch-up replay only moves
	 * forward.
	 *
	 * The Factory-vs-Reconstitution distinction (Vernon §11) is honoured
	 * structurally: reconstitution stays inside the aggregate factory while
	 * post-commit acknowledgement belongs to application commit orchestration.
	 *
	 * If you override this, call `super.markReconstituted(version)` so the current
	 * domain version remains aligned with the reconstituted facts.
	 *
	 * @param version - The version the row currently holds in the DB
	 *
	 * @example
	 * ```ts
	 * static reconstitute(id: OrderId, state: OrderState, version: Version): Order {
	 *   const order = new Order(id, state);
	 *   order.markReconstituted(version);
	 *   return order;
	 * }
	 * ```
	 */
	protected markReconstituted(version: Version): void {
		assertReplayTargetHasNoPendingEvents(
			this.aggregateIdentity,
			this._pendingEvents.length,
		);
		const restored = toVersion(version);
		if (restored < this._version) {
			throw invalidVersionError(
				version,
				`is below the current version ${this._version}`,
			);
		}
		this.setVersion(restored);
		this._persistedVersion = restored;
	}

	/**
	 * Appends a domain event to the pending list. The event must be kit-built
	 * by a kit constructor; a missing `aggregateId` or `aggregateType` is
	 * stamped from this aggregate, and an aggregate identity that names another
	 * aggregate throws `MISATTRIBUTED_EVENT` before anything is
	 * recorded. Each append is one fact. A decision appended twice becomes
	 * two facts with distinct ids. A stamped event that is already pending
	 * throws `DUPLICATE_EVENT_ID`, and a list at `maxPendingEvents`
	 * throws `PENDING_EVENT_LIMIT_EXCEEDED`, before anything is
	 * recorded. Prefer `StateStoredAggregate.setState(newState, events)`,
	 * which keeps the canonical record-AFTER-mutation order (Vernon §8). On a
	 * state-stored aggregate, calling `addDomainEvent` directly is appropriate
	 * only after a version-advancing state mutation, or while constructing a
	 * never-persisted aggregate. An event-only commit on an already-persisted
	 * aggregate has no unique cursor and the application shell rejects it; use
	 * `setState(currentState, event)`. An `EventSourcedAggregate` overrides
	 * this method to throw `DIRECT_EVENT_RECORDING`: it records an event only
	 * through `apply()`.
	 */
	protected addDomainEvent(event: PendingDomainEvent<TEvent>): void {
		const stamped = this.attributeNewEvent(event);
		this.assertEventIdsNotPending([stamped]);
		this.assertPendingEventLimit(1);
		this.appendStampedEvent(stamped);
	}

	/**
	 * One identity per fact, checked before the change becomes observable:
	 * a stamped event whose `eventId` is already pending, or appears twice
	 * in one batch, throws `DUPLICATE_EVENT_ID`. A decision has no
	 * `eventId` yet, so a stamp provider that reuses one is caught at
	 * recording instead.
	 */
	protected assertEventIdsNotPending(
		batch: readonly PendingDomainEvent<TEvent>[],
	): void {
		const pendingIds = new Set<string>();
		for (const pending of this._pendingEvents) {
			if (isStampedDomainEvent(pending)) pendingIds.add(pending.eventId);
		}
		for (const event of batch) {
			if (!isStampedDomainEvent(event)) continue;
			if (pendingIds.has(event.eventId)) {
				throw duplicateEventIdError({
					identity: this.aggregateIdentity,
					eventId: event.eventId,
				});
			}
			pendingIds.add(event.eventId);
		}
	}

	/**
	 * The pending list stays within `maxPendingEvents`, checked before the
	 * change becomes observable: a batch that would grow the list past the
	 * limit throws `PENDING_EVENT_LIMIT_EXCEEDED`. Without a limit
	 * the check is a no-op.
	 */
	protected assertPendingEventLimit(added: number): void {
		const limit = this._maxPendingEvents;
		if (limit === undefined) return;
		const pending = this._pendingEvents.length;
		if (pending + added <= limit) return;
		throw pendingEventLimitExceededError({
			identity: this.aggregateIdentity,
			limit,
			pending,
			added,
		});
	}

	/**
	 * Appends an event that the caller already passed through
	 * {@link attributeNewEvent}, {@link assertEventIdsNotPending} and
	 * {@link assertPendingEventLimit}. `setState()` and `apply()` run the
	 * three before the state moves and append afterwards, so each gate
	 * runs once per event.
	 */
	protected appendStampedEvent(event: PendingDomainEvent<TEvent>): void {
		this._pendingEvents.push(event);
	}

	/**
	 * Drops every pending decision. Only the event-sourced replay rollback
	 * uses it, after its guard proved the list empty before the replay
	 * began; anything present at rollback time came from the failed replay.
	 */
	protected discardPendingDecisions(): void {
		this._pendingEvents = [];
	}

	/**
	 * Aggregate identity discipline for NEW facts, shared by both flavours: a
	 * present-but-foreign `aggregateId` / `aggregateType` is a wiring bug and
	 * throws `MISATTRIBUTED_EVENT`; missing fields are filled in
	 * from the aggregate, so a recorded event always carries its full
	 * aggregate identity and can never fail the collection or the replay guard
	 * later. The kit-built check
	 * runs first, so a hand-built event fails before anything else. The
	 * stamped copy is frozen like the original (payload and metadata are
	 * shared, already deep-frozen by the constructors); a fully stamped
	 * event is returned as is.
	 */
	protected attributeNewEvent<E extends PendingDomainEvent<TEvent>>(
		event: E,
	): E {
		this.assertKitBuiltEvent(event);
		const { aggregateId, aggregateType } = event;
		const idForeign = aggregateId !== undefined && aggregateId !== this.id;
		const typeForeign =
			aggregateType !== undefined && aggregateType !== this.aggregateType;
		if (idForeign || typeForeign) {
			throw misattributedEventError({
				expected: { aggregateType: this.aggregateType, aggregateId: this.id },
				actual: { aggregateType, aggregateId },
				eventType: event.type,
			});
		}
		if (aggregateId !== undefined && aggregateType !== undefined) {
			return event;
		}
		// The spread preserves the event's structural shape; TS cannot
		// prove it against the generic, so the copy goes through the
		// event's own wider type. `aggregateId`/`aggregateType` are
		// `string | undefined` on DomainEvent; filling them in cannot
		// leave the declared shape.
		const copy = {
			...event,
			aggregateId: this.id,
			aggregateType: this.aggregateType,
		};
		const stamped: AnyDomainEvent | AnyUnstampedDomainEvent =
			isStampedDomainEvent(event)
				? adoptStampedDomainEvent(copy)
				: adoptUnstampedDomainEvent(copy);
		return stamped as E;
	}

	/**
	 * Kit-built check for every recording path: only an event that a kit
	 * constructor of this copy produced passes. The kit registers two
	 * shapes: a stamped event (`createDomainEvent`,
	 * `createStampedDomainEvent`) and a decision (the aggregate
	 * `createEvent` helper). Either registration implies deeply frozen with defensively copied
	 * payload and metadata, a guarantee no frozen-ness probe can establish
	 * (a shallow-frozen literal with mutable nested data would fool it).
	 * O(1): one set lookup per shape.
	 */
	protected assertKitBuiltEvent(event: PendingDomainEvent<TEvent>): void {
		if (!isStampedDomainEvent(event) && !isUnstampedDomainEvent(event)) {
			assertEventNotFromAnotherKitCopy(event);
			throw handBuiltEventError(
				(event as AnyDomainEvent | AnyUnstampedDomainEvent).type,
			);
		}
	}

	/**
	 * Creates the immutable business fact accepted by this aggregate without
	 * reading a clock, generating an id, or attaching tracing metadata.
	 *
	 * The commit stamps pending events when it registers the aggregate,
	 * before persistence. Payload schema version stays here, next to the
	 * concrete event producer, rather than in shell-owned stamp data.
	 *
	 * Pass a definition from `defineDomainEvent` in place of the type to take
	 * the payload through its schema and the schema version from the
	 * definition.
	 */
	protected createEvent<E extends TEvent>(
		type: E["type"],
		payload: E["payload"],
		options?: CreateEventOptions,
	): UnstampedDomainEventOf<E>;
	protected createEvent<D extends DomainEventDefinition<TEvent["type"]>>(
		definition: D,
		payload: DomainEventPayloadInput<D>,
	): UnstampedDomainEventOf<Extract<TEvent, { type: D["type"] }>>;
	protected createEvent(
		typeOrDefinition: TEvent["type"] | DomainEventDefinition<TEvent["type"]>,
		payload: unknown,
		options?: CreateEventOptions,
	): AnyUnstampedDomainEvent {
		return buildUnstampedDomainEvent(
			typeOrDefinition,
			payload,
			{
				...options,
				aggregateId: this.id,
				aggregateType: this.aggregateType,
			},
			"createEvent",
		);
	}
}

/**
 * Restore-target guard used by `markReconstituted` and by
 * `EventSourcedAggregate.replayHistory`: a target carrying unflushed
 * `pendingEvents` throws `UNREPLAYABLE_AGGREGATE` BEFORE anything
 * moves. A restore advances the aggregate's current version, so unflushed
 * events recorded against the old version would later be collected claiming
 * a version baseline they were never part of. When the discard is
 * deliberate, discard this dirty instance and reconstitute a fresh aggregate
 * instead of mutating persistence lifecycle state publicly.
 *
 * Deliberately a module-level function, not a class method: it MUST not be
 * overridable by consumer subclasses (a no-op override would silently
 * disable the guard at every call site). The callers pass the count of
 * the private list; the commit collection reads the public `pendingEvents`
 * getter, so a subclass that overrides the getter changes the collection,
 * not this guard.
 *
 * @internal Shared by the aggregate flavours in this package; not part of
 * the public API.
 */
export function assertReplayTargetHasNoPendingEvents(
	identity: AggregateIdentity,
	pending: number,
): void {
	if (pending > 0) {
		throw unreplayableAggregateError({
			identity,
			reason:
				`it carries ${pending} unflushed pending event(s) that are not ` +
				"part of the persisted stream; discard this dirty instance and " +
				"reconstitute a fresh aggregate before restoring persisted history",
		});
	}
}
