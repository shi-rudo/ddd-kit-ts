// @ts-expect-error Node's fs module exists in the test runtime; the package stays Node-type-free.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const guideUrl = new URL("../../docs/guide/job-queues.md", import.meta.url);
const repositoryRoot = new URL("../../", import.meta.url);
const guide: string = readFileSync(guideUrl, "utf8");

describe("the job queue guide", () => {
	it("renders the wirings from the files that the tests of the Postgres package import", () => {
		const renderedRegions = [
			...guide.matchAll(/^<<< (\S+)#([\w-]+)\{ts\}$/gm),
		].map(([, path = "", region = ""]) => ({ path, region }));

		expect(renderedRegions.map(({ region }) => region)).toEqual([
			"on-executor",
			"job-refused-error",
			"drain-on-job",
			"pg-boss-sink",
			"drain-job-on-commit",
			"integration-message-job-handler",
			"idempotent-use-case",
			"pg-boss-command-transport",
		]);
		for (const { path, region } of renderedRegions) {
			const source: string = readFileSync(new URL(path, guideUrl), "utf8");
			expect(source, `${path}#${region}`).toContain(`// #region ${region}\n`);
			expect(source, `${path}#${region}`).toContain(
				`// #endregion ${region}\n`,
			);
		}
	});

	it("names only test files that exist", () => {
		const namedTestFiles = [
			...guide.matchAll(/`(packages\/ddd-kit-pg\/test\/[\w/.-]+\.test\.ts)`/g),
		].map(([, path = ""]) => path);

		expect(namedTestFiles.length).toBeGreaterThanOrEqual(5);
		for (const path of namedTestFiles) {
			expect(existsSync(new URL(path, repositoryRoot)), path).toBe(true);
		}
	});
});
