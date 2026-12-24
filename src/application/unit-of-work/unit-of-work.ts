import { someCauseChain } from "@shirudo/base-error";
import type { Aggregate, Version } from "../../domain/aggregate/aggregate";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import type { Id } from "../../domain/identity/id";
import type { InfrastructureError } from "../../errors/kit-errors";
import { abortReason } from "../../internal/async/abort";
import type { ExecutionContext } from "../../internal/async/execution";
import {
	assertNotFromAnotherKitCopy,
	markKitCopy,
} from "../../internal/kit-copy";
import type { EventBus, PublishChain } from "../../messaging/event-bus/ports";
import type { OutboxWriter } from "../../messaging/outbox/ports";
import type { AggregateClass } from "../../persistence/repository/identity-map";
import type { PersistenceModel } from "../../persistence/repository/persistence-model";
import type { WriteExpectation } from "../../persistence/repository/repository";
import {
	commitOutcomeOf,
	type TransactionScope,
} from "../../persistence/repository/scope";
import { withCheckedCommit } from "../cqrs/handler";
import {
	CommitError,
	invalidRepositoryDefinitionError,
	nestedUnitOfWorkError,
	RollbackError,
	wiringErrorInCauseChain,
} from "./errors";
import type {
	AggregatePersistenceWrite,
	RepositoryTracking,
	RuntimePersistenceDefinition,
} from "./persistence-contract";
import { bindRepositoryWrites } from "./repository-facade";
import type {
	DomainEventStampFactory,
	SharedDomainEventStampOptions,
} from "./stamp-pending-events";
import { Session } from "./unit-of-work-session";

interface RuntimeRepositoryDefinition<Evt extends AnyDomainEvent, TCtx>
	extends RuntimePersistenceDefinition<Evt> {
	readonly create: (
		transaction: TCtx,
		tracking: RepositoryTracking<Aggregate<Id<string>, Evt>>,
	) => unknown;
}

/**
 * What the application work callback receives: repositories already bound to
 * the live Unit of Work plus cooperative cancellation.
 *
 * The adapter-only transaction and tracking capability are deliberately absent.
 * Exposing either would let application code bypass repository lifecycle
 * registration and would leak infrastructure types into the use case.
 */
export interface UnitOfWorkContext<TRepos> {
	readonly repositories: TRepos;

	/**
	 * The cooperative-cancellation signal passed to {@link UnitOfWork.run},
	 * or `undefined` if none was given. Poll `signal?.aborted` between
	 * steps of a long operation and throw `signal.reason` to bail out; the
	 * throw rolls the unit of work back like any other callback error. The
	 * kit does not interrupt an in-flight query for you: actual query
	 * cancellation depends on the `TransactionScope` honoring the signal.
	 */
	readonly signal?: AbortSignal;
}

/** Options for a single {@link UnitOfWork.run} call. */
export interface RunOptions {
	/**
	 * Cooperative-cancellation signal. If already aborted, `run()` rejects
	 * with the signal's `reason` before opening a transaction. Otherwise it
	 * is exposed on the context (poll `context.signal`) and forwarded to the
	 * `TransactionScope`. Use `AbortSignal.timeout(ms)` for a deadline.
	 */
	readonly signal?: AbortSignal;
	/**
	 * See `withCommit`: the chain of the event handler that runs this unit of
	 * work, from `context.publishChain`.
	 */
	readonly publishChain?: PublishChain;
	/**
	 * Stamp options that every event stamped in this run shares, for example
	 * the correlation id of the request.
	 */
	readonly stampOptions?: SharedDomainEventStampOptions;
}

// A type-level marker: only defineRepository produces a RepositoryDefinition.
declare const repositoryDefinitionBrand: unique symbol;

const REPOSITORY_DEFINITIONS = new WeakSet<object>();

/** Adapter wiring accepted by {@link defineRepository}. */
export interface RepositoryDefinitionOptions<
	TCtx,
	TRepositoryPort extends object,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TBaseline,
	TChangeSet,
	TRemoval extends boolean = false,
	TAppendOnly extends boolean = false,
