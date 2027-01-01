# Migrating to v3

The v3 persistence change is a change in responsibility, not a method rename.
Aggregates no longer remember what a database last stored. Repository writes
no longer guess whether to insert or update. One `UnitOfWork` owns the load
receipt, the explicit write intent, the exact state change, and the exact event
batch for an application operation.

This migration has no automatic codemod or deprecated compatibility aliases. A
tool can rename `save`. It cannot select `add` or `update` from the use-case
intent. The compiler makes each decision visible.

The guide has two parts. [Migrate in this order](#migrate-in-this-order)
moves the persistence code to the new ownership model.
[Breaking changes by area](#breaking-changes-by-area) lists every other
breaking change since 2.2.0, with the 3.0.0 names. A user of a 3.0.0 release
candidate starts at the
[appendices for release candidates](#appendices-for-release-candidates).

## What remains reusable

This is primarily a source and orchestration break. Correctly stored business
state, aggregate versions, event streams, outbox records, and compatible
snapshot DTOs remain valid unless your own persistence schema changes.

The redesign does not require renaming tables, rewriting event history, or
resetting versions. It changes who holds the expected version and when a write
can occur. One schema change is the exception: an event store keys a stream
by the aggregate type and the id. The section
[Streams take the aggregate identity](#streams-take-the-aggregate-identity)
describes it.

Value objects need no change when they keep their state in `props`. Version
2.2.0 rejected a value object inside another value object; v3 accepts it again,
kept by reference. A nested value object with an own field outside `props` is
rejected; move such a field into `props` or into a getter. `valueObjectEquals` and
`deepEqual` now see the class of a value object instance: two instances of
different classes are not equal, and an instance is not equal to a plain
`{ props }` record.

Snapshots need special attention because their policy moved out of aggregate
methods. If the stored DTO is still compatible, describe its existing shape
with a `SnapshotModel`. Do not rewrite it only because the API moved.

## The new ownership model

The old flow mixed four responsibilities:

```ts
const order = await orders.getById(orderId);
order.confirm();
await orders.save(order);
```

The repository inspected aggregate persistence metadata to choose insert or
update. Some repositories also registered events manually.

The v3 flow is explicit:

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);

  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

Loading captures the expected version in the unit of work. `update` seals the
adapter's change set and pending-event batch. `flush` later performs the state
write or stream append inside the same transaction as the outbox.

## Migrate in this order

Do the source migration on a branch while v2 writers continue serving
production. The actual deployment is a short, coordinated cutover described
later.

### 1. Make aggregate reconstitution and reads explicit

Keep business factories for new aggregates. Add or retain a separate factory
for persisted facts:

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  static create(id: OrderId, customerId: CustomerId): Order {
    return new Order(id, initialOrderState(customerId));
  }

  static reconstitute(
    id: OrderId,
    state: OrderState,
    version: Version,
  ): Order {
    const order = new Order(id, state);
    order.markReconstituted(version);
    return order;
  }
}
```

Reconstitution restores valid domain state and the current version without
recording a new decision. Remove domain code that reads `persistedVersion`,
`hasChanges`, or `changedKeys`. Those members no longer exist.

`markReconstituted` accepts only a clean instance at a version not above the
restored one. A factory that calls `setState` before `markReconstituted` puts the
instance at version 1 first, so a row stored at version 0 fails with
`INVALID_VERSION`. A constructor that records a creation event fails
with `UNREPLAYABLE_AGGREGATE` on every load. Pass the stored state
through the constructor, and record creation events in the business factory
only. See
[Aggregates -> State-Stored Aggregates](./aggregates.md#state-stored-aggregates).

For event-sourced aggregates, keep a bare factory. Load the accepted history
with `readStreamPages` and `reconstituteAggregateFromStreamPages`, as
[Event Sourcing -> Loading from history](./event-sourcing.md#loading-from-history)
shows.

`Entity.state` is `protected` in v3. Every `order.state.x` read outside the
aggregate no longer compiles. Replace application reads with domain queries
(`order.status`). Give the persistence adapter one plain state:

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  get plainState(): Readonly<OrderState> {
    return deepFreeze(copyPlainData(this.state));
  }
}
```

`copyPlainData` throws when the state carries a class instance, a function, a
symbol, or another value outside the plain-data rule, and names the field
path. A state with class-based child entities
needs an explicit mapper to plain data instead of the copy. See
[Aggregates -> Reading State from Outside](./aggregates.md#reading-state-from-outside).

### 2. Replace repository contracts

Replace `IRepository` and `IUnitOfWorkRepository` with one of the explicit v3
contracts:

```ts
interface OrderRepository
  extends AggregatePersistence<Order, OrderId> {
  findByNumber(number: OrderNumber): Promise<Order | undefined>;
}
```

If physical removal is part of this persistence boundary, use
`Repository<Order, OrderId>`. It extends `AggregatePersistence` with `remove`.
Its definition sets `physicalRemoval: true`; only then does the Unit of Work
install `remove` on the facade. A port that declares `remove` without that
flag does not compile against `defineRepository`.

A secondary-key finder like `findByNumber` reads the storage state from
before the run: durable I/O happens at flush, after the use case returned,
and only `findById` is covered by the identity map. v2 code that saved an
aggregate and re-read it by a secondary key in the same operation must
branch on the tracked instance instead. See the unit-of-work guide, "Reads
do not see registered writes".

The public method changes are:

| Before | v3 | Meaning |
| --- | --- | --- |
| `save(newAggregate)` | `add(newAggregate)` | insert a new identity |
| `save(loadedAggregate)` | `update(loadedAggregate, { expectedVersion })` | OCC update of the loaded instance |
| `delete(id)` on `IRepository`, `delete(aggregate)` on `IUnitOfWorkRepository` | `remove(loadedAggregate, { expectedVersion })` | physical persistence removal |
| `getById(id)`, returns `null` when absent | `findById(id)`, returns `undefined` when absent | load by identity |
| `getByIdOrFail(id)` | `getById(id)` | load or throw `AggregateNotFoundError` |
| `exists(id)` | a method of your own port, when a command needs it | existence query |

Rename the two load methods in three steps, because the compiler does not
flag a missed site. An old `getById` call compiles against the new throwing
`getById`: the null check becomes dead code, and absence now throws. First
rename `getByIdOrFail` to a placeholder, then rename every `getById` to
`findById`, then rename the placeholder to `getById`. Then replace each
`=== null` check on a `findById` result with `=== undefined`.

Do not convert a business action named “delete” mechanically to `remove`.
Most such actions are `cancel`, `archive`, `close`, `revoke`, or `expire` on
the aggregate, followed by `update`. If persistence really loses the identity,
use `remove`. Id-only bulk cleanup has no method on an aggregate repository.
Keep it in an adapter-side maintenance component, or give it a port of its
own, for example `ExpiredOrderPurger.purgeExpired(before)`.

### 3. Move every write use case into `UnitOfWork.run`

Repository writes are valid only through the application-facing facade:

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = Order.create(newOrderId(), customerId);
  order.addItems(items);

  repositories.orders.add(order);
});
```

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);
  order.addItems(items);

  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

Let TypeScript find every removed `save` and `delete` call. Decide each site
from the use case's lifecycle. Do not add a temporary wrapper that restores a
single `save` method. It hides the decision that this migration must
surface.

`update` and `remove` state the version that the decision used. A use case
that decides only on the state that it loaded passes `versionAtLoad`. This is
the correct value for most migrated `save` calls. A use case that carries the
decision of a person or of another system passes the version that this
caller saw. If your v2 code compared a version from the request by hand,
replace that comparison with `expectedVersion`. See
[Concurrency -> The version that the caller saw](./concurrency.md#the-version-that-the-caller-saw).

Make all domain decisions before the final registration call. Mutating the
aggregate after `add`, `update`, or `remove` is now a deterministic wiring
error.

Registration closes when the flush starts. Until the last check before the
commit, a later `add`, `update`, or `remove` throws `AGGREGATE_TRACKING`
with the reason `registered_during_flush` and fails the run, also when the
caller swallows the error. Await every repository call inside `run()`.

The work context of `run` no longer carries `rawTransaction` or `session`.
A use case sees its repositories and the cancellation `signal`. The
transaction and the tracking capability go to the repository definition
only.

### 4. Split read adapters from commit-time writes

`UnitOfWorkDeps.repositories` takes repository definitions in place of the
`RepositoryFactories` functions. An adapter definition creates a
transaction-bound read adapter:

```ts
interface ForStoringOrders
  extends AggregatePersistence<Order, OrderId> {}

const orders = defineRepository<ForStoringOrders>()({
  aggregate: Order,
  persistence: orderPersistence,
  create: (tx: DrizzleTx, tracking: RepositoryTracking<Order>) =>
    new OrderReadAdapter(tx, tracking),
  flush: (tx: DrizzleTx, write) => flushOrder(tx, write),
  mapError: mapOrderPersistenceError,
});
```

On every successful load:

1. Read `tracking.identityMap` before storage.
2. Honor its removal tombstone.
3. Reconstitute the aggregate.
4. Return `tracking.trackLoaded(aggregate)`.

Return the instance that `trackLoaded` returns, not your own. When two loads
of one id overlap, both pass the identity-map check, and the first tracked
instance wins: `trackLoaded` returns it to the second load too and discards
the second hydration.

Delete adapter-side manual registration. `UnitOfWorkSession` with its
`enrollSaved` and `enrollDeleted` is gone. Application code cannot see the
tracking capability or raw transaction, and adapter `add`/`update`/`remove`
methods are not the durable write path.

The Unit of Work installs `add` and `update`, and `remove` with
`physicalRemoval: true`, on the facade. An adapter that still defines one of
them does not compile against `defineRepository`. At runtime, it fails with
`INVALID_REPOSITORY_ADAPTER` when the run builds it. A member of the
adapter that returns the adapter itself, for example a fluent finder,
returns the facade, so a chained call keeps the writes of the Unit of Work.

### 5. Define the adapter's baseline and change set

Move the persistence capture and dirty detection into a `PersistenceModel`:

```ts
const orderPersistence: PersistenceModel<
  Order,
  OrderRow,
  OrderRow | undefined
> = {
  capture: (order) => ({ state: order.plainState, version: order.version }),
  changes: (baseline, order, lifecycle) => {
    const current = { state: order.plainState, version: order.version };
    return lifecycle === "loaded" && deepEqual(baseline, current)
      ? undefined
      : current;
  },
  isEmpty: (change) => change === undefined,
};
```

Choose the change-set shape that matches the adapter. A document adapter can
return a full replacement. A relational adapter can return root-column and
child-row changes. An event-store adapter can use the aggregate version as its
small baseline and write the registered event batch.

The baseline is opaque outside the adapter capability. Do not put its fields
back on the aggregate under new names.

### 6. Implement explicit flush routing and OCC

`flush` receives a sealed `AggregatePersistenceWrite`. It carries the intent,
`aggregateIdentity`, `expectedVersion`, `version`, the change set, and the
event batch. `versionedFlush` builds a flush from your store statements and
owns the branches below. The
[repository guide](./repository.md#the-flush-and-the-occ-contract) shows it.

For `add`:

- Insert unconditionally for that identity.
- Map a violation of the identity constraint to `DuplicateAggregateError`.
- Leave a violation of another unique constraint to `mapError`.
- Do not turn the insert into an upsert.

For `update`:

- Write `write.version`.
- Use `write.expectedVersion` in the predicate.
- Map zero affected rows to `ConcurrencyConflictError`.
- Do not use insert as a fallback.

For `remove`:

- If removal races matter, use `write.expectedVersion` in the predicate.
- Map zero affected rows to `ConcurrencyConflictError`.
- Keep removal and its event/outbox batch in the same transaction.

For event sourcing, append `write.events` to `write.aggregateIdentity` with
`expectedVersion: write.expectedVersion ?? 0`. Do not re-read
`aggregate.pendingEvents` during flush.

### 7. Move snapshots to `SnapshotModel`

Replace aggregate-owned snapshot methods: `createSnapshot`,
`restoreFromSnapshot`, `restoreFromSnapshotWithEvents`,
`snapshotSchemaVersion`, `toSnapshotState`, `fromSnapshotState`, and
`migrateSnapshotState`. The aggregate classes lose their `TSnapshotState`
type parameter.

```ts
const orderSnapshots = defineSnapshotModel({
  aggregateType: "Order",
  schemaVersion: 2,
  capture: (order: Order) => orderSnapshotDto(order),
  migrate: migrateOrderSnapshot,
  reconstitute: (id, dto, version) =>
    Order.reconstitute(id, orderStateFromSnapshot(dto), version),
});
```

Capture at an application-supplied time:

```ts
const snapshot = captureAggregateSnapshot(orderSnapshots, order, clock());
await snapshotStore.save(order.aggregateIdentity, snapshot);
```

Load by creating a fresh aggregate:

```ts
const order = reconstituteAggregateFromSnapshot(
  orderSnapshots,
  orderId,
  snapshot,
);
```

For event sourcing, read the events after `order.version` with
`readStreamPages` and replay them onto the restored aggregate with
`reconstituteAggregateFromStreamPages`. See
[Event Sourcing -> Snapshots](./event-sourcing.md#snapshots). Snapshot
timing, DTO mapping, schema migration, storage, and fallback-to-full-replay
now belong to the adapter or application shell.

### 8. Run the contract suites against real infrastructure

Run the state-stored or event-sourced suite for every adapter:

```ts
for (const contract of createRepositoryContractTests(harness)) {
  (contract.skipped ? it.skip : it)(contract.name, contract.run);
}
```

Do this against the database and transaction wiring used in production. The
suite must prove these properties:

- A duplicate add does not overwrite data.
- A stale update or removal does not commit.
- The state write or stream append rolls back with the outbox write.
- The identity map returns one instance.
- Event batches are exact and ordered.
- No-op, state-only, event-only, and nested changes use their correct paths.
- A test skip identifies each unsupported optional capability.

The v3 suites replace the 2.2.0 harnesses under the same names. They are not
a compatibility layer for the `save`/`delete` protocol. Their failure
messages start with "Contract violated:" and "Contract test skipped:".
Update a log search or a snapshot test that matched the old
"Repository contract" prefixes.

Then run the package typecheck, lint, tests, build, and documentation build.

## Breaking changes by area

This part lists every breaking change since 2.2.0 outside the persistence
steps above, with the 3.0.0 names. The compiler finds most of them. Where it
does not, the section says so and names the search that finds the sites.

### Errors

#### Match an error on its code

Every kit error carries a stable `code`, and `error.name === error.code`. The
class name is no longer in `error.name`. The union `KitErrorCode` lists
every code the kit produces. The compiler does not flag a string comparison
on `error.name`; search for `.name ===` and `.name ==`.

```ts
// before
if (error.name === "ConcurrencyConflictError") retry();

// after
if (error.code === "CONCURRENCY_CONFLICT") retry();
```

`instanceof DomainError`, `instanceof InfrastructureError`, `retryable`, and
`cause` work as before. The toolbox of `@shirudo/base-error`
(`matchErrorCode`, `isStructuredError`, the public-error pipeline) works on
every kit error, but the kit does not require it.

The wiring errors of 2.x, one class per programming or configuration bug, are
one class, `KitWiringError`. Its `code` names the bug, and its `details` hold
the fields that the 2.x class carried:

```ts
// before
if (error instanceof AggregateDeletedError) log(error.aggregateId);

// after
if (error instanceof KitWiringError && error.code === "AGGREGATE_DELETED") {
  log(error.details.identity);
}
```

#### A subclass passes its code in an options object

A subclass of `DomainError` or `InfrastructureError` passes `code` and
`message` in one options object. The base class sets `category`, and
`retryable` defaults to `false`.

```ts
// before
class OrderAlreadyShippedError extends DomainError {
  constructor(id: string) {
    super(`Order ${id} is already shipped`);
  }
}

// after
class OrderAlreadyShippedError extends DomainError<"ORDER_ALREADY_SHIPPED"> {
  constructor(id: string) {
    super({
      code: "ORDER_ALREADY_SHIPPED",
      message: `Order ${id} is already shipped`,
    });
  }
}
```

#### Kit errors carry the aggregate identity

An aggregate id is unique only within its aggregate type. Every kit error
that names one aggregate carries one `identity` field of the shape
`{ aggregateType, aggregateId }`, and every kit message renders it as
`Type(id)`. Every kit error takes an options object.

| Before | After |
| --- | --- |
| `new ConcurrencyConflictError({ aggregateType, aggregateId, expectedVersion, actualVersion })` | `new ConcurrencyConflictError({ identity, expectedVersion, reason, actualVersion })` |
| `new AggregateNotFoundError({ aggregateType, id })` | `new AggregateNotFoundError({ identity })` |
| `new DuplicateAggregateError({ aggregateType, aggregateId })` | `new DuplicateAggregateError({ identity })` |
| `AggregateDeletedError`, `UnenrolledChangesError`, `UnreplayableAggregateError`, and every other wiring error class | one class, `KitWiringError`, with the code `AGGREGATE_DELETED`, `UNREGISTERED_CHANGES`, `UNREPLAYABLE_AGGREGATE`, and so on |
| `error instanceof AggregateDeletedError` | `error instanceof KitWiringError && error.code === "AGGREGATE_DELETED"` |
| `error.aggregateId` on a wiring error | `error.details.identity.aggregateId` |
| `error.aggregateType`, `error.aggregateId` | `error.identity.aggregateType`, `error.identity.aggregateId` |
| `error.id` on `AggregateNotFoundError` | `error.identity.aggregateId` |

An aggregate passes its own identity as `order.aggregateIdentity`. A flush
passes `write.aggregateIdentity`. The log object of a serialized error
carries the nested `identity`.

#### A concurrency conflict names its reason

`ConcurrencyConflictError` requires a `reason` of type
`ConcurrencyConflictReason`:

- `stale_version`: the aggregate is stored at another version, and
  `actualVersion` carries it.
- `version_unchanged`: the write matched nothing although the stored version
  equals the expected one.
- `aggregate_absent`: the aggregate no longer exists.
- `version_unknown`: the version read failed, and the failure is the cause.

`actualVersion` is `number | null`. It is required for `stale_version` and
`version_unchanged` and is `null` for the other two. The `-1` sentinel is
gone. `retryable` follows the reason: `version_unchanged` is not retryable,
because a retry repeats a defect of the adapter. A state-stored flush does
not classify the conflict by hand. `versionedFlush` names the reason, and a
hand-written flush throws the result of `classifyConcurrencyConflict`, which
applies the same rule. An `EventStore.append` adapter raises the conflict
itself: it passes `reason: "stale_version"` with the stream head as
`actualVersion`, where it used `-1` for a missing stream before. A stream
that was never created is at version 0. The unit of work adds the `intent`
of the write.

#### `toProblemDetails` returns a result object

`toProblemDetails` delegates to `toProblem` of `@shirudo/base-error` and
returns `{ status, headers, body, outcome }`. The field issues are under
`details.issues`, and the body carries the public `code`. The `member` option
and the `ValidationProblemMember` type are gone.

```ts
// before
return Response.json(toProblemDetails(error), { status: 422 });

// after
const problem = toProblemDetails(error);
return Response.json(problem.body, {
  status: problem.status,
  headers: problem.headers,
});
```

A client reads the issues from `details.issues` instead of `errors`.

#### Issue messages stay off the wire by default

`toProblemDetails`, `toPublicErrorView`, and a catalog from
`createKitPublicErrors()` put the `path`, `pointer`, and `code` of each
issue under `details.issues`. They leave out the `message`, because the
default message of a validator can embed the rejected value, for example a
password. In 2.2.0 every issue carried its message.

A client that shows `issue.message` gets no error after the update. It
shows an empty text, and you see that only when someone submits an invalid
form. Search your clients for `issue.message` and pick one fix per
endpoint:

- If you wrote the messages, as in `valueObjectOrIssues`, opt in:

  ```ts
  const problem = toProblemDetails(error, { issueMessages: true });

  const catalog = createKitPublicErrors({ issueMessages: true });
  const view = toPublicErrorView(error, { catalog });
  ```

- If the messages come from a validator, keep them off the wire. The client
  finds the field by `pointer` and writes the text itself. An issue carries
  a `code` when the validator sets one, as Zod does.

#### `toPublicErrorView` resolves the locale

`toPublicErrorView` moved to the `@shirudo/ddd-kit/public-errors` entry point
(see [Entry points](#entry-points-and-platform)). It returns the
`LocalizedPublicError` of `@shirudo/base-error`. The `locale` option is a
preference. The view carries the locale that resolved, so
`locale: "de-DE"` with the built-in English messages yields `locale: "en"`.
`createKitPublicErrors()` builds a catalog of the kit codes that you extend
at the composition root.

### Aggregates and entities

#### One lifecycle vocabulary

One term per lifecycle step, and the same generic order on both aggregate
classes. Every rename is a one-to-one replacement.

| Before | After |
| --- | --- |
| `AggregateRoot` (class) | `StateStoredAggregate` |
| `IAggregateRoot` (contract) | `Aggregate` |
| `IEventSourcedAggregate` (contract) | `ReplayableAggregate` |
| `AggregateRoot<TState, TId, TEvent, TSnapshotState>` | `StateStoredAggregate<TState, TId, TEvent>` |
| `EventSourcedAggregate<TState, TEvent, TId, TSnapshotState>` | `EventSourcedAggregate<TState, TId, TEvent>` |
| `commit(newState, events)` | `setState(newState, events)` |
| `loadFromHistory(history)` | `replayHistory(history)` |
| `markRestored(version)` | `markReconstituted(version)` |
| `protected readonly handlers` on an event-sourced aggregate | `protected readonly folds` |
| `MISSING_HANDLER` from `apply()` or replay | `MISSING_FOLD` |
| `DomainEvent.version`, option `version` | `schemaVersion` |

Apply the class and contract renames with one command over your TypeScript
sources. The order matters, because the contract takes the name that the
class gives up:

```sh
perl -pi \
  -e 's/\bAggregateRoot\b/StateStoredAggregate/g;' \
  -e 's/\bIAggregateRoot\b/Aggregate/g;' \
  -e 's/\bIEventSourcedAggregate\b/ReplayableAggregate/g;' \
  $(git ls-files '*.ts')
```

Apply the member renames with one command:

```sh
perl -pi \
  -e 's/this\.commit\(/this.setState(/g;' \
  -e 's/\bloadFromHistory\b/replayHistory/g;' \
  -e 's/\bmarkRestored\b/markReconstituted/g;' \
  -e 's/\breadonly handlers\b/readonly folds/g;' \
  $(git ls-files '*.ts')
```

Then run the compiler. It flags every `EventSourcedAggregate` subclass whose
type arguments are in the old order; swap the second and the third argument,
and drop a fourth one. It flags every read of `event.version` and every event
literal with a `version` field; rename them to `schemaVersion`. Do not touch
the `version` field of an `IntegrationMessage` or a `PublishedCommand`: those
are wire contracts, and the boundary mappers translate.

`MISSING_HANDLER` stays for `projectionFromHandlers`, so the compiler does
not flag it. Search for `MISSING_HANDLER`, and change the sites that guard an
aggregate to `MISSING_FOLD`.

`commit` names the transaction only: `withCommit`, `committedVersion`,
`CommittedDomainEvent`.

#### `setState` always bumps the version

`setState(newState)` always advances the version. A mutation that does not
bump is a named method now, and the `autoVersionBump` option is gone. The
no-bump path permitted silent lost updates: a save whose version did not move
writes over a concurrent writer without a conflict.

| Before | After |
| --- | --- |
| `this.setState(next)` without `autoVersionBump` | `this.setState(next)`, which now bumps |
| `this.setState(next, false)` | `this.setStateWithoutVersionBump(next)` |
| `this.setState(next, true)` | `this.setState(next)` |
| `autoVersionBump: true` in the config | remove the option |
| `this.apply(event, isNew)` | `this.apply(event)` |

The compiler does not flag the first row. Audit every `setState` call. Keep
the one-argument call for a domain mutation. Use `setStateWithoutVersionBump`
only for state that tolerates loss under a concurrent write, for example a
cosmetic cache. `apply()` records only new facts; replay goes through
`replayHistory`. An event-sourced aggregate that calls `setState` throws
`DIRECT_STATE_MUTATION`, because its state changes only through `apply()`.
One that calls `addDomainEvent` throws `DIRECT_EVENT_RECORDING`, because it
records an event only through `apply()`.

#### The aggregate decides; the commit stamps

A domain method creates an unstamped event with `this.createEvent(type,
payload)`. The event carries the fact and the aggregate identity only. The
commit stamps the event id, the time, and the metadata when the repository
write registers the aggregate. `eventStampFactory` in the dependencies names
the factory. `stampOptions` of the run carries the metadata of the request.

```ts
// before
confirm(): void {
  this.commit(nextState, this.recordEvent("OrderConfirmed", payload));
}

// after
confirm(): void {
  this.setState(nextState, this.createEvent("OrderConfirmed", payload));
}

const uow = new UnitOfWork({ ...deps, eventStampFactory: domainEvents });

await uow.run(
  async ({ repositories }) => {
    const order = await repositories.orders.getById(command.orderId);
    order.confirm();
    repositories.orders.update(order, { expectedVersion: versionAtLoad });
  },
  { stampOptions: { metadata: { correlationId: command.correlationId } } },
);
```

Without `eventStampFactory`, the commit uses `createDomainEventFactory()`. If
the metadata depends on the concrete event, stamp before the registration with
`stampPendingEvents`. The commit keeps that stamp. The default event id is a
time-ordered UUID v7; in 2.2.0 it was a UUID v4. Event ids and the clock
come from an immutable factory value. The six module setters are gone:
`setEventIdFactory`, `resetEventIdFactory`, `withEventIdFactory`,
`setClockFactory`, `resetClockFactory`, and `withClockFactory`.

```ts
// before
setEventIdFactory(() => uuidv7());
setClockFactory(requestClock);
const event = createDomainEvent("OrderConfirmed", payload);

// after
const domainEvents = createDomainEventFactory({
  eventIdFactory: () => uuidv7(),
  clock: requestClock,
  source: "sales",
});
const event = domainEvents.create("OrderConfirmed", payload);
```

The top-level `createDomainEvent` uses the frozen
`defaultDomainEventFactory`. `createStampedDomainEvent` builds an event
whose caller owns the identity and the time, outside an aggregate.

#### Events are readonly and kit-built

Every field of `DomainEvent` is `readonly`. The recording paths accept only
events that the kit constructors built. A hand-built object literal throws
`HAND_BUILT_EVENT` before the state moves. The
compiler does not flag a literal, because a literal satisfies the readonly
interface. Search for event objects built by hand.

```ts
// before
this.apply({ eventId, type: "OrderConfirmed", payload, occurredAt, version: 1 });

// after
this.apply(this.createEvent("OrderConfirmed", payload));
```

`createDomainEvent` rejects binary buffers in the payload and the metadata:
`ArrayBuffer`, `SharedArrayBuffer`, a typed array, and a `DataView`. Freezing
does not cover them, and JSON does not keep them. Encode binary data as a
string, or store it outside the event. `createDomainEvent` also rejects a
`RegExp`: `compile()` changes the pattern of a frozen RegExp before it throws,
and a frozen global or sticky pattern throws on a match, so a freeze cannot
make it immutable. Keep the source and the flags of a pattern as strings. The
in-memory event store rejects binary data and a `RegExp` too.
`createDomainEvent` checks the payload and the metadata before and after it
copies them. It rejects an `Error` and a host object such as a `File` or a
`CryptoKey`. It also rejects every value that the copy would lose or change: a
class instance, an accessor, an enumerable symbol-keyed property, a
non-enumerable data property, and an expando on a built-in. In 2.2.0 the copy
dropped or changed these without an error: a class instance lost its prototype
and its private fields. Map such a value to plain data first, for example an
error to its message and code. `toJSON()` of a kit `ValueObject` is shallow,
so map a nested value object too. The metadata must be a plain object or
absent: `null`, a string, a number, an array, or a `Map` throws a `TypeError`.
A payload or metadata nested deeper than 100 levels throws a `TypeError` that
names the path. In 2.2.0 such a value overflowed the stack with `RangeError`
after about 1,100 levels. `EventMetadata` fields are readonly, and the
metadata gains `traceparent` and `tracestate`.

#### Entity state is protected, and its field is private

`Entity.state` is `protected`, and `IEntity<TId, TState>` is `IEntity<TId>`.
A public live state let a caller change nested state past every rule. Step 1
shows the domain queries and the plain state that replace it.

A subclass no longer sees `_state` and `freezeState`. Every write goes
through `setState`, which validates and freezes.

| Before | After |
| --- | --- |
| `order.state.status` outside the aggregate | `order.status`, a domain query |
| `this._state = next` in a domain method | `this.setState(next)` |
| `this._state = this.freezeState(restored)` in a reconstitution override | `super(id, restored, { trustInitialState: true })` in the reconstitution factory |

`trustInitialState` skips the validator for a persisted state, because the
state is an accepted fact. The structural gates still run.

#### Pass the state validator in the config

`Entity.validateState` is no longer a method that a subclass overrides. The
base constructor called the override before the subclass fields existed.
Pass a pure function through `EntityConfig.validateState`:

```ts
// before
class Order extends AggregateRoot<OrderState, OrderId> {
  protected validateState(state: OrderState): void {
    if (state.items.length > 100) throw new TooManyItemsError();
  }
}

// after
function validateOrderState(state: OrderState): void {
  if (state.items.length > 100) throw new TooManyItemsError();
}

class Order extends StateStoredAggregate<OrderState, OrderId> {
  constructor(id: OrderId, state: OrderState) {
    super(id, state, { validateState: validateOrderState });
  }
}
```

A subclass member named `validateState` fails to compile. A JavaScript
subclass does not fail: its method is never called, so migrate it by hand.
On an event-sourced aggregate, the validator runs on each `apply()`.

#### The persistence lifecycle leaves the aggregate

These members are gone from the aggregate: `persistedVersion`, `hasChanges`,
`changedKeys`, `markPersisted`, `clearPendingEvents`, and the protected
`onPersisted(version)` hook. The unit of work acknowledges a commit through a
capability of the kit. Move post-commit work to the observer at the
composition root:

```ts
// before
class Order extends AggregateRoot<OrderState, OrderId, OrderEvent> {
  protected override onPersisted(version: Version): void {
    orderCache.evict(this.id, version);
  }
}

// after
const deps = {
  scope,
  outbox,
  repositories: { orders },
  onPersisted: async (aggregate: Aggregate<OrderId, OrderEvent>, version: Version) => {
    await orderCache.evict(aggregate.id, version);
  },
  onPersistError: (error: unknown, aggregate: Aggregate<OrderId, OrderEvent>) => {
    logger.error({ error, identity: aggregate.aggregateIdentity });
  },
};
```

A failure of the observer goes to `onPersistError`. It never makes a
committed write look failed. To abandon an instance in memory, discard it
and reconstitute a fresh one.

#### Replay trusts history, and events name their aggregate

Replay no longer runs `validateEvent`: history is an accepted fact, and a
rule that changes later must not make a stored stream unloadable. Decode and
upcast old event shapes at the read boundary, as the
[event upcasting guide](./event-upcasting.md) shows.

In exchange, both paths check the aggregate identity of an event. On
`apply()`, `setState`, and `addDomainEvent`, the aggregate stamps a missing
`aggregateId` or `aggregateType`. An event that names another aggregate
throws `MISATTRIBUTED_EVENT` before the
state moves. On replay, a history event that names another aggregate throws
`ForeignEventError` (code `FOREIGN_EVENT`), an `InfrastructureError`. History
events without the optional fields pass.

Two more rules apply on both paths. A fold that returns `undefined` throws
`FOLD_RETURNED_NO_STATE`; model an absent state as `null` or as a status
field. A fold result with an own `"__proto__"` key throws
`PROTOTYPE_POLLUTION`, and `createDomainEvent` throws it for such a
payload. Replay throws both errors after the rollback, instead of returning
`Err`. Fix such folds before you load the streams that contain the events.

#### Helpers return readonly arrays, and inputs are validated

`updateEntityById`, `replaceEntityById`, and `removeEntityById` return
`ReadonlyArray<T>` in place of `T[]`. They return the input array when
nothing changed, and that array can be frozen. Spread the result where you
need a mutable copy. `deepFreeze` takes one argument; the second parameter
for the visited set is gone.

| Before | After |
| --- | --- |
| `const items: Item[] = updateEntityById(items, id, update)` | `const items: readonly Item[] = updateEntityById(items, id, update)` |
| `deepFreeze(value, visited)` | `deepFreeze(value)` |

Two inputs are now checked where they enter. The `Entity` constructor
throws `MISSING_ENTITY_ID` for an id that is not a non-blank string.
`markReconstituted` and `setVersion` throw `INVALID_VERSION` for a
version that is not a safe integer of at least zero. Brand a stored version
with `toVersion(row.version)` in place of `row.version as Version`.

#### An aggregate exposes its full identity

The `Aggregate` interface has a read-only `aggregateIdentity:
AggregateIdentity<TId>`. The base classes build it, so an aggregate that
extends them needs no change. A hand-written implementation of `Aggregate`,
for example a test stub, adds the property.

The unit of work and the recording functions reject an instance that the
kit did not construct with `UNMANAGED_INSTANCE`: a repository DTO, a structural lookalike, or an
instance from a copy of the kit with an older capability shape. Extend
`StateStoredAggregate` or `EventSourcedAggregate`. Run one kit version per
process.

### Repositories and the Unit of Work

The persistence steps cover the repository contracts, the definitions, and
the flush. These changes remain.

#### `IQueryableRepository` is gone

Its adapter-native filter put the storage vocabulary into the port, and its
`find` returned an unbounded set. Declare the query on your own port:

```ts
// before
interface Invoices
  extends IQueryableRepository<Invoice, InvoiceId, Prisma.InvoiceWhereInput> {}

// after
interface InvoiceRepository extends AggregatePersistence<Invoice, InvoiceId> {
  findByNumber(number: InvoiceNumber): Promise<Invoice | undefined>;
  findDunningCandidates(
    criteria: DunningCriteria,
    page: { after?: DunningCursor; limit: DunningPageSize },
  ): Promise<DunningCandidatePage>;
}
```

Give a single-result method a uniqueness law from the domain. Give a
multi-result method a validated limit, one stable order, and a cursor.
`Specification<T>` names domain criteria that such a method accepts.

#### `withCommit` collects the registered aggregates

A direct caller of `withCommit` registers each aggregate whose write joined
the transaction, and returns its result itself. A touched aggregate is no
proof that its write joined the transaction, so `withCommit` collects only
the registered ones.

```ts
// before
await withCommit({ scope, outbox, bus }, async (tx) => {
  const order = await orders(tx).getByIdOrFail(orderId);
  order.confirm();
  await orders(tx).save(order);
  return { result: order.id, aggregates: [order] };
});

// after
await withCommit({ scope, outbox, bus }, async (tx, registration) => {
  const order = await orders(tx).getById(orderId);
  order.confirm();
  await persistOrder(tx, order);
  registration.registerSaved(order);
  return order.id;
});
```

`persistOrder` stands for the state write of your own adapter: a v3
repository has no `save`.

For a physical removal, call `registration.registerRemoved(aggregate)`. The
`deleted` array is gone. A `UnitOfWork` use case also returns its result
directly.

A callback that still returns `{ result, aggregates }` compiles when nothing
types its result, and `withCommit` then resolves to that object and collects
nothing. Search your code for `aggregates:` and `deleted:` in `withCommit`
callbacks.

#### The outbox dependency is the write half

`outbox` in `WithCommitDeps` and `UnitOfWorkDeps` has the type
`OutboxWriter`. A full `Outbox` still passes. Code that read
`deps.outbox.getPending` back from the dependencies keeps its own reference
to the full outbox. For a setup without delivery reliability,
`outboxWriterAcceptingEventLoss()` states that decision at the call site.

#### `IdentityMap.set` takes the aggregate only

`set(type, aggregate)` reads the id from `aggregate.aggregateIdentity`, so
the id and the instance cannot disagree. A repository adapter calls
`tracking.trackLoaded(aggregate)` and never calls `set`.

| Before | After |
| --- | --- |
| `identityMap.set(Order, order.id, order)` | `identityMap.set(Order, order)` |

### Event store

#### Streams take the aggregate identity

`EventStore.append` and `readStream` take an `AggregateIdentity` in place of
the raw id. The same id under two aggregate types is two streams.

```ts
// before
await eventStore.append(order.id, order.pendingEvents, { expectedVersion });

// after, in the flush of a repository definition
await eventStore.append(write.aggregateIdentity, write.events, {
  expectedVersion: write.expectedVersion ?? 0,
});
```

A production schema keys a stream, its OCC predicate, and its uniqueness
constraint on `(aggregate_type, aggregate_id, position)`. Backfill the
aggregate type before the switch. A later rename of an aggregate type is a
stream-key migration.

`append` rejects an event without an `eventId` with a `TypeError`, before any
write. The commit stamps every event at its registration, so the flush of a
repository definition receives stamped events. A direct `withCommit` callback
that appends before its registration stamps first with `stampPendingEvents`.
A custom adapter makes the same check; `createEventStoreContractTests`
proves it.

#### Reads report the stream state and come in bounded pages

`readStream` returns a `StreamReadResult` in place of an event array, and
its options object with `limit` is required. An invalid `limit`,
`fromVersion`, or `toVersion` rejects with `RangeError` before the store is
read. A missing stream is
`{ exists: false }`, and `lastVersion` reports the real head. A loader
does not page by hand. It uses the kit read and the kit replay:

```ts
// before
const history = await eventStore.readStream(orderId);
order.loadFromHistory(history);

// after
const read = await readStreamPages(eventStore, identity, { limit: 256 });
if (!read.reachable) return undefined;
const loaded = await reconstituteAggregateFromStreamPages(
  () => Order.reconstitute(identity.aggregateId),
  read,
);
if (loaded.isErr()) throw loaded.error;
return tracking.trackLoaded(loaded.value);
```

`readStreamPages` pins the stream head on the first page and reads toward
it. A page that breaks the `readStream` contract throws
`InvalidEventStreamPageError`. A replay that does not end at the pinned
version throws `ReplayTargetMismatchError`. A stored event that the domain
rejects comes back as `Err(ReplayRejectedError)` with the `DomainError` as
the cause. An adapter implements `readStream` and passes
`createEventStoreContractTests`.

### Messaging

#### The event bus port has more members

A hand-written `EventBus` implements `subscribeAll`, `subscribeMany`, and
`close`, and `publish` accepts `PublishOptions`. An `EventHandler` receives
an `ExecutionContext` with a `signal` as its second argument. `InProcessEventBus`
users need no change.

```ts
// before
const bus: EventBus<OrderEvent> = {
  publish: async () => {},
  subscribe: () => () => {},
  once: () => new Promise(() => {}),
};

// after
const bus: EventBus<OrderEvent> = {
  publish: async () => {},
  subscribe: () => () => {},
  subscribeAll: () => () => {},
  subscribeMany: () => () => {},
  once: () => new Promise(() => {}),
  close: () => {},
};
```

After `close()`, `publish`, `subscribe`, `subscribeAll`, and `once` throw
`EVENT_BUS_CLOSED`. `publish` has a default time budget of 30 seconds;
set `timeoutMs` to change it. `createEventBusContractTests` proves an
implementation.

#### The outbox stores committed events

`OutboxWriter.add` takes `EventCommitCandidate` values from `withCommit`,
not bare events, and the transaction as its second argument. Write with that
transaction. A durable writer that ignores it still compiles, but its write does
not roll back with the aggregate. The array is frozen: an adapter reads it and
does not change it. An `OutboxRecord` is a `CommittedDomainEvent` with a
`dispatchId`: it carries `event`, the `source` identity, and the commit
`position`. `DispatchTrackingOutbox.markFailed` returns the dead-letter record
on the call that crosses the attempt ceiling, and `undefined` otherwise. The
poll methods accept an optional `ExecutionContext`. `InMemoryOutbox` users
need no change. A custom outbox implements the new required
`endEventSources(sources)`: it marks the head of each removed aggregate's
source as ended, in the same transaction, and rejects a new event of an ended
source. It passes `createOutboxContractTests`, which proves the commit
positions, the source head, and ended sources.

`DomainEvent` has no `aggregateVersion` any more, and `createDomainEvent`
takes no such option. The commit envelope carries the position: an outbox
record reads `position.aggregateVersion`, next to `commitSequence` and
`commitSize`. The compiler flags a read of `event.aggregateVersion`.

#### A dead letter returns through `requeueDeadLetters`

**Nothing reports this change.** A repeated `add` no longer requeues a dead
letter. The call resolves without an error, the compiler does not flag it, and
the event stays undelivered.

Search your scripts and runbooks for an `add` that requeues a dead letter.
Change each one to `requeueDeadLetters` with the `dispatchId` of the record. A
missed call shows only in `deadLetters()`, because the record stays there.

```ts
// before
await outbox.add([candidate]);

// after
await outbox.requeueDeadLetters([deadLetter.dispatchId]);
```

A custom `DispatchTrackingOutbox` implements the new required method. It moves
each named dead letter back to pending with a fresh attempt budget, and it does
nothing for any other id. `createOutboxContractTests` proves this behavior.

### Command and query buses

#### An unregistered message type throws

`CommandBus.execute` and `QueryBus.execute` throw `UNREGISTERED_HANDLER`
instead of returning it through the error channel. The compiler does not
flag an old error branch; it becomes dead code. Remove branches that matched
"No handler registered" or `UNREGISTERED_HANDLER`. Catch the error only
at a deliberate seam.

#### Map only the expected failures

The total `errorMapper` option is gone, with its string fallback. Without a
policy, a handler throw propagates unchanged. A handler returns `err(E)` for
a failure it owns. For an exception-first dependency, decide per error:

```ts
// before
const bus = new CommandBus<Commands, AppError>({ errorMapper: toAppError });

// after
const bus = new CommandBus<Commands, AppError>({
  mapExpectedError: (thrown) =>
    thrown instanceof OrderAlreadyConfirmedError
      ? { error: toAppError(thrown) }
      : undefined,
});
```

`undefined` means "not mine" and rethrows the original. Do not rename a
total mapper mechanically: it rebuilds the old catch-all.

If the mapper throws or returns an invalid decision, the call fails with
`ERROR_MAPPER_FAILED`. Its `cause` is the original handler error, and
`mapperCause` holds the failure of the mapper.

#### A typed bus map owns the result type

With a concrete `TMap`, the map entry is the result type of `execute` and
`executeUnsafe`. An explicit result generic that contradicts the map no
longer compiles. Remove such generics. The loose overload stays for the
default `Record<string, unknown>` map.

### Entry points and platform

| Before | After |
| --- | --- |
| `import { deepEqual } from "@shirudo/ddd-kit/utils"` | `import { deepEqual } from "@shirudo/ddd-kit"` |
| `import { toPublicErrorView } from "@shirudo/ddd-kit/presentation"` | `import { toPublicErrorView } from "@shirudo/ddd-kit/public-errors"` |
| `deepOmit` and its types `Key` and `PathSegment` | not exported; for a value object use `valueObjectEqualsExcept`, whose options type is `ValueObjectEqualsExceptOptions` |
| `import { InMemoryOutbox } from "@shirudo/ddd-kit"`, also the other in-memory adapters and `InMemoryTransactionScope` | `import { InMemoryOutbox } from "@shirudo/ddd-kit/testing"` |
| `computeBackoffDelay` | not exported; the retry behavior is unchanged |
| `engines.node` `>=20` | `>=24` |
| peer `@shirudo/base-error` `^7.1.1` | `^10.0.0` |
| `import { DomainStateMachine } from "@shirudo/ddd-kit"` | `import { DomainStateMachine } from "@shirudo/ddd-kit/state-machine"` |
| `deepEqualExcept` | not exported; use `valueObjectEqualsExcept` |
| `freezeShallow` | not exported |
| `IValueObject` | not exported; type a value object with `ValueObject` |

The `utils` entry point duplicated the root, so only the import path
changes. `@shirudo/ddd-kit/money` is a new entry point. The Node floor
follows the peer `@shirudo/base-error` 10, which requires Node.js 24. Edge
runtimes are not affected.

`@shirudo/base-error` 9 removes `buildLogObject()`. A kit error puts each
field that its class declares into the log object, at every depth of a
cause chain. If a subclass of `DomainError` or `InfrastructureError`
overrides `buildLogObject` only to add declared fields, delete the
override. Move a field that the class computes to `buildOwnLogFields()`:

```ts
// before
protected override buildLogObject(): Record<string, unknown> {
  return { ...super.buildLogObject(), lineCount: this.lines.length };
}

// after
protected override buildOwnLogFields(): Record<string, unknown> {
  return { ...super.buildOwnLogFields(), lineCount: this.lines.length };
}
```

base-error writes the envelope itself (`name`, `message`, `code`,
`category`, `retryable`, `timestamp`, `cause`, and the others) and drops
those keys from own log fields. A kit error stores its time only in
`timestamp`. It has no `timestampIso` property; the log object still writes
`timestampIso`. A `null` cause now ends every cause-chain walk, so
`getRootCause` and `findInCauseChain` treat `cause: null` like a missing
cause.

`@shirudo/base-error` 10 renames `matchError` to `matchErrorCode`, without an
alias. It ships only an ES module build. If a TypeScript project compiles to
CommonJS with `module: node16`, change it to `module: nodenext` or
`module: node20`. A redaction policy of a catalog is a floor: a policy on a
single error can add masking, but it cannot remove it. Follow the migration
notes of `@shirudo/base-error` 8, 9, and 10 where you use its API directly.

### Names

The kit uses the words of the established DDD and event-sourcing libraries,
so a reader who knows Axon, EventSauce, Marten, or Python eventsourcing
reads the API as they expect. Each 2.2.0 name below changes:

| 2.2.0 | 3.0.0 |
| --- | --- |
| `vo`, `voEquals`, `voEqualsExcept` | `valueObject`, `valueObjectEquals`, `valueObjectEqualsExcept` |
| `voValidated`, `voWithValidation` | `valueObjectOrIssues`, `valueObjectOrError` |
| type `VO<T>` | `ValueObjectOf<T>` |
| `EventBusImpl` | `InProcessEventBus` |
| `EventHarvestError` | `KitWiringError`, code `EVENT_COLLECTION_FAILED` |
| `UnenrolledChangesError` | `KitWiringError`, code `UNREGISTERED_CHANGES` |

The renames are mechanical: an editor rename or a search and replace on the
whole word is enough. A caller that matches an error code must change it.

## Production cutover: one coordinated switch

Do not run v2 and v3 writers against the same bounded-context persistence at
the same time. Their source protocols differ, and a mixed deployment makes it
unclear which process owns the expected version and exact event batch.

Use a Big-Bang writer cutover per bounded context:

1. Deploy backward-compatible schema changes. The kit redesign requires no
   schema change beyond the stream key of an event store.
2. Make sure that all repository contract suites pass against the staging
   infrastructure.
3. Make a database and event-store backup. Make sure that the restore procedure
   works.
4. Pause incoming commands and message consumers that can write the bounded
   context.
5. Let active transactions finish. Stop all v2 and earlier-RC writers.
6. Record the current database, stream, and outbox health: pending counts,
   latest versions, dead letters, and replication lag.
7. Deploy the v3 writers.
8. Start one controlled canary writer.
9. Exercise creation, update, conflict, event dispatch, and supported physical
   removal.
10. Make sure that row and stream versions are correct.
11. Make sure that the outbox, projections, duplicate protection, and error
    rates are correct.
12. Start the remaining writers.
13. Reopen traffic.

If their data decoding remains compatible, read-only v2 processes can overlap.
They must perform no acknowledgements or writes. Treat any process
that updates a checkpoint, lease, outbox record, or aggregate as a writer.

## Rollback boundary

Before the first v3 write, keep writers stopped and deploy the previous
version. This rollback does not require data recovery.

After the first v3 write, there is no supported in-place downgrade to v2 or an
earlier release candidate. Restore the pre-cutover backup and reconcile any
accepted commands, or fix forward on v3. This boundary is intentional. The
new code can commit event and outbox batches under guarantees that the old
writer does not understand.

Plan the cutover so the backup, command pause, and fix-forward ownership are
explicit. “We can always roll back the binary” is not a data rollback plan.

## Unsupported migration shortcuts

The following are deliberately unsupported:

- An automatic codemod for `save`.
- Deprecated aliases for removed persistence APIs.
- A repository that accepts both `save` and `add`/`update`.
- Mixed v2 and v3 writers for one bounded context.
- Attachment of detached aggregates without a fresh load.
- In-place downgrade after the first v3 write.

These restrictions keep one persistence model in the codebase. They also make
mistakes compiler-visible instead of preserving ambiguous behavior behind a
shim.

## Appendices for release candidates

Each appendix leads from one release candidate to the next. It uses the
names of the candidate that it leads to. A later appendix renames some of
them again, so follow the appendices in order up to 3.0.0.

### Appendix: v3.0.0-rc.1 to rc.2 or later

If you adopted `3.0.0-rc.1`, the stored business data is still reusable, but
the source break is broader than the v2.2 repository rename:

- Remove `persistedVersion`, `hasChanges`, and `changedKeys` reads.
- Remove aggregate `createSnapshot*`, `restoreFromSnapshot*`,
  `snapshotSchemaVersion`, `toSnapshotState`, `fromSnapshotState`, and
  `migrateSnapshotState` overrides.
- Replace `UnitOfWorkSession` factories with `defineRepository` definitions.
- Declare a capability-named application repository port. Pass it explicitly
  as `defineRepository<ForStoringOrders>()`.
- Make adapter `create` paths read-only. Call `tracking.trackLoaded`.
- Move insert, update, and removal SQL into `flush`.
- Add `mapError` to every definition. Do not expose ORM or driver errors to the
  application.
- Replace manual `enrollSaved` and `enrollDeleted` calls with
  application-facing `add`, `update`, and `remove`.
- Move dirty detection to `PersistenceModel`.
- Move snapshot DTOs and migration to `SnapshotModel`.
- Use the new repository contract harnesses.

Do not carry an rc.1 compatibility layer into the next candidate. Upgrade all
writers for the bounded context together. Use the same cutover procedure. Keep
the backup until the post-deployment checks are complete.

### Appendix: v3.0.0-rc.2 to rc.3 or later

Stored business data stays reusable. The source break is narrow and comes
from four review rounds on the persistence redesign:

- Remove uses of the deleted names: the `DomainEventFacts` and
  `CreateDomainEventFactsOptions` aliases, the factory `createFacts` member,
  the aggregate `recordEvent` and `recordEventFromFactory` helpers, and
  `AggregateConfig.domainEventFactory`. Use `createEvent` in the aggregate
  and `recordPendingEvents` in the shell, or `createDomainEventFromFacts`
  when the caller owns identity and time.
- Update error handling that matched `error.name` on
  `DomainEventValidationError` or `SnapshotTimeValidationError`: `name` now
  equals `code`, like every other kit error. Code-based matching does not
  change.
- Reconstitution factories must call `markReconstituted(version)` on a clean
  instance whose version is not above `version`. The snapshot restore path
  enforces the version post-condition and rejects a factory that ignores it
  with `SnapshotVersionNotRestoredError` (code `SNAPSHOT_VERSION_NOT_RESTORED`).
- A `PersistenceModel.capture` must be deterministic for an unchanged
  aggregate. A capture that rebuilds object Set members or Map keys per
  call supplies the optional `captureEquals`.
- Run one kit version per process during the cutover. The internal
  capability registry keys changed with the capability shape, so an
  aggregate built by an rc.2 copy fails enrollment under an rc.3 copy with
  `UnmanagedInstanceError` (code `UNMANAGED_INSTANCE`).

Behavior changes that need no code change: a repeated `remove` of the same
instance is an accepted no-op, and a repeated enrollment without
`expectedVersion` makes no OCC assertion.

### Appendix: v3.0.0-rc.3 to rc.4 or later

There is no source break. No name changes, no signature changes. The
candidate corrects behavior on the event and delivery periphery. Read
this list if your code observes one of these paths:

- `InMemoryOutbox.add` rejects the whole batch before the first insert
  when one candidate carries a stale head position. Before, it inserted
  the earlier candidates first and rejected late. Exact retries still
  deduplicate.
- `EventBus.publish` throws an `AggregateError` when the time budget
  expires after handler failures. The abort error is the first element,
  the handler failures follow. Before, the abort error surfaced alone and
  the failures were lost. Code that matches the bare abort error reads it
  from `errors[0]`.
- The deadline processor counts the expiry of its own delivery budget as
  a failed attempt. A handler that ignores `context.signal` reaches the
  dead letter after `maxAttempts`. Before, it retried forever.
- `defineSnapshotModel` rejects a model whose members live on a
  prototype, for example a class instance. Before, the definition passed
  and the first snapshot write failed.
- `run()` rethrows the caller's abort reason unchanged when cancellation
  interrupts a retry wait. Before, the abort surfaced as
  `ROLLBACK_FAILED` with a retryable cause.
- `withIdempotentCommit` abandons the staged claim when the commit
  fails. The key is free for a retry. Before, the key stayed blocked
  until lease expiry.
- `InMemoryEventStore` clones events on append and on read. A mutation
  of a read event does not change stored history. Test doubles that
  relied on shared references see copies now.

### Appendix: v3.0.0-rc.4 to rc.5 or later

rc.5 breaks the source at the entry points, on the event bus port, in the
aggregate vocabulary, on the entity state field, and on two subclass
members. The main part describes each change with the 3.0.0 names:

- [Entry points and platform](#entry-points-and-platform): the `utils` entry
  point is gone, and `presentation` is `public-errors`.
- [The event bus port has more members](#the-event-bus-port-has-more-members):
  `close()` and `subscribeMany()`.
- [One lifecycle vocabulary](#one-lifecycle-vocabulary), including the folds.
- [Entity state is protected, and its field is private](#entity-state-is-protected-and-its-field-is-private).
- [Pass the state validator in the config](#pass-the-state-validator-in-the-config):
  a subclass member named `validateState` fails to compile.
- [Replay trusts history, and events name their aggregate](#replay-trusts-history-and-events-name-their-aggregate):
  a fold must return a state, and the hostile own-key guard covers the fold
  result and the payload.
- [An aggregate exposes its full identity](#an-aggregate-exposes-its-full-identity):
  one code, `UNMANAGED_INSTANCE`, names an instance that the kit does not
  manage.

Four changes concern names that only rc.4 had:

| rc.4 | rc.5 |
| --- | --- |
| `stampNewEventAddress(event)` | `addressNewEvent(event)` |
| `new MisaddressedEventError(expectedId, expectedType, eventType, actualId, actualType)` | `new MisaddressedEventError({ expected, actual, eventType })` |
| `new ForeignEventError(expectedId, expectedType, eventType, actualId, actualType)` | `new ForeignEventError({ expected, actual, eventType })` |
| `this.pendingEventCount` in a subclass | `this.pendingEvents.length` |

The next appendix renames `addressNewEvent` and `MisaddressedEventError`
again.

### Appendix: v3.0.0-rc.5 or later to 3.0.0

Each item names the candidate that introduced it. If your candidate is
later than that, the item is already done.

**rc.6.** A value object accepts a nested value object again, and `voEquals`
and `deepEqual` compare the class of a value object instance. `detachState`
is new, and the snapshot model guards its state with it: the messages start
with `detachState: state`, and a snapshot state rejects more values, for
example an accessor property or a symbol-keyed property.

**rc.8.** The repository contract suites start with a preflight that holds
one `run` call open and starts a second one. An environment that serializes
`run` fails with a message that names the requirement. The harness option
`overlappingCallsBoundMs` raises the bound of one second.

**rc.9.** `defineRepository` accepts an append-only port with
`appendOnly: true`. `ContractRepository.update` is optional, so a port that
extends `ContractRepository` redeclares `update`. The repository definition
brand key is `v2`: run one kit version per process. A violated port
constraint is one compiler error that names it. Three definitions that
compiled by accident now fail: a `remove(id: OrderId)`, a `physicalRemoval`
typed `boolean`, and a union of port types.

**rc.10.**

- `ConcurrencyConflictError` requires a `reason`, and `actualVersion` is
  `number | null`. See
  [A concurrency conflict names its reason](#a-concurrency-conflict-names-its-reason).
- `AggregateTrackingFailure` is `AggregateTrackingReason`.
- A wiring error from the flush reaches the caller unchanged, not through
  `mapError`. `isWiringErrorLike` checks for it across kit copies.
- `UnitOfWork` names a violated wiring constraint. A scope over a union of
  transaction contexts no longer compiles against a definition that accepts
  one member only.
- A serialized kit error carries the fields it declares, for example
  `reason` and `expectedVersion`.

**rc.11.**

| rc.10 | rc.11 |
| --- | --- |
| `AggregateAddress` | `AggregateIdentity` |
| `AggregateAddressMismatchOptions` | `AggregateIdentityMismatchOptions` |
| `MisaddressedEventError` (code `MISADDRESSED_EVENT`) | `MisattributedEventError` (code `MISATTRIBUTED_EVENT`) |
| `DomainEventValidationCode` `EVENT_ADDRESS_INVALID` | `EVENT_AGGREGATE_IDENTITY_INVALID` |
| protected `addressNewEvent(event)` | protected `stampNewEventIdentity(event)` |
| error fields `aggregateType`, `aggregateId` | `identity.aggregateType`, `identity.aggregateId` |
| positional constructors of `AggregateDeletedError`, `AggregateTrackingError`, `DirectStateMutationError`, `DuplicateEventIdError`, `PendingEventBatchMismatchError`, `ReentrantEventRecordingError`, `RepositoryErrorMappingFailedError`, `UnenrolledChangesError`, `UnreplayableAggregateError` | one options object with `identity` |
| `identityMap.set(Order, id, order)` | `identityMap.set(Order, order)` |
| `write.aggregateId` in a flush | `write.aggregateIdentity.aggregateId` |
| `versionedFlush({ aggregateType: "Order", ... })` | `versionedFlush({ ... })` |
| `NonProgressingEventStreamPageError` (code `NON_PROGRESSING_EVENT_STREAM_PAGE`) | `InvalidEventStreamPageError` (code `INVALID_EVENT_STREAM_PAGE`) with a `reason` |
| `ReplayHeadMismatchError` (code `REPLAY_HEAD_MISMATCH`) | `ReplayTargetMismatchError` (code `REPLAY_TARGET_MISMATCH`) with a `reason` |
| peer `@shirudo/base-error` `^8.0.0` | `^8.3.0` |

A hand-written `Aggregate` adds `aggregateIdentity`; see
[An aggregate exposes its full identity](#an-aggregate-exposes-its-full-identity).
`readStreamPages` and `reconstituteAggregateFromStreamPages` are new. They
replace a load loop that pages by hand; see
[Reads report the stream state and come in bounded pages](#reads-report-the-stream-state-and-come-in-bounded-pages).
The internal capability registry keys changed again, and the repository
definition brand key is `v3`, so run one kit version per process. A
definition from an earlier copy fails with `InvalidRepositoryDefinitionError`.

Behavior that a use case or an adapter can notice:

- Registration closes when the flush starts. A repository call that the
  callback did not await and that registers later, until the last check
  before the commit, throws `AggregateTrackingError` with the reason
  `registered_during_flush`, and the run fails, also when the caller swallows
  the error. Await every repository call.
- A read adapter returns the result of `tracking.trackLoaded`, not its
  argument. When two loads of one id overlap, the first tracked instance
  wins. An `add` of a second instance with a tracked identity throws
  `AggregateTrackingError` with the reason `identity_already_tracked`, not a
  plain `Error`.
- A port whose `add`, `update`, or `remove` returns a value, for example a
  promise or `this`, no longer compiles. `defineRepository` throws a
  `TypeError` for a persistence model without `capture`, `changes`, or
  `isEmpty`, and for a lifecycle flag that is not a boolean.
- The outbox receives a frozen candidate array. An adapter that sorts it in
  place fails the commit; copy the array first.
- An adapter must not define `add`, `update`, or `remove`. A typed adapter
  with one of them fails to compile on `create`; one that the compiler
  cannot see, for example a JavaScript object, fails on the first
  run with `InvalidRepositoryAdapterError` (reason
  `defines_lifecycle_operation`). Delete those methods from the adapter. The
  error takes one options object now: `{ repository, reason, receivedType }`
  or `{ repository, reason, operation }`. The facade hands promises through
  unchanged.
- A flush must not wrap a kit wiring error. If it does, the unit of work
  throws the wiring error and drops the wrapper.
- A time option above 2147483647 ms throws a `RangeError`, and an invalid
  time option throws a `RangeError` in place of an `Error`.
- A custom scope that retries calls `onAttemptStart` from the transactional
  options before each attempt, so `run()` labels a failure by its attempt.
- `InMemoryEventStore.append` rejects an event that is not plain data with a
  `TypeError`. Examples are a function, a class instance, an accessor, an
  `Error`, and a hidden or symbol-keyed property anywhere in the event.
  Before, it stored a copy that lost these values. It also rejects binary
  data, for example a `Uint8Array`, and a `RegExp`, as the event constructors
  do. Before, it stored a copy of them. A batch entry that is not an object,
  for example `null`, throws a `TypeError` too; before, the store kept it.
  Events from `createDomainEvent` pass unchanged.
- `createDomainEvent`, `createEvent`, and the other event constructors reject
  a symbol, an `Error`, a host object such as a `File`, and a `RegExp` in the
  payload or the metadata with a `TypeError`. In rc.10 they accepted these
  values, and the in-memory event store kept all of them but the symbol.
- The event constructors reject metadata that is not a plain object, for
  example a string, an array, or a `Map`, with a `TypeError`. In rc.10 they
  accepted it. A factory with a `source` spread it into a record with the
  `source`: a string or an array became index keys, and a number, a `Map`, or
  `null` lost its content.
- `InMemoryOutbox.add` rejects a malformed candidate with
  `EVENT_HARVEST_FAILED`: a part that is not an object, an `eventId` or
  `type` that is not an own string data property of the event, a source
  field that is not a string, or a position that is not a valid commit
  position. The candidates that `withCommit` builds pass unchanged.
- `run()` reports `ROLLBACK_FAILED` when a step after the work fails
  inside the transaction, for example the outbox write, and the rollback
  fails too. Before, it reported `COMMIT_FAILED` with the rollback failure
  as its cause, and the outbox failure was lost.
- The kit does not support an identity that is created again after a
  removal. Give the new aggregate a new id. Once the removed aggregate
  committed events, an outbox that keeps source heads rejects the first
  event of the new aggregate. A re-creation that commits only state persists
  until that first event.
- `OutboxWriter` and `CommandOutboxWriter` require `endEventSources`. A
  durable adapter keeps an `ended` flag on the source head, sets it there,
  and rejects a new event of an ended source. `outboxWriterAcceptingEventLoss`
  and `routeEventsToCommandOutbox` implement it. A contract harness supplies
  `endEventSourcesCommitted`, and `endEventSourcesRolledBack` with
  `providesRolledBackEnds`.

**rc.12.**

- `copyPlainState` rejects an index key and a non-enumerable data property or
  accessor on a built-in, for example `0` on a `Map` or a key after the last
  character of a boxed `String`. Before, the copy dropped such a key without
  an error. The `lastIndex` of a `RegExp`, the `length` of a boxed `String`,
  and the mutator shadows of a frozen `Date`, `Map`, or `Set` still pass.
  Entity read views, the snapshot model, and `InMemoryEventStore.append` use
  the same check.
- `copyPlainState` rejects a built-in whose prototype was replaced, for example
  a `Map` with `Object.prototype` as its prototype, also when it has no own
  property: the copy is a `Map` again. In rc.11 such a value passed when it
  had no own property, and also when the records in it had as many keys as
  it lost. Convert such a value to a plain record or to a genuine `Map`.
- The event constructors check the payload and the metadata before they copy
  them. These values now throw a `TypeError` that names the path: a class
  instance, an accessor, an enumerable symbol-keyed property, a non-enumerable
  data property, and an expando on a built-in. In rc.11 the copy dropped them
  without an error. A value object with a private field became `{}`. Map such
  a value to plain data before it goes into an event. `toJSON()` of a kit
  `ValueObject` is shallow, so map a nested value object too. A `Proxy` in the
  data now runs its traps in the check. An error that a trap throws reaches
  the caller unchanged; in rc.11 the clone failed first with a `TypeError`.
  The checks catch accidents, not a hostile `Proxy`. Creating an event costs
  about 40 percent more.

**rc.13.**

The names follow the established vocabulary, and the root entry is
slimmer. Replace the rc.12 names:

| rc.12 | rc.13 |
| --- | --- |
| `recordPendingEvents` | `stampPendingEvents` |
| `createDomainEventFromFacts`, `CreateDomainEventFromFactsOptions` | `createStampedDomainEvent`, `CreateStampedDomainEventOptions` |
| `UncommittedDomainEvent`, `AnyUncommittedDomainEvent`, `UncommittedDomainEventOf` | `UnstampedDomainEvent`, `AnyUnstampedDomainEvent`, `UnstampedDomainEventOf` |
| protected `stampNewEventIdentity(event)` | protected `attributeNewEvent(event)` |
| `detachState` | `copyPlainState` |
| `CommitEnrollment`, `enrollSaved`, `enrollDeleted` | `CommitRegistration`, `registerSaved`, `registerRemoved` |
| `UnenrolledChangesError` (code `UNENROLLED_CHANGES`) | `UnregisteredChangesError` (code `UNREGISTERED_CHANGES`) |
| `EventHarvestError` (code `EVENT_HARVEST_FAILED`) | `EventCollectionError` (code `EVENT_COLLECTION_FAILED`) |
| `UnmintedEventError` (code `UNMINTED_EVENT`) | `HandBuiltEventError` (code `HAND_BUILT_EVENT`) |
| `HostileStateKeyError` (code `HOSTILE_STATE_KEY`) | `PrototypePollutionError` (code `PROTOTYPE_POLLUTION`) |
| `EventBusImpl` | `InProcessEventBus` |
| `vo`, `voEquals`, `voEqualsExcept`, `voValidated`, `voWithValidation`, type `VO<T>` | `valueObject`, `valueObjectEquals`, `valueObjectEqualsExcept`, `valueObjectOrIssues`, `valueObjectOrError`, `ValueObjectOf<T>` |
| the state machine from `@shirudo/ddd-kit` | from `@shirudo/ddd-kit/state-machine` |

The root entry no longer exports `capturePersistenceBaseline`,
`derivePersistenceChanges`, `insertPersistenceBaseline`,
`recapturePersistenceBaseline`, `persistenceProjectionDrifted`,
`PersistenceBaseline`, `freezeShallow`, `deepEqualExcept`,
`recordDomainEvent`, `createUncommittedDomainEvent`, and `IValueObject`.

- Inside `withIdempotentCommit`, `registerSaved` and `registerRemoved` pass
  their options to `withCommit`. A second registration of the same aggregate
  with a contradicting `expectedVersion` now rejects with
  `EventCollectionError`, as it does in `withCommit`. In rc.12 it passed
  without an error.

**rc.14.**

- The commit stamps every still-unstamped pending event when a repository
  write registers its aggregate. Remove the `stampPendingEvents` call before
  `add`, `update`, `remove`, or `registerSaved`. Pass the factory once as
  `eventStampFactory` to `UnitOfWork` or `withCommit`, and the metadata of the
  request as `stampOptions` of the run. Without a factory, the commit uses
  `createDomainEventFactory()`. An event that is already stamped keeps its
  stamp, so a remaining call still works. In rc.13, `withCommit` rejected an
  unstamped event with `EventCollectionError`.
- The default event id is a time-ordered UUID v7 from Web Crypto random bits.
  In rc.13 it was a UUID v4 from `crypto.randomUUID()`. Pass your own
  `eventIdFactory` if a consumer expects version 4.
- An event store rejects an event without an `eventId` with `TypeError`,
  before any write. A custom adapter must do the same; the event store
  contract suite checks it. Stamp first with `stampPendingEvents` if a direct
  `withCommit` callback appends before its registration.
- The repository contract suites accept a harness that records unstamped
  events. They read the registered batch after `add`, inside the run.

**rc.16.**

- The peer `@shirudo/base-error` is `^9.0.0`. A subclass of `DomainError` or
  `InfrastructureError` deletes a `buildLogObject` override that adds only
  declared fields, and moves a computed field to `buildOwnLogFields`; see
  [Entry points and platform](#entry-points-and-platform). A kit error has no `timestampIso`
  property; read `timestamp`. A `null` cause now ends every cause-chain
  walk.
- The message of a validation issue no longer reaches a client by default.
  A client that shows `issue.message` shows an empty text and gets no error.
  Pass `issueMessages: true` to `toProblemDetails` or to
  `createKitPublicErrors` for messages that you wrote; see [Issue messages
  stay off the wire by
  default](#issue-messages-stay-off-the-wire-by-default). An issue without
  a message now reaches the client, where the kit dropped it. A path
  segment that is no property key reaches the client as `null` in its
  place, where the kit dropped it.
- `engines.node` is `>=24`, because base-error 9 requires Node.js 24.
- With a tracking outbox, a record whose publication runs past
  `deliveryTimeoutMs` consumes an attempt and can reach the dead letter. In
  rc.15 it stayed pending without an attempt. Raise `maxDeliveryAttempts` of
  your adapter if a slow sink reaches the dead letter too early.
- The default delivery classifier takes the nearest `retryable` marker in the
  cause chain. An outer `retryable: false` over a retryable cause now counts
  an attempt. In rc.15 the deeper `retryable: true` won.
- `routeEventsToCommandOutbox` drops an invalid `traceparent` or
  `tracestate` instead of throwing `InvalidCommandMessageError`. A kept
  `tracestate` is stored without empty list-members and their white space.
- A command message and an integration message store a negative zero as
  `0`. In rc.15 they threw.
- `onPollError` of `OutboxDispatcher` can receive the new
  `AcknowledgedRecordPendingError`. It means that `getPending` returned a
  record that the pass already acknowledged.
- `copyPlainState(state, subject)` is `copyPlainData(value, { subject })`. It
  copies with one walk under the plain-data rule and no longer uses
  `structuredClone`. The rule changes of the next items apply to it too.
- The event constructors copy the payload and the metadata with one walk
  under the plain-data rule (see "One rule for plain data" in the design
  decisions). A `Date` of any realm, also a subclass such as the `Date` of
  fake timers, becomes a plain `Date`. Three cases that rc.15 accepted now throw: an object as a key
  of a `Map` or a member of a `Set`, and an own `__proto__` key below the
  root. A `Proxy` over a record no longer throws; the copy takes its data.
  An expando on a `Map`, a `Set`, or a `Date` no longer throws; the copy
  leaves it out. The messages changed.
- `InMemoryEventStore.append` and the snapshot model copy under the same
  rule. A snapshot DTO with a `RegExp`, a typed array, or a `DataView` now
  throws. In rc.15 it passed. Keep a pattern as its source and flags, and
  encode binary data as a string.
- `valueObject()` and `ValueObject` copy the props under the same rule. In
  rc.15 they accepted a non-global `RegExp`, a boxed primitive, and an
  enumerable symbol-keyed property, and they dropped a non-enumerable
  string-keyed property. Now all four throw a `TypeError`. A non-enumerable
  symbol key is left out. An own `__proto__` key throws
  `PrototypePollutionError`; in rc.15 the copy kept it as inert data.
- The domain state machine copies its data under the same rule. It accepts a
  `Date`, a `Map`, and a `Set`, which rc.15 rejected. A symbol value and a
  symbol-keyed property now throw. The limits on nodes, properties, and depth
  are gone. The messages of `InvalidDomainMachineContextError`,
  `InvalidDomainMachineInputError`, and `InvalidDomainTransitionResultError`
  now name the path.
- The kit trusts the code that calls it (see "The kit catches accidents, not
  misuse" in the design decisions). It no longer resists a value that claims
  another built-in through `Symbol.toStringTag`, a forged prototype, or a
  getter that changes the data during a check. An injected `random` that
  throws now fails the retry or the poll loop; in rc.15 the kit replaced its
  value with the midpoint. `InMemoryOutbox.add` reads `eventId` and `type`
  as plain properties; in rc.15 it required own data properties.
- `withCommit`, `withIdempotentCommit`, and the registration capability no
  longer use commit tokens. `registerSaved` and `registerRemoved` return
  nothing, `withCommit` collects every registered aggregate in registration
  order, and the callback returns its result directly.
  `AggregateCommitToken` and `WithCommitWorkResult` are gone. Replace
  `return { result, commits: [registration.registerSaved(order)] }` with
  `registration.registerSaved(order); return result;`. A callback that still
  returns `{ result, commits }` compiles when nothing types its result, and
  `withCommit` then resolves to that object. Search your code for
  `commits:`.
- Two copies of the kit no longer cooperate. In rc.15 they shared registries
  and brands on `globalThis`. Now an object that another loaded copy built
  throws `DuplicateKitCopyError` (code `DUPLICATE_KIT_COPY`).
  `CapabilityRegistryConflictError` is gone. Load one copy per process, and
  declare the kit as a peer dependency of an adapter package.
  `deepEqual` and `valueObjectEquals` compare the prototype of a class
  instance: a class instance no longer equals a record with the same fields.
- On a leased idempotency store, a failure at commit time keeps the staged
  outcome, unless the scope calls `onNotCommitted` for it. A retry of
  the same key rejects with `IdempotencyInFlightError`
  until the lease expires. After that, `reconcileIdempotency` decides. In
  rc.15 the retry ran the command again.
- The idempotency port has two families, each with its own port. Every store
  declares its family in a `family` field.
  - A transactional adapter implements `IdempotencyStore` with
    `family: "transactional"` and only `claim` and `complete`. Delete its
    no-op `renew`, `confirm`, `abandon`, and `reconcile`.
    `withIdempotentCommit` no longer calls them.
  - A leased adapter implements `LeasedIdempotencyStore` with
    `family: "leased"`. Its claim handle is a `LeasedIdempotencyClaimHandle`
    with a required `lease`, and `renew` returns an `IdempotencyLease`.
  - With a leased store, `withIdempotentCommit` takes
    `WithLeasedIdempotentCommitDeps`, which requires `reconcileIdempotency`.
    A call without the callback no longer compiles.
- `InMemoryIdempotencyStore` is the transactional reference now. Register it
  with an `InMemoryTransactionScope`; outside a transaction of that scope,
  `claim` and `complete` throw a `TypeError`. The leased reference of rc.15
  is `InMemoryLeasedIdempotencyStore`, with the same options. A test that
  uses the store without a scope switches to the leased store and passes
  `reconcileIdempotency`.
- A leased adapter runs the new `createLeasedIdempotencyStoreContractTests`.
  `createIdempotencyStoreContractTests` covers only the transactional family,
  and the harness has no `family` field. Its environment requires
  `runRolledBack`, and the leased environment requires `expireLease` and
  `advanceTimeTo`. The suites skip no tests.
- The event bus follows a publish chain through one explicit value. A handler
  receives it as `context.publishChain` and passes it as `publishChain` to
  `publish`, `withCommit`, or `UnitOfWork.run`. In rc.15 the bus followed
  the chain through `context.signal`, the synchronous part of a handler, and
  an optional `chainStore`. The `chainStore` option and the
  `PublishChainState` and `PublishChainStore` types are gone. A handler that
  passes only `context.signal` now starts a new chain, so add `publishChain`
  next to `signal`. `EventHandler` receives an `EventHandlerContext`, which
  extends `ExecutionContext`.
- The 41 wiring error classes are one class, `KitWiringError`. Every code
  stays the same, and so do `error.code`, `error.name`, and `error.category`.
  - Replace `error instanceof TransactionClosedError` with
    `error instanceof KitWiringError && error.code === "TRANSACTION_CLOSED"`.
    In a test, replace `toThrow(TransactionClosedError)` with
    `toThrow(expect.objectContaining({ code: "TRANSACTION_CLOSED" }))`.
  - The fields of a wiring error are in `error.details`, for example
    `error.details.identity` and `error.details.reason`.
  - `mapperCause` of `ERROR_MAPPER_FAILED` and
    `REPOSITORY_ERROR_MAPPING_FAILED`, and `classifierCause` of
    `INVALID_FLUSH_STATEMENT`, are `error.secondaryCause`.
  - The options types of the classes and the reason unions
    `AggregateTrackingReason`, `FlushStatementReason`, and
    `InvalidRepositoryAdapterReason` are no longer exported.
- `IdentityMap.set` with a second instance of an identity throws
  `AGGREGATE_TRACKING` with the reason `identity_already_tracked`. In rc.15 it
  threw a plain `Error`. A blank `specification()` name, an invalid numeric
  option, and an invalid `limit` of `InMemoryDeadlineStore.due` throw a
  `RangeError`; in rc.15 they threw a plain `Error`.
- `DomainStateMachine.snapshot` returns the same deeply frozen snapshot until
  the next successful `dispatch`. In rc.15 every read returned a new copy.
- `occurredAt` and the event clock accept a `Date` of another realm, for
  example one from `node:vm`. In rc.15 they threw
  `EVENT_OCCURRED_AT_INVALID`.
- `createMoneyFactory().scaleOf` throws the wiring error
  `INVALID_MONEY_SCALE` when the resolver returns an invalid scale. In rc.15 it
  returned the value unchecked.
- The in-memory reference adapters, `InMemoryTransactionScope`, and the
  `InMemoryTransactionParticipant` and `InMemoryTransaction` types come from
  `@shirudo/ddd-kit/testing`. Change the import path; the classes are the
  same.
- `deepOmit`, `DeepOmitKey`, `DeepOmitOptions`, and `DeepOmitPathSegment`
  are no longer exported. `valueObjectEqualsExcept` takes a
  `ValueObjectEqualsExceptOptions` with the same fields.
- `toPublicErrorView` accepts an `onCatalogError` observer. A failure of the
  catalog still returns the fallback view, and the observer now receives the
  failure.

**rc.17.**

- Every walk of the kit stops at 100 levels of nesting. The plain-data copy,
  `deepFreeze`, and `deepEqual` throw a `TypeError` past it, and the command
  and integration messages fail with `INVALID_COMMAND_MESSAGE` and
  `INVALID_INTEGRATION_MESSAGE`. In rc.16 a value nested about 1,100 levels
  deep overflowed the stack with `RangeError`. Flatten deeper data, for
  example a tree into a list of nodes with parent ids.
- The deadline address is `(processName, key)`. The field `scope` of
  `DueDeadline` and of the `schedule` input is now `processName`. Calls of
  `cancel` need no change, because `cancel` takes both values by position. A
  durable adapter maps its stored column to `processName`. Rename the column
  too, so that the schema and the port use the same term.
- `DispatchTrackingOutbox` has a required `requeueDeadLetters(dispatchIds)`.
  A repeated `add` no longer requeues a dead letter: the call resolves without
  an error, and the event stays undelivered. See
  [A dead letter returns through `requeueDeadLetters`](#a-dead-letter-returns-through-requeuedeadletters).
- A durable adapter keeps a value exactly or rejects it. The contract suites of
  the event store, the outbox, both idempotency stores, the deadline store, and
  the snapshot store check this. A custom adapter that stores JSON now fails its
  suite if `JSON.stringify` changes a `Date`, a `Map`, a `Set`, or `undefined`.
  Call `assertJsonSafe` before the write, and map such a value at the adapter
  boundary. See
  [One rule for plain data](./design-decisions.md#one-rule-for-plain-data).
- `OutboxWriter` and `CommandOutboxWriter` receive the transaction:
  `add(candidates, tx)` and `endEventSources(sources, tx)`, with the type
  `OutboxWriter<Evt, TCtx>`. A durable writer writes with `tx`. If yours found
  the transaction through a closure or `AsyncLocalStorage`, remove that. A
  direct call of a writer now passes the transaction as well. `InMemoryOutbox`
  users need no change.
- The identity test of the checkpoint contract suite also puts `/`, `:`, `|`,
  and `\u001f` between the halves of an aggregate identity. A custom checkpoint
  store that joins the aggregate type and the aggregate id with one of them now
  fails the suite. Keep the two halves in separate columns, or encode them as a
  JSON tuple. A store may reject an identity with a NUL byte, but it must not
  cut the identity at the NUL byte.
- The deadline contract suite checks that a failure report without an error
  keeps the reason of an earlier report. A custom deadline store that writes a
  placeholder such as `unknown` over the recorded reason now fails the suite.
- The peer `@shirudo/base-error` is `^10.0.0`. Rename `matchError` to
  `matchErrorCode` where you call it. If a TypeScript project compiles to
  CommonJS with `module: node16`, change it to `module: nodenext` or
  `module: node20`. A policy on a single error no longer removes the masking
  of a catalog policy. See [Entry points and
  platform](#entry-points-and-platform).
- A contract suite leaves out a test that does not apply to the adapter,
  where it marked the test skipped before. This covers the update proofs of
  an append-only repository, the remove proofs of a repository without
  `remove`, and the dispatch-tracking tests of a plain `Outbox`. A test that
  pins the skip list or the test count of your suite sees fewer tests and no
  skip for them. The suites now check the declaration of the harness. If the
  repository suite fails on `removesAreSupported`, set
  `removesAreSupported: true` for a repository with `remove`, or remove it
  for a repository without. If the outbox suite fails on
  `failuresToDeadLetter`, declare the attempt ceiling of your
  `DispatchTrackingOutbox`, or remove it for a plain `Outbox`.
- The skipped re-poll tests of a claiming outbox or deadline store name the
  capability `providesClaimExpiry`, where they named `non-claiming getPending`
  or `non-claiming due`. To run them, give the environment an `expireClaims`
  that ends every claim, and declare `providesClaimExpiry: true` on the
  harness. For a SQL adapter with a lease column, clear that column.
- `update` and `remove` take `{ expectedVersion }` as a required second
  argument. The compiler flags each call with one argument. Pass
  `versionAtLoad` where the use case decides only on the state that it
  loaded. Pass the version that the caller saw where the write carries the
  decision of a person or of another system. A difference from the loaded
  version throws `ExpectedVersionMismatchError` (code
  `EXPECTED_VERSION_MISMATCH`), which is not retryable. A port that declares
  `update(aggregate)` or `remove(aggregate)` by hand no longer compiles
  against `defineRepository`: add the parameter
  `expectation: WriteExpectation`. JavaScript code without the argument fails
  with `AGGREGATE_TRACKING` and the reason `expected_version_missing`. See
  [Concurrency -> The version that the caller saw](./concurrency.md#the-version-that-the-caller-saw).
- A tool that prints the object behind a repository facade can print the
  facade without the fields of its adapter, for example `OrderRepository {}`.
  `console.log` and `util.inspect` in Node are such tools, and a debugger can
  be one. The object behind the facade takes the fields on the first access
  that needs them. To see the field names, print `Object.keys(repository)`.
  A read, an `in` probe, a change of a property, and a list of the own keys
  through the facade give the same results as in rc.16.

**After rc.17.**

- `SnapshotStore` has a required `endSnapshots(identity)`. It removes the snapshot of a
  removed aggregate, and a later `save` for that identity stores nothing. A
  custom adapter keeps a mark for the identity, and `delete` leaves that mark.
  Replace `delete` with `endSnapshots` where you remove an aggregate. If you use
  `PgSnapshotStore`, change the table `ddd_kit_snapshot` to match
  `sql/snapshot.sql`.
- The outbox envelope of an event-sourced aggregate carries the stream
  position of its event: `aggregateVersion` is the position in the stream,
  `commitSequence` is 0, and `commitSize` is 1. Before, the events of one
  commit shared the version that the commit reached, with a `commitSequence`
  from 0. A projection that replays the event store by stream position now
  accepts the outbox records of the same events as duplicates. Search for
  code that reads `position` of an event-sourced aggregate: a consumer key
  on `(aggregateVersion, commitSequence)`, a `hasProcessed` call, a replay
  that composes envelopes. Pass the stream position there. A record that an
  older release candidate wrote keeps the old cursor. The live dispatch
  continues across the upgrade, because the two cursors link by the same
  version. But a projection that you rebuild from the event store rejects
  such a record, so drain the outbox before the first rebuild. A custom
  outbox adapter must link the candidates of one `add` that hold successive
  versions of one source; the outbox contract suite has a test for it. The
  cursor of a `StateStoredAggregate` does not change.
- An `EventSourcedAggregate` that calls `addDomainEvent` throws
  `DIRECT_EVENT_RECORDING`. Search the event-sourced aggregates for
  `addDomainEvent`, most likely in a factory. Replace each call with
  `apply(event)`, and add a fold for the event if the aggregate has none.
  The fold of a creation event builds the first state, so start the factory
  from the blank state of the replay target. A `StateStoredAggregate` needs
  no change.
- The contract suites of the idempotency stores have new tests. The leased
  suite calls `abandon`, `confirm`, `renew`, and `reconcile` with a stale
  receipt while a successor owns the key. If a leased adapter fails one of
  them, make that operation compare the token, not only the key. The
  transactional suite has one test of concurrent claims. If two `run` calls
  of the environment can stay open at once, each in its own transaction,
  declare `providesOverlappingRuns: true` on the harness. Without the
  declaration, the suite marks the test skipped, and an assertion that the
  suite skips no test fails.
- The stale-writer proofs of the repository contract suites check the
  conflict itself. Its reason must be `stale_version`, and its
  `actualVersion` must be the version that the other writer committed. The
  rejection must be retryable. If the proof reports `version_unchanged`, the
  version read of the adapter answers from the snapshot of the transaction.
  Make `currentVersion` read the current row, for example with
  `SELECT ... FOR SHARE`. If the proof reports a conflict that is not
  retryable, search `mapError` for an error that wraps the conflict and
  states `retryable: false`. Return the conflict unchanged. See
  [The flush and the OCC contract](./repository.md#the-flush-and-the-occ-contract).
- A `CommitError` has the field `commitOutcome`. Search for handlers that
  retry on `CommitError` or on `COMMIT_FAILED`. Let them run the command
  again only when `commitOutcome` is `"not-committed"`, or when the command
  is idempotent. With `"unknown"`, the writes can be durable, and the
  message now says so. Do not match the message text: match the field.
  A custom `TransactionScope` that knows that its failed commit left nothing
  durable states it with a `commitOutcome: "not-committed"` property on its
  rejection. Without the property, the outcome is `"unknown"`, also for a
  retryable rejection. Check each custom `isRetryable` too: it must accept
  only a failure that proves that the transaction did not commit. Code that constructs a `CommitError` passes
  the outcome as the second argument. See
  [The commit outcome](./unit-of-work.md#the-commit-outcome).
- The default classifier of `RetryingTransactionScope` lets the nearest
  `retryable` marker in the cause chain decide. In 2.2.0, one retryable
  error anywhere in the chain was sufficient. Search for errors of your
  own that wrap a retryable cause. If the wrapper states `retryable: false`,
  or extends a kit error and passes no `retryable`, the scope no longer runs
  the work again. Pass `retryable: true` where a retry is correct, or keep
  the wrapper free of a marker. Replace `someChainRetryable` in your own
  retry loops with `nearestRetryableMarker(error) === true`, so they follow
  the same rule. See
  [Retry classification](./result-vs-throw.md#retry-classification).
- `CommitError` and `RollbackError` take `retryable` from their cause. A
  `CommitError` is retryable only when its `commitOutcome` is
  `"not-committed"` and the cause is retryable. A sink of the outbox or a
  deadline handler that runs a unit of work needs no classifier for them:
  a commit that failed with a retryable conflict is transient and counts no
  attempt. Remove a custom `classifyFailure` that existed only to read the
  cause of these two errors.
- `DispatchTrackingOutbox.markFailed` takes the record that `getPending`
  returned, in place of its `dispatchId`. The compiler reports each old call
  and each old adapter. Pass the record: `markFailed(record, failure)`. In a
  call that the compiler does not check, the id in place of the record throws
  a `TypeError` in `InMemoryOutbox`. Add the same check to a custom adapter.
  Without the check, the adapter finds no record for that report and counts
  no attempt. An
  adapter reads `record.dispatchId`. `OutboxRecord` has the new optional field
  `claimToken`. A custom adapter whose `getPending` claims must set a new
  token for each claim of a record. Its `markFailed` must ignore a report
  whose token is not the token of the newest claim of the record: such a
  report counts no attempt and dead-letters nothing. A SQL adapter needs a
  column for the token, for example a count of the claims of the record. The
  outbox contract suite has a test for this rule, for a harness that declares
  `claimsOnGetPending` and `providesClaimExpiry`. One suite test changed: after
  a requeue, it reports the failures with the record of the new claim.
  `InMemoryOutbox` does not claim, so it sets no token.
- A custom outbox adapter whose `getPending` claims has a new suite test, for
  a harness that declares `claimsOnGetPending`. A failure report with a token
  from before a requeue must count no attempt. Change `requeueDeadLetters`: it
  must end each claim of the record, for example with an increment of the
  count of its claims.
- A custom outbox adapter whose `getPending` claims has one more new suite
  test, for a harness that declares `claimsOnGetPending` and
  `providesClaimExpiry`. A failure report for the newest claim of a record
  must count after the end of that claim. Make `markFailed` compare the token
  only. Do not compare the end of the claim with the clock.
- The outbox contract suite has a new test for a harness that declares
  `claimsOnGetPending`: "getPending holds back a later record of a source
  while a claim holds an earlier record". The port now states the rule: a
  poll must return a record only together with each earlier pending record of
  the same event source. If the test fails, your adapter gives a later event
  of an aggregate to a second dispatcher while the first dispatcher holds the
  earlier event. Change the claim statement: it must skip each record whose
  source has an earlier record that is pending and claimed. If the statement
  skips locked rows, it must skip the later records of each skipped row too.
  The suite has no test for that case, and it runs the polls of its test one
  after the other. Two polls at the same time can each miss the claim of the
  other poll, for example when a statement reads its snapshot before the
  other poll commits. Serialize the claims of an outbox, for example with one
  lock for each poll. Then test concurrent polls in the suite of your adapter.
- `DispatchTrackingOutbox.markFailed` takes a failure report in place of the
  error: `markFailed(record, { error, redeliveryDelayMs }, context?)`. The
  type of the report is `FailedOutboxDelivery`. The compiler reports each old
  call. It does not report an old adapter, because a parameter of the type
  `unknown` accepts the report. Change each custom adapter:
  - Read the error from `failure.error`.
  - If `failure.redeliveryDelayMs` is not a finite number of at least `0`,
    reject the call and count no attempt.
  - While the record stays pending, hold it back for
    `failure.redeliveryDelayMs`. Measure the delay with the clock of the
    store, from the moment of the count. A poll must not return the record
    before the delay ends. It must hold back the later records of that
    source too, and it must return the records of the other sources. A
    record that the poll holds back must not count against the limit of the
    poll.
  - At a requeue, end the delay.

  A SQL adapter needs a column for the time at which the delay ends. The
  outbox contract suite has a test for each rule. One test waits in real time
  for a delay of 1 ms, so the outbox of the harness must use a clock that
  runs. If your code calls `markFailed` and needs no delay, pass
  `redeliveryDelayMs: 0`.
- `DispatchTrackingOutbox` has the new required method
  `postpone(record, { redeliveryDelayMs }, context?)`, and each record of
  `getPending` has the new required count `postponements`. A custom tracking
  adapter does not compile until it has both. Make these changes:
  - Keep a postponement count for each record. A SQL adapter needs a column
    for it, with the default `0`. Return the count as `postponements` on each
    record of `getPending`.
  - In `postpone`, add 1 to the postponement count of a pending record and
    hold back the record for `postponement.redeliveryDelayMs`, with the rules
    of the delay of `markFailed`. Do not change the attempt count, and never
    move the record to the dead letters. For an id that is not pending, do
    nothing.
  - If `postponement.redeliveryDelayMs` is not a finite number of at least
    `0`, throw and count nothing.
  - Keep the postponement count in `markFailed`. Set it to `0` in
    `requeueDeadLetters`.
  - If the adapter claims its records, accept a postponement only with the
    `claimToken` of the newest claim of the record. End that claim, so that
    the record returns after the delay and not after the claim.

  The outbox contract suite has a test for each rule, and it names an adapter
  without `postpone`.
- `DispatchTrackingOutbox` has the new required method
  `moveToDeadLetters(record, { error }, context?)`. A custom tracking adapter
  does not compile until it has the method. Make these changes:
  - Move a pending record to the dead-letter set, whatever its attempt count.
    Add 1 to the attempt count, record the error as `markFailed` does, and
    return the dead-letter record. A SQL adapter can use the statement of
    `markFailed` without the test of the attempt ceiling.
  - For an id that is not pending, do nothing and return `undefined`.
  - If the adapter claims its records, accept the call only with the
    `claimToken` of the newest claim of the record, as `markFailed` does.
  - Make sure that `deadLetters`, `requeueDeadLetters`, and `markDispatched`
    make no difference between this dead letter and a dead letter of
    `markFailed`.

  The outbox contract suite has a test for each rule, and it names an adapter
  without `moveToDeadLetters`.
- `OutboxDispatcher` passes a redelivery delay with each failure report. The
  new option `redeliveryDelayMs` (default 1 second) is the delay after the
  first counted failure of a record. The delay doubles for each earlier
  attempt of the record, up to the new option `maxRedeliveryDelayMs`
  (default 1 hour). The constructor throws a `RangeError` when
  `redeliveryDelayMs` is above `maxRedeliveryDelayMs`. Check these points:
  - A record whose delivery failed returns later than before. A test that
    waits for a retry or for a dead letter can set `redeliveryDelayMs: 0`.
  - After a counted failure, `drainOnce` returns `"stopped"` one time. A
    later call before the end of the delay does not get the record, and it
    can return `"drained"`.
  - The failure backoff of `run` (`baseDelayMs`, `maxDelayMs`) no longer
    reads the attempts of the failed record. It grows one step for each
    failed cycle. A plain `Outbox` gets no redelivery delay, so the failure
    backoff is its only pace.
  - A tracking outbox must return `attempts` on each pending record, as the
    outbox contract suite requires. Without a valid count, the dispatcher
    reports a `TypeError` through `onDispatchError` and counts no attempt.
- With a tracking outbox, a failed delivery of `OutboxDispatcher` holds back
  only its source, and a transient failure postpones the record. The pass
  skips the later records of the source in the batch and delivers the
  records of the other sources. After the batch, the outbox holds back the
  source for the redelivery delay. The pass ends at the second failed
  delivery in a row. With a
  plain `Outbox`, the first failed delivery ends the pass as before. Check
  these points:
  - After a transient failure, the dispatcher calls `postpone`. The record
    returns after a delay that starts at `redeliveryDelayMs`. The delay
    doubles for each earlier postponement of the record, up to the new
    option `maxTransientRedeliveryDelayMs` (default 30 seconds).
  - If `redeliveryDelayMs` is above 30 seconds, set
    `maxTransientRedeliveryDelayMs` to that value or to a higher value.
    Without it, the constructor throws a `RangeError`.
  - If a wrapper has `markFailed` and `deadLetters`, make it forward
    `postpone`. Without it, the constructor throws a `TypeError`.
  - One pass can report more than one failed delivery to `onDispatchError`
    and to the outbox. A test that expects the end of the pass at the first
    failed delivery must change.
  - `drainOnce` returns `"stopped"` for each pass in which a delivery failed,
    also when the pass delivered every other record.
  - With `redeliveryDelayMs: 0`, the next poll of the pass returns the failed
    record, and the pass delivers it again. A record that fails each time
    gets two attempts in a pass that has no other pending record.
  - Make sure that a custom outbox returns `source` on each pending record,
    with the aggregate type and the aggregate id. The type `OutboxRecord`
    requires them. Without a valid source, the pass ends before a delivery,
    and `onPollError` gets a `TypeError`.
  - After one failed delivery whose record waits for its redelivery delay,
    `run` polls again after `pollIntervalMs`. The failure backoff starts
    after two failed deliveries in a row, and after each failure of the
    store.
  - A tracking outbox must return `postponements` on each pending record.
    Without a valid count, the dispatcher reports a `TypeError` through
    `onDispatchError` and postpones nothing.
- With a tracking outbox, `OutboxDispatcher` moves a record to the dead
  letters at its first permanent failure. It calls `moveToDeadLetters`, and
  the later records of the source flow in the same batch. Before, the record
  got each attempt up to the attempt ceiling. Check these points:
  - A failure is permanent only when `classifyFailure` returns
    `"permanent"`. The default classifier never returns it. Return
    `"permanent"` only for a failure that no retry can repair.
  - If a wrapper has `markFailed` and `deadLetters`, make it forward
    `moveToDeadLetters`. Without it, the constructor throws a `TypeError`.
  - A test that expects more than one delivery of a record with a permanent
    failure must change.
- `DispatchTrackingOutbox.getPending` returns the new type
  `TrackedOutboxRecord`, whose `attempts` is required. The compiler reports
  a custom tracking adapter whose `getPending` declares `OutboxRecord` as
  the type of its records. Declare `TrackedOutboxRecord` there, and set
  `attempts` to the count of the failure reports of the record, `0` for a
  record without a failure. A plain `Outbox` does not change.
- `maxDeliveryAttempts` defaults to 10 in `InMemoryOutbox` and
  `InMemoryDeadlineStore`. Before, the default was 5. A store that sets the
  option keeps its value. With the default redelivery delays, work that always
  fails becomes a dead letter 511 seconds after its first attempt (409 to 613
  seconds with jitter). Check these points:
  - A test that counts the failures to a dead letter with the default must
    count 10, or set the option.
  - An alert on dead letters fires later than before. If you need the dead
    letter earlier, set `maxDeliveryAttempts` or the redelivery delay options.
- `classifyDeliveryFailure`, the default of `classifyFailure`, returns
  `"unknown"` for an error whose nearest marker in the cause chain is
  `retryable: false`. Before, it returned `"permanent"`. The failure counts
  one attempt as before. Check these points:
  - An observer that reads the kind `"permanent"` from the default classifier
    now gets `"unknown"`.
  - The return type no longer has `"permanent"`. Code that compares the
    result of `classifyDeliveryFailure` with `"permanent"` does not compile.
    Name the failures that no retry can repair in that code.
  - If a failure with `retryable: false` must move work to the dead letters
    at once, return `"permanent"` for it in `classifyFailure`.
- `classifyDeliveryFailure`, the default of `classifyFailure`, reads seven
  connection codes of the platform as transient: `ECONNREFUSED`,
  `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, and
  `ENETUNREACH`. It reads the `code` property of the error and of each cause.
  Before, such a failure was unknown and counted an attempt. Check these
  points:
  - Work whose delivery fails with one of these codes does not become a dead
    letter. It stays pending until the connection works. The observers
    `onDispatchError` and `onDeliveryError` get each failure with an
    assessment of the kind `"transient"`. Alert on these reports.
  - If a failure with one of these codes must count, wrap it in an error
    with `retryable: false`. The nearest marker in the cause chain decides.
    A custom `classifyFailure` can also return `"unknown"` for it.
  - A failure without a listed code stays unknown, also `ENOTFOUND`. A sink
    adapter maps the errors of its client library to `retryable`.
- `classifyDeliveryFailure` reads an `AggregateError` as transient if each
  member is transient and no marker in its cause chain decides. Before, it was always unknown
  and counted an attempt. An `eventBusSink` rejects with such an error when two
  or more handlers fail. If this failure must count, return `"unknown"` for it
  in `classifyFailure`.
- A `DeliveryFailureClassifier` returns a `DeliveryFailureKind` or a
  `DeliveryFailureClassification`, which is an object with the kind and an
  optional `redeliveryDelayMs`. Before, it returned only the kind. A
  classifier that returns a kind does not change. Check these points:
  - Code that calls a classifier must read `kind` from an object result.
    Call the classifier through the new `assessDeliveryFailure`, and read
    `kind` from its result. The function also catches a classifier that
    throws.
  - The compiler reports an assignment of the result of a classifier to a
    `DeliveryFailureKind`. It does not report a comparison of the result
    with a kind, which is always false for an object result. So find each
    call of a classifier.
  - `DeliveryFailureAssessment` has the optional `redeliveryDelayMs`. An
    observer can read the delay that the classifier gave.
- `classifyDeliveryFailure` does not let `retryable: false` of a
  `RollbackError`, or of a `CommitError` with the outcome `"not-committed"`,
  decide. It reads the cause of such an error. Before, such an error with
  `retryable: false` was unknown in each case. Now a connection code or a
  `TimeoutError` in its cause makes the failure transient, and it counts no
  attempt. If such a failure must count, return `"unknown"` for it in
  `classifyFailure`.
- `DeadlineStore` has the required operation
  `postpone(deliveryId, until, context?)`. A custom adapter must implement
  it: `due` does not return the incarnation before `until`, the call counts
  no attempt, and `dueAt` stays. `due` now orders by the time at which each
  deadline became deliverable: its `dueAt`, or the end of its postponement
  when that is later. A SQL adapter needs a column for that time and an index
  on it.
- `DueDeadline` has the required field `postponements`. A custom adapter
  must count each `postpone` call for an incarnation, and `due` and
  `deadLetters` must return the count. A reschedule starts the count at 0,
  and a failure report keeps it. A SQL adapter needs a column for the count.
  The deadline contract suite has eleven tests for the postponement rules.
  `DeadlineProcessor` stops the pass with a `TypeError` when the store
  returns no count.
- `DeadlineProcessor` postpones each deadline whose delivery failed and that
  stays pending. The new option `redeliveryDelayMs` (default 1 second) is the
  delay after the first failed delivery. The delay doubles for each later
  failed delivery of the same deadline, up to the new option
  `maxRedeliveryDelayMs` (default 1 hour). The constructor throws a
  `RangeError` when `redeliveryDelayMs` is above `maxRedeliveryDelayMs`.
  A handler failure no longer ends the pass, and it no longer starts the
  failure backoff of `run`. So `drainOnce` returns `"drained"` after a pass
  in which a handler failed. Search for code that reads `"stopped"` as "a
  handler failed": use `onDeliveryError` for that. A failed `markFailed` now
  ends the pass at once, as a failed acknowledgement does. A deadline that
  fails as transient each time stays pending for good, so let
  `classifyFailure` report a failure that cannot heal as `"permanent"`.
- `DeadlineStore` has the new required method
  `moveToDeadLetters(deliveryId, error?, context?)`. A custom adapter does
  not compile until it has the method. Make these changes:
  - Move a pending incarnation to the dead-letter set, whatever its attempt
    count. Add 1 to the attempt count, record the error as `markFailed` does,
    keep the postponement count, and return the dead-letter record. A SQL
    adapter can use the statement of `markFailed` without the test of the
    attempt ceiling.
  - For an unknown, delivered, replaced, or dead-lettered id, do nothing and
    return `undefined`.

  The deadline contract suite has a test for each rule.
- `DeadlineProcessor` moves a deadline to the dead letters at its first
  permanent failure. It calls `moveToDeadLetters`, and `onDeadLetter` gets
  the dead letter. Before, the deadline got each attempt up to the attempt
  ceiling. Check these points:
  - A failure is permanent only when `classifyFailure` returns
    `"permanent"`. The default classifier never returns it. Return
    `"permanent"` only for a failure that no retry can repair.
  - The constructor throws a `TypeError` when the store lacks `due`,
    `markDelivered`, `markFailed`, `postpone`, or `moveToDeadLetters`. Make
    sure that each wrapper of a store forwards these methods.
  - A test that expects more than one delivery of a deadline with a
    permanent failure must change.
- `createKitPublicErrors()` registers six more kit codes:
  `IDEMPOTENCY_IN_FLIGHT`, `IDEMPOTENCY_KEY_REUSE`, `IDEMPOTENCY_CLAIM_LOST`,
  `IDEMPOTENCY_RECONCILIATION_REQUIRED`, `INVALID_DOMAIN_TRANSITION`, and
  `DOMAIN_TRANSITION_GUARD_REJECTED`. Before, they gave `INTERNAL_ERROR`.
  Check these points:
  - Remove your own `registerByCode` call for one of these codes. A second
    registration throws when you build the catalog.
  - A client or an alert that reads `INTERNAL_ERROR` or status 500 for these
    cases must change. The [table of the public
    codes](./result-vs-throw.md#public-error-views) gives each status.
- `UnitOfWork` and `IdempotentUnitOfWork` accept a new `run()` on the same
  instance as soon as the transaction of the earlier run ended. Before, a
  `run()` from `onPersisted` or from an event handler on the bus threw
  `NESTED_UNIT_OF_WORK`. Now its writes commit. Search for a handler that
  shares its instance with the use case that publishes the event, and
  construct a `UnitOfWork` of its own for it. A shared instance still rejects
  a second handler that runs at the same time. If the follow-up outlives its
  run, the next `run()` of the caller throws `NESTED_UNIT_OF_WORK`. Before,
  that `run()` succeeded. If a workaround already repeats the write of the
  handler, remove the workaround.
- The kit calls the methods of an options object or a dependency object on
  that object. Before, a class instance lost its `this`, often without an
  error. Search for a `RetryPolicy`, a `UnitOfWorkDeps`, or other kit options
  that you implement as a class. A retry, an observer, or a classifier that
  had no effect now runs.
- The integration message codec rejects a blank `messageId`, `type`,
  `aggregateType`, `aggregateId`, `correlationId`, `conversationId`, or
  `causationId`. It also rejects a version or a position that is no safe
  integer. Before, it rejected only an empty string. Search for a mapper of
  `createIntegrationMessage` that can give a blank relationship id, and omit
  the id there. A consumer rejects such a message that is already in the
  broker, so drain the queue first if a producer sent blank ids.
- `isDuplicate` of `versionedFlush` and of the root statements of
  `relationalPersistence` is now `isDuplicateIdentity`. It must return `true`
  only if the identity already exists. Before, the guide showed a check of the
  unique-violation code alone. A taken email address then gave
  `DuplicateAggregateError` with an id that no aggregate has. Do these steps:
  - Rename the property. The compiler reports each site.
  - Check the constraint of the identity, for example `users_pkey`. The
    [repository guide](./repository.md#a-duplicate-identity-and-a-taken-business-key)
    has a table of the stores.
  - Map the violation of a business key in `mapError` to an error of the
    application. Then search for a handler of `DuplicateAggregateError` or
    `DUPLICATE_AGGREGATE` that expected a taken business key.
- `createRepositoryContractTests` has a new test for a taken business key. It
  is a visible skip until the harness provides
  `createAggregateWithBusinessKeyOf`. A test that expects no skips must
  change.
- A pass of `OutboxDispatcher` remembers at most 128 times `batchSize`
  acknowledged records. Before, it remembered all of them. If your adapter
  returns a single record more than 64 batches after its acknowledgement, the
  pass can deliver the record again without an
  `AcknowledgedRecordPendingError`. Check that no poll of your adapter returns
  a record after `markDispatched` resolved.
- The snapshot recipe of the guide reconstitutes the snapshot before it reads
  the stream. Before, a snapshot with a corrupt stored version made
  `readStreamPages` throw a `RangeError`, and the aggregate stayed unloadable.
  If you copied the recipe, reconstitute the snapshot first and pass
  `restored.version` as `fromVersion`. See
  [Snapshots](./event-sourcing.md#snapshots).
- `updateEntityById` and `replaceEntityById` throw `ENTITY_ID_MISMATCH` when
  the new entity has another id, and `DUPLICATE_ENTITY_ID` when more than one
  entity has the id. Before, they returned the changed collection. Search for
  an updater that spreads input data over the entity, and leave out the `id`
  of that data.
- `InMemoryIdempotencyStore`, `InMemoryLeasedIdempotencyStore`,
  `InMemorySnapshotStore`, and `InMemoryDeadlineStore` reject an outcome, a
  state, or a payload that is not plain data with a `TypeError`. Before, they
  dropped the methods of a class instance without an error. Search for a
  handler that returns a `Result` or a value object with methods through
  `withIdempotentCommit` or `IdempotentUnitOfWork`, and map it to plain data
  in the handler. The contract suites of these ports now also write a class
  instance. An adapter that stores JSON passes when it calls `assertJsonSafe`
  before it writes.
- A deadline store must reject a `dueAt` (`schedule`), an `until`
  (`postpone`), and a `now` (`due`) that is not a valid `Date`, and a snapshot
  store must reject such a `snapshotAt` (`save`). The call rejects with a
  `TypeError` before it reads or writes. In a custom adapter, call `assertValidDate(value, subject)` for each
  of them first. The contract suites check the rule. `InMemoryDeadlineStore`
  kept such a deadline without an error before and never returned it. So a
  test with a wrong date calculation can now fail.
- An outbox and a deadline store keep the text of `lastErrorText(error)` as
  `lastError`: the name and the message of the error. `InMemoryOutbox` kept the
  message only. Make these changes:
  - Search for an alert, a query, or a test that compares the `lastError` of an
    outbox record. The text `boom` is now `Error: boom`, and the text `unknown`
    is gone: a dead letter without a reported error has no `lastError`.
  - In a custom `DispatchTrackingOutbox` or `DeadlineStore`, store
    `lastErrorText(error)`. If it returns `undefined`, keep the stored text, for
    example with `last_error = coalesce($2, last_error)`. In
    `requeueDeadLetters`, clear the text.

  The two contract suites have a test for each rule.
- A pass of `DeadlineProcessor` ends after the batch in which it reaches 10000
  failed deadlines, and `drainOnce` returns `"stopped"`. Before, the pass
  continued until nothing was due. `run` needs no change. If you call
  `drainOnce` from a schedule, the deadlines that are still due wait for the
  next tick.
- `captureAggregateSnapshot` throws `SNAPSHOT_WITH_PENDING_EVENTS` for an
  aggregate with pending events. Search for a capture before the commit or
  inside `run()`, and move it after the commit. A test that captures a new
  aggregate builds it with `reconstituteAggregateFromHistory` instead.
- `AggregateSnapshot` has the new optional field `lastEventId`, so that a load
  detects a snapshot whose events the stream does not have. Make these changes:
  - In a custom `SnapshotStore` that maps the fields, store `lastEventId`, and
    leave it out on `load` when it is absent. The contract suite checks both.
  - In a copy of the snapshot recipe, pass `fromEventId: snapshot.lastEventId`
    to `readStreamPages`. Without it, the load makes no check.
  - In a point-in-time read, also discard the snapshot when `read.reason` is
    `diverged`.
  - Code that builds an `UnreachableStreamPages` value adds the `reason`.
  - The load now also reads the event at the snapshot version. If your store
    cannot decode that event, the load fails with the error of the store.
    Before, the snapshot hid such an event. Search for a decoder that no longer
    accepts an event type or a version that your streams still hold, and add
    it again. A replay from zero needs it too.
  - A snapshot without the field loads without the check. To check every
    aggregate, delete all snapshots one time after the upgrade. See
    [A snapshot of a diverged history](./event-sourcing.md#a-snapshot-of-a-diverged-history).
- `createOutboxContractTests` has three new tests of the source rules. If a
  custom outbox adapter now fails, its `add` accepts a conflict that the port
  forbids. Compare the stored `commitSize`, the source head, and, for a known
  `eventId`, the stored source and position before you write. See
  [the outbox guide](./outbox.md).
- `classifyFailure` can answer `pausesWorker: true` next to
  `redeliveryDelayMs`. `OutboxDispatcher` and `DeadlineProcessor` then deliver
  nothing until the delay ends. No change is necessary. If all the deliveries
  of a worker go to one receiver that limits the rate, add the property.
  `drainOnce` has the new result `"paused"` for a call during such a pause. If
  you declare its result type yourself, use the new type `DrainOutcome`. See
  [Pause for a throttled receiver](./outbox.md#pause-for-a-throttled-receiver).
- `INVALID_MONEY` states only that a value from outside is not valid. A defect
  of the application is now a `KitWiringError`, so the client gets status 500
  and not 422. Before, each of these cases threw `InvalidMoneyError`:
  - An invalid scale throws `INVALID_MONEY_SCALE`. This applies to the scale of
    a resolver, the `scale` option of `parseMoneyInput` and
    `tryParseMoneyInput`, and the target of `rescaleMoney`.
  - A value that is not `Money` throws `INVALID_MONEY_ARGUMENT` in
    `moneyToDto`, `moneyToSnapshot`, `moneyToDecimalString`, `formatMoney`, and
    a formatter.
  - An amount above `Number.MAX_SAFE_INTEGER` throws
    `MONEY_SNAPSHOT_LIMIT_EXCEEDED` in `moneyToSnapshot`.

  `parseMoneyInput` throws `UNKNOWN_CURRENCY` when the scale is `undefined` or
  `null`, for example after a lookup of an unknown currency.

  Search for a `SnapshotModel`, a fold, or a decoder that passes a stored scale
  to `parseMoneyInput` or `rescaleMoney`. Use `moneyFromDto` for the stored
  value. Otherwise a corrupt scale no longer gives `SNAPSHOT_CORRUPTED`.

  Search for code that catches `InvalidMoneyError` or `DomainError` around
  these functions. `currencyScaleFromRecord` now throws at its call when an
  entry has an invalid scale. If your scales come from a file or from the
  environment, convert them to numbers. See [Errors](./money.md#errors).
- A leased idempotency store releases the key after a failed commit only if the
  scope calls the new hook `onNotCommitted` from the transactional options, with
  the callback and the value that it resolved with. If your `TransactionScope` knows of
  a rollback at the commit, for example after a serialization failure, add the
  call. Otherwise the next attempt of a `RetryingTransactionScope` meets the key
  of the attempt before it and rejects with `IdempotencyInFlightError`. Do not
  add the call for a commit with an unknown outcome. See
  [The staged crash window](./idempotency.md#the-staged-crash-window).
- `DeadlineProcessor` has the new option `maxTransientRedeliveryDelayMs` (default
  30 seconds), as `OutboxDispatcher` has. It is the ceiling for the redelivery
  delay after a transient failure. Before, that delay grew up to
  `maxRedeliveryDelayMs`, so a deadline waited for up to 1 hour after an outage.
  `maxRedeliveryDelayMs` stays the ceiling after a counted failure. Check these
  points:
  - If you set `redeliveryDelayMs` above 30 seconds, the constructor throws a
    `RangeError`. Set `maxTransientRedeliveryDelayMs` to that value or to a
    higher value.
  - If you set `maxRedeliveryDelayMs` below 30 seconds, for example for a delay
    that does not grow, set `maxTransientRedeliveryDelayMs` to the same value.
  - A custom `DeadlineStore` must return `attempts` as an integer too, and not
    as the string that some SQL drivers give for a `bigint` column. Otherwise
    the first failed delivery stops the pass with a `TypeError`.
  - If your handlers fail slowly in an outage, for example with a timeout, set a
    higher ceiling. Otherwise the failing deadlines can delay the healthy ones.
    See [the deadlines guide](./deadlines.md).
- `DispatchTrackingOutbox` has the new required method
  `releaseClaims(records, context?)`. `OutboxDispatcher` calls it for the
  claimed records that it did not hand to the sink, so that they do not wait
  for the end of their lease. Check these points:
  - A custom tracking adapter does not compile until it has the method. If its
    `getPending` does not claim, the method does nothing.
  - If the adapter claims its records, end the claim of each record. Do this
    only for the `claimToken` of the newest claim, and only for a pending
    record. Count nothing, and keep the redelivery delay.
  - If a wrapper has `markFailed` and `deadLetters`, make it forward
    `releaseClaims`. Without it, the constructor of the dispatcher throws a
    `TypeError`.
  - `onPollError` also gets the error of a failed release, and `drainOnce()`
    then returns `"stopped"`.

  The outbox contract suite has a test for each rule, and it names an adapter
  without `releaseClaims`. See
  [the outbox guide](./outbox.md#end-the-claims-of-records-without-a-delivery).
- `DispatchTrackingOutbox` has the new required property `claimLeaseMs`, the
  time in milliseconds that a claim of `getPending` lasts. `OutboxDispatcher`
  ends a batch before its claims end. Before, a batch that lasted longer than
  the lease reached the sink two times when a second dispatcher ran. Check these
  points:
  - If you use `PgOutbox` with `claim`, `leaseMs` must be greater than
    `deliveryTimeoutMs` + 2 * `storageTimeoutMs` of the dispatcher, 90 seconds with
    the defaults. Otherwise the constructor of the dispatcher throws a
    `RangeError`. Increase the lease, or decrease the timeouts.
  - A custom tracking adapter must state its lease. If its `getPending` does not
    claim, state `undefined`. If no clock ends its claims, state `Infinity`.
  - If a wrapper has `markFailed` and `deadLetters`, make it forward
    `claimLeaseMs`. Without it, the constructor of the dispatcher throws a
    `TypeError`.

  The outbox contract suite has a test for the property. See
  [the outbox guide](./outbox.md#choose-the-lease-of-a-claim).
