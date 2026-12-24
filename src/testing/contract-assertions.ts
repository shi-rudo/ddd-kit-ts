/**
 * Assertion, error-matching, and suite-runner helpers shared by the
 * repository contract suites (state-stored and event-sourced). Internal
 * to the testing entry: not re-exported from `@shirudo/ddd-kit/testing`.
 */

import {
	filterCauseChain,
	findInCauseChain,
	someCauseChain,
} from "@shirudo/base-error";
import type { AggregateWriteIntent } from "../application/unit-of-work/persistence-contract";
import { isStampedDomainEvent } from "../domain/event/domain-event";
import { nearestRetryableMarker } from "../errors/retryable-marker";
import { runBoundedExecution } from "../internal/async/execution";
import { deepEqual } from "../internal/structural/deep-equal";

/**
 * One entry of a contract test suite. Every suite (repository,
 * event-sourced repository, outbox, idempotency store) returns a list
 * of these; bind them with
 * `(test.skipped ? it.skip : it)(test.name, test.run)`.
 */
export interface ContractTest {
	name: string;
	run: () => Promise<void>;
	/**
	 * Present when the test applies to the adapter, but the harness or the
	 * adapter does not prove its rule. A test of an operation that the adapter
	 * does not have is not in the suite at all.
	 */
	skipped?: { capability: string };
}

/**
 * Runs one contract-test body against a fresh environment and tears it
 * down in a finally-like discipline with one subtle, load-bearing rule:
 * a teardown failure (dropping a schema on an aborted pool) must never
 * REPLACE the contract-violation diagnostic that is the suite's entire
 * value. It only surfaces when the body itself succeeded.
 */
export async function runInContractEnvironment<
	Env extends { teardown?(): Promise<void> },
>(
	createEnvironment: () => Promise<Env>,
	body: (env: Env) => Promise<void>,
): Promise<void> {
	const env = await createEnvironment();
	let bodyFailed = false;
	let bodyError: unknown;
	try {
		await body(env);
	} catch (error) {
		bodyFailed = true;
		bodyError = error;
	}
	try {
		await env.teardown?.();
	} catch (teardownError) {
		if (!bodyFailed) {
			throw teardownError;
		}
	}
	if (bodyFailed) {
		throw bodyError;
	}
}

/**
 * Binds a harness's environment factory into the per-test wrapper the
 * suites build their entries from: `inEnv(body)` yields a test `run`
 * that creates a fresh environment, runs the body, and tears down via
 * {@link runInContractEnvironment}.
 */
export function bindContractEnvironment<
	Env extends { teardown?(): Promise<void> },
>(
	createEnvironment: () => Promise<Env>,
): (body: (env: Env) => Promise<void>) => () => Promise<void> {
	return (body) => () => runInContractEnvironment(createEnvironment, body);
}

/** Resolves to the rejection reason, or `undefined` when the promise resolved. */
export function captureRejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

/**
 * Plain values that the kit allows and that `JSON.stringify` changes without an
 * error, each in plain data of its own. A suite writes each value alone, so that
 * the rejection of one value cannot hide the change of another. There is no
 * `bigint`, because `JSON.stringify` throws for one, and a raw JSON adapter
 * would then count as an adapter that rejects.
 */
export function plainValuesThatJsonDoesNotKeep(): ReadonlyArray<{
	readonly name: string;
	readonly data: unknown;
}> {
	return [
		{ name: "a Date", data: { at: new Date("2026-01-05T10:20:30.456Z") } },
		{ name: "a Set", data: { tags: new Set(["a"]) } },
		{ name: "a Map", data: { counts: new Map([["a", 1]]) } },
		{ name: "an undefined property", data: { nested: { absent: undefined } } },
	];
}

/**
 * The fidelity rule of a durable port: an adapter keeps a value exactly or
 * rejects it, and it never changes a value without an error.
 */
export async function assertKeptOrRejected(fidelity: {
	readonly subject: string;
	readonly valueName: string;
	readonly write: () => Promise<unknown>;
	readonly read: () => Promise<unknown>;
	readonly expected: unknown;
}): Promise<void> {
	const rejection = await captureRejection(fidelity.write());
	if (rejection instanceof ContractViolation) throw rejection;
	if (rejection !== undefined) return;
	assert(
		deepEqual(await fidelity.read(), fidelity.expected),
		`${fidelity.subject} changed ${fidelity.valueName} without an error. ` +
			"Keep the value exactly, or reject the write. An adapter that stores " +
			"JSON can call assertJsonSafe before it writes.",
	);
}