> {
	/**
	 * Concrete aggregate class used as the Identity Map key, and for nothing
	 * else. The read adapter passes the same class to `identityMap.get`, so
	 * the class is exported. Its protected constructor keeps `new` out of
	 * reach; the static factories stay the only door.
	 */
	readonly aggregate: AggregateClass<TAggregate>;
	/** Adapter-owned capture, baseline, and change-set policy. */
	readonly persistence: PersistenceModel<TAggregate, TBaseline, TChangeSet>;
	/**
	 * Creates the transaction-bound adapter for the port's non-lifecycle
	 * methods. The Unit of Work supplies `add`, `update` unless the definition
	 * is append-only, and `remove` with `physicalRemoval`.
	 */
	readonly create: (
		transaction: TCtx,
		tracking: RepositoryTracking<TAggregate>,
	) => Omit<TRepositoryPort, "add" | "update" | "remove">;
	/**
	 * Performs the registered write during the Unit of Work's commit phase.
	 *
	 * The receipt contains adapter-owned changes and immutable persistence
	 * facts, never the mutable aggregate instance. The transaction remains open
	 * while this function and the outbox write run.
	 */
	readonly flush: (
		transaction: NoInfer<TCtx>,
		write: AggregatePersistenceWrite<TAggregate, TChangeSet>,
	) => void | Promise<void>;
	/**
	 * Translates every adapter/driver failure from `flush` into an explicit
	 * application-facing infrastructure error. Returning or throwing a raw
	 * driver error is a wiring failure and is rejected by the Unit of Work.
	 */
	readonly mapError: (
		error: unknown,
		write: AggregatePersistenceWrite<TAggregate, TChangeSet>,
	) => InfrastructureError;
	/** Adds Unit-of-Work-owned `remove` to the application-facing repository. */
	readonly physicalRemoval?: TRemoval;
	/**
	 * Leaves `update` out of the application-facing repository. An append-only
	 * aggregate is a fact that the domain never changes after `add`, for
	 * example a ledger entry or an audit record. The port then declares no
	 * `update`, and the Unit of Work installs none.
	 */
	readonly appendOnly?: TAppendOnly;
}

/** Complete, helper-created definition for one Unit-of-Work repository. */
export interface RepositoryDefinition<
	TCtx,
	TRepositoryPort extends object,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TBaseline,
	TChangeSet,
	TRemoval extends boolean = false,
	TAppendOnly extends boolean = false,
> extends RepositoryDefinitionOptions<
		TCtx,
		TRepositoryPort,
		TAggregate,
		TBaseline,
		TChangeSet,
		TRemoval,
		TAppendOnly
	> {
	/** Nominal marker installed by {@link defineRepository}. */
	readonly [repositoryDefinitionBrand]: true;
}

/** @inline */
type CallableValue = (...args: never[]) => unknown;

/**
 * The compile-time report for a value that violates one constraint of a kit
 * site. No value can carry a property of type `never`, so the compiler
 * rejects the call. Its message names the site and the violated constraint
 * instead of the bare "parameter of type never".
 * @inline
 */
type ConstraintViolation<TSite extends string, TConstraint extends string> = {
	readonly [constraint in `${TSite}: ${TConstraint}`]: never;
};

/**
 * The report for a port that violates one constraint of
 * {@link defineRepository}.
 * @inline
 */
type RepositoryPortViolation<TConstraint extends string> = ConstraintViolation<
	"defineRepository",
	TConstraint
>;

/**
 * The report for a repository entry that violates one wiring constraint of
 * {@link UnitOfWork}.
 * @inline
 */
type RepositoryWiringViolation<TConstraint extends string> =
	ConstraintViolation<"UnitOfWork", TConstraint>;

/**
 * Continues with the next constraint when the checked one passed, and
 * otherwise reports the violation of the checked one.
 * @inline
 */
type Then<TChecked, TNext> = unknown extends TChecked ? TNext : TChecked;

/** @inline */
type IsUnion<T, TEach = T> = T extends unknown
	? [TEach] extends [T]
		? false
		: true
	: never;

/** @inline */
type PortShapeConstraint<TRepositoryPort> = [
	Extract<TRepositoryPort, CallableValue>,
] extends [never]
	? true extends IsUnion<TRepositoryPort>
		? RepositoryPortViolation<"the port must be one object type, not a union">
		: unknown
	: RepositoryPortViolation<"the port must be an object type, not a function">;

/** @inline */
type InstalledRegistration<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> = AggregateWriteRegistration<TAggregate> &
	PhysicalRemovalRegistration<TAggregate>;

/**
 * Checks a lifecycle member that the port declares: it is required, it takes
 * the expected version if it is `update` or `remove`, it accepts the
 * definition's aggregate, and it returns what the installed registration
 * returns. An optional member is the trap of a port that extends a type with
 * `update?` or `remove?`, so it gets its own message. The return check
 * exists because TypeScript lets a member that returns a promise or `this`
 * stand in for one that returns void.
 * @inline
 */
type MemberAcceptsAggregate<
	TRepositoryPort,
	TMember extends "add" | "update" | "remove",
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> = undefined extends TRepositoryPort[TMember & keyof TRepositoryPort]
	? RepositoryPortViolation<`the port's ${TMember} must not be optional`>
	: TakesTheExpectedVersion<
				TMember,
				Extract<TRepositoryPort[TMember & keyof TRepositoryPort], CallableValue>
			> extends true
		? [TRepositoryPort] extends [
				Pick<InstalledRegistration<TAggregate>, TMember>,
			]
			? ReturnsWhatTheRegistrationReturns<
					ReturnType<
						Extract<
							TRepositoryPort[TMember & keyof TRepositoryPort],
							CallableValue
						>
					>,
					ReturnType<InstalledRegistration<TAggregate>[TMember]>
				> extends true
				? unknown
				: RepositoryPortViolation<`the port's ${TMember} must return void`>
			: RepositoryPortViolation<`the port's ${TMember} must accept the definition's aggregate`>
		: RepositoryPortViolation<`the port's ${TMember} must take the expected version: ${TMember}(aggregate, expectation: WriteExpectation): void`>;

