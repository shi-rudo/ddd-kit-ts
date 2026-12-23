import { readdir, readFile } from "node:fs/promises";

export interface UpgradeFile {
	/** The table file and the number, for example `outbox/0002-claim-count.sql`. */
	readonly name: string;
	readonly sql: string;
}

/** The files of `<directory>/<table file>/<number>-<change>.sql`, in run order. */
export async function readUpgradeFiles(directory: URL): Promise<UpgradeFile[]> {
	const names = (await readdir(directory, { recursive: true }))
		.filter((name) => name.endsWith(".sql"))
		.sort();
	return Promise.all(
		names.map(async (name) => ({
			name,
			sql: await readFile(new URL(name, directory), "utf8"),
		})),
	);
}
