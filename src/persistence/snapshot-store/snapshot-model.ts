import {
	type AggregateSnapshot,
	toVersion,
	type Version,
} from "../../domain/aggregate/aggregate";
import {
	lastFoldedEventIdAt,
	recordLastFoldedEvent,
} from "../../domain/aggregate/last-folded-event";
import { pendingEventLifecycleReadViewFor } from "../../domain/aggregate/pending-event-lifecycle";
import { SnapshotTimeValidationError } from "../../domain/event/domain-event-errors";
import type { Id } from "../../domain/identity/id";
import { deepFreeze } from "../../domain/value-object/value-object";
import {
	describeAggregateIdentity,
	isDomainErrorLike,
	SnapshotCorruptedError,
	SnapshotSchemaMismatchError,
	snapshotVersionNotRestoredError,
	snapshotWithPendingEventsError,
} from "../../errors/kit-errors";
import { assertNotFromAnotherKitCopy } from "../../internal/kit-copy";
import { copyPlainData } from "../../internal/structural/plain-data";
import { assertPositiveSafeInteger } from "../../internal/validate";

/**
 * The fields of an aggregate that a snapshot model reads.
 * @inline
 */
interface SnapshotAggregate {
	readonly id: Id<string>;
	readonly version: Version;
}

/**
 * Adapter-owned mapping between an OO aggregate and its stored snapshot DTO.
 *
 * Snapshot shape, schema migration, envelope construction, and reconstitution
 * are persistence concerns. The aggregate remains responsible for producing a
 * valid domain object; it does not know when or how snapshots are stored.
 */
export interface SnapshotModel<
	TAggregate extends SnapshotAggregate,
	TSnapshotState,
> {
	/** Stable type name that names the aggregate in schema errors and snapshot storage. */
	readonly aggregateType: string;

	/** Current schema version of the stored snapshot DTO. */
	readonly schemaVersion: number;

	/** Projects the current aggregate into a persistence DTO. */
	capture(aggregate: TAggregate): TSnapshotState;

	/**
	 * Reconstitutes a fresh, valid aggregate without recording a new decision.
	 * This is normally a call to a static aggregate factory.
	 *
	 * A snapshot persisted under yesterday's decision rules must keep loading
	 * after a rule change ("replay from zero equals snapshot plus tail"). The
	 * factory passes `trustInitialState: true` to the constructor, so
	 * `validateState` does not run on the stored state; the aggregates guide
	 * ("Where Invariants Live") states the rule and the factory shape. When
	 * a factory without the option rejects the blob with a `DomainError`,
	 * `reconstituteAggregateFromSnapshot` surfaces it as a
	 * {@link SnapshotCorruptedError} so the documented load recipe can
	 * discard the derived snapshot and refold from the stream; the load then
	 * still succeeds, at the cost of a full replay on every hit.
	 */
	reconstitute(
		id: TAggregate["id"],
		state: TSnapshotState,
		version: Version,
	): TAggregate;

	/** Upgrades an older stored DTO into the model's current DTO shape. */
	readonly migrate?: (
		stored: unknown,
		storedSchemaVersion: number,
	) => TSnapshotState;
}

/** Type-inference helper for declaring an adapter-owned snapshot model. */
export function defineSnapshotModel<
	TAggregate extends SnapshotAggregate,
	TSnapshotState,
>(
	model: SnapshotModel<TAggregate, TSnapshotState>,
): SnapshotModel<TAggregate, TSnapshotState> {
	// Validated AFTER the spread, on what actually survives it: the spread
	// copies own enumerable properties only, so capture/reconstitute carried
	// on a prototype (class instance) vanish silently and would surface much
	// later as a raw TypeError outside the corruption channel.
	const copy = Object.freeze({ ...model });
	assertSnapshotModel(copy);
	return copy;
}

