import type { Version } from "./aggregate";

interface LastFoldedEvent {
	readonly version: Version;
	readonly eventId: string;
}

const lastFoldedEvents = new WeakMap<object, LastFoldedEvent | undefined>();

/**
 * Starts the record of the last stored event that an event-sourced aggregate
 * folded. A state-stored aggregate has none: its version counts changes and
 * names no stream position.
 */
export function trackLastFoldedEvent(aggregate: object): void {
	lastFoldedEvents.set(aggregate, undefined);
}

/**
 * Records the event at `version` of the stream. An untracked aggregate and an
 * event without an id record nothing.
 */
export function recordLastFoldedEvent(
	aggregate: object,
	version: Version,
	eventId: string | undefined,
): void {
	if (!lastFoldedEvents.has(aggregate) || eventId === undefined) return;
	lastFoldedEvents.set(aggregate, { version, eventId });
}

/**
 * The id of the stored event at `version`, or `undefined` when the record names
 * another version. So a record that the aggregate moved past never names a
 * wrong event.
 */
export function lastFoldedEventIdAt(
	aggregate: object,
	version: Version,
): string | undefined {
	const last = lastFoldedEvents.get(aggregate);
	return last?.version === version ? last.eventId : undefined;
}