class OrderReference {
	constructor(readonly orderId: string) {}

	label(): string {
		return `Order ${this.orderId}`;
	}
}

/**
 * Data outside the plain-data rule: a class instance. `JSON.stringify` and
 * `structuredClone` keep its fields and drop its methods without an error.
 */
export function dataWithClassInstance(): { readonly order: object } {
	return { order: new OrderReference("order-1") };
}

/**
 * Requires that a durable port rejects data with a class instance. A replay or
 * a load would otherwise return a value without the methods of the original.
 */
export async function assertClassInstanceRejected(
	subject: string,
	write: () => Promise<unknown>,
): Promise<void> {
	const rejection = await captureRejection(write());
	if (rejection instanceof ContractViolation) throw rejection;
	assert(
		rejection !== undefined,
		`${subject} accepted a class instance. Reject a value that is not plain ` +
			"data. An adapter that stores JSON can call assertJsonSafe before it " +
			"writes, and another adapter can call copyPlainData.",
	);
}

/** A failed delivery, and the last error that a dead letter keeps for it. */
export function namedDeliveryError(): {
	readonly error: Error;
	readonly lastError: string;
} {
	const error = new Error("the broker is down");
	error.name = "BROKER_UNAVAILABLE";
	return { error, lastError: "BROKER_UNAVAILABLE: the broker is down" };
}

/** A thrown value for which `String(value)` throws. */
export function errorWithoutText(): object {
	return Object.create(null);
}

/**
 * Default bound for the overlapping `run` calls of the contract suites, in
 * milliseconds. On an environment that gives each `run` call its own
 * connection, the second call completes in milliseconds. The failure path
 * takes up to twice the bound: the bound itself, then the wait for the
 * released calls to settle. Twice the bound plus environment creation and
 * teardown stays below the default test timeout of common runners
 * (5000 ms). So the named failure reaches the report before the runner's
 * own timeout replaces it.
 */
export const OVERLAPPING_CALLS_BOUND_MS = 1_000;

const overlappingCallsViolation = (boundMs: number): string =>
	`run must permit overlapping calls: a second run call did not complete within ${boundMs} ms while the first call stayed open. ` +
	"Either run serializes its calls, the first call holds a lock that blocks the second one, or the second call needs more time than the bound. " +
	"Give each call its own transaction and connection, load without row locks, or raise overlappingCallsBoundMs on the harness";

function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
	return promise.then(
		(value) => ({ status: "fulfilled", value }),
		(reason: unknown) => ({ status: "rejected", reason }),
	);
}

/** Outcomes of every promise, or `undefined` when one is still open after `boundMs`. */
function settledWithin(
	promises: ReadonlyArray<Promise<unknown>>,
	boundMs: number,
): Promise<PromiseSettledResult<unknown>[] | undefined> {
	return runBoundedExecution(
		"release of the overlapping calls",
		{ timeoutMs: boundMs },
		() => Promise.allSettled(promises),
	).catch(() => undefined);
}

/** A `run` call that stays open until the proof releases it. */
export interface ParkedRunCall<T> {
	readonly call: Promise<T>;
	readonly release: () => void;
}

/**
 * Starts a `run` call and holds it open. `start` receives `hold`. The work
 * of the call awaits `hold()` at the point where it must stay open, for
 * example after its load. The result resolves once the work holds and the
 * call is still open. A call that rejects before that propagates its
 * rejection. A call that resolves while its work holds fails: `run` did not
 * await its work.
 */
export async function parkRunCall<T>(
	start: (hold: () => Promise<void>) => Promise<T>,
): Promise<ParkedRunCall<T>> {
	let release!: () => void;
	const mayContinue = new Promise<void>((resolve) => {
		release = resolve;
	});
	let markHolding!: () => void;
	const holding = new Promise<"holding">((resolve) => {
		markHolding = () => resolve("holding");
	});
	const call = start(() => {
		markHolding();
		return mayContinue;
	});
	const settled = settle(call).then((outcome) => outcome.status);

	let state = await Promise.race([holding, settled]);
	if (state === "holding") {
		state = await Promise.race([settled, Promise.resolve("holding" as const)]);
	}
	if (state === "rejected") await call;
	assert(
		state === "holding",
		"run must await its work: the call resolved while its work still holds",
	);
	return { call, release };
}