/**
 * Captures an independent persistence envelope at an application-supplied time.
 * The application decides when snapshotting is worthwhile; this function does
 * not read a clock or perform I/O. The envelope is deep-frozen, its `state`
 * and its `snapshotAt` included: a write into the captured state or a
 * `Date` mutator on the returned time throws. So a change between capture
 * and save cannot reach the store. The freeze walks the state DTO once per
 * capture; see {@link deepFreeze} for the built-ins it cannot seal.
 *
 * An aggregate with pending events throws `SNAPSHOT_WITH_PENDING_EVENTS`: its
 * version counts events whose commit can still fail. Capture after the commit.
 *
 * For an event-sourced aggregate, the envelope carries the `lastEventId` of the
 * last event that the aggregate replayed or committed.
 */
export function captureAggregateSnapshot<
	TAggregate extends SnapshotAggregate,
	TSnapshotState,
>(
	model: SnapshotModel<TAggregate, TSnapshotState>,
	aggregate: TAggregate,
	snapshotAt: Date,
): AggregateSnapshot<TSnapshotState> {
	assertSnapshotModel(model);
	assertNoPendingEvents(model.aggregateType, aggregate);
	const recordedAt = copySnapshotAt(snapshotAt);
	// Frozen from its own root, so the nesting limit does not count the envelope.
	const state = deepFreeze(
		copyPlainData(model.capture(aggregate), {
			subject: "captureAggregateSnapshot: state",
		}),
	);
	const lastEventId = lastFoldedEventIdAt(aggregate, aggregate.version);
	return deepFreeze({
		state,
		version: aggregate.version,
		snapshotAt: recordedAt,
		schemaVersion: model.schemaVersion,
		...(lastEventId === undefined ? {} : { lastEventId }),
	});
}

/**
 * Reconstitutes a fresh aggregate from a stored snapshot through the owning
 * adapter model. A missing schema version denotes the original schema `1`.
 *
 * A `DomainError` thrown while interpreting the stored blob (the model's
 * `migrate`, or `validateState` inside a reconstitution factory that does
 * not pass `trustInitialState`) is surfaced as a {@link SnapshotCorruptedError}:
 * a snapshot is DERIVED data, so the caller's discard-and-refold branch must
 * see one catchable corruption channel instead of a raw domain rejection
 * escaping `getById` after a rule change. A stored version that is not a
 * valid `Version` is surfaced the same way, so call this function before the
 * stream read and pass the version of the returned aggregate as `fromVersion`. `SnapshotSchemaMismatchError`
 * (a configuration gap, not corruption) and non-domain throws propagate,
 * including an `INVALID_VERSION` the factory itself throws. A factory
 * that returns an aggregate at a version other than the snapshot version
 * fails with a `SNAPSHOT_VERSION_NOT_RESTORED`.
 *
 * The call cannot see the stream, so it does not check `lastEventId`. Pass it
 * to `readStreamPages` as `fromEventId`.
 */
export function reconstituteAggregateFromSnapshot<
	TAggregate extends SnapshotAggregate,
	TSnapshotState,
