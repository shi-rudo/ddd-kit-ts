import type { AggregateIdentity } from "../../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import { InvalidEventStreamPageError } from "../../errors/kit-errors";
import { abortReason } from "../../internal/async/abort";
import {
	assertNonNegativeSafeInteger,
	assertPositiveSafeInteger,
} from "../../internal/validate";
import type { EventStreamReader, ReadStreamOptions } from "./event-store";
import {
	assertHeadNotBehindFirstPage,
	assertPageNotEmpty,
	assertPageWithinLimit,
	assertPageWithinWindow,
	assertValidHead,
} from "./event-stream-page-guards";
import type { ReplayableStreamPages } from "./reconstitute-from-stream-pages";

/** Options for {@link readStreamPages}. */
export interface ReadStreamPagesOptions
	extends Pick<ReadStreamOptions, "limit" | "fromVersion" | "signal"> {
	/**
	 * The version a point-in-time read asks for (inclusive, 1-based event
	 * count). Without it, the target version is the head that the first page
	 * reports. A value beyond the head does not clamp: see
	 * {@link pinTargetVersion}. Must be a positive safe integer when present.
	 * Version 0 is the state before the first event, and no replay can end
	 * there.
	 */
	readonly toVersion?: number;

	/**
	 * The `eventId` that the caller expects at `fromVersion`: the `lastEventId`
	 * of the snapshot that the replay continues. The read compares it with the
	 * stored event there. If another event stands there, the snapshot contains
	 * events that the stream does not have, and the read is unreachable with the
	 * reason `diverged`. No event stands at version 0, so an id there is always
	 * diverged. Without an id, the read makes no check.
	 */
	readonly fromEventId?: string | undefined;
}

/**
 * A stream read with the target version pinned on its first page.
 *
 * The first page decides the state of the stream once, in three branches.
 * An absent stream is `exists: false`. An existing stream whose window lies
 * outside it is `reachable: false` and carries the actual head. The
 * remaining branch carries the target version and the pages after the
 * cursor. The other two branches both carry `reachable: false`, so one
 * guard narrows to the branch that
 * {@link reconstituteAggregateFromStreamPages} accepts. The caller decides
 * what the other two branches mean before the replay.
 */
export type StreamPages<Evt extends AnyDomainEvent> =
	| AbsentStreamPages
	| UnreachableStreamPages
	| ReachableStreamPages<Evt>;

/** The branch of {@link StreamPages} for a stream the store does not hold. */
export interface AbsentStreamPages {
	readonly exists: false;
	readonly reachable: false;
}

/**
 * The branch of {@link StreamPages} for a window that an existing stream
 * cannot serve. The `reason` names one of two cases:
 *
 * - `diverged`: another event than `fromEventId` stands at the cursor. The
 *   snapshot belongs to another history: discard it and replay from zero.
 * - `outside_stream`: the cursor lies beyond the target version, or the
 *   target version lies beyond the head ({@link pinTargetVersion}). The read
 *   reports this case first and then compares no id.
 *
 * For `outside_stream`, the caller tells the causes apart from its own inputs.
 * A snapshot version above `lastVersion` means that the snapshot outlived its stream:
 * discard it and replay from zero. A `toVersion` above `lastVersion` means
 * that the stream has not reached that version: answer not found and keep
 * the snapshot. A snapshot version above `toVersion` means that the
 * snapshot is too new for the request: keep it and replay from zero up to
 * `toVersion`.
 */
export interface UnreachableStreamPages {
	readonly exists: true;
	readonly reachable: false;

	/** Why the stream cannot serve the window. */
	readonly reason: "outside_stream" | "diverged";

	/** The cursor the read started at: `fromVersion`, or `0`. */
	readonly fromVersion: number;

	/** The actual stream head on the first page. */
	readonly lastVersion: number;
}

/** The branch of {@link StreamPages} that the replay accepts. */
export interface ReachableStreamPages<Evt extends AnyDomainEvent>
	extends ReplayableStreamPages<Evt> {
	readonly exists: true;
	readonly reachable: true;
}

/** Options for {@link pinTargetVersion}. */
export interface PinTargetVersionOptions {
	/** The cursor of the read: the replay starts after this version. */
	readonly fromVersion: number;

	/** The version a point-in-time read asks for. Defaults to `lastVersion`. */
	readonly toVersion?: number;

	/** The head of the existing stream: its event count. */
	readonly lastVersion: number;
}

