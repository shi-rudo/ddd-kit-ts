import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import type { PoolConfig } from "pg";

/** `closed` gives the driver no code. `reset` gives it `ECONNRESET`. */
export type SocketLoss = "closed" | "reset";

type Command = "BEGIN" | "UPDATE" | "COMMIT" | "ROLLBACK";

/**
 * A TCP proxy in front of PostgreSQL that cuts a connection at a chosen point
 * of the protocol. Each promise resolves when the cut occurs.
 */
export interface PostgresFaultProxy {
	/**
	 * Connects a pool to the database behind the proxy. TCP sends a reset one
	 * time. If a busy computer loses it, the client waits on a connection without
	 * a peer. The keepalive probe gets a new reset after one second.
	 */
	readonly poolConfig: Pick<
		PoolConfig,
		"connectionString" | "keepAlive" | "keepAliveInitialDelayMillis"
	>;
	/** Cuts the connection in place of the next `command`: PostgreSQL never gets it. */
	loseNextRequest(command: Command, loss: SocketLoss): Promise<void>;
	/** Cuts the connection after PostgreSQL ran the next `command`: the client never gets the answer. */
	loseNextReply(command: Command, loss: SocketLoss): Promise<void>;
	/** Discards the next `command` and keeps the connection open: PostgreSQL never gets it. */
	discardNextRequest(command: Command): Promise<void>;
	cutOpenConnections(loss: SocketLoss): void;
	close(): Promise<void>;
}

interface Fault {
	readonly side: "request" | "reply";
	readonly command: Command;
	/** Without a loss, the connection stays open. */
	readonly loss: SocketLoss | undefined;
	readonly occurred: () => void;
}

const TYPE_LENGTH = 1;

/**
 * Splits a stream into the messages of the PostgreSQL protocol. A message is a
 * type byte, a length that includes itself, and a body. The first message of a
 * client has no type byte.
 */
function messageReader(firstMessage: "with type" | "without type") {
	let pending = Buffer.alloc(0);
	let typeLength = firstMessage === "with type" ? TYPE_LENGTH : 0;
	return (chunk: Buffer): Buffer[] => {
		pending = Buffer.concat([pending, chunk]);
		const messages: Buffer[] = [];
		while (pending.length >= typeLength + 4) {
			const end = typeLength + pending.readInt32BE(typeLength);
			if (pending.length < end) break;
			messages.push(pending.subarray(0, end));
			pending = pending.subarray(end);
			typeLength = TYPE_LENGTH;
		}
		return messages;
	};
}

/** The text of a `Query` or a `Parse` message, which start a statement. */
function statementOf(request: Buffer): string | undefined {
	const type = String.fromCharCode(request[0] ?? 0);
	const body = request.subarray(TYPE_LENGTH + 4).toString("utf8");
	if (type === "Q") return body.split("\0")[0];
	if (type === "P") return body.split("\0")[1];
	return undefined;
}

/** The tag of a `CommandComplete` message, for example `UPDATE 1`. */
function completedCommandOf(reply: Buffer): string | undefined {
	return String.fromCharCode(reply[0] ?? 0) === "C"
		? reply.subarray(TYPE_LENGTH + 4, -1).toString("utf8")
		: undefined;
}

export async function openPostgresFaultProxy(
	postgresUri: string,
): Promise<PostgresFaultProxy> {
	const target = new URL(postgresUri);
	const connections = new Set<(loss: SocketLoss) => void>();
	let armed: Fault | undefined;

	const server = createServer((client) => {
		const postgres = connect(Number(target.port), target.hostname);
		const cut = (loss: SocketLoss) => {
			connections.delete(cut);
			if (loss === "reset") client.resetAndDestroy();
			else client.destroy();
			postgres.destroy();
		};
		connections.add(cut);
		client.on("error", () => cut("closed"));
		client.on("close", () => cut("closed"));
		postgres.on("error", () => cut("closed"));
		postgres.on("close", () => cut("closed"));

		const relay = (
			from: Socket,
			to: Socket,
			side: Fault["side"],
			read: (chunk: Buffer) => Buffer[],
			commandOf: (message: Buffer) => string | undefined,
		) =>
			from.on("data", (chunk: Buffer) => {
				for (const message of read(chunk)) {
					const fault = armed;
					if (
						fault?.side === side &&
						commandOf(message)?.startsWith(fault.command)
					) {
						armed = undefined;
						if (fault.loss !== undefined) cut(fault.loss);
						fault.occurred();
						return;
					}
					to.write(message);
				}
			});
		relay(
			client,
			postgres,
			"request",
			messageReader("without type"),
			statementOf,
		);
		relay(
			postgres,
			client,
			"reply",
			messageReader("with type"),
			completedCommandOf,
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const uri = new URL(postgresUri);
	uri.hostname = "127.0.0.1";
	uri.port = String((server.address() as AddressInfo).port);

	const arm = (side: Fault["side"], command: Command, loss?: SocketLoss) =>
		new Promise<void>((occurred) => {
			armed = { side, command, loss, occurred };
		});
	const cutOpenConnections = (loss: SocketLoss) => {
		for (const cut of [...connections]) cut(loss);
	};
	return {
		poolConfig: {
			connectionString: uri.href,
			keepAlive: true,
			keepAliveInitialDelayMillis: 1_000,
		},
		loseNextRequest: (command, loss) => arm("request", command, loss),
		loseNextReply: (command, loss) => arm("reply", command, loss),
		discardNextRequest: (command) => arm("request", command),
		cutOpenConnections,
		close: async () => {
			cutOpenConnections("closed");
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