>(
	model: SnapshotModel<TAggregate, TSnapshotState>,
	id: TAggregate["id"],
	snapshot: AggregateSnapshot<unknown>,
): TAggregate {
	assertSnapshotModel(model);
	const storedSchemaVersion = snapshot.schemaVersion ?? 1;
	// A corrupt stored version is derived-data corruption like a bad blob:
	// surfaced as SnapshotCorruptedError so the load recipe discards and
	// refolds. Checked BEFORE the factory runs, so an `INVALID_VERSION`
	// thrown by the factory itself (a wiring bug such as a restore below a
	// version the factory already advanced) propagates unwrapped, like the
	// version post-condition below.
	let version: Version;
	try {
		version = toVersion(snapshot.version);
	} catch (error) {
		throw new SnapshotCorruptedError(
			`Snapshot of ${describeAggregateIdentity({ aggregateType: model.aggregateType, aggregateId: String(id) })} carries the ` +
				`invalid version ${String(snapshot.version)}. Discard the derived ` +
				"snapshot and refold from the stream.",
			error,
		);
	}
	let aggregate: TAggregate;
	try {
		let state: TSnapshotState;
		if (storedSchemaVersion === model.schemaVersion) {
			state = copyPlainData(snapshot.state, {
				subject: "reconstituteAggregateFromSnapshot: snapshot.state",
			}) as TSnapshotState;
		} else if (model.migrate) {
			const stored = copyPlainData(snapshot.state, {
				subject: "reconstituteAggregateFromSnapshot: snapshot.state",
			});
			state = copyPlainData(model.migrate(stored, storedSchemaVersion), {
				subject: "reconstituteAggregateFromSnapshot: migrated state",
			});
		} else {
			throw new SnapshotSchemaMismatchError({
				identity: {
					aggregateType: model.aggregateType,
					aggregateId: String(id),
				},
				expectedSchemaVersion: model.schemaVersion,
				actualSchemaVersion: storedSchemaVersion,
			});
		}
		aggregate = model.reconstitute(id, state, version);
	} catch (error) {
		if (isDomainErrorLike(error)) {
			throw new SnapshotCorruptedError(
				`Snapshot of ${describeAggregateIdentity({ aggregateType: model.aggregateType, aggregateId: String(id) })} (schema ` +
					`${storedSchemaVersion}, version ${String(snapshot.version)}) was ` +
					"rejected during reconstitution. Discard the derived snapshot and " +
					"refold from the stream.",
				error,
			);
		}
		throw error;
	}
	// Post-condition, not corruption: a factory that ignores the version
	// parameter (a forgotten markReconstituted) is a deterministic model wiring
	// bug. Routing it into the discard-and-refold channel would mask it as
	// perpetual silent refolding, so it surfaces as a wiring error instead.
	if (aggregate.version !== snapshot.version) {
		throw snapshotVersionNotRestoredError({
			identity: {
				aggregateType: model.aggregateType,
				aggregateId: String(id),
			},
			snapshotVersion: snapshot.version,
			restoredVersion: aggregate.version,
		});
	}
	recordLastFoldedEvent(aggregate, version, snapshot.lastEventId ?? undefined);
	return aggregate;
}

function assertSnapshotModel(model: {
	readonly aggregateType: string;
	readonly schemaVersion: number;
	readonly capture: unknown;
	readonly reconstitute: unknown;
	readonly migrate?: unknown;
}): void {
	if (
		typeof model.aggregateType !== "string" ||
		model.aggregateType.trim().length === 0
	) {
		throw new TypeError(
			"SnapshotModel.aggregateType must be a non-empty string",
		);
	}
	assertPositiveSafeInteger(
		"SnapshotModel",
		"schemaVersion",
		model.schemaVersion,
	);
	for (const key of ["capture", "reconstitute"] as const) {
		if (typeof model[key] !== "function") {
			throw new TypeError(
				`SnapshotModel.${key} is missing or not a function. ` +
					"defineSnapshotModel copies own enumerable properties only; " +
					"prototype methods are not carried. Pass a plain object literal.",
			);
		}
	}
	if (model.migrate !== undefined && typeof model.migrate !== "function") {
		throw new TypeError("SnapshotModel.migrate must be a function when set");
	}
}

function assertNoPendingEvents(
	aggregateType: string,
	aggregate: SnapshotAggregate,
): void {
	const lifecycle = pendingEventLifecycleReadViewFor(aggregate);
	if (lifecycle === undefined) {
		assertNotFromAnotherKitCopy(aggregate, "The aggregate");
		return;
	}
	const pendingEvents = lifecycle.pendingEventCount();
	if (pendingEvents === 0) return;
	throw snapshotWithPendingEventsError({
		identity: { aggregateType, aggregateId: aggregate.id },
		version: aggregate.version,
		pendingEvents,
	});
}

function copySnapshotAt(snapshotAt: Date): Date {
	if (!(snapshotAt instanceof Date) || !Number.isFinite(snapshotAt.getTime())) {
		throw new SnapshotTimeValidationError();
	}
	return new Date(snapshotAt.getTime());
}
