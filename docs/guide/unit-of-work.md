# Unit of Work

`UnitOfWork` is the write boundary for an application operation. It opens one
transaction, gives the use case repositories bound to that transaction, and
commits aggregate state and events together.

The important part is not the class name. It is the ownership rule: the use
case makes domain decisions, then registers `add`, `update`, or `remove`. The
repository adapter does not write early, and the aggregate does not carry a
database baseline.

A use case that can run a second time for the same command needs
`IdempotentUnitOfWork` in the place of `UnitOfWork`. This applies to each
message handler and to each HTTP command with an `Idempotency-Key`. See
[Choose the unit of work for an entry point](./idempotency.md#choose-the-unit-of-work-for-an-entry-point).

## The commit sequence

One successful `run()` follows this order:

1. Open `TransactionScope.transactional(...)`.
2. Build the transaction-bound read adapters and a fresh identity map.
3. Run the use case. Each `add`, `update`, or `remove` stamps the pending
   events of its aggregate and registers the write.
4. Make sure that every tracked aggregate is valid. Freeze each write receipt.
5. Call each repository definition's `flush` in registration order.
6. Write the exact registered event batches to the outbox in the same
   transaction.
7. Commit the transaction.
8. Acknowledge exactly those event batches on the aggregates.
9. Run the optional post-commit observer and in-process event bus.

One instance runs one transaction at a time. A `run()` on the same instance
during steps 1 to 7 throws `NESTED_UNIT_OF_WORK`. After step 7 the instance is
free.

An event handler that writes a follow-up is an operation of its own. Construct
a new `UnitOfWork` for it from the same dependencies. The follow-up has its own
transaction: if it fails, the first commit stays. Do not share the instance of
the use case with its handlers:

- The event bus runs the handlers of one event in parallel. On a shared
  instance, the second handler gets `NESTED_UNIT_OF_WORK`, and only
  `onPublishError` reports it.
- A follow-up can outlive the run that caused it, for example after
  `postCommitTimeoutMs`. On a shared instance, the next `run()` of the caller
  then gets `NESTED_UNIT_OF_WORK`.

Write a follow-up that records events in an event handler, not in
`onPersisted`. The kit awaits `onPersisted` before it publishes the events of
the run. The events of a follow-up from `onPersisted` thus reach the bus before
the events that caused them.

If any step through the outbox write fails, the transaction rolls back and no
event is acknowledged. A retry starts a fresh unit of work, reloads the
aggregate, and applies the command again.

### Do not start a run inside a run

The check for `NESTED_UNIT_OF_WORK` covers one instance. If the callback of
`run()` starts a `run()` on a second instance, no error occurs. The inner run
has its own transaction and commits alone:

- If the outer run fails after that commit, the inner writes stay.
- If the outer run is retried, the inner run writes again. For a payment, that
  is a second payment.
- The inner run can wait for a lock or for a pool connection that the outer run
  holds.

Use one of these instead:

- If the writes must commit together, do them in one `run()`.
- If the second write is a consequence of the first, do it after the commit, in
  an event handler or through the outbox.
- If the inner write must stay when the outer run fails, for example an audit
  record, use an [`IdempotentUnitOfWork`](./idempotency.md#with-a-unit-of-work)
  for the inner run. Derive its key from the operation, not from the attempt. A
  retry of the outer run then gets the stored result, and the inner run does not
  write again.

[Design Decisions](./design-decisions.md#the-nesting-check-covers-one-instance)
tells why the kit does not detect this case.

### Reads do not see registered writes

Durable I/O happens at step 5, after the use case returned. A repository
query inside the use case therefore reads the storage state from before the
run. `findById` is the exception: the identity map returns the tracked
instance for an id the run already knows, including an aggregate that
`add(...)` registered. A secondary-key finder such as `findByEmail` has no
identity-map cover, because the map keys by class and id only. When a use
case adds an aggregate and then queries it by a secondary key in the same
`run()`, the finder returns `undefined`. Branch on the tracked instance you
already hold instead of re-reading it, and protect uniqueness with a
database constraint. A violating `add` or `update` then fails at flush, and
the driver error reaches `mapError`. Map it there to an error of the
application, for example `EmailAlreadyTakenError`. Only an `add` whose id
already exists is `DuplicateAggregateError`. See
[A duplicate identity and a taken business key](./repository.md#a-duplicate-identity-and-a-taken-business-key).

## Wiring a repository

A repository definition has six parts:

- The application supplies a repository port to `defineRepository`.
- The aggregate class is the identity-map key.
- The adapter owns a `PersistenceModel`. It reads the aggregate through its
  plain state, `order.plainState`; see
  [Aggregates -> Reading State from Outside](./aggregates.md#reading-state-from-outside).
- `create` builds the transaction-bound read adapter.
- `flush` performs the registered write.
- `mapError` translates a failed flush into an application-facing
  `InfrastructureError`.

Physical removal is opt-in, and so is an append-only port.

For an aggregate that a root row and child tables store,
`relationalPersistence` gives the `PersistenceModel` and the `flush`. See
[Repository -> A root row and child tables](./repository.md#a-root-row-and-child-tables).

```ts
import {
  defineRepository,
  InfrastructureError,
  type PersistenceModel,
  type Repository,
  type RepositoryTracking,
  UnitOfWork,
} from "@shirudo/ddd-kit";

type OrderRow = {
  readonly state: OrderState;
  readonly version: number;
};

type OrderChange = OrderRow | undefined;

interface ForStoringOrders extends Repository<Order, OrderId> {}

const orderPersistence: PersistenceModel<
  Order,
  OrderRow,
  OrderChange
> = {
  capture: (order) => ({
    state: order.plainState,
    version: order.version,
  }),
  changes: (baseline, order, lifecycle) => {
    const current = {
      state: order.plainState,
      version: order.version,
    };

    return lifecycle === "loaded" && deepEqual(baseline, current)
      ? undefined
      : current;
  },
  isEmpty: (change) => change === undefined,
};

const orderRepositoryDefinition = defineRepository<ForStoringOrders>()({
  aggregate: Order,
  persistence: orderPersistence,
  physicalRemoval: true,
  create: (tx: DrizzleTx, tracking: RepositoryTracking<Order>) =>
    new DrizzleOrderReadAdapter(tx, tracking),
  flush: async (tx: DrizzleTx, write) => {
    switch (write.intent) {
      case "add":
        await insertOrder(tx, write);
        return;
      case "update":
        await updateOrder(tx, write);
        return;
      case "remove":
        await removeOrder(tx, write);
        return;
    }
  },
  mapError: (error, write) => {
    if (error instanceof InfrastructureError) return error;
    return new OrderStoreUnavailableError(write.aggregateIdentity, error);
  },
});

const deps = {
  scope: drizzleScope,
  outbox: drizzleOutbox,
  bus: eventBus,
  repositories: {
    orders: orderRepositoryDefinition,
  },
};
```

The explicit type is the full application port. The adapter returned by
`create` implements only its non-lifecycle methods. It can be a larger concrete
class, but its extra methods do not become application API. `UnitOfWork` supplies
`add`, and supplies `update` unless the definition sets `appendOnly: true`. It
supplies `remove` when both the port and definition opt into physical removal.
An adapter method with one of those names is never called through the facade.
See [Defining the adapter boundary](/guide/repository#defining-the-adapter-boundary)
for the append-only shape.

Only the helper-created definition is accepted. An unbranded object fails with
`INVALID_REPOSITORY_DEFINITION`, including for JavaScript callers. The
compiler rejects it first. It also rejects a definition whose aggregate events
the outbox does not accept. And it rejects a definition whose transaction
context does not accept the context of the scope. The error names the violated
constraint, for example:

```text
Property '"UnitOfWork: the outbox must accept the definition's aggregate events"' is missing in type ...
```

This is deliberate. A write method cannot accidentally issue SQL before the
rest of the operation is ready, forget event collection, or use a different
transaction.

`mapError` runs only when `flush` fails. It must preserve a deliberate kit
`InfrastructureError` and translate every database-specific error into one of
the application's infrastructure errors. The mapper is part of the adapter
contract, not a catch-all in the use case.

## Use cases: decide first, register last

Creating and updating are intentionally different operations:

```ts
const orderId = await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = Order.place(newOrderId(), customerId, items);

  repositories.orders.add(order);
  return order.id;
});
```

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);

  order.confirm();

  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

`add` means that the aggregate is new in this operation. `update` means that
this operation loaded the exact instance. The call site shows this distinction.
The adapter and aggregate do not infer it from `version`.

`update` and `remove` also state the version that the decision used.
`versionAtLoad` is the value for a use case that decides only on the state
that it loaded. A use case that carries the decision of a person passes the
version that the person saw. See
[Concurrency -> The version that the caller saw](./concurrency.md#the-version-that-the-caller-saw).

Call the registration method last. After a successful `add`, `update`, or
`remove`, the aggregate is sealed for that run. A later version change, event
change, or adapter-capture change throws `AGGREGATE_TRACKING` and rolls
the transaction back. The guard runs before the flush, after the flush, and
after the outbox write, because an asynchronous adapter can yield to other
work while the transaction is still open. The last run also covers a loaded
aggregate without a write: if it changed, the commit fails with
`UNREGISTERED_CHANGES`. A change of a registered aggregate always fails with
`AGGREGATE_TRACKING` and the reason `mutated_after_registration`, also
while the outbox write runs.

Registration closes when the flush starts. Work that the callback did not
await can call `add`, `update`, or `remove` later. Until the last check before
the commit, after the outbox write, that call throws `AGGREGATE_TRACKING`
with the reason `registered_during_flush`, and the run fails before it
commits, also when the caller swallows the error. A repeat of a write that is
already registered for the same, unchanged instance stays a no-op. If the
expected version of that repeat fails its check, the repeat throws, and the
run fails the same way. After the
last check, a call throws `TRANSACTION_CLOSED`: the transaction can no
longer take the write, and a caller that swallows the error loses it. Await
every repository call inside the `run()` callback.

## Event stamps

`add`, `update`, and `remove` stamp the pending events of their aggregate
before they register the write. A stamp is the event id, the stamp time, and
the metadata. The flush and the outbox therefore receive stamped events. The
unit of work stamps an event once and keeps a stamp that the event already
has.

Without `eventStampFactory`, the unit of work uses `createDomainEventFactory()`:
a time-ordered UUID v7 from Web Crypto random bits and the system clock. Name
your own factory once in the dependencies, and pass the metadata of the
request with the run:

```ts
const uow = new UnitOfWork({
  ...deps,
  eventStampFactory: createDomainEventFactory({ clock: requestClock }),
});

await uow.run(
  async ({ repositories }) => {
    const order = await repositories.orders.getById(orderId);
    order.confirm();
    repositories.orders.update(order, { expectedVersion: versionAtLoad });
  },
  { stampOptions: { metadata: { correlationId: request.correlationId } } },
);
```

Call `stampPendingEvents(aggregate, factory)` before the write only when the
metadata depends on the concrete event, for an import, or for a test that
needs fixed ids. See
[Aggregates decide and the commit stamps](/guide/design-decisions#aggregates-decide-and-the-commit-stamps).

## Read adapters and the identity map

Every successful load returns the result of `tracking.trackLoaded`:

```ts
class DrizzleOrderReadAdapter {
  constructor(
    private readonly tx: DrizzleTx,
    private readonly tracking: RepositoryTracking<Order>,
  ) {}

  async findById(id: OrderId): Promise<Order | undefined> {
    const cached = this.tracking.identityMap.get(Order, id) as
      | Order
      | undefined;
    if (cached) return cached;

    if (this.tracking.identityMap.isDeleted(Order, id)) {
      return undefined;
    }

    const row = await loadOrderRow(this.tx, id);
    if (!row) return undefined;

    const order = Order.reconstitute(id, row.state, row.version);
    return this.tracking.trackLoaded(order);
  }

  async getById(id: OrderId): Promise<Order> {
    const order = await this.findById(id);
    if (!order) {
      throw new AggregateNotFoundError({
        identity: { aggregateType: "Order", aggregateId: id },
      });
    }
    return order;
  }
}
```

The map enforces one object per aggregate class and id for the duration of the
operation. This is a correctness rule, not just a cache: event batches and
write receipts are bound to object identity. A removed identity stays
tombstoned until the attempt ends. After that, a view of the map that an
adapter kept answers empty.

Two loads of one id can overlap, for example
`Promise.all([findById(id), findById(id)])`. Both pass the identity-map check
and hydrate. `trackLoaded` returns the first tracked instance to both, so
return its result, not the hydrated argument. An `add` of a second instance
with a tracked identity throws `AGGREGATE_TRACKING` with the reason
`identity_already_tracked`.

The facade guards the other members of the adapter. A member that returns the
adapter itself, for example a fluent `lockForUpdate(): this`, returns the
facade, so a chained `add` still goes through the Unit of Work. A promise from
an adapter member reaches the caller unchanged. The adapter defines no `add`,
`update`, or `remove` of its own, so a raw adapter that leaves the facade, for
example in a resolved promise, can only read. After `run()` settles, a member
read throws `TRANSACTION_CLOSED`.
A language probe such as `then` or `constructor` does not.

The facade has the own properties that the adapter has at the start of the
run. A tool that prints the object behind the facade can print the facade
without them. `console.log` and `util.inspect` in Node are such tools, and a
debugger can be one. Print `Object.keys(repository)` to see the field names.

Application code cannot access the raw transaction or the tracking capability.
The `UnitOfWorkContext` contains only `repositories` and the optional
cooperative-cancellation `signal`. That keeps infrastructure details out of
the use case and removes the old registration escape hatch.

## What a flush receives

`flush` receives an immutable `AggregatePersistenceWrite`:

```ts
interface AggregatePersistenceWrite<TAggregate, TChangeSet> {
  readonly intent: "add" | "update" | "remove";
  readonly aggregateIdentity: AggregateIdentity<TAggregate["id"]>;
  readonly expectedVersion: Version | undefined;
  readonly version: Version;
  readonly changes: {
    readonly value: TChangeSet;
    readonly empty: boolean;
  };
  readonly events: ReadonlyArray<PendingDomainEvent>;
}
```

The receipt object, its `changes` envelope, and its event array are frozen.
`TChangeSet` remains adapter-owned, so `PersistenceModel.changes` must return a
copied or immutable value rather than a mutable reference into the
aggregate. The Unit of Work cannot safely deep-freeze arbitrary database
driver values.

For `add`, `expectedVersion` is absent. For `update` and `remove`, it is the
version captured when the adapter loaded the aggregate. `version`, `changes`,
and `events` describe the exact moment the use case registered its intent.

Do not read mutable state from the aggregate during flush. The aggregate is
intentionally absent from the receipt. Use `write.changes` for state storage
and `write.events` for an event stream. Use `write.expectedVersion` in the
optimistic-concurrency predicate.

An empty state change does not imply an empty commit. An event-only decision
still needs its outbox or event-stream write. Conversely, a state-only change
can have an empty event batch.

## Atomicity and external effects

Only persistence work belongs in `flush`. The aggregate row or stream append,
physical removal, and outbox write share the transaction.

Do not send email, capture a payment, upload a file, or call a webhook inside
`run()`. A remote call cannot participate in the database transaction and can
succeed even when the database rolls back.

Record the decision as a domain event and let the outbox trigger the external
effect after commit:

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const booking = await repositories.bookings.getById(bookingId);

  booking.requestPayment(paymentId);
  repositories.bookings.update(booking, { expectedVersion: versionAtLoad });
});
```

Here, an effect is observable work outside the domain decision. Examples
include a network request, database write, message delivery, timer, or file
operation. The aggregate decides the required action. The application shell
runs the effect with timeouts, cancellation, retries, and observability.

## Cancellation

Pass an `AbortSignal` as the second argument:

```ts
await new UnitOfWork(deps).run(
  async ({ repositories, signal }) => {
    const order = await repositories.orders.getById(orderId);
    order.confirm();

    if (signal?.aborted) throw signal.reason;
    repositories.orders.update(order, { expectedVersion: versionAtLoad });
  },
  { signal: AbortSignal.timeout(5_000) },
);
```

An already-aborted signal prevents the transaction from opening. During the
operation, cancellation is cooperative: the callback can poll the signal and
the transaction scope receives it. If the driver or scope honors the signal, a
database query stops early. Also configure database statement and transaction
timeouts as hard ceilings.

## Errors and retries

The most useful failures are intentionally specific. A name in capitals is the
code of a `KitWiringError`:

| Error | Meaning |
| --- | --- |
| `AGGREGATE_TRACKING` | invalid add/update/remove lifecycle or mutation after registration |
| `UNREGISTERED_CHANGES` | a loaded aggregate changed but the use case never called `update` |
| `ConcurrencyConflictError` | the adapter's expected-version predicate lost a race |
| `ExpectedVersionMismatchError` | the caller expects another version than the one that this unit of work loaded |
| `DuplicateAggregateError` | an `add` collided with an existing identity |
| `INVALID_REPOSITORY_ADAPTER` | a repository factory returned no adapter object, or an adapter that defines `add`, `update`, or `remove` |
| `CommitError` | work completed, and the transaction scope then rejected: a step after the work (such as the outbox write) failed and the rollback succeeded, or the commit failed. `commitOutcome` says if the writes can be durable |
| `RollbackError` | a step inside the transaction failed (the work, or a step after it such as the outbox write) and the scope reported a different rollback failure |
| `NESTED_UNIT_OF_WORK` | `run()` was called while the transaction of another run on the same instance was open |
| `TRANSACTION_CLOSED` | a leaked context or tracking capability was used after close |

Do not catch a concurrency conflict and continue inside the same `run()`. The
identity map still holds the stale instance. Retry the whole application
operation with a new `UnitOfWork`, reload, and apply the command again.

### After a failed run

Discard each loaded aggregate instance and load it again. Its state holds
decisions that the store does not have.

A new instance that no commit stored has nothing to load. Create it inside the
callback of `run()`, so that each attempt builds its own. If the
[commit outcome](#the-commit-outcome) is `"not-committed"`, you can also `add`
the same instance again: it keeps its pending events and their ids. If the
outcome is `"unknown"`, read the store first, because it can already hold the
aggregate.

### The commit outcome

A `CommitError` does not always mean that nothing committed. The connection
can fail after the scope sent the commit. The database then possibly
committed, and only the answer got lost. Read `commitOutcome` before you run
the command again:

| `commitOutcome` | Meaning | What to do |
| --- | --- | --- |
| `"not-committed"` | No write of the unit of work is durable. | A new attempt is safe. `retryable` tells if a new attempt can succeed. |
| `"unknown"` | The scope did not state how the commit ended. The writes and the outbox records can be durable. | Run the command again only if it is idempotent, or read the state first. |

```ts
try {
  await uow.run(work);
} catch (error) {
  if (error instanceof CommitError && error.commitOutcome === "unknown") {
    // The order possibly exists. Read it before a new attempt.
  }
  throw error;
}
```

A `CommitError` is retryable only when its `commitOutcome` is
`"not-committed"` and its cause is retryable. With `"unknown"`, it is never
retryable. A `RollbackError` is retryable when the failure inside the
transaction is retryable. So a retry loop that reads `retryable` gets the
correct answer for both errors. See
[Retry classification](./result-vs-throw.md#retry-classification).

The default rule of the two delivery workers reads more than this marker. If
a `RollbackError`, or a `CommitError` with the outcome `"not-committed"`,
states `retryable: false`, the default rule reads its cause. See
[Dispatch Tracking And Dead Letters](./outbox.md#dispatch-tracking-and-dead-letters).

`run()` takes the outcome from the rejection of the scope. A step that fails
inside the transaction after the work, such as the outbox write, gives
`"not-committed"`. For a failed commit, the scope states the outcome; see
[TransactionScope](/guide/outbox#transactionscope).

The entry point decides if a second run is safe after `"unknown"`. A message
handler, and an HTTP command with an `Idempotency-Key`, run in
`IdempotentUnitOfWork`. There, a second run with the same key returns the stored
result if the first run committed. A command without a key runs in `UnitOfWork`,
so read the state before a second run. See
[Choose the unit of work for an entry point](./idempotency.md#choose-the-unit-of-work-for-an-entry-point).

A scope that retries, such as `RetryingTransactionScope`, runs the callback
again in a new transaction. `run()` labels a failure by the attempt that
raised it. A retry that cannot open its transaction reaches the caller
unchanged, not as `CommitError` or `RollbackError` of the attempt before it.
The facade of a failed attempt closes before the retry waits. A custom
retrying scope calls `onAttemptStart` from the transactional options before
each attempt; see [TransactionScope](/guide/outbox#transactionscope). If a
scope retries without that call, `run()` cannot see the new attempt. A retry
that cannot open its transaction then reaches the caller as the `CommitError`
or `RollbackError` of the attempt before it.

## In-memory transactions

On their own, the in-memory stores do not see the rollbacks of your
`TransactionScope`. A rolled-back write stays, also on the retry of a
`RetryingTransactionScope`. To test a rollback or a retry, register the stores
with one `InMemoryTransactionScope`:

```ts
import { RetryingTransactionScope, UnitOfWork } from "@shirudo/ddd-kit";
import {
  InMemoryEventStore,
  InMemoryOutbox,
  InMemoryTransactionScope,
} from "@shirudo/ddd-kit/testing";

const outbox = new InMemoryOutbox<OrderEvent>();
const events = new InMemoryEventStore<OrderEvent>();
const scope = new InMemoryTransactionScope([events, outbox]);

const uow = new UnitOfWork({
  scope: new RetryingTransactionScope(scope),
  outbox,
  repositories: { orders: eventSourcedOrdersIn(events) },
});
```

- If the work fails, every registered store undoes the writes of the attempt,
  so the retry does not see them.
- The scope runs one transaction at a time, in call order. A queued
  transaction stops waiting when its abort signal fires. Work that waits
  inside a transaction for another transaction of the same scope never
  finishes. Only the abort signal of the inner transaction ends that wait. The
  scope thus works like a database with one connection, and it cannot host
  the repository contract suites.
- A store belongs to one scope. Register all stores of a test with one scope.
  A second scope with a registered store throws at construction.
- Code outside a transaction, such as a dispatcher, reads only committed
  writes from outbox `getPending`, deadline `due`, and checkpoint
  `hasReached`. Other reads also see the writes of an open transaction.
- A store that is not registered keeps its behavior: it does not roll back.
  `InMemoryIdempotencyStore` is the exception. It belongs to the
  transactional family and throws outside a transaction, because a failed
  attempt without a rollback would block its key.

Each store decides what its rollback undoes. "Meanwhile" means while the
transaction was open:

| Store | A rollback undoes |
| --- | --- |
| `InMemoryOutbox` | every write since the start of the transaction, also acknowledgements and failure reports that a dispatcher made meanwhile; the dispatcher then delivers such a record again |
| `InMemoryEventStore` | every write since the start of the transaction, also appends made outside the transaction meanwhile |
| `InMemoryDeadlineStore` | every write since the start of the transaction, also acknowledgements and failure reports that a processor made meanwhile; the processor then delivers such a deadline again |
| `InMemoryProjectionCheckpointStore` | every write since the start of the transaction, also saves and resets made outside the transaction meanwhile; the checkpoint locks stay |
| `InMemorySnapshotStore` | every write since the start of the transaction, also saves and deletes made outside the transaction meanwhile; a snapshot is derived data, so a later load replays more events or discards a restored snapshot. It also undoes a call of `endSnapshots`, so call `endSnapshots` inside the transaction of the removal |
| `InMemoryIdempotencyStore` | the writes of `claim` and `complete` |
| `InMemoryLeasedIdempotencyStore` | the writes of `claim` and `complete`; the lease operations `renew`, `confirm`, `abandon`, and `reconcile` keep their writes on every other key |

You can register an in-memory table of your own. It implements
`InMemoryTransactionParticipant`:

```ts
import type { InMemoryTransactionParticipant } from "@shirudo/ddd-kit/testing";

class OrderTable implements InMemoryTransactionParticipant {
  readonly rows = new Map<string, OrderRow>();

  beginTransaction() {
    const recorded = [...this.rows];
    return {
      commit: () => {},
      rollback: () => {
        this.rows.clear();
        for (const [id, row] of recorded) this.rows.set(id, row);
      },
    };
  }
}
```

The scope proves your rollback and retry logic. It does not prove your SQL or
the isolation of your database. Run the contract suites against the real
database for that.

## Contract tests

TypeScript can describe the protocol, but it cannot prove your SQL predicate
or transaction wiring. Run the reusable suite against every real adapter:

```ts
import { createRepositoryContractTests } from "@shirudo/ddd-kit/testing";

describe("DrizzleOrderRepository", () => {
  for (const contract of createRepositoryContractTests(harness)) {
    (contract.skipped ? it.skip : it)(contract.name, contract.run);
  }
});
```

The state-stored suite checks add/update routing, duplicate add, stale update
and removal, identity mapping, no-op behavior, nested state, exact outbox
collection, and rollback. The event-sourced suite checks exact append batches,
replay, OCC, identity mapping, and atomic stream-plus-outbox rollback.

A rule that applies, but that the harness does not prove, produces a visible
skipped test. A skip is an unproven guarantee, not a pass. A test of an
operation that the repository does not have, such as `update` on an
append-only port, is not in the suite. Run SQL or ORM adapters against a real
database. An in-memory fake cannot prove the actual `WHERE version = ...`
clause.
The database must permit overlapping `run` calls: the stale-writer proofs hold
one transaction open while a second one commits. A single-connection embedded
database cannot host the suites. See
[Certification](/guide/repository#certification) for the requirement and the
preflight that names it.

### Prove your transaction scope

Run `createTransactionScopeContractTests` against each `TransactionScope` that
you write, for example one over the transaction function of your ORM:

```ts
import { createTransactionScopeContractTests } from "@shirudo/ddd-kit/testing";

const tests = createTransactionScopeContractTests<DrizzleTx>({
  createEnvironment: async () => ({
    scope: new DrizzleScope(dbBehindProxy),
    write: (tx, id) => insertProbe(tx, id),
    isDurable: (id) => probeExists(otherConnection, id),
    loseNextCommitReply: () => proxy.loseNextCommitReply(),
    teardown: () => closeAll(),
  }),
  providesLostCommitReply: true,
});

for (const test of tests) {
  (test.skipped ? it.skip : it)(test.name, test.run);
}
```

The suite checks that the scope commits, rolls back, and keeps the failure of
the callback. With `loseNextCommitReply`, it also checks a commit that is
durable and whose reply is lost. The scope must not state that nothing
committed, must not call `onNotCommitted`, must not mark the rejection as
retryable, and must not run the callback again. A scope that breaks this rule can run a command two times.

The suite cannot cut the connection of your driver, so you supply the fault. A
TCP proxy between the driver and the database can forward the commit, wait for
the reply of the database, and then close the connection. Without
`providesLostCommitReply`, these tests are skipped, and the rule stays unproven.

If your scope wraps another scope, for example to retry, supply `wrap`, and let
`createEnvironment` return the scope to wrap. The suite then runs each test
against the wrapped scope, and it also checks that your scope passes the
transactional options on unchanged.

## Deliberate limits

`UnitOfWork` does not provide nested transaction joining, savepoints,
distributed transactions, implicit dirty-object scanning, or an attach API for
detached aggregates. One `run()` is one consistency transaction. Repository
writes are explicit, and the compiler makes a forgotten migration site loud.

A run calls the `flush` of a repository definition once for each registered
aggregate, one after another. It does not batch the writes of several
aggregates. So a run that writes many aggregates, for example a bulk import,
costs at least one store round trip per aggregate. The outbox receives the
events of the whole run in one `add` call. A large run also holds the locks of
its transaction for a long time. Split a bulk write into many runs, or give it
an adapter operation of its own.

For the v2.2 and release-candidate cutover, see
[Migrating to v3](/guide/migrating-to-v3).