/**
 * TypeScript lets a member with one parameter stand in for the installed
 * member with two. Such a port would hide the expected version from every
 * caller, and each call would then fail when it runs. An `any` expectation
 * hides it the same way, because a caller can then pass a value that is not
 * an expectation.
 * @inline
 */
type TakesTheExpectedVersion<
	TMember extends "add" | "update" | "remove",
	TDeclared extends CallableValue,
> = TMember extends "add"
	? true
	: Parameters<TDeclared> extends [unknown, infer TExpectation]
		? 0 extends 1 & TExpectation
			? false
			: [TExpectation] extends [WriteExpectation]
				? true
				: false
		: false;

/**
 * An `any` result would let a caller use a value that the installed
 * registration never returns, so it does not count as a match.
 * @inline
 */
type ReturnsWhatTheRegistrationReturns<TDeclared, TInstalled> = 0 extends 1 &
	TDeclared
	? false
	: [TDeclared] extends [TInstalled]
		? true
		: false;

/**
 * What an adapter type may say about `add`, `update`, and `remove`: nothing.
 * The Unit of Work installs them on the facade, and a raw adapter that can
 * write would bypass it wherever it leaves the facade. As a bound on the
 * adapter type, the rule also holds for a generic adapter and for each
 * member of a union.
 * @inline
 */
type LifecycleFreeAdapter = {
	readonly add?: RepositoryPortViolation<"the adapter must not define add; the unit of work installs it">;
	readonly update?: RepositoryPortViolation<"the adapter must not define update; the unit of work installs it">;
	readonly remove?: RepositoryPortViolation<"the adapter must not define remove; the unit of work installs it">;
};

/**
 * The keys that a port declares by name. A string index signature makes every
 * name a key, which would count an undeclared `update` or `remove` as present.
 * @inline
 */
type DeclaredKeys<T> = keyof {
	[TKey in keyof T as string extends TKey
		? never
		: number extends TKey
			? never
			: symbol extends TKey
				? never
				: TKey]: T[TKey];
};

/** @inline */
type AddConstraint<
	TRepositoryPort,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> =
	"add" extends DeclaredKeys<TRepositoryPort>
		? MemberAcceptsAggregate<TRepositoryPort, "add", TAggregate>
		: RepositoryPortViolation<"the port must declare add(aggregate): void">;

/** @inline */
type UpdateConstraint<
	TRepositoryPort,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TAppendOnly extends boolean,
> =
	"update" extends DeclaredKeys<TRepositoryPort>
		? boolean extends TAppendOnly
			? RepositoryPortViolation<"the port declares update, so the definition must not set appendOnly">
			: [TAppendOnly] extends [true]
				? RepositoryPortViolation<"appendOnly is true, so the port must not declare update">
				: MemberAcceptsAggregate<TRepositoryPort, "update", TAggregate>
		: [TAppendOnly] extends [true]
			? unknown
			: RepositoryPortViolation<"the port declares no update, so the definition must set appendOnly: true">;

/** @inline */
type RemovalConstraint<
	TRepositoryPort,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TRemoval extends boolean,
> =
	"remove" extends DeclaredKeys<TRepositoryPort>
		? [TRemoval] extends [true]
			? MemberAcceptsAggregate<TRepositoryPort, "remove", TAggregate>
			: RepositoryPortViolation<"the port declares remove, so the definition must set physicalRemoval: true">
		: [TRemoval] extends [true]
			? RepositoryPortViolation<"physicalRemoval is true, so the port must declare remove(aggregate, expectation): void">
			: unknown;

/**
 * Checks the port against every constraint of {@link defineRepository}, one
 * at a time, so the report names the first violated constraint. Resolves to
 * `unknown` when the port satisfies all of them. A port typed `any` opts out
 * of the check, as it does everywhere else. Under the `object` bound of the
 * builder only `any` satisfies `unknown extends TRepositoryPort`; the usual
 * `0 extends 1 & T` probe misses an `any` that passed through that bound.
 * @inline
 */
type RepositoryPortConstraint<
	TRepositoryPort,
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TRemoval extends boolean,
	TAppendOnly extends boolean,
> = unknown extends TRepositoryPort
	? unknown
	: Then<
			PortShapeConstraint<TRepositoryPort>,
			Then<
				AddConstraint<TRepositoryPort, TAggregate>,
				Then<
					UpdateConstraint<TRepositoryPort, TAggregate, TAppendOnly>,
					RemovalConstraint<TRepositoryPort, TAggregate, TRemoval>
				>
			>
		>;

/** @inline */
type RepositoryDefinitionBuilder<TRepositoryPort extends object> = <
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
	TCreate extends (
		transaction: never,
		tracking: RepositoryTracking<TAggregate>,
	) => Omit<TRepositoryPort, "add" | "update" | "remove"> &
		LifecycleFreeAdapter,
	TBaseline,
	TChangeSet,
	TRemoval extends boolean = false,
	TAppendOnly extends boolean = false,