/** The verdict of {@link pinTargetVersion}. */
export type PinnedTargetVersion =
	| { readonly reachable: true; readonly targetVersion: number }
	| { readonly reachable: false };

/**
 * Pins the target version of a replay window on an existing stream, or
 * reports the window as unreachable.
 *
 * The target version is `toVersion` when given, else `lastVersion`. The
 * window is unreachable when `fromVersion` lies beyond the target version,
 * or the target version lies beyond `lastVersion`. The call never clamps
 * such a window to the head, so a request for version 10 of a stream that
 * ends at 7 never loads the latest state by accident.
 *
 * This is the decision `readStreamPages` makes on its first page. An
 * adapter that pages on its own makes it with this call, then hands its
 * pages to `reconstituteAggregateFromStreamPages`. Values that are not safe
 * integers, a negative `fromVersion`, and a `toVersion` or `lastVersion`
 * below 1 reject with `RangeError`: an existing stream holds at least one
 * event, and no replay can end at version 0.
 */
export function pinTargetVersion(
	options: PinTargetVersionOptions,
): PinnedTargetVersion {
	assertNonNegativeSafeInteger(
		"pinTargetVersion",
		"fromVersion",
		options.fromVersion,
	);
	if (options.toVersion !== undefined) {
		assertPositiveSafeInteger(
			"pinTargetVersion",
			"toVersion",
			options.toVersion,
		);
	}
	assertPositiveSafeInteger(
		"pinTargetVersion",
		"lastVersion",
		options.lastVersion,
	);
	return decideTargetVersion(options);
}

function decideTargetVersion(
	window: PinTargetVersionOptions,
): PinnedTargetVersion {
	const targetVersion = window.toVersion ?? window.lastVersion;
	if (
		window.fromVersion > targetVersion ||
		targetVersion > window.lastVersion
	) {
		return { reachable: false };
	}
	return { reachable: true, targetVersion };
}

/**
 * Reads one stream in bounded pages up to a pinned target version.
 *
 * The call reads the first page. That page decides existence and reports
 * the head. The call then makes the window decision of
 * {@link pinTargetVersion}: the target version is `toVersion` when given,
 * else the head, and a window outside the stream is unreachable.
 *
 * The first iteration of `pages` yields the first page that the call read
 * and then reads the continuation pages, one page at a time. Every later
 * iteration reads all pages from the store again, so no two iterations
 * share an event object. Each of these reads passes the target version as
 * `toVersion` and starts after the events that the earlier pages
 * returned. Streams are append-only, so an iteration yields one stable
 * prefix even when another writer appends during the replay.
 *
 * The call checks every page against the `readStream` contract and throws
 * {@link InvalidEventStreamPageError} for a page that breaks it: a head
 * that is not a safe integer of at least 1, an empty page while events
 * remain in the window, a page with more events than its window has left
 * or than `limit`, and a continuation page that reports the stream absent
 * or a head below the head of the first page.
 *
 * With `fromEventId`, the first page starts one event before the cursor. The
 * call compares that event and removes it, so `pages` never yields it. The
 * check needs no read of its own. The event passes the decoder of the store
 * like every other event. If the decoder throws, the error propagates: a replay
 * from zero reads the same event and fails too.
 *
 * Invalid options reject with `RangeError` before any page is read:
 * `limit` and `toVersion` must be positive safe integers, `fromVersion` a
 * non-negative one. The call passes `signal` to every page read, and it
 * checks the signal before each page read as well. An aborted signal
 * rejects with its `reason`.
 */
