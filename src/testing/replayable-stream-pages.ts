import type { AggregateIdentity } from "../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../domain/event/domain-event";
import { deepFreeze } from "../domain/value-object/value-object";
import { assertPositiveSafeInteger } from "../internal/validate";
import type { ReplayableStreamPages } from "../persistence/event-store/reconstitute-from-stream-pages";

/** Options for {@link createReplayableStreamPages}. */
export interface CreateReplayableStreamPagesOptions<Evt extends AnyDomainEvent>
	extends Pick<ReplayableStreamPages<Evt>, "fromVersion" | "targetVersion"> {
	/** The events after the cursor through the target, in append order. */
	readonly tail: ReadonlyArray<Evt>;

	/**
	 * The maximum number of events per page. Without it, the tail comes back
	 * as one page. Set it to make a test cross a page boundary. Must be a
	 * positive safe integer when present.
	 */
	readonly limit?: number;
}

/**
 * Builds a replayable stream read from an in-memory tail, for a test of the
 * code that consumes a read: a repository, or the replay over a fixed window.
 * It stands in for `readStreamPages` or an adapter that pages on its own,
 * and it tests neither. The tail is copied once and frozen deeply, and it
 * comes back in the same pages on every iteration. So a consumer that
 * changes an event in place fails at the write in its own test. An empty
 * tail yields no page, as `readStreamPages` does.
 */
export function createReplayableStreamPages<Evt extends AnyDomainEvent>(
	stream: AggregateIdentity,
	options: CreateReplayableStreamPagesOptions<Evt>,
): ReplayableStreamPages<Evt> {
	const limit = options.limit ?? Math.max(options.tail.length, 1);
	assertPositiveSafeInteger("createReplayableStreamPages", "limit", limit);
	const tail = structuredClone([...options.tail]);
	// The nesting limit counts from the root of the payload and of the
	// metadata, so each of them freezes before the array around them.
	for (const event of tail) {
		deepFreeze(event.payload);
		deepFreeze(event.metadata);
	}
	deepFreeze(tail);
	const pages = sliceIntoPages(tail, limit);
	return {
		stream,
		fromVersion: options.fromVersion,
		targetVersion: options.targetVersion,
		pages: {
			[Symbol.asyncIterator]: () => yieldEachPage(pages),
		},
	};
}

function sliceIntoPages<Evt>(
	tail: ReadonlyArray<Evt>,
	limit: number,
): ReadonlyArray<ReadonlyArray<Evt>> {
	const pages: ReadonlyArray<Evt>[] = [];
	for (let start = 0; start < tail.length; start += limit) {
		pages.push(Object.freeze(tail.slice(start, start + limit)));
	}
	return pages;
}

async function* yieldEachPage<Evt>(
	pages: ReadonlyArray<ReadonlyArray<Evt>>,
): AsyncGenerator<ReadonlyArray<Evt>, void, undefined> {
	yield* pages;
}
