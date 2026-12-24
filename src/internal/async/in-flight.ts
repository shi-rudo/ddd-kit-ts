/**
 * The answer of a `drainOnce` call. `"drained"`: the backlog has no more
 * deliverable work. `"stopped"`: a failure or an abort ended the pass.
 * `"paused"`: no pass started, because the worker pauses.
 */
export type DrainOutcome = "drained" | "stopped" | "paused";

/**
 * Awaits a shared pass on behalf of a joining caller without
 * letting a signal-less pass hold the joiner hostage: on the joiner's
 * abort this resolves `"stopped"` and leaves the pass running for its
 * owner. The pass promise must never reject (the pollers' documented
 * contract), so a plain `then` suffices; the abort listener is removed
 * once the pass settles.
 */
export function joinWithoutBlockingOnAbort(
	pass: Promise<DrainOutcome>,
	signal: AbortSignal | undefined,
): Promise<DrainOutcome> {
	if (signal === undefined) return pass;
	if (signal.aborted) return Promise.resolve("stopped");
	return new Promise((resolve) => {
		const onAbort = (): void => resolve("stopped");
		signal.addEventListener("abort", onAbort, { once: true });
		void pass.then((outcome) => {
			signal.removeEventListener("abort", onAbort);
			resolve(outcome);
		});
	});
}