>(
	definition: RepositoryDefinitionOptions<
		Parameters<TCreate>[0],
		TRepositoryPort,
		TAggregate,
		TBaseline,
		TChangeSet,
		TRemoval,
		TAppendOnly
	> & {
		readonly create: TCreate;
	} & RepositoryPortConstraint<
			TRepositoryPort,
			TAggregate,
			TRemoval,
			TAppendOnly
		>,
) => RepositoryDefinition<
	Parameters<TCreate>[0],
	TRepositoryPort,
	TAggregate,
	TBaseline,
	TChangeSet,
	TRemoval,
	TAppendOnly
>;

function assertRepositoryDefinitionMembers(
	definition: Record<PropertyKey, unknown>,
): void {
	for (const key of ["create", "flush", "mapError"] as const) {
		if (typeof definition[key] !== "function") {
			throw new TypeError(
				`defineRepository: "${key}" is missing or not a function on the ` +
					"definition. The builder copies own enumerable properties only; " +
					"prototype methods and non-enumerable members are not carried. " +
					"Pass a plain object literal.",
			);
		}
	}
	if (typeof definition.aggregate !== "function") {
		throw new TypeError(
			'defineRepository: "aggregate" is missing or not a class reference ' +
				"on the definition. Pass a plain object literal with own " +
				"enumerable properties.",
		);
	}
	if (
		definition.persistence === null ||
		typeof definition.persistence !== "object"
	) {
		throw new TypeError(
			'defineRepository: "persistence" is missing or not a ' +
				"PersistenceModel on the definition. Pass a plain object literal " +
				"with own enumerable properties.",
		);
	}
	assertPersistenceModelMembers(
		definition.persistence as Record<PropertyKey, unknown>,
	);
	for (const key of ["appendOnly", "physicalRemoval"] as const) {
		const flag = definition[key];
		if (flag !== undefined && typeof flag !== "boolean") {
			throw new TypeError(
				`defineRepository: "${key}" must be true or false, got ${String(flag)}.`,
			);
		}
	}
}

function assertPersistenceModelMembers(
	persistence: Record<PropertyKey, unknown>,
): void {
	for (const key of ["capture", "changes", "isEmpty"] as const) {
		if (typeof persistence[key] !== "function") {
			throw new TypeError(
				`defineRepository: "persistence.${key}" is not a function. A ` +
					"PersistenceModel needs capture, changes, and isEmpty.",
			);
		}
	}
	if (
		persistence.captureEquals !== undefined &&
		typeof persistence.captureEquals !== "function"
	) {
		throw new TypeError(
			'defineRepository: "persistence.captureEquals" is not a function. ' +
				"Omit it, or pass a function that compares two captures.",
		);
	}
}

/**
 * Defines repository wiring for an application-owned driven port.
 *
 * The first call makes the port explicit; the second infers the transaction,
 * aggregate, persistence, event, and lifecycle types from the adapter wiring.
 * The port must declare `add` for the aggregate. It declares `update` unless
 * the definition sets `appendOnly: true`. If it declares `remove`, the
 * definition must set `physicalRemoval: true`. The adapter that `create`
 * returns does not define `add`, `update`, or `remove`. A violated constraint fails
 * the call with a compiler error that names the constraint. The adapter
 * created by the definition implements only the remaining methods because
 * lifecycle writes are installed by the Unit of Work.
 * The returned definition is the only form accepted by {@link UnitOfWork}; a
 * raw adapter-shaped object cannot silently turn its concrete surface into the
 * application contract.
 */
export function defineRepository<
	TRepositoryPort extends object,
>(): RepositoryDefinitionBuilder<TRepositoryPort> {
	const builder = (definition: object): object => {
		const branded = { ...definition };
		// Validated AFTER the spread, on what actually survives it: the
		// spread copies own enumerable properties only, so create/flush/
		// mapError carried on a prototype (class instance) or as
		// non-enumerable members vanish silently. Without this check, the
		// loss surfaces as a bare TypeError deep inside the first run().
		assertRepositoryDefinitionMembers(branded as Record<PropertyKey, unknown>);
		markKitCopy(branded);
		Object.freeze(branded);
		REPOSITORY_DEFINITIONS.add(branded);
		return branded;
	};
	return builder as unknown as RepositoryDefinitionBuilder<TRepositoryPort>;
}

/** Application-facing repositories inferred from their adapter definitions. */
export type RepositoriesOf<TDefinitions> = {
	[K in keyof TDefinitions]: RepositoryFacadeOf<TDefinitions[K]>;
};

/**
 * Preserves each concrete repository definition and replaces every entry that
 * violates one wiring constraint with a report that names the constraint. The
 * entry must be a definition from {@link defineRepository}. The outbox must
 * accept its aggregate events. Its transaction context must accept the context
 * of the scope as one type. A scope over a union of contexts hands any member
 * to the definition.
 */
