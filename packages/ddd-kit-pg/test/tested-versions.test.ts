import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { POSTGRES_IMAGE } from "./postgres-image";

async function installedVersion(name: string): Promise<string> {
	const manifest = new URL(
		`../node_modules/${name}/package.json`,
		import.meta.url,
	);
	return JSON.parse(await readFile(manifest, "utf8")).version;
}

describe("the versions under test", () => {
	// A runner can start its workers with Node, also under `bun --bun`. The Bun
	// run would then pass without a single test in Bun.
	it("run in Bun exactly when KIT_TEST_RUNTIME asks for Bun", () => {
		expect("Bun" in globalThis).toBe(process.env.KIT_TEST_RUNTIME === "bun");
	});

	it("use the PostgreSQL that the image names", async () => {
		const pool = new Pool({ connectionString: inject("postgresUri") });
		const { rows } = await pool.query("SHOW server_version");
		await pool.end();
		const server: string = rows[0].server_version;

		const { bun, node } = process.versions;
		console.log(
			[
				bun === undefined ? `Node ${node}` : `Bun ${bun}`,
				`PostgreSQL ${server}`,
				`pg ${await installedVersion("pg")}`,
				`pg-boss ${await installedVersion("pg-boss")}`,
			].join(", "),
		);

		expect(server.split(".")[0]).toBe(/:(\d+)/.exec(POSTGRES_IMAGE)?.[1]);
	});
});
