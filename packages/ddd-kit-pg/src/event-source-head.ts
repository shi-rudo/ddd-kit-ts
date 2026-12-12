import type {
	AggregateIdentity,
	EventCommitCandidatePosition,
} from "@shirudo/ddd-kit";
import type { PgQueryExecutor } from "./pg-query-executor";

/** The tables in which one writer keeps its records and the heads of their sources. */
export interface EventSourceTables {
	readonly heads: string;
	readonly records: string;
	/** The column of `records` that holds the id of the event. */
	readonly eventId: string;
}

export interface EventSourceEntry {
	readonly eventId: string;
	readonly source: AggregateIdentity;
	readonly position: EventCommitCandidatePosition;
}

export type EventSourceAdmission =
	/** The entry is new. The head of its source names it now. */
	| {
			readonly kind: "new";
			readonly previousEventfulAggregateVersion: number | null;
	  }
	/** A record of the entry exists, at the same source and position. */
	| { readonly kind: "retry-of-record" }
	/** The head names the entry, and its record is gone. */
	| { readonly kind: "retry-of-deleted-record" };

/**
 * Decides if an entry can join its event source, and moves the head of the
 * source to a new entry. The caller must then insert the record of a new entry
 * in the same transaction. The lock on the head serializes the writers of one
 * source.
 */
export async function admitToEventSource(
	tables: EventSourceTables,
	entry: EventSourceEntry,
	tx: PgQueryExecutor,
	rejected: (reason: string) => Error,
): Promise<EventSourceAdmission> {
	const { eventId, source, position } = entry;
	await tx.query(
		`INSERT INTO ${tables.heads} (aggregate_type, aggregate_id)
		VALUES ($1, $2)
		ON CONFLICT DO NOTHING`,
		[source.aggregateType, source.aggregateId],
	);
	const { rows: heads } = await tx.query<{
		readonly head: string | null;
		readonly last_commit_event_ids: ReadonlyArray<string>;
		readonly ended: boolean;
	}>(
		`SELECT
			last_eventful_aggregate_version::text AS head,
			last_commit_event_ids,
			ended
		FROM ${tables.heads}
		WHERE aggregate_type = $1 AND aggregate_id = $2
		FOR UPDATE`,
		[source.aggregateType, source.aggregateId],
	);
	const headRow = heads[0];
	const head = headRow?.head == null ? null : Number(headRow.head);

	const { rows: existing } = await tx.query<{
		readonly aggregate_type: string;
		readonly aggregate_id: string;
		readonly aggregate_version: string;
		readonly commit_sequence: number;
		readonly commit_size: number;
	}>(
		`SELECT
			aggregate_type,
			aggregate_id,
			aggregate_version::text AS aggregate_version,
			commit_sequence,
			commit_size
		FROM ${tables.records}
		WHERE ${tables.eventId} = $1`,
		[eventId],
	);
	const stored = existing[0];
	if (stored !== undefined) {
		const isExactRetry =
			stored.aggregate_type === source.aggregateType &&
			stored.aggregate_id === source.aggregateId &&
			Number(stored.aggregate_version) === position.aggregateVersion &&
			stored.commit_sequence === position.commitSequence &&
			stored.commit_size === position.commitSize;
		if (isExactRetry) return { kind: "retry-of-record" };
		throw rejected(
			"its id already identifies another event, at another source or position",
		);
	}

	// The record of the head commit can be gone after a purge. The head still
	// names its events, so a retry of one stays a retry.
	if (
		position.aggregateVersion === head &&
		headRow?.last_commit_event_ids.includes(eventId)
	) {
		return { kind: "retry-of-deleted-record" };
	}

	if (headRow?.ended === true) {
		throw rejected(
			"the aggregate was removed, so its event source ended. Give a new " +
				"aggregate a new id",
		);
	}
	if (head !== null && position.aggregateVersion < head) {
		throw rejected(
			`its aggregate version ${position.aggregateVersion} is below the head ` +
				`${head} of the event source`,
		);
	}

	let predecessor = head;
	if (position.aggregateVersion === head) {
		const { rows: commit } = await tx.query<{
			readonly event_id: string;
			readonly commit_sequence: number;
			readonly commit_size: number;
			readonly previous: string | null;
		}>(
			`SELECT
				${tables.eventId} AS event_id,
				commit_sequence,
				commit_size,
				previous_eventful_aggregate_version::text AS previous
			FROM ${tables.records}
			WHERE aggregate_type = $1 AND aggregate_id = $2 AND aggregate_version = $3`,
			[source.aggregateType, source.aggregateId, position.aggregateVersion],
		);
		const sibling = commit[0];
		if (sibling !== undefined) {
			if (sibling.commit_size !== position.commitSize) {
				throw rejected(
					`aggregate version ${position.aggregateVersion} has commit size ` +
						`${sibling.commit_size}, not ${position.commitSize}`,
				);
			}
			const owner = commit.find(
				(row) => row.commit_sequence === position.commitSequence,
			);
			if (owner !== undefined) {
				throw rejected(
					`event "${owner.event_id}" already owns its source position`,
				);
			}
			predecessor = sibling.previous === null ? null : Number(sibling.previous);
		} else {
			throw rejected(
				`aggregate version ${position.aggregateVersion} is the head of its ` +
					"event source, and the head names other events",
			);
		}
	}

	await tx.query(
		`UPDATE ${tables.heads}
		SET
			last_commit_event_ids = CASE
				WHEN last_eventful_aggregate_version = $3
					THEN array_append(last_commit_event_ids, $4::text)
				ELSE ARRAY[$4::text]
			END,
			last_eventful_aggregate_version = $3
		WHERE aggregate_type = $1 AND aggregate_id = $2`,
		[
			source.aggregateType,
			source.aggregateId,
			position.aggregateVersion,
			eventId,
		],
	);
	return { kind: "new", previousEventfulAggregateVersion: predecessor };
}
