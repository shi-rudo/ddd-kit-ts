import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { inject } from "vite-plus/test";

export interface RestorableDatabase {
	/** Connects as the role of the application. */
	readonly applicationUri: string;
	/** Connects as a superuser, also while the database refuses the application. */
	readonly operatorUri: string;
	/** Copies the database, and returns the time of the copy. Needs no open session. */
	backUp(): Promise<number>;
	/** Replaces the database with the copy. It refuses the application. */
	restore(): Promise<void>;
	allowApplication(): Promise<void>;
	teardown(): Promise<void>;
}

/** Creates a database and a role of its own for a test that goes back in time. */
export async function openRestorableDatabase(): Promise<RestorableDatabase> {
	const serverUri = inject("postgresUri");
	const name = `restorable_${randomUUID().replaceAll("-", "")}`;
	const copy = `${name}_copy`;
	const admin = new Pool({ connectionString: serverUri, max: 1 });
	const uriOf = (user?: string) => {
		const uri = new URL(serverUri);
		uri.pathname = `/${name}`;
		if (user !== undefined) {
			uri.username = user;
			uri.password = user;
		}
		return uri.href;
	};
	await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${name}'`);
	await admin.query(`CREATE DATABASE ${name} OWNER ${name}`);
	return {
		applicationUri: uriOf(name),
		operatorUri: uriOf(),
		backUp: async () => {
			const takenAt = Date.now();
			await admin.query(`CREATE DATABASE ${copy} TEMPLATE ${name}`);
			return takenAt;
		},
		restore: async () => {
			await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
			// PostgreSQL does not apply the limit to a superuser.
			await admin.query(
				`CREATE DATABASE ${name} OWNER ${name} TEMPLATE ${copy} CONNECTION LIMIT 0`,
			);
		},
		allowApplication: async () => {
			await admin.query(`ALTER DATABASE ${name} CONNECTION LIMIT -1`);
		},
		teardown: async () => {
			await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			await admin.query(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`);
			await admin.query(`DROP ROLE ${name}`);
			await admin.end();
		},
	};
}