/**
 * Starts a `run` call through `startCall` and awaits it. The call must
 * complete while `parked` stays open. On an environment that serializes
 * `run`, it never completes. So this bounds the wait. After `boundMs` it
 * releases the parked call and waits up to `boundMs` for both calls to
 * settle. Then it fails with the requirement. A rejection of the call, or a
 * synchronous throw of `startCall`, releases the parked call the same way
 * and then propagates. On success the parked call stays parked; the proof
 * releases it when it is ready.
 */
export async function awaitOverlappingCall<T>(
	startCall: () => Promise<T>,
	parked: ParkedRunCall<unknown>,
	boundMs: number,
): Promise<T> {
	let call: Promise<T>;
	try {
		call = startCall();
	} catch (error) {
		parked.release();
		await settledWithin([parked.call], boundMs);
		throw error;
	}
	const outcome = await runBoundedExecution(
		"overlapping run call",
		{ timeoutMs: boundMs },
		() => settle(call),
	).catch(() => undefined);
	if (outcome?.status === "fulfilled") return outcome.value;

	parked.release();
	await settledWithin([parked.call, call], boundMs);
	assert(outcome !== undefined, overlappingCallsViolation(boundMs));
	throw outcome.reason;
}

/**
 * Starts a `run` call through `startCall` while `parked` stays open, and
 * resolves to how the call ends. Unlike {@link awaitOverlappingCall}, the
 * call may wait for the parked call, for example on a lock that the parked
 * call holds. So this waits up to `boundMs`, releases the parked call, and
 * gives the call `boundMs` more. A call that is still open after that fails
 * with the requirement. Every path releases the parked call.
 */
export async function settleOverlappingCall<T>(
	startCall: () => Promise<T>,
	parked: ParkedRunCall<unknown>,
	boundMs: number,
): Promise<PromiseSettledResult<T>> {
	const call = settle(new Promise<T>((resolve) => resolve(startCall())));
	const endedWithinBound = (): Promise<PromiseSettledResult<T> | undefined> =>
		runBoundedExecution(
			"overlapping run call",
			{ timeoutMs: boundMs },
			() => call,
		).catch(() => undefined);

	const whileParked = await endedWithinBound();
	parked.release();
	const outcome = whileParked ?? (await endedWithinBound());
	assert(
		outcome !== undefined,
		`a run call that overlaps an open call did not end within ${boundMs} ms after the proof released the open call`,
	);
	return outcome;
}

/**
 * Proves that the environment lets two `run` calls stay open at once.
 *
 * The stale-writer proofs hold one transaction open while a second one
 * commits. An environment that serializes `run` (one connection, a mutex)
 * blocks the second call behind the first. The suite then hangs at the test
 * timeout with no cause. This proof turns that hang into a named failure
 * within `boundMs`. It releases the first call before it returns and waits
 * up to `boundMs` for both calls to complete. A second call that is still
 * blocked after that stays in flight, observed, while the failure reports.
 */
export async function assertRunPermitsOverlappingCalls(
	run: (work: () => Promise<void>) => Promise<unknown>,
	boundMs: number,
): Promise<void> {
	const first = await parkRunCall((hold) => run(hold));

	await awaitOverlappingCall(() => run(async () => {}), first, boundMs);

	first.release();
	const firstOutcome = (await settledWithin([first.call], boundMs))?.[0];
	assert(
		firstOutcome !== undefined,
		`the first run call did not complete within ${boundMs} ms after the proof released it`,
	);
	if (firstOutcome.status === "rejected") throw firstOutcome.reason;
}

/** The part of a contract environment that the preflight needs. */
interface OverlappingRunEnvironment<TId> {
	run<R>(
		work: (context: {
			repository: { findById(id: TId): Promise<unknown> };
		}) => Promise<R>,
	): Promise<R>;
}

/**
 * The preflight entry both repository suites put first: it names a
 * serializing environment before the stale-writer proofs can hang on it.
 * Each `run` call of the proof reads `freshId()` before it holds. So an
 * adapter that reserves its connection on the first statement holds the
 * connection while the call stays open.
 */
export function overlappingCallsPreflight<
	Env extends OverlappingRunEnvironment<TId>,
	TId,
>(
	inEnvironment: (body: (env: Env) => Promise<void>) => () => Promise<void>,
	freshId: () => TId,
	boundMs: number,
): ContractTest {
	return {
		name: "environment preflight: a second run call completes while the first call stays open",
		run: inEnvironment((env) =>
			assertRunPermitsOverlappingCalls(
				(work) =>
					env.run(async ({ repository }) => {
						await repository.findById(freshId());
						await work();
					}),
				boundMs,
			),
		),
	};
}