export type CompatibleRepositoryDefinitions<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions,
> = {
	[K in keyof TDefinitions]: TDefinitions[K] extends RepositoryDefinition<
		infer TDefinitionContext,
		infer _TRepositoryPort,
		infer TAggregate,
		infer _TBaseline,
		infer _TChangeSet,
		infer _TRemoval,
		infer _TAppendOnly
	>
		? TAggregate extends Aggregate<Id<string>, infer TDefinitionEvent>
			? [TDefinitionEvent] extends [Evt]
				? [TCtx] extends [TDefinitionContext]
					? TDefinitions[K]
					: RepositoryWiringViolation<"the definition's transaction context must accept the scope's context">
				: RepositoryWiringViolation<"the outbox must accept the definition's aggregate events">
			: RepositoryWiringViolation<"the repository must be a definition from defineRepository">
		: RepositoryWiringViolation<"the repository must be a definition from defineRepository">;
};

/** @inline */
type RepositoryFacadeOf<TDefinition> =
	TDefinition extends RepositoryDefinition<
		infer _TCtx,
		infer TRepositoryPort,
		infer _TAggregate,
		infer _TBaseline,
		infer _TChangeSet,
		infer _TRemoval,
		infer _TAppendOnly
	>
		? TRepositoryPort
		: RepositoryWiringViolation<"the repository must be a definition from defineRepository">;

/** The one Unit-of-Work-owned write of an append-only repository facade. */
export interface AppendOnlyWriteRegistration<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> {
	add(aggregate: TAggregate): void;
}

/** Unit-of-Work-owned writes of a repository facade that is not append-only. */
export interface AggregateWriteRegistration<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> extends AppendOnlyWriteRegistration<TAggregate> {
	update(aggregate: TAggregate, expectation: WriteExpectation): void;
}

/** Optional physical removal added only by an explicit repository definition. */
export interface PhysicalRemovalRegistration<
	TAggregate extends Aggregate<Id<string>, AnyDomainEvent>,
> {
	remove(aggregate: TAggregate, expectation: WriteExpectation): void;
}

/** Dependencies for {@link UnitOfWork}; the app-level singleton part. */
export interface UnitOfWorkDeps<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions extends Record<string, unknown>,
> {
	scope: TransactionScope<TCtx>;
	/**
	 * The write half of the outbox; see `WithCommitDeps.outbox` for the
	 * required-vs-optional-bus asymmetry and the explicit opt-out
	 * (`outboxWriterAcceptingEventLoss`).
	 */
	outbox: OutboxWriter<Evt, TCtx>;
	bus?: EventBus<Evt>;
	/** See `withCommit`: observer for post-commit `bus.publish` failures. */
	onPublishError?: (error: unknown, events: ReadonlyArray<Evt>) => void;
	/**
	 * See `withCommit`: application-shell observer after acknowledgement.
	 * The version argument is captured before any observer runs; the context
	 * carries the bounded post-commit execution signal and deadline.
	 */
	onPersisted?: (
		aggregate: Aggregate<Id<string>, Evt>,
		version: Version,
		context: ExecutionContext,
	) => void | Promise<void>;
	/**
	 * See `withCommit`: failure observer for internal post-commit
	 * acknowledgement/disposal and the application-shell `onPersisted`
	 * callback. Never rejects the committed write.
	 */
	onPersistError?: (
		error: unknown,
		aggregate: Aggregate<Id<string>, Evt>,
	) => void;
	/**
	 * See `withCommit`: one total budget shared by the complete post-commit
	 * application phase. Default `30000`ms.
	 */
	postCommitTimeoutMs?: number;
	/**
	 * See `withCommit`: stamps every pending event that is still unstamped
	 * when `add`, `update`, or `remove` registers its aggregate. Defaults to
	 * `createDomainEventFactory()`.
	 */
	eventStampFactory?: DomainEventStampFactory;
	repositories: CompatibleRepositoryDefinitions<Evt, TCtx, TDefinitions>;
}

