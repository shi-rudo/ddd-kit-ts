import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { WorkerReport, WorkerTask } from "./worker-protocol";

const pathOf = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/** Bun runs TypeScript itself, and it has no `registerHooks`. */
const TYPESCRIPT_LOADER =
	"Bun" in globalThis ? [] : ["--import", pathOf("load-typescript.mjs")];

/** A worker in an operating system process of its own. */
export class WorkerProcess {
	readonly reports: WorkerReport[] = [];
	private readonly child: ChildProcess;
	private readonly exited: Promise<void>;
	/** Comes after the exit, when the whole error output arrived. */
	private readonly closed: Promise<void>;
	private errorOutput = "";

	constructor(task: WorkerTask) {
		this.child = fork(pathOf("worker.ts"), [JSON.stringify(task)], {
			execArgv: TYPESCRIPT_LOADER,
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		this.child.on("message", (report) =>
			this.reports.push(report as WorkerReport),
		);
		this.child.stderr?.on("data", (chunk) => {
			this.errorOutput += String(chunk);
		});
		this.exited = new Promise((resolve) =>
			this.child.once("exit", () => resolve()),
		);
		this.closed = new Promise((resolve) =>
			this.child.once("close", () => resolve()),
		);
	}

	/** Tells if the worker sent the report. Throws if the worker crashed. */
	hasReported(expected: Partial<WorkerReport>): boolean {
		if (this.child.exitCode !== null && this.child.exitCode !== 0) {
			throw new Error(`The worker process crashed: ${this.errorOutput}`);
		}
		return this.reports.some((report) =>
			Object.entries(expected).every(
				([field, value]) => report[field as keyof WorkerReport] === value,
			),
		);
	}

	/** Waits for the end of the process, and returns what it wrote as errors. */
	async untilExit(): Promise<string> {
		await this.closed;
		return this.errorOutput;
	}

	/** Lets the held delivery continue. */
	release(): void {
		this.child.send("release");
	}

	/** Stops the process without its knowledge, as a paused host does. */
	suspend(): void {
		this.child.kill("SIGSTOP");
	}

	resume(): void {
		this.child.kill("SIGCONT");
	}

	/** Ends the process at once. It runs no cleanup. */
	async kill(): Promise<void> {
		this.child.kill("SIGKILL");
		await this.exited;
	}
}
