import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Runs the TypeScript sources in Node. Node alone removes types, but it does not
 * transform a parameter property, and it needs the extension of an import.
 */
registerHooks({
	resolve(specifier, context, nextResolve) {
		const isSourceImport =
			context.parentURL?.endsWith(".ts") && /^\.{1,2}\//.test(specifier);
		return nextResolve(isSourceImport ? `${specifier}.ts` : specifier, context);
	},
	load(url, context, nextLoad) {
		if (!url.endsWith(".ts")) return nextLoad(url, context);
		const { outputText } = ts.transpileModule(
			readFileSync(fileURLToPath(url), "utf8"),
			{
				compilerOptions: {
					module: ts.ModuleKind.ESNext,
					target: ts.ScriptTarget.ES2022,
				},
			},
		);
		return { format: "module", source: outputText, shortCircuit: true };
	},
});
