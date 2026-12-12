// @ts-expect-error Node's fs module exists in the test runtime; the package stays Node-type-free.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const guideDirectory = new URL("../../docs/guide/", import.meta.url);

/** `<<< path` or `<<< path#region`, each with an optional `{language}`. */
const SNIPPET_INCLUDE = /^<<< ([^#{\s]+)(?:#([\w-]+))?(?:\{[^}]*\})?$/gm;

const hasRegion = (source: string, region: string): boolean =>
	new RegExp(`#region ${region}\\s*$`, "m").test(source) &&
	new RegExp(`#endregion ${region}\\s*$`, "m").test(source);

/** The snippet includes of each guide that name no file or no region. */
function brokenSnippetIncludes(): string[] {
	return readdirSync(guideDirectory)
		.filter((name: string) => name.endsWith(".md"))
		.flatMap((name: string) => {
			const guide: string = readFileSync(new URL(name, guideDirectory), "utf8");
			return [...guide.matchAll(SNIPPET_INCLUDE)].flatMap(
				([include, path = "", region]) => {
					const file = new URL(path, guideDirectory);
					if (!existsSync(file)) return [`${name}: ${include} (no file)`];
					if (region === undefined) return [];
					return hasRegion(readFileSync(file, "utf8"), region)
						? []
						: [`${name}: ${include} (no region)`];
				},
			);
		});
}

describe("the snippet includes of the guides", () => {
	// The docs build passes when an include names a region that the file does
	// not have. This test is the check that fails.
	it("name a file and a region that exist", () => {
		expect(brokenSnippetIncludes()).toEqual([]);
	});

	it("render the change set types of relationalPersistence from the source", () => {
		const repositoryGuide: string = readFileSync(
			new URL("repository.md", guideDirectory),
			"utf8",
		);

		expect(repositoryGuide).toContain(
			"<<< ../../src/application/unit-of-work/relational-persistence.ts#relational-change-set{ts}",
		);
		expect(repositoryGuide).toContain(
			"<<< ../../src/persistence/repository/child-row-changes.ts#child-row-changes{ts}",
		);
		expect(repositoryGuide).not.toContain("interface RelationalChangeSet");
	});
});