/**
 * Load with a contract diagnostic instead of a bare TypeError downstream.
 * `suspectHint` names the suite-specific likely cause (broken hydration
 * vs broken replay read).
 */
export async function loadAggregateOrFail<TAgg, TId>(
	repository: { findById(id: TId): Promise<TAgg | null | undefined> },
	id: TId,
	suspectHint: string,
): Promise<TAgg> {
	const loaded = await repository.findById(id);
	assert(
		loaded !== null && loaded !== undefined,
		`findById(${String(id)}) returned no aggregate for an identity that must exist: ${suspectHint}`,
	);
	return loaded;
}

/**
 * A capability-gated test entry whose `run()` rejects loudly, so a naive
 * binding that ignores `skipped` fails instead of green-no-op'ing.
 * Structurally assignable to both suites' test-entry types.
 */
export function skippedContractTest(
	name: string,
	capability: string,
): ContractTest & { skipped: { capability: string } } {
	return {
		name,
		skipped: { capability },
		run: async () => {
			throw new Error(
				`Contract test skipped: harness capability '${capability}' is not provided. ` +
					`Bind skipped tests with it.skip ((test.skipped ? it.skip : it)(test.name, test.run)) ` +
					`or provide the capability; each skipped capability is an unproven guarantee.`,
			);
		},
	};
}

/**
 * Capability gate that keeps a test's NAME single-sourced: a harness
 * that satisfies the gate gets the real test, everyone else gets the
 * loud skipped entry under the same name (see
 * {@link skippedContractTest}). Nests for tests behind several gates;
 * the outermost failing gate's capability wins the skip report.
 */
export function gatedContractTest(
	gate: { capability: string; satisfiedBy: boolean },
	test: ContractTest,
): ContractTest {
	return gate.satisfiedBy
		? test
		: skippedContractTest(test.name, gate.capability);
}

/**
 * The tests of an operation or a port variant, or none when the adapter does
 * not have it. Such a test does not apply, so the suite leaves it out instead
 * of reporting an unproven guarantee. Every suite that leaves tests out also
 * checks that the harness declares what the adapter really has, so a wrong
 * declaration fails loud.
 */
export function applicableContractTests(
	applies: boolean,
	...tests: ContractTest[]
): ContractTest[] {
	return applies ? tests : [];
}

/**
 * Identities of an in-memory pending batch, with the shared precondition
 * that every event carries the recorded brand. The `requirement` names
 * the suite-specific rule the harness violated when an event is not
 * recorded.
 */
export function stampedPendingEventIds(
	events: ReadonlyArray<unknown>,
	requirement: string,
): string[] {
	return events.map((event) => {
		assert(
			typeof event === "object" &&
				event !== null &&
				isStampedDomainEvent(event),
			requirement,
		);
		return (event as { readonly eventId: string }).eventId;
	});
}

/**
 * Sorted identities of committed outbox envelopes. Shared by both
 * repository suites so the projection cannot drift between them.
 */
export function sortedCommittedEventIds(
	committed: ReadonlyArray<{ readonly event: { readonly eventId: string } }>,
): string[] {
	return committed.map(({ event }) => event.eventId).sort();
}

/**
 * A rule of a contract that the adapter under test broke. The class tells it
 * apart from a rejection of the adapter, for example in the fidelity check.
 */
export class ContractViolation extends Error {
	override readonly name = "ContractViolation";
}

export function assert(condition: boolean, message: string): asserts condition {
	if (!condition) {
		throw new ContractViolation(`Contract violated: ${message}`);
	}
}

export function assertEqual(
	actual: unknown,
	expected: unknown,
	message: string,
): void {
	if (actual !== expected) {
		throw new ContractViolation(
			`Contract violated: ${message} (expected ${String(expected)}, got ${String(actual)})`,
		);
	}
}

/**
 * Walks the standard `cause` chain (cycle-safe) looking for an Error whose
 * name is the given kit code. A kit error carries its code as its name,
 * minification-stable by construction and inherited by subclasses (a
 * `PgConflictError extends ConcurrencyConflictError` keeps the code as its
 * name). Failure diagnostics render the names of the cause chain
 * ({@link describeError}), so an unexpected error is identifiable from the
 * message.
 */
export function chainContainsErrorNamed(error: unknown, name: string): boolean {
	return someCauseChain(error, (node) => nameOf(node) === name);
}