export async function readStreamPages<Evt extends AnyDomainEvent>(
	reader: EventStreamReader<Evt>,
	stream: AggregateIdentity,
	options: ReadStreamPagesOptions,
): Promise<StreamPages<Evt>> {
	assertPositiveSafeInteger("readStreamPages", "limit", options.limit);
	const fromVersion = options.fromVersion ?? 0;
	assertNonNegativeSafeInteger("readStreamPages", "fromVersion", fromVersion);
	if (options.toVersion !== undefined) {
		assertPositiveSafeInteger(
			"readStreamPages",
			"toVersion",
			options.toVersion,
		);
	}
	throwIfAborted(options.signal);
	const identity: AggregateIdentity = {
		aggregateType: stream.aggregateType,
		aggregateId: stream.aggregateId,
	};
	// A store that maps an empty column can return null for an absent id.
	const fromEventId = options.fromEventId ?? undefined;
	const checksEvent = fromEventId !== undefined && fromVersion > 0;
	const firstPageFrom = checksEvent ? fromVersion - 1 : fromVersion;
	const firstPageLimit = checksEvent
		? Math.min(options.limit + 1, Number.MAX_SAFE_INTEGER)
		: options.limit;
	const first = await reader.readStream(identity, {
		fromVersion: firstPageFrom,
		limit: firstPageLimit,
		...(options.toVersion === undefined
			? {}
			: { toVersion: options.toVersion }),
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
	if (!first.exists) return { exists: false, reachable: false };
	assertValidHead(identity, first.lastVersion, firstPageFrom);
	const unreachable = (
		reason: UnreachableStreamPages["reason"],
	): UnreachableStreamPages => ({
		exists: true,
		reachable: false,
		reason,
		fromVersion,
		lastVersion: first.lastVersion,
	});
	const pinned = decideTargetVersion({
		fromVersion,
		toVersion: options.toVersion,
		lastVersion: first.lastVersion,
	});
	if (!pinned.reachable) return unreachable("outside_stream");
	if (fromEventId !== undefined && !checksEvent) return unreachable("diverged");
	if (firstPageFrom < pinned.targetVersion) {
		assertPageNotEmpty(
			identity,
			first.events.length,
			firstPageFrom,
			pinned.targetVersion,
		);
	}
	assertPageWithinWindow(
		identity,
		first.events.length,
		firstPageFrom,
		pinned.targetVersion,
	);
	assertPageWithinLimit(
		identity,
		first.events.length,
		firstPageLimit,
		firstPageFrom,
		pinned.targetVersion,
	);
	if (checksEvent && first.events[0]?.eventId !== fromEventId) {
		return unreachable("diverged");
	}
	const firstPage = checksEvent ? first.events.slice(1) : first.events;
	const window: PinnedWindow = {
		stream: identity,
		fromVersion,
		firstPageLastVersion: first.lastVersion,
		targetVersion: pinned.targetVersion,
		limit: options.limit,
		signal: options.signal,
	};
	let unreadFirstPage: ReadonlyArray<Evt> | undefined = firstPage;
	return {
		exists: true,
		reachable: true,
		stream: identity,
		fromVersion,
		targetVersion: pinned.targetVersion,
		pages: {
			[Symbol.asyncIterator]: () => {
				const unread = unreadFirstPage;
				unreadFirstPage = undefined;
				return readPinnedPages(reader, window, unread);
			},
		},
	};
}

interface PinnedWindow {
	readonly stream: AggregateIdentity;
	readonly fromVersion: number;
	readonly firstPageLastVersion: number;
	readonly targetVersion: number;
	readonly limit: number;
	readonly signal: AbortSignal | undefined;
}

async function* readPinnedPages<Evt extends AnyDomainEvent>(
	reader: EventStreamReader<Evt>,
	window: PinnedWindow,
	firstPage: ReadonlyArray<Evt> | undefined,
): AsyncGenerator<ReadonlyArray<Evt>, void, undefined> {
	let cursor = window.fromVersion;
	if (firstPage !== undefined) {
		if (firstPage.length > 0) yield firstPage;
		cursor += firstPage.length;
	}
	while (cursor < window.targetVersion) {
		throwIfAborted(window.signal);
		const page = await reader.readStream(window.stream, {
			fromVersion: cursor,
			toVersion: window.targetVersion,
			limit: window.limit,
			...(window.signal === undefined ? {} : { signal: window.signal }),
		});
		if (!page.exists) {
			throw new InvalidEventStreamPageError({
				identity: window.stream,
				reason: "stream_vanished",
				fromVersion: cursor,
				targetVersion: window.targetVersion,
			});
		}
		assertValidHead(
			window.stream,
			page.lastVersion,
			cursor,
			window.targetVersion,
		);
		assertHeadNotBehindFirstPage(
			window.stream,
			page.lastVersion,
			window.firstPageLastVersion,
			cursor,
			window.targetVersion,
		);
		assertPageNotEmpty(
			window.stream,
			page.events.length,
			cursor,
			window.targetVersion,
		);
		assertPageWithinWindow(
			window.stream,
			page.events.length,
			cursor,
			window.targetVersion,
		);
		assertPageWithinLimit(
			window.stream,
			page.events.length,
			window.limit,
			cursor,
			window.targetVersion,
		);
		yield page.events;
		cursor += page.events.length;
	}
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw abortReason(signal, "readStreamPages aborted");
}
