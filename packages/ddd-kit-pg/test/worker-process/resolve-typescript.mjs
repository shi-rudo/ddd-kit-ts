import { registerHooks } from "node:module";

/** The sources import each other without an extension, and Node needs one. */
registerHooks({
	resolve(specifier, context, nextResolve) {
		const isSourceImport =
			context.parentURL?.endsWith(".ts") && /^\.{1,2}\//.test(specifier);
		return nextResolve(isSourceImport ? `${specifier}.ts` : specifier, context);
	},
});
