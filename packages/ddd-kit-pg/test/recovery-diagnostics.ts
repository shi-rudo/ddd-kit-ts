import { mkdir, writeFile } from "node:fs/promises";

/** The application did not reach a state in time. The container did not fail. */
export class StepTimeoutError extends Error {
	constructor(step: string, limitMs: number, lastObservation: unknown) {
		super(
			`"${step}" did not happen within ${limitMs} ms. Last observation: ${describe(lastObservation)}`,
		);
		this.name = "StepTimeoutError";
	}
}

/**
 * The timeline of one recovery test. It goes to a file, so a failed run in CI
 * shows which step was slow and which errors the application saw.
 */
export class RecoveryDiagnostics {
	private readonly startedAt = Date.now();
	private readonly timeline: { atMs: number; step: string }[] = [];
	private readonly errors = new Map<string, number>();
	private readonly measurements: Record<string, unknown> = {};

	mark(step: string): void {
		this.timeline.push({ atMs: Date.now() - this.startedAt, step });
	}

	/** Counts an error that the application saw, by its source and its codes. */
	sawError(source: string, error: unknown): void {
		const key = `${source}: ${describe(error)}`;
		this.errors.set(key, (this.errors.get(key) ?? 0) + 1);
	}

	measured(name: string, value: unknown): void {
		this.measurements[name] = value;
	}

	/**
	 * Polls until `observe` gives a value that `isReached` accepts, and
	 * records the time. An error of `observe` counts as an observation.
	 */
	async waitFor<T>(
		step: string,
		observe: () => Promise<T>,
		isReached: (value: T) => boolean = () => true,
		limitMs = 20_000,
	): Promise<T> {
		const from = Date.now();
		let last: unknown;
		while (Date.now() - from < limitMs) {
			try {
				const value = await observe();
				last = value;
				if (isReached(value)) {
					this.mark(step);
					this.measured(`${step} (ms)`, Date.now() - from);
					return value;
				}
			} catch (error) {
				last = error;
				this.sawError(step, error);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new StepTimeoutError(step, limitMs, last);
	}

	async writeTo(fileName: string, outcome: unknown): Promise<void> {
		const directory = new URL("../test-diagnostics/", import.meta.url);
		await mkdir(directory, { recursive: true });
		const report = {
			outcome,
			measurements: this.measurements,
			errors: Object.fromEntries(this.errors),
			timeline: this.timeline,
		};
		await writeFile(
			new URL(fileName, directory),
			JSON.stringify(report, null, "\t"),
		);
	}
}

function describe(value: unknown): string {
	if (!(value instanceof Error)) return JSON.stringify(value) ?? "undefined";
	const chain: string[] = [];
	for (let node: unknown = value; node instanceof Error; node = node.cause) {
		const { code } = node as { code?: unknown };
		chain.push(typeof code === "string" ? code : node.message);
	}
	return chain.join(" <- ");
}