/**
 * Explicit-intent Unit of Work: one `run()` call is one application-level
 * write operation. All repository writes inside the callback share one
 * transaction and either persist completely or not at all.
 *
 * Built ON TOP of `withCommit` - the commit orchestration (event
 * collection into the outbox inside the transaction, internal acknowledgement
 * after the commit, best-effort in-process publish last) is inherited,
 * not reimplemented. What this layer adds:
 *
 * - **Tx-bound repository adapters via a registry.** The callback receives
 *   application-facing repository facades and never sees the raw transaction
 *   or tracking capability.
 * - **Unit-of-Work-owned writes.** Standard `add`, `update`, and `remove`
 *   methods register lifecycle intent. Adapter implementations with those
 *   names are not invoked through the facade.
 * - **Lifecycle errors.** `NESTED_UNIT_OF_WORK`,
 *   `TRANSACTION_CLOSED`, {@link CommitError},
 *   {@link RollbackError}, `AGGREGATE_DELETED`.
 *
 * - **A per-operation Identity Map and expected-version receipt.** Read paths
 *   call `trackLoaded` before returning an aggregate. The Unit of Work then
 *   owns the one-instance rule and the optimistic-concurrency expectation.
 * - **Persistence-last guard.** Once write intent is registered, a later
 *   version or event-batch change rejects the operation before commit.
 *
 * Nested transactions, savepoints, and transaction joining remain outside
 * this boundary. One `run()` is one consistency transaction.
 *
 * **Instance discipline:** one instance runs one transaction at a time.
 * `run()` while the transaction of another run is open throws
 * `NESTED_UNIT_OF_WORK` - that covers genuine nesting AND two
 * concurrent requests sharing one instance, which is the same bug in
 * different clothes. Construct one `UnitOfWork` per operation
 * (construction is cheap; the shareable singleton is the deps object).
 * Sequential reuse of an instance is fine. The instance is free again when
 * the transaction ended, before `onPersisted` and the event bus run.
 *
 * An event handler is an operation of its own, so give it its own
 * `UnitOfWork`. On a shared instance, only one follow-up can run at a time:
 * the event bus runs the handlers of one event in parallel, and the second
 * one gets `NESTED_UNIT_OF_WORK`. A follow-up that outlives its run, for
 * example after `postCommitTimeoutMs`, also blocks the next `run()`.
 *
 * **Error pass-through:** an error thrown by the work callback (a
 * repository's `ConcurrencyConflictError`, a `DomainError`, anything)
 * is rethrown UNCHANGED - the unit of work never converts a concurrency
 * conflict into a generic error. Only the two failure modes the
 * callback cannot observe are wrapped: see {@link CommitError} and
 * {@link RollbackError}.
 *
 * @example
 * ```ts
 * const deps = {
 *   scope: drizzleScope,
 *   outbox: drizzleOutbox,
 *   bus: eventBus,
 *   repositories: {
 *     restaurants: restaurantRepositoryDefinition,
 *   },
 * };
 *
 * const uow = new UnitOfWork(deps);
 * const result = await uow.run(async ({ repositories }) => {
 *   const restaurant = await repositories.restaurants.getById(id);
 *   restaurant.changeOpeningHours(openingHours);
 *   repositories.restaurants.update(restaurant, {
 *     expectedVersion: versionAtLoad,
 *   });
 *   return restaurant.id;
 * });
 * ```
 */
export class UnitOfWork<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions extends Record<string, unknown>,
> {
	private readonly runner: UnitOfWorkRunner<Evt, TCtx, TDefinitions>;

	constructor(private readonly deps: UnitOfWorkDeps<Evt, TCtx, TDefinitions>) {
		this.runner = new UnitOfWorkRunner(deps, "UnitOfWork");
	}

	/**
	 * Execute one unit of work: open the transaction, hand the callback
	 * tx-bound repositories, commit on resolve, roll back on throw,
	 * run the post-commit lifecycle (acknowledge, observe, publish) for every
	 * registered aggregate. Returns the callback's result.
	 */
	public async run<R>(
		work: (
			context: UnitOfWorkContext<RepositoriesOf<TDefinitions>>,
		) => Promise<R>,
		options?: RunOptions,
	): Promise<R> {
		return this.runner.run(
			this.deps.scope,
			(_tx, tracked) => tracked(work),
			options,
			undefined,
		);
	}
}

/**
 * Runs a work callback with the repositories of one attempt, then validates
 * the tracking and flushes the registered writes. An attempt calls it at most
 * one time.
 */
export type TrackedWork<TRepos> = <R>(
	work: (context: UnitOfWorkContext<TRepos>) => Promise<R>,
) => Promise<R>;

/**
 * The run path of a unit of work. One runner owns the rule that its instance
 * runs one transaction at a time.
 */