/**
 * Asserts that the cause chain carries a kit error with one of the given
 * codes (since v3, `error.name === error.code`; the codes are the ONLY
 * accepted identity). Failure messages built with {@link describeError}
 * render the rejection's cause-chain names, so an unexpected error, e.g.
 * one from a different `@shirudo/ddd-kit` copy in the dependency graph,
 * is identifiable from the diagnostic without the suite carrying any
 * version-specific knowledge.
 */
export function assertChainContainsKitError(
	rejection: unknown,
	codes: readonly string[],
	message: string,
): void {
	if (codes.some((code) => chainContainsErrorNamed(rejection, code))) {
		return;
	}
	throw new ContractViolation(`Contract violated: ${message}`);
}

/**
 * Asserts that the first `CONCURRENCY_CONFLICT` in the cause chain names the
 * write that failed. The unit of work sets the intent on every conflict that
 * leaves a flush, so an adapter that wraps the conflict keeps it.
 */
export function assertChainConflictNamesIntent(
	rejection: unknown,
	intent: AggregateWriteIntent,
	message: string,
): void {
	const conflict = findInCauseChain(
		rejection,
		(node) => nameOf(node) === "CONCURRENCY_CONFLICT",
	);
	const observed =
		conflict === undefined
			? "no CONCURRENCY_CONFLICT"
			: (conflict as { intent?: unknown }).intent;
	if (observed === intent) return;
	throw new ContractViolation(
		`Contract violated: ${message}; got ${typeof observed === "string" ? observed : String(observed)}`,
	);
}

/**
 * Asserts that the first `CONCURRENCY_CONFLICT` in the cause chain reports a
 * stale version: the reason `stale_version`, and the version that the other
 * writer committed in `actualVersion`.
 *
 * The version read of an adapter runs only after a conflict, so no other
 * proof reaches it. A version read from the snapshot of the transaction gives
 * `version_unchanged`, which is not retryable. For that reason the message
 * adds `versionReadRule`, the rule that the version read of the adapter broke.
 */
export function assertChainConflictNamesStaleVersion(
	rejection: unknown,
	expectation: {
		readonly storedVersion: number;
		readonly subject: string;
		readonly versionReadRule: string;
	},
): void {
	const { storedVersion, subject, versionReadRule } = expectation;
	const conflict = findInCauseChain(
		rejection,
		(node) => nameOf(node) === "CONCURRENCY_CONFLICT",
	) as { reason?: unknown; actualVersion?: unknown } | undefined;
	if (conflict === undefined) {
		throw new ContractViolation(
			`Contract violated: ${subject} must be a CONCURRENCY_CONFLICT; got ${describeError(rejection)}`,
		);
	}
	if (conflict.reason !== "stale_version") {
		const brokenRule =
			conflict.reason === "version_unchanged" ? `. ${versionReadRule}` : "";
		throw new ContractViolation(
			`Contract violated: ${subject} must have the reason stale_version, because another writer committed a new version; got ${String(conflict.reason)}${brokenRule}`,
		);
	}
	assertEqual(
		conflict.actualVersion,
		storedVersion,
		`${subject} must name the version that the other writer committed in actualVersion`,
	);
}

/**
 * Whether the rejection is retryable, by the rule the kit's retry loop
 * uses: the nearest `retryable` marker in the cause chain decides. Suites
 * assert retryability with this instead of reading the top-level
 * rejection, so an adapter that wraps a kit error in its own error chain,
 * which {@link assertChainContainsKitError} deliberately tolerates, is
 * judged exactly the way a consumer's retry loop will judge it.
 */
export function chainContainsRetryable(error: unknown): boolean {
	return nearestRetryableMarker(error) === true;
}

function nameOf(node: unknown): unknown {
	return typeof node === "object" && node !== null
		? (node as { name?: unknown }).name
		: undefined;
}

export function describeError(error: unknown): string {
	if (error instanceof Error) {
		const chain = causeChainNames(error);
		const suffix =
			chain.length > 1 ? ` (cause chain: ${chain.join(" -> ")})` : "";
		return `${error.name}: ${error.message}${suffix}`;
	}
	return String(error);
}

/**
 * Names along the `cause` chain, for failure diagnostics: a wrapped
 * rejection shows WHAT it wraps, so an unexpected error deep in the chain
 * (for example a raw driver error) is identifiable from the message alone.
 */
function causeChainNames(error: Error): string[] {
	return filterCauseChain(error, () => true).map((node) => {
		const name = nameOf(node);
		return typeof name === "string" ? name : "(unnamed)";
	});
}
