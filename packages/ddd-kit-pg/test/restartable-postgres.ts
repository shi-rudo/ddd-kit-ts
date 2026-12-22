import { createServer } from "node:net";
import {
	PostgreSqlContainer,
	type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { getContainerRuntimeClient } from "testcontainers";

export interface RestartablePostgres {
	readonly uri: string;
	/** Kills PostgreSQL. No client gets an orderly end of its session. */
	kill(): Promise<void>;
	/** Starts PostgreSQL on the same port, with the data of the killed one. */
	start(): Promise<void>;
	/** The last lines that PostgreSQL wrote. */
	logTail(): Promise<string[]>;
	stop(): Promise<void>;
}

/** The container failed, so the test says nothing about recovery. */
export class PostgresContainerError extends Error {
	constructor(step: string, cause: unknown) {
		super(`Test infrastructure: the PostgreSQL container did not ${step}`, {
			cause,
		});
		this.name = "PostgresContainerError";
	}
}

/**
 * Starts a PostgreSQL of its own for a test that kills it. The other test files
 * keep the shared container.
 */
export async function startRestartablePostgres(): Promise<RestartablePostgres> {
	const container = await inContainer("start", startOnFixedPort);
	const { container: runtime } = await getContainerRuntimeClient();
	const handle = runtime.getById(container.getId());
	return {
		uri: container.getConnectionUri(),
		kill: () =>
			inContainer("end", async () => {
				await handle.kill({ signal: "SIGKILL" });
				await handle.wait();
			}),
		start: () =>
			inContainer("start again", async () => {
				await handle.start();
			}),
		logTail: async () => {
			const lines: Buffer = await handle.logs({
				stdout: true,
				stderr: true,
				tail: 40,
			});
			return textOfLogFrames(lines);
		},
		stop: async () => {
			await container.stop();
		},
	};
}

/** Docker gives a started container a new random port, so this one is fixed. */
async function startOnFixedPort(): Promise<StartedPostgreSqlContainer> {
	return new PostgreSqlContainer("postgres:18-alpine")
		.withExposedPorts({ container: 5432, host: await freePort() })
		.start();
}

/** Docker puts a header of 8 bytes, with the length, before each log frame. */
function textOfLogFrames(frames: Buffer): string[] {
	const texts: string[] = [];
	for (let start = 0; start + 8 <= frames.length; ) {
		const end = start + 8 + frames.readUInt32BE(start + 4);
		texts.push(frames.toString("utf8", start + 8, end).trimEnd());
		start = end;
	}
	return texts;
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, () => {
			const address = server.address();
			const port = typeof address === "object" ? address?.port : undefined;
			server.close(() =>
				port === undefined
					? reject(new Error("the server has no port"))
					: resolve(port),
			);
		});
	});
}

async function inContainer<T>(
	step: string,
	action: () => Promise<T>,
): Promise<T> {
	try {
		return await action();
	} catch (error) {
		throw new PostgresContainerError(step, error);
	}
}