export class UnitOfWorkRunner<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions extends Record<string, unknown>,
> {
	private active = false;

	/** `className` is the class that the errors of a run name. */
	constructor(
		private readonly deps: UnitOfWorkDeps<Evt, TCtx, TDefinitions>,
		private readonly className: string,
	) {}

	/**
	 * Runs `attemptWork` for each attempt of `scope`, inside its transaction.
	 * The result of `attemptWork` is the result of the run.
	 *
	 * A scope can raise a failure of its own inside the transaction, after the
	 * work of the attempt. `failureBeforeCommit` returns that failure of the
	 * last attempt, so that the run reports it as not committed.
	 */
	public async run<TOut>(
		scope: TransactionScope<TCtx>,
		attemptWork: (
			tx: TCtx,
			tracked: TrackedWork<RepositoriesOf<TDefinitions>>,
		) => Promise<TOut>,
		options: RunOptions | undefined,
		failureBeforeCommit: (() => unknown) | undefined,
	): Promise<TOut> {
		// Pre-flight: an already-aborted caller rejects with the signal's
		// reason before opening a transaction (no callback runs). Placed
		// before the active-guard so a doubly-bad call (aborted signal on an
		// already-running instance) is reported as aborted rather than as a
		// nesting error. The `??` fallback mirrors event-bus.ts and guards a
		// non-spec polyfill whose `reason` is undefined.
		if (options?.signal?.aborted) {
			throw abortReason(
				options.signal,
				`${this.className}.run aborted before opening a transaction`,
			);
		}
		if (this.active) {
			throw nestedUnitOfWorkError(this.className);
		}

		let session: Session<Evt> | undefined;
		// Every session of the run, so that the run can end them all: a
		// scope can overlap attempts, and each one can leak its facades.
		const sessions: Session<Evt>[] = [];
		// The attempt that the scope runs now. Each callback writes only to
		// its own record, so an abandoned attempt that settles late cannot
		// relabel the failure of the live one.
		let attempt = startAttempt();

		try {
			return await withCheckedCommit<Evt, TOut, TCtx>(
				{
					outbox: this.deps.outbox,
					bus: this.deps.bus,
					scope: this.markActiveDuring(scope),
					onPublishError: this.deps.onPublishError,
					onPersisted: this.deps.onPersisted,
					onPersistError: this.deps.onPersistError,
					postCommitTimeoutMs: this.deps.postCommitTimeoutMs,
					signal: options?.signal,
					publishChain: options?.publishChain,
					eventStampFactory: this.deps.eventStampFactory,
					stampOptions: options?.stampOptions,
				},
				async (tx, registration, stamp) => {
					// Fresh state per scope invocation: a TransactionScope that
					// retries its callback (serialization-failure retry wrappers)
					// re-runs this fn, and state from the rolled-back attempt
					// (registrations, identity-map entries, error flags) must not
					// leak into the retry. The previous attempt's session is
					// closed so its leaked contexts turn loud.
					session?.close();
					const s = new Session<Evt>(registration, stamp);
					session = s;
					sessions.push(s);
					const current = startAttempt();
					attempt = current;

					try {
						const tracked: TrackedWork<RepositoriesOf<TDefinitions>> = async (
							work,
						) => {
							const repositories = this.buildRepositories(tx, s);
							const context = makeContext(repositories, s, options?.signal);
							const result = await work(context);
							// Validate tracking before sealing: a loaded aggregate that
							// changed without update intent would otherwise be lost.
							// Throws inside
							// the transaction, so the unit of work rolls back.
							s.assertReadyToCommit();
							await s.flush(tx);
							return result;
						};
						const result = await attemptWork(tx, tracked);
						// The flush closes registration and may yield to the event
						// loop. Re-check before the transaction may commit: leaked
						// work that changed a registered aggregate, or that tried to
						// register a write, fails the run here.
						s.assertReadyToCommit();
						current.workCompleted = true;
						// After close, any use of the session throws
						// `TRANSACTION_CLOSED`.
						s.close();
						// The outbox write can yield, and leaked work can change a
						// tracked aggregate meanwhile. The same check runs again
						// just before the commit.
						return {
							result,
							checkBeforeCommit: () => s.assertReadyToCommitLastTime(),
							onFailureBeforeCommit: (error) => {
								current.failedBeforeCommit = true;
								current.failureBeforeCommit = error;
								// The failure rolls this attempt back, so it can never
								// commit. Ending the session closes its late
								// registrations before a retry waits.
								s.end();
							},
						};
					} catch (error) {
						current.workThrew = true;
						current.workError = error;
						// The scope rolls this attempt back and can wait before a
						// retry. A leaked facade must not read through the dead
						// transaction handle meanwhile.
						s.end();
						throw error;
					}
				},
				// A scope that retries announces each attempt before it opens
				// the transaction. A failure to open that attempt then finds a
				// fresh record, not the flags of the attempt before it.
				() => {
					attempt = startAttempt();
				},
			);
		} catch (error) {
			const raisedByScope = failureBeforeCommit?.();
			if (
				raisedByScope !== undefined &&
				attempt.workCompleted &&
				!attempt.failedBeforeCommit
			) {
				attempt.failedBeforeCommit = true;
				attempt.failureBeforeCommit = raisedByScope;
			}
			throw classifyRunError(error, attempt, options?.signal);
		} finally {
			for (const ended of sessions) ended.end();
		}
	}

	/**
	 * Marks the instance as active for the time of the transaction. The mark
	 * ends before the post-commit phase, so an observer or an event handler
	 * can start the next run. That run then owns the mark: the end of the
	 * earlier run must not clear it.
	 */
	private markActiveDuring(
		scope: TransactionScope<TCtx>,
	): TransactionScope<TCtx> {
		return {
			transactional: async (fn, options) => {
				this.active = true;
				try {
					return await scope.transactional(fn, options);
				} finally {
					this.active = false;
				}
			},
		};
	}

	private buildRepositories(
		tx: TCtx,
		session: Session<Evt>,
	): RepositoriesOf<TDefinitions> {
		const repositories = {} as RepositoriesOf<TDefinitions>;
		for (const key of Object.keys(this.deps.repositories) as Array<
			keyof TDefinitions
		>) {
			const candidate = this.deps.repositories[key] as unknown;
			if (!isRepositoryDefinition(candidate)) {
				assertNotFromAnotherKitCopy(
					candidate,
					`The repository definition "${String(key)}"`,
				);
				throw invalidRepositoryDefinitionError(String(key));
			}
			const definition = candidate as RuntimeRepositoryDefinition<Evt, TCtx>;
			const adapter = definition.create(tx, session.trackingFor(definition));
			repositories[key] = bindRepositoryWrites(
				adapter,
				session,
				definition,
				String(key),
			) as RepositoriesOf<TDefinitions>[typeof key];
		}
		return repositories;
	}
}

