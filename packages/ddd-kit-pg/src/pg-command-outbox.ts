import {
	type AggregateIdentity,
	assertJsonSafe,
	type CommandCommitOriginCandidate,
	type CommandOutboxCommitCandidate,
	type CommandOutboxWriter,
	type DurableCommandMessage,
	KitWiringError,
	type PublishedCommand,
} from "@shirudo/ddd-kit";
import {
	admitToEventSource,
	type EventSourceTables,
} from "./event-source-head";
import type { PgQueryExecutor } from "./pg-query-executor";

/** Gives the commands of a commit to the system that delivers them. */
export interface PgCommandTransport<C extends PublishedCommand> {
	/**
	 * Stores the commands of `commits` for their delivery. Write on `tx`, so
	 * that the commands commit or roll back with their receipts. An error rolls
	 * the commit back.
	 *
	 * The outbox calls it one time for each `add` that holds a new commit. It
	 * gives the new commits in input order, and never a commit that it holds.
	 */
	send(
		commits: ReadonlyArray<CommandOutboxCommitCandidate<C>>,
		tx: PgQueryExecutor,
	): Promise<void>;
}

export interface PgCommandOutboxOptions<C extends PublishedCommand> {
	readonly transport: PgCommandTransport<C>;
}

const COMMAND_OUTBOX_TABLES: EventSourceTables = {
	heads: "ddd_kit_command_outbox_source_head",
	records: "ddd_kit_command_outbox_receipt",
	eventId: "origin_event_id",
};

/**
 * The fingerprint of the JSON text in a statement parameter. PostgreSQL
 * writes `jsonb` with sorted keys, so the key order of a command does not
 * change its fingerprint.
 */
const fingerprintOf = (parameter: string): string =>
	`encode(sha256(convert_to((${parameter}::jsonb)::text, 'UTF8')), 'hex')`;

/**
 * A command outbox that keeps a receipt for each commit and gives the commands
 * to a {@link PgCommandTransport}. `add` and `endEventSources` write on the
 * transaction that they receive, so the receipts commit or roll back with the
 * aggregate. One instance can serve every request. Run `sql/command-outbox.sql`
 * to create the tables.
 *
 * A receipt holds the origin of a commit and a fingerprint of its command
 * messages. It holds no command. `add` sends nothing for a commit whose
 * receipt it holds. It rejects a stored origin that comes with other command
 * messages, another source, or another position.
 *
 * The table keeps each receipt, so that a retry of its commit stays a retry.
 * `endEventSources` deletes no receipt. Delete old receipts with your own job:
 * `add` then rejects a late retry of such a commit, unless the commit is the
 * head of its source. Never delete a row of
 * `ddd_kit_command_outbox_source_head` whose `ended` is true.
 */
export class PgCommandOutbox<C extends PublishedCommand>
	implements CommandOutboxWriter<C, PgQueryExecutor>
{
	private readonly transport: PgCommandTransport<C>;

	constructor(options: PgCommandOutboxOptions<C>) {
		this.transport = options.transport;
	}

	async add(
		commits: ReadonlyArray<CommandOutboxCommitCandidate<C>>,
		tx: PgQueryExecutor,
	): Promise<void> {
		// Every commit is encoded before the first write.
		const encoded = commits.map((commit, index) => ({
			commit,
			messages: encodeMessages(
				commit.messages,
				`PgCommandOutbox.add commits[${index}]`,
			),
		}));
		const newCommits: CommandOutboxCommitCandidate<C>[] = [];
		for (const { commit, messages } of encoded) {
			if (await addReceipt(commit.origin, messages, tx)) {
				newCommits.push(commit);
			}
		}
		if (newCommits.length > 0) await this.transport.send(newCommits, tx);
	}

	async endEventSources(
		sources: ReadonlyArray<AggregateIdentity>,
		tx: PgQueryExecutor,
	): Promise<void> {
		for (const source of sources) {
			// A source without a head has no commit, so it stays open.
			await tx.query(
				`UPDATE ddd_kit_command_outbox_source_head
				SET ended = true
				WHERE aggregate_type = $1
					AND aggregate_id = $2
					AND last_eventful_aggregate_version IS NOT NULL`,
				[source.aggregateType, source.aggregateId],
			);
		}
	}
}

/**
 * Writes the command messages of a commit as JSON text, and rejects a command
 * that JSON does not keep exactly. The transport stores JSON, so it would
 * otherwise change the command without an error.
 */
function encodeMessages<C extends PublishedCommand>(
	messages: ReadonlyArray<DurableCommandMessage<C>>,
	subject: string,
): string {
	messages.forEach((message, index) => {
		assertJsonSafe(message.command, `${subject} messages[${index}] command`);
	});
	return JSON.stringify(messages);
}

/** Stores the receipt of a new commit. Returns `false` for a commit that the outbox holds. */
async function addReceipt(
	origin: CommandCommitOriginCandidate,
	messages: string,
	tx: PgQueryExecutor,
): Promise<boolean> {
	const { eventId, source, position } = origin;
	const admission = await admitToEventSource(
		COMMAND_OUTBOX_TABLES,
		origin,
		tx,
		(reason) => rejected(eventId, reason),
	);
	// The receipt is gone, so no fingerprint is left to compare.
	if (admission.kind === "retry-of-deleted-record") return false;
	if (admission.kind === "retry-of-record") {
		const { rows } = await tx.query<{
			readonly stored: string;
			readonly received: string;
		}>(
			`SELECT messages_fingerprint AS stored, ${fingerprintOf("$2")} AS received
			FROM ddd_kit_command_outbox_receipt
			WHERE origin_event_id = $1`,
			[eventId, messages],
		);
		const fingerprints = rows[0];
		if (
			fingerprints !== undefined &&
			fingerprints.stored !== fingerprints.received
		) {
			throw rejected(
				eventId,
				"its receipt names other command messages. One event gives the " +
					"same commands on every attempt",
				{
					storedFingerprint: fingerprints.stored,
					receivedFingerprint: fingerprints.received,
				},
			);
		}
		return false;
	}
	await tx.query(
		`INSERT INTO ddd_kit_command_outbox_receipt (
			origin_event_id,
			aggregate_type,
			aggregate_id,
			aggregate_version,
			commit_sequence,
			commit_size,
			previous_eventful_aggregate_version,
			messages_fingerprint
		) VALUES ($1, $2, $3, $4, $5, $6, $7, ${fingerprintOf("$8")})`,
		[
			eventId,
			source.aggregateType,
			source.aggregateId,
			position.aggregateVersion,
			position.commitSequence,
			position.commitSize,
			admission.previousEventfulAggregateVersion,
			messages,
		],
	);
	return true;
}

function rejected(
	eventId: string,
	reason: string,
	fingerprints?: {
		readonly storedFingerprint: string;
		readonly receivedFingerprint: string;
	},
): KitWiringError<"EVENT_COLLECTION_FAILED"> {
	return new KitWiringError({
		code: "EVENT_COLLECTION_FAILED",
		message: `PgCommandOutbox rejected origin event "${eventId}": ${reason}.`,
		details: { eventId, ...fingerprints },
	});
}