function isRepositoryDefinition(value: unknown): value is object {
	return (
		typeof value === "object" &&
		value !== null &&
		REPOSITORY_DEFINITIONS.has(value)
	);
}

function makeContext<TRepos, Evt extends AnyDomainEvent>(
	repositories: TRepos,
	session: Session<Evt>,
	signal: AbortSignal | undefined,
): UnitOfWorkContext<TRepos> {
	return {
		get repositories(): TRepos {
			session.assertOpen("context.repositories");
			return repositories;
		},
		// The caller's own signal: exposed directly, not gated by
		// assertOpen, so polling `aborted` after close stays harmless.
		signal,
	};
}

/** What one scope attempt of `run()` reached: the flags that label its failure. */
interface RunAttempt {
	workCompleted: boolean;
	workThrew: boolean;
	workError: unknown;
	failedBeforeCommit: boolean;
	failureBeforeCommit: unknown;
}

function startAttempt(): RunAttempt {
	return {
		workCompleted: false,
		workThrew: false,
		workError: undefined,
		failedBeforeCommit: false,
		failureBeforeCommit: undefined,
	};
}

/**
 * Classifies a `withCommit` rejection into the error `run()` should throw,
 * using the record of the attempt that the scope ran last. Pure and total: it
 * returns the error to throw rather than throwing itself, so `run()` reads
 * as orchestration and this decision is unit-testable in isolation.
 *
 * - `workThrew`: the attempt threw before it completed: the repository
 *   factories, the work callback, or `assertReadyToCommit`.
 *   The scope normally rethrows that error unchanged (rolled back, pass
 *   through so a `ConcurrencyConflictError` & co. stay catchable as-is); a
 *   scope that WRAPS the original is detected via the cause chain and also
 *   passed through. Only a rejection that neither IS nor wraps the
 *   callback's error indicates the rollback itself failed, which becomes a
 *   {@link RollbackError}.
 * - `workCompleted`: the callback finished; the failure is post-completion.
 *   The checks run in this order. First, a wiring error in the rejection (a
 *   collection-guard violation, or an aggregate that changed after its
 *   registration) is a deterministic programming bug and passes through; it
 *   does NOT extend `InfrastructureError`, so a retry-on-Infrastructure
 *   handler skips it. It is thrown inside `scope.transactional()`, so a
 *   wrapping scope can nest it: walk the chain rather than a bare
 *   `instanceof`. Second, a step that failed inside the transaction after
 *   the callback (`failedBeforeCommit`) and a rejection that neither is nor
 *   wraps that failure indicate a possible rollback failure: a
 *   {@link RollbackError} with that failure as its cause, also when it is a
 *   wiring error, as in the work phase. Every other post-completion failure
 *   (a failed step whose rollback succeeded, the commit itself) becomes a
 *   {@link CommitError} with the commit outcome that the rejection states.
 * - Neither flag set: `withCommit` rejected before the callback ran (the
 *   scope failed to even open a transaction); pass the error through.
 */
function classifyRunError(
	error: unknown,
	state: Readonly<RunAttempt>,
	signal: AbortSignal | undefined,
): unknown {
	// Cancellation wins over the attempt flags: a scope that rejects with
	// the caller's abort reason between retry attempts never re-enters the
	// work callback, so workThrew/workError still describe the PREVIOUS
	// attempt. Classifying by those stale flags would mislabel the abort as
	// a RollbackError carrying a retryable cause, inviting a retry of an
	// explicitly cancelled operation.
	if (signal?.aborted && causeChainContains(error, signal.reason)) {
		return error;
	}
	if (state.workThrew) {
		if (causeChainContains(error, state.workError)) {
			return error;
		}
		return new RollbackError(state.workError, error);
	}
	if (state.workCompleted) {
		const wiringError = wiringErrorInCauseChain(error);
		if (wiringError) {
			return wiringError;
		}
		if (
			state.failedBeforeCommit &&
			!causeChainContains(error, state.failureBeforeCommit)
		) {
			return new RollbackError(state.failureBeforeCommit, error);
		}
		return new CommitError(
			error,
			// The scope rethrew the failure of a step before the commit, so it
			// did not send the commit.
			state.failedBeforeCommit ? "not-committed" : commitOutcomeOf(error),
		);
	}
	return error;
}

/**
 * Whether `error` or its `cause` chain is `target`, by reference. A `target`
 * of `undefined`/`null` never matches: a thrown `undefined` would otherwise
 * match every error.
 */
function causeChainContains(error: unknown, target: unknown): boolean {
	if (target === undefined || target === null) {
		return false;
	}
	return someCauseChain(error, (link) => link === target);
}
