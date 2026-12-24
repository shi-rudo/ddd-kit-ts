# Repository

A repository is a persistence-oriented collection of aggregate roots. Its
public contract says whether an aggregate is new, loaded, or physically
removed. It does not publish events, expose ORM filters, or decide a business
lifecycle transition.

In v3 repository writes run through `UnitOfWork`. The use case calls `add`,
`update`, or `remove`. The adapter receives one immutable write receipt during
the commit phase.

## Public contracts

Most aggregate repositories extend `AggregatePersistence`:

```ts
import type {
  AggregatePersistence,
  Id,
  Repository,
} from "@shirudo/ddd-kit";

interface OrderPersistence
  extends AggregatePersistence<Order, OrderId> {
  findOpenByNumber(number: OrderNumber): Promise<Order | undefined>;
}
```

`AggregatePersistence` contains:

```ts
interface AggregatePersistence<TAggregate, TId> {
  findById(id: TId): Promise<TAggregate | undefined>;
  getById(id: TId): Promise<TAggregate>;
  add(aggregate: TAggregate): void;
  update(aggregate: TAggregate, expectation: WriteExpectation): void;
}
```

If this persistence boundary supports physical removal, use `Repository`:

```ts
interface TemporaryOrderRepository
  extends Repository<Order, OrderId> {}
```

`Repository` adds `remove(aggregate, expectation)`. It is the full collection
contract.
`AggregatePersistence` is the smaller contract for retained records and event
streams, where physical removal is not part of normal operation.

Absence is an expected outcome of `findById`, so the contract uses
`undefined`. `getById` throws `AggregateNotFoundError`. A repository returns a
domain aggregate, never an ORM entity or database row.

Concrete ports belong to the consuming bounded context. Add only lookups that
a command-side use case needs and name them in the ubiquitous language. A UI
list, report, search result, or dashboard belongs on a projection instead.

## Explicit lifecycle intent

Creation and update are not synonyms:

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = Order.place(newOrderId(), customerId, items);

  repositories.orders.add(order);
});
```

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);
  order.confirm();

  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

`add` is valid only for an aggregate created in this unit of work. `update` is
valid only for the same instance that the repository loaded and tracked. This
removes the old guess based on `version === 0` and makes duplicate creation a
separate failure from optimistic concurrency.

The application-facing methods only register intent. Durable I/O happens
after the callback resolves, inside the active transaction. Make every domain
decision first and call `add`, `update`, or `remove` last.

### An update states its expected version

`update` and `remove` take `{ expectedVersion }` as the second argument. It is
the version of the aggregate that the decision of this write used. The
argument has no default.

| The decision used | Pass |
| --- | --- |
| only the state that this run loaded | `versionAtLoad` |
| a read that a person or another system made before this run | the version of that read |

The Unit of Work compares the value with the version that it loaded. If they
differ, the call throws `ExpectedVersionMismatchError` and registers no
write. A call without the argument throws `AGGREGATE_TRACKING` with the
reason `expected_version_missing`. See
[Concurrency -> The version that the caller saw](./concurrency.md#the-version-that-the-caller-saw).

## Loading is reconstitution

A creation factory represents a new business decision. A repository must not
call it while loading old facts.

For a state-stored aggregate, provide an explicit reconstitution factory:

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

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

`markReconstituted` restores the current domain version. It does not create a
persistence receipt on the aggregate and does not record events. It accepts
only a clean instance at a version not above the restored one; see
[Aggregates -> State-Stored Aggregates](./aggregates.md#state-stored-aggregates).

The adapter tracks the result before returning it:

```ts
async findById(id: OrderId): Promise<Order | undefined> {
  const cached = this.tracking.identityMap.get(Order, id) as
    | Order
    | undefined;
  if (cached) return cached;
  if (this.tracking.identityMap.isDeleted(Order, id)) return undefined;

  const row = await loadOrderRow(this.tx, id);
  if (!row) return undefined;

  return this.tracking.trackLoaded(
    Order.reconstitute(id, decodeOrderState(row.state), row.version),
  );
}
```

For event sourcing, read the stream in pages up to the pinned target version
and replay them into a fresh replay target:

```ts
const read = await readStreamPages(eventStore, identity, { limit: 256 });
if (!read.reachable) return undefined;

const loaded = await reconstituteAggregateFromStreamPages(
  () => Order.bare(id),
  read,
);
if (loaded.isErr()) throw loaded.error;
return tracking.trackLoaded(loaded.value);
```

`readStreamPages` pins the first page's `lastVersion` as the target version
and pages up to it. This gives the load one stable append-only prefix even
if another writer appends while it is running.
`reconstituteAggregateFromStreamPages` replays every page and throws
`ReplayTargetMismatchError` when the replay does not end there. Never
identity-map a partly replayed aggregate: the aggregate exists only in the
`Ok`, so there is none to map. The recipe and the long form are in
[Event Sourcing -> Loading from history](./event-sourcing.md#loading-from-history).

## Adapter-owned persistence models

Different adapters persist different shapes. A relational adapter can split
one aggregate over several tables. A document adapter can replace one JSON
document. An event store writes no current-state row. The aggregate must not
carry a universal dirty-key model.

Each repository definition therefore owns a `PersistenceModel`:

```ts
interface PersistenceModel<TAggregate, TBaseline, TChangeSet> {
  capture(aggregate: TAggregate): TBaseline;
  changes(
    baseline: TBaseline | undefined,
    aggregate: TAggregate,
    lifecycle: "loaded" | "new",
  ): TChangeSet;
  isEmpty(changes: TChangeSet): boolean;
}
```

When an adapter loads an aggregate, `UnitOfWork` keeps the model's baseline
internally. The use case and the aggregate cannot inspect it. At write registration, the same adapter capability derives
and seals the exact change set.

A full-row model can be small. It reads the aggregate through its
plain state; see
[Aggregates -> Reading State from Outside](./aggregates.md#reading-state-from-outside).
The row holds a JSON-safe encoding of that DTO: `encodeOrderState` maps each
`Money` field to a `MoneyDto`, and `decodeOrderState` maps it back on load.

```ts
type OrderRow = {
  readonly state: PlainOrderState;
  readonly version: number;
};

const orderPersistence: PersistenceModel<
  Order,
  OrderRow,
  OrderRow | undefined
> = {
  capture: (order) => ({
    state: encodeOrderState(order.plainState),
    version: order.version,
  }),
  changes: (baseline, order, lifecycle) => {
    const current = {
      state: encodeOrderState(order.plainState),
      version: order.version,
    };

    return lifecycle === "loaded" && deepEqual(baseline, current)
      ? undefined
      : current;
  },
  isEmpty: (change) => change === undefined,
};
```

For an aggregate that a root row and child tables store,
`relationalPersistence` derives a table-aware model and its flush. See
[A root row and child tables](#a-root-row-and-child-tables).

The adapter chooses full replacement, partial columns, collection-aware row
diffs, or a version-only write. `changes.empty` is only about stored state. An
event-only commit can still have a non-empty `events` batch and must not be
skipped. The reverse also holds: an empty change set with a bumped
`write.version` and no events is a version-only decision, and the adapter
must still persist the new version. Skipping the write desyncs the stored
version and produces false concurrency conflicts on later updates.

Capture functions must use meaningful aggregate queries and return
copied persistence DTOs. Both `capture` and `changes` must avoid mutable
references into the aggregate. The Unit of Work cannot safely clone or freeze
an arbitrary adapter-native type. A baseline that aliases aggregate state can
move when the aggregate moves. A change set that aliases it can change after
registration. Do not add setters, baseline fields, or dirty flags to the
aggregate for the adapter's convenience.

One aggregate state needs no copy: the state of an aggregate with
`deepFreezeState: true`. The whole state graph is frozen, and each state
change replaces the state object, so a captured state never moves. `capture`
and `changes` can return that state as it is. For an unchanged aggregate,
`deepEqual` then finds the same object on both sides and does not walk it.
Under the default shallow freeze, a nested object of the state stays open. A
domain method that writes into it changes the baseline too. The change set
then misses the write. The commit check that reports `UNREGISTERED_CHANGES`
misses it too. Copy such a state; see
[Aggregates -> Reading State from Outside](./aggregates.md#reading-state-from-outside).

A column that the store owns never enters the aggregate or the capture.
Examples are an `updatedAt` that the adapter or the database stamps, and a row
version that the database manages. `capture` projects domain state only.
`flush` stamps the store-owned columns when it writes. A captured store column
is a defect on both sides: the next write pushes the stale value back, and a
change set that compares it marks every row as changed. A timestamp that the
domain decides is different. The domain sets it with a clock that the use case
passes in. It is domain state, so it belongs in the aggregate and in the
capture.

## Defining the adapter boundary

`defineRepository` joins an application-owned repository port, its adapter,
persistence model, and commit-time flush. Name the port after the capability
that the use case needs. Do not expose the concrete ORM adapter as the contract.

```ts
interface ForStoringOrders extends Repository<Order, OrderId> {}

const orders = defineRepository<ForStoringOrders>()({
  aggregate: Order,
  persistence: orderPersistence,
  physicalRemoval: true,
  create: (tx: DrizzleTx, tracking: RepositoryTracking<Order>) =>
    new DrizzleOrderReadAdapter(tx, tracking),
  flush: versionedFlush({
    insert: async (tx: DrizzleTx, write) => {
      const row = requireOrderRow(write.changes);
      await tx.insert(orderTable).values({
        id: write.aggregateIdentity.aggregateId,
        state: row.state,
        version: write.version,
      });
    },
    isDuplicateIdentity: isDuplicateOrderId,
    update: async (tx, write) => {
      const result = await tx
        .update(orderTable)
        .set({ ...write.changes.value, version: write.version })
        .where(and(
          eq(orderTable.id, write.aggregateIdentity.aggregateId),
          eq(orderTable.version, write.expectedVersion),
        ));
      return result.rowsAffected;
    },
    remove: async (tx, write) => {
      const result = await tx
        .delete(orderTable)
        .where(and(
          eq(orderTable.id, write.aggregateIdentity.aggregateId),
          eq(orderTable.version, write.expectedVersion),
        ));
      return result.rowsAffected;
    },
    currentVersion: (tx, id) => loadOrderVersion(tx, id),
  }),
  mapError: (error, write) => {
    if (error instanceof InfrastructureError) return error;
    return new OrderStoreUnavailableError(write.aggregateIdentity, error);
  },
});
```

`aggregate` is the class of the aggregate root. The Unit of Work uses it as
the key of the identity map, and for nothing else. The read adapter passes the
same class to `identityMap.get(Order, id)`, so export the class. The export
does not open `new Order(...)` to callers: the base constructor is protected,
and a subclass without a constructor of its own inherits that. The static
factories stay the only way to build an instance.

The type argument is deliberately explicit. `ForStoringOrders` is the full
application port. `DrizzleOrderReadAdapter` implements only its read methods
because the Unit of Work installs `add`, `update`, and `remove`. The concrete
adapter can have diagnostics or ORM-specific helpers, but those do not become
application API. It can change without silently widening the port.

A port can have no read methods. Then `create` returns an empty object, and it
still declares the transaction parameter: `create: (_tx: DrizzleTx) => ({})`.
The type of that parameter is the transaction type that `flush` receives. Do not
invent a read that no use case needs. Check the model before you choose that
shape. A fact that follows from a state change of another aggregate is a domain
event. The event metadata carries the user id, the correlation id, and the
causation id. So an audit trail or a log of such facts is a projection of the
outbox. A write-only repository fits a fact of its own that must commit in the
same transaction.

Such a fact is often append-only: the domain never changes it after `add`. A
ledger entry or an audit record is an example. Its port declares `add` and no
`update`. Set `appendOnly: true` on the definition, and the Unit of Work
installs no `update`:

```ts
interface ForAppendingLedgerEntries {
  add(entry: LedgerEntry): void;
}

const ledgerEntries = defineRepository<ForAppendingLedgerEntries>()({
  aggregate: LedgerEntry,
  persistence: ledgerEntryPersistence,
  appendOnly: true,
  create: (_tx: DrizzleTx) => ({}),
  flush: versionedFlush({
    insert: (tx: DrizzleTx, write) => insertLedgerEntry(tx, write),
    isDuplicateIdentity: isDuplicateLedgerEntryId,
  }),
  mapError: (error, write) => {
    if (error instanceof InfrastructureError) return error;
    return new LedgerStoreUnavailableError(write.aggregateIdentity, error);
  },
});
```

An append-only definition never updates, so its statements omit `update`. The
flush above shows that shape. A definition that also sets
`physicalRemoval: true` still supplies `remove` and `currentVersion`.

The facade of an append-only repository has no `update` property.
`appendOnly` and `physicalRemoval` are independent: an append-only port can
declare `remove` with `physicalRemoval: true`.

The adapter itself defines no `add`, `update`, or `remove`: the Unit of Work
installs them on the facade. A typed adapter with one of them fails to compile
on `create`, also as one member of a union or as a private member. Any other
adapter fails on the first run with `INVALID_REPOSITORY_ADAPTER` and the
reason `defines_lifecycle_operation`, for example a JavaScript object or a
union that TypeScript reduces to its base class. The run reads the adapter's
property descriptors, as the facade does: a Proxy adapter reports its members
through them.
The rule makes a raw adapter harmless wherever it leaves the facade, for
example through a callback or a clone: it can only read. A fluent port member
such as `lockForUpdate(): this` returns the facade at run time, but the adapter
type has no `add`, so the adapter returns `this as unknown as ForStoringOrders`.

The port and the options must agree. If the port declares `remove`, set
`physicalRemoval: true`. If the port has no `remove`, omit the option.
`Repository` declares `remove`; `AggregatePersistence` does not. If the port
declares `update`, omit `appendOnly`. If the port has no `update`, set
`appendOnly: true`. On a mismatch the compiler rejects the definition with an
error that names the violated constraint. The error ends with a line of this
form:

```text
Property '"defineRepository: the port declares remove, so the definition must set physicalRemoval: true"' is missing in type ...
```

A port without `add` fails with the same form of error. So does a port whose
`add`, `update`, or `remove` does not accept the aggregate of the definition,
or returns a value such as a promise or `this`: the installed registration
returns nothing.
An optional `update?` or `remove?` fails as well: the port must declare the
member as required. A port that extends `ContractRepository` from the testing
entry inherits an optional `update`, so redeclare `update` on that port. A
port that is a function type or a union fails the same way. Both options take
the literal `true`; a value typed `boolean` fails the pairing.

`defineRepository` also checks the definition when it runs. It throws a
`TypeError` for a persistence model without `capture`, `changes`, or
`isEmpty`, for a `captureEquals` that is not a function, and for an
`appendOnly` or `physicalRemoval` that is not a boolean.

`mapError` is the storage boundary's last translation step. Known failures
such as `DuplicateAggregateError` and `ConcurrencyConflictError` pass through.
An unknown driver failure becomes an application-defined
`InfrastructureError`, here `OrderStoreUnavailableError`. If the mapper throws
or returns a raw value, the Unit of Work raises
`REPOSITORY_ERROR_MAPPING_FAILED` and preserves both failures for diagnosis.
That keeps ORM error types out of use cases without hiding the original cause.

The mapper never sees a wiring error. A flush that raises one, for example
`INVALID_FLUSH_STATEMENT`, reaches the caller unchanged. Do not wrap a kit
wiring error in the flush: let it propagate. If a flush wraps it anyway, the
Unit of Work throws the wiring error and drops the wrapper with its context.
Such an error
states a defect of the definition, and a mapper can only return an
`InfrastructureError`, which would make a caller retry a write that can never
succeed. Use `isWiringErrorLike` to recognise the family across kit copies.

### The flush and the OCC contract

The receipt's version relationship is the OCC contract:

- `add` has no `expectedVersion`. Insert a new identity. A second insert of
  the same identity is `DuplicateAggregateError`.
- `update` writes `version` and uses `expectedVersion` in the predicate.
- `remove` deletes the identity and uses `expectedVersion` when
  delete-vs-update races matter.

Zero affected rows means the optimistic-concurrency assumption was false.
That is `ConcurrencyConflictError`. A stale update never becomes an insert.

The predicate belongs to the adapter, not to the kit. The compare-and-set must
run in the same statement that writes the row. Only the store can make the
version check and the write one atomic step. The kit does not know the store,
so it cannot write that statement. The kit owns the policy instead. It captures
`expectedVersion` when the aggregate joins the Unit of Work and stamps
`version`. It defines `ConcurrencyConflictError`, and the contract suite proves
the predicate.

`versionedFlush` is that policy as code. The kit exports it from the root
entry. The adapter supplies the store statements, and the helper owns the
branches:

- `insert` runs for `add`. If it throws and `isDuplicateIdentity(error)` is
  true, the helper raises `DuplicateAggregateError` with the error as cause.
  Every other error propagates unchanged and reaches `mapError`, also the
  unique violation of a business key.
- `update` and `remove` run the compare-and-set and return the count of
  matched rows. On zero rows the helper reads `currentVersion` and raises
  `ConcurrencyConflictError` with `expectedVersion` and a `reason` that names
  what the read found. The unit of work adds the `intent` of the write.
- The helper runs `update` for every update, also for an empty change set,
  because the new version must reach the store. The statement above spreads
  `write.changes.value`, so an empty change set writes the version only.

The statements follow the definition options. A definition with
`physicalRemoval: true` supplies `remove`, and a definition without it omits
`remove`. A definition with `appendOnly: true` omits `update`. A definition
that supplies `update` or `remove` also supplies `currentVersion`. A
definition that never updates or removes supplies `insert` and
`isDuplicateIdentity` only. The compiler checks the `currentVersion` pairing, and the flush rejects
statements that carry `update` or `remove` without `currentVersion` when it
is built.

A defect in the statements is a wiring error, not a store failure. The helper
raises `INVALID_FLUSH_STATEMENT` for it, with a `details.reason` that names the
defect:

- `statement_absent`: the write needs a statement that the statements do not
  carry.
- `no_row_count`: the statement returned a value that is no row count.
- `no_expected_version`: the write carries no `expectedVersion`, so it did not
  come from a loaded aggregate.
- `duplicate_check_failed`: `isDuplicateIdentity` threw. The insert failure
  stays the cause, and the failure of the check is in `classifierCause`.

A wiring error never reaches `mapError`. The commit phase recognises the kit's
wiring family and hands such an error to the caller unchanged. A mapper must
return an `InfrastructureError`, so it would relabel a defect of the definition
as a store outage. Every other failure of the flush passes through `mapError`
as before.

The zero row count already proves the conflict, so the version read only names
it. The conflict carries one of four reasons:

- `stale_version`: the aggregate is stored at another version, and
  `actualVersion` carries it.
- `aggregate_absent`: the aggregate no longer exists, and `actualVersion` is
  `null`. Only a store that can lose a persisted record reports this. An
  append-only event stream cannot: a stream that was never created is at
  version 0, which is `stale_version`.
- `version_unknown`: the version read failed, `actualVersion` is `null`, and
  the read failure is the conflict's cause. A failed read never replaces the
  conflict that the row count already proved.
- `version_unchanged`: the write matched nothing although the stored version
  equals the expected one.

The reason is diagnostic. Branch on the code and on `retryable`, never on the
reason.

`version_unchanged` is the one reason that is not retryable, because it names
a defect and not a race. A write that hits it fails at once instead of
retrying. It has two causes. The predicate of the statement
holds a condition beyond the version, for example a tenant id. Or the version
read did not see what the statement saw. The second cause is a matter of
isolation: under MySQL's `REPEATABLE READ` a plain `SELECT` answers from the
snapshot of the transaction, while the compare-and-set reads the current row.
Use a locking read there, for example `SELECT ... FOR SHARE`. A retry repeats
either cause, so the write fails loud instead.

The contract suite finds the second cause. Its stale-writer proofs accept only
the reason `stale_version`, with the version that the other writer committed
in `actualVersion`. The rejection must also be retryable.

The row count is the one value the helper needs from the driver, and drivers
name it differently. A libsql result reports `rowsAffected`. A mysql2 result
reports `affectedRows`. A `pg` result reports `rowCount`, which can be `null`,
so that statement returns `result.rowCount ?? 0`. The statement returns the
number, whatever the driver calls it.

The number must count the rows that the predicate matched, never the rows
whose values changed. An update can write the values a row already holds: an
update that changes nothing still writes the same version, and
`setStateWithoutVersionBump` writes state without a new version. The predicate
matches such a row, so the count is 1. A driver that counts changed rows
reports 0 there, and the helper reads that as a failed write. MySQL counts
changed rows by default, so a mysql2 connection needs the `FOUND_ROWS` flag.
Postgres and SQLite count matched rows.

`isDuplicateIdentity` is driver-specific too. It must check the constraint of
the identity, not only the code for a unique violation. See
[A duplicate identity and a taken business key](#a-duplicate-identity-and-a-taken-business-key).

Annotate the transaction on `insert`, as the example does. The other
statements take the transaction type from that annotation. The aggregate and
the change set come from the definition. Without the annotation the
transaction type is `unknown`.

The helper is the default, not the only way. A flush that does not fit its
shape stays a hand-written function. An example is a flush that writes several
tables with different predicates. The event-sourced flush below is another one.
A hand-written flush owns the same branches:

```ts
flush: async (tx: DrizzleTx, write) => {
  if (write.intent === "add") {
    try {
      await insertOrder(tx, write);
    } catch (error) {
      if (!isDuplicateOrderId(error)) throw error;
      throw new DuplicateAggregateError({
        identity: write.aggregateIdentity,
        cause: error,
      });
    }
    return;
  }

  const { expectedVersion } = write;
  if (expectedVersion === undefined) {
    throw new TypeError("an update or a remove needs a loaded aggregate");
  }

  const matchedRows = write.intent === "update"
    ? await updateOrder(tx, write, expectedVersion)
    : await deleteOrder(tx, write, expectedVersion);
  if (matchedRows > 0) return;

  throw await classifyConcurrencyConflict({
    identity: write.aggregateIdentity,
    expectedVersion,
    transaction: tx,
    currentVersion: loadOrderVersion,
  });
},
```

`updateOrder` and `deleteOrder` carry the `expectedVersion` predicate, and
`updateOrder` also runs for an empty change set. A hand-written flush never
turns a stale update into an insert. It narrows `expectedVersion` itself: the
receipt types it as optional, because an `add` carries none, and the conflict
needs a number. `versionedFlush` does that narrowing for you.

`classifyConcurrencyConflict` reads the stored version with the same
`currentVersion` statement that `versionedFlush` takes, and names the reason
of the conflict: `stale_version`, `version_unchanged`, `aggregate_absent`, or
`version_unknown` when the read fails. The zero row count already proves the
conflict, so a failed read travels as the cause and never replaces it. A read
that returns neither a version nor `undefined` is a defect of the statement
and throws `INVALID_FLUSH_STATEMENT` with the reason `no_version`.
`versionedFlush` uses the same function. Do not classify by hand: the
`version_unchanged` case is the one a copy forgets, and it is the one that
stops a retry of a write that can never succeed.

### A duplicate identity and a taken business key

`isDuplicateIdentity` answers one question: does this error say that the
identity of the aggregate already exists? It classifies the errors of `insert`
only. The code for a unique violation is often not enough, because a unique
business key can give the same code. Check the constraint of the identity:

| Store | The primary key exists already | Another unique key is taken |
| --- | --- | --- |
| PostgreSQL | SQLSTATE `23505`, `constraint` is for example `users_pkey` | SQLSTATE `23505`, `constraint` is for example `users_email_key` |
| SQLite | `SQLITE_CONSTRAINT_PRIMARYKEY` (extended code 1555) | `SQLITE_CONSTRAINT_UNIQUE` (extended code 2067) |
| MySQL 8.0.19 and later | errno `1062`, the message ends with `for key 'users.PRIMARY'` | errno `1062`, the message ends with `for key 'users.email'` |
| MariaDB | errno `1062`, the message ends with `for key 'PRIMARY'` | errno `1062`, the message ends with `for key 'email'` |

On MySQL and MariaDB, compare only the end of the message. The start contains
the rejected value, which can come from a user. If an ORM wraps the driver
error, read the fields from its `cause`.

A taken business key is a violated business rule, not a duplicate identity: no
aggregate with the new id exists. The error reaches `mapError` unchanged, for
an `add` and for an `update`. Map it there to an error of the application:

```ts
const violatesUnique = (error: unknown, constraint: string): boolean =>
  error instanceof DatabaseError && // from "pg"
  error.code === "23505" &&
  error.constraint === constraint;

class EmailAlreadyTakenError extends InfrastructureError<"EMAIL_ALREADY_TAKEN"> {
  constructor(cause: unknown) {
    super({
      code: "EMAIL_ALREADY_TAKEN",
      message: "Another user has this email address",
      cause,
    });
  }
}

const users = defineRepository<ForStoringUsers>()({
  aggregate: User,
  persistence: userPersistence,
  create: (tx: PgTx, tracking: RepositoryTracking<User>) =>
    new PgUserReadAdapter(tx, tracking),
  flush: versionedFlush({
    insert: (tx: PgTx, write) => insertUser(tx, write),
    isDuplicateIdentity: (error) => violatesUnique(error, "users_pkey"),
    update: (tx, write) => updateUser(tx, write),
    currentVersion: (tx, id) => loadUserVersion(tx, id),
  }),
  mapError: (error, write) => {
    if (error instanceof InfrastructureError) return error;
    if (violatesUnique(error, "users_email_key")) {
      return new EmailAlreadyTakenError(error);
    }
    return new UserStoreUnavailableError(write.aggregateIdentity, error);
  },
});
```

One insert can violate both constraints, for example when a client sends the
same request again. The store then reports only one of them, and SQLite can
report the business key. If a repeated request must succeed, do not rely on
`DuplicateAggregateError` alone. Use an
[idempotency key](./idempotency.md), or load the aggregate by its id in a new
unit of work.

## A root row and child tables

Some aggregates need a relational schema: one root row and the rows of child
tables. `relationalPersistence` gives the `persistence` and the `flush` of
such a repository definition. It compares the rows of the aggregate with the
baseline. It runs the statements in an order that the foreign keys accept.
The adapter supplies the rows and the SQL statements.

### Document storage is the simple way

A document row needs none of this. The full-row model in
[Adapter-owned persistence models](#adapter-owned-persistence-models) stores
the aggregate in one row, and one statement writes it. If no other reader
needs the parts of the aggregate as rows, use that model.

If a query or a constraint of the database must see the parts of the
aggregate, use child tables. Examples are a search that filters on the price
of a menu item, and a unique constraint on a column of a child row.

### The schema of the example

The example stores a restaurant. A menu item is an entity: it has its own
identity, `item_id`. An allergen of a menu item and the opening hours of a
restaurant are value objects. A value object has no identity of its own, so
columns of its content are the key of its row.

<<< ../../examples/relational-persistence/restaurant-tables.sql

The root row holds the version of the aggregate. The foreign key of
`opening_hours` has `ON DELETE CASCADE`. The foreign keys of `menu_items` and
`menu_item_allergens` have no cascade.

### The definition

Spread the result of `relationalPersistence` into `defineRepository`. The
other parts of the definition stay as
[Defining the adapter boundary](#defining-the-adapter-boundary) shows them.

<<< ../../examples/relational-persistence/relational-persistence-example.ts#restaurant-repository{ts}

The complete code is in `examples/relational-persistence`.

### The rows

`rows` maps the aggregate to its root row and to the rows of each child table.
The kit calls `rows` for the baseline and again for the change set. `rows`
must be deterministic, and it must return new rows on each call.

A row holds the columns that the domain decides. The version is not a column
of the root row: the root statements read it from `write.version`. A child row
holds the columns of its foreign key, here `restaurantId` or `itemId`.

<<< ../../examples/relational-persistence/relational-persistence-example.ts#child-rows{ts}

Write `rows` before `root` and `children`. The compiler reads the row types
from `rows`.

### The child tables

`children` has one entry for each child table that `rows` gives, with the same
name. An entry has these properties:

- `key` gives the key of a row. The key is one string, number, or bigint, or
  a tuple of these.
- `insert` and `remove` are required statements. `remove` receives the rows
  as they were at the baseline.
- `update` is an optional statement. Without it, the flush replaces a changed
  row: it removes the baseline row and inserts the current row.
- `update` and `remove` return the count of the rows that they matched.
  `insert` returns no value.
- `equals` is optional. It replaces the default row equality, which is the
  structural equality of the package.
- `references` holds one function for each child table that a foreign key of
  this table points to, by the name of that table. The function gives the key
  of the referenced row, as the `key` function of the referenced table gives
  it. For a row that references no row, it gives `null` or `undefined`. The
  root row is never an entry, because each child table belongs to it.
- `removalCascade` selects what removes the rows at the removal of the
  aggregate. The default is `"definition"`.

A child statement receives all rows of one kind in one call. It never receives
an empty list. The example passes each column as one array to `unnest`, so one
statement writes all rows:

<<< ../../examples/relational-persistence/relational-persistence-example.ts#menu-item-statements{ts}

The flush compares the row count of an `update` statement or a `remove`
statement with the count of the rows that the statement received. In
PostgreSQL, add `RETURNING` to the statement and count the rows, as the
example does.

The row count is the count of the rows that the statement matched. It is not
the count of the rows whose values changed. Do not add a predicate that skips
a row with equal values, for example `IS DISTINCT FROM`. A database driver
can count only the rows whose values changed, as MySQL does by default. Set
that driver to count the matched rows.

Entities and value objects use the same entry. A table of entities usually has
an `update` statement, because the identity of a row stays while its content
changes. A table of value objects can work without one. A changed value object
is a new value, so the flush replaces its row.

### The change set

The root statements are the statements of `versionedFlush`, and `lock`. See
[The flush and the OCC contract](#the-flush-and-the-occ-contract) and
[The lock of a remove](#the-lock-of-a-remove). The root statements read the
change set from `write.changes.value`:

<<< ../../src/application/unit-of-work/relational-persistence.ts#relational-change-set{ts}

Each entry of `children` holds the row changes of one child table:

<<< ../../src/persistence/repository/child-row-changes.ts#child-row-changes{ts}

The root update runs for an empty change set too. It carries the version
predicate, and it writes the new version. The example writes each column of
the root row in each update. An unchanged root row then gets its stored
values again.

Do not use `NULL` as the sign for an unchanged column, as in
`COALESCE($1, name)`. A nullable column can change to `NULL`, and that
statement then keeps the old value. If the root update must not write an
unchanged root row, select the statement with `rootChanged`.

The child statements do not read the change set. The flush calls each of them
with its rows.

### The check of the references

A row can reference a child row that the aggregate does not hold. An example
is an aggregate that removes a row while a row of another table references
it. The foreign key then rejects the write, or a cascade removes the row that
references the removed row.

The kit finds this fault before the first statement. For each current row, it
calls each function of `references`. It then looks for the key that the
function gives in the current rows of the referenced table. If no current row
has that key, the change set names the reference in
`missingReferencedChildRows`.

If that list has an entry, the flush of an add or of an update throws the
wiring error `MISSING_REFERENCED_CHILD_ROW` and runs no statement.
`details.table` and `details.key` name the row. `details.referencedTable` and
`details.referencedKey` name the row that the aggregate does not hold.
`details.count` is the count of the entries. `mapError` does not receive this
error.

The kit does not check a function that gives `null` or `undefined`.

A remove does not read the list, and the load of an aggregate calls no
function of `references`. A use case can thus load an aggregate that has such
a reference. It can then correct the aggregate, or it can remove the
aggregate.

### The statement order

The reference order places a table after each table that it references. Of the
tables that can come next, the table with the smallest name comes next. The
order of the properties of `children` has no effect. In the example, the
reference order is `menu_items`, `menu_item_allergens`, `opening_hours`.

| Write | Statements, in this order |
| --- | --- |
| add | The root insert. Then the child inserts in reference order. |
| update | The root update. Then the child removes of each table that no table references, in reverse reference order. Then, for each table in reference order, the child update and the child insert. Then the child removes of each table that another table references, in reverse reference order. |
| remove | The root lock. Then the child removes in reverse reference order. Then the root remove. |

If the root update, the root lock, or the root remove matches no row, the
flush throws `ConcurrencyConflictError`. No child statement runs before that
error.

In an update, the removes of a table that no table references run before the
first insert. A row of that table can thus release a unique value, and a new
row can take that value in the same write.

The update of a table runs after the insert of each table that it references.
A changed row can thus reference a row that the same write inserts. The
removes of a table that another table references run last. A changed row can
thus leave a row that the same write removes.

When the repository removes the aggregate, each `remove` statement receives
the baseline rows of its table. A table with `removalCascade: "schema"` gets no
statement. The foreign key of that table must then have `ON DELETE CASCADE`,
as `opening_hours` has.

### The lock of a remove

An update writes the root row first and the child rows after it. A remove
without a lock removes the child rows first and the root row after them. Two
transactions that update and remove one aggregate can then wait for each
other. PostgreSQL stops one of them with the error `40P01`, a deadlock.

The `lock` statement of the root prevents the deadlock. The definition of the
example has one. It locks the root row where the stored version equals
`write.expectedVersion`. It writes nothing, and it returns the count of rows
that it matched. In PostgreSQL, it is a `SELECT ... FOR UPDATE` with the
version predicate.

A remove runs the lock before the first child remove. The update and the
remove then both lock the root row first, and one of them waits. At the
isolation level `READ COMMITTED`, the statement that waited then matches no
row, and the flush throws `ConcurrencyConflictError`.

The lock is a root statement. If it returns no row count, the flush throws
the wiring error `INVALID_FLUSH_STATEMENT`, and `details.statement` is
`"lock"`.

If the root has a `remove` statement and a child table has the
`removalCascade` `"definition"`, the definition must have `lock`. If each
child table has `removalCascade: "schema"`, the root remove is the only
statement of a remove, and the definition needs no lock. If the aggregate has
no child row to remove, the flush does not run the lock.

The lock is one more statement for each remove that removes child rows.

### Errors

If a definition has one of these faults, `relationalPersistence` throws a
`TypeError` at build time:

- `references` is no plain object, or an entry of `references` is no
  function.
- A table references a table that `children` does not have.
- The references form a cycle.
- A table references a table that has no `update` statement.
- A `removalCascade` value is not `"definition"` and not `"schema"`.
- The root has a `remove` statement and no `lock` statement, and a child table
  has the `removalCascade` `"definition"`.

The compiler also rejects a reference to an unknown table and a table that
references itself. It rejects a function of `references` whose result is no
key.

Without the compiler option `exactOptionalPropertyTypes`, the compiler accepts
an entry of `references` that is `undefined`. The build check rejects that
entry. If a table has no reference to another table, do not give that entry.

`rows` can give two rows of one table with the same key. The kit then throws
the wiring error `DUPLICATE_CHILD_ROW_KEY`. A key that is `undefined`, `NaN`,
an object, or an empty tuple throws `INVALID_CHILD_ROW_KEY`. Both errors name
the table.

A function of `references` can return a value that is no key and that is not
`null` or `undefined`. The kit then throws `INVALID_CHILD_ROW_KEY` too.
`details.table` names the table of the function, and
`details.referencedTable` names the referenced table. This error comes for
each write, also for a remove, because the kit calls the function for each
write.

A tuple with a `null` part is no key. If a column of a composite foreign key
is `null`, the row references no row. The function must then return `null`:

```ts
references: {
  order_shipments: (row) =>
    row.shipmentId === null ? null : [row.orderId, row.shipmentId],
},
```

A current row can reference a child row that the aggregate does not hold. The
flush of an add or of an update then throws the wiring error
`MISSING_REFERENCED_CHILD_ROW`. See
[The check of the references](#the-check-of-the-references).

The compiler compares the tables of `rows` with the tables of `children`. The
kit makes the same comparison each time it calls `rows`. It throws the wiring
error `INVALID_RELATIONAL_ROWS` with one of these values of `details.reason`:

- `no_root_row`: `rows` gave no object as `root`.
- `no_row_list`: `rows` gave no array for a table that `children` declares.
- `table_not_declared`: `rows` gave the rows of a table that `children` does
  not declare.

For the last two reasons, `details.table` names the table.

A child `update` statement or `remove` statement can return a row count that
is not the count of the rows that it received. It can also return no row
count. The flush then throws the wiring error `CHILD_ROW_COUNT_MISMATCH` and
runs no later statement. `details.table` names the table, and
`details.statement` is `"update"` or `"remove"`. `details.expected` is the
count of the rows that the statement received, and `details.received` is the
value that it returned. `mapError` does not receive this error.

The root statement that ran before holds the root row, so no other
transaction changed the child rows. The error thus has one of these causes:

- The statement and the `key` function name different rows. An example is a
  key that ignores the letter case and a predicate that does not.
- The statement returns the count of the changed rows, not of the matched
  rows.
- The read adapter loaded child rows that the stored version does not have.
  At the isolation level `READ COMMITTED`, read the root row before the child
  rows, as the example does. A concurrent write between the two reads then
  ends in `ConcurrencyConflictError`.
- A cascade of a foreign key that `references` does not name removed the rows
  before the statement ran.

`isDuplicateIdentity` classifies the errors of the root insert only. The error
of a child statement reaches `mapError` unchanged. An example is a foreign key
violation.

The flush reads only a change set that the `persistence` of the same
definition derived. A repository definition that spreads the result and then
sets its own `persistence` breaks this rule. The flush then throws the wiring
error `INVALID_RELATIONAL_CHANGE_SET` and runs no statement. `details.missing`
names the absent part, for example `root`, `children.menu_items`, or
`missingReferencedChildRows`.

### Limits

- **The key of a child row is unique in its table for one aggregate.** The
  key does not need the identity of the aggregate. The key of an opening hours
  row is `[weekday, opensAt]`, and the statements add `restaurantId`.
- **No nested structures.** A row holds no rows. A table below a child table
  is one more property of `children`. Its rows carry the key of their parent
  row, and it references the parent table, as `menu_item_allergens` does.
- **An updated row is a whole row.** The change set has no column diff. An
  `update` statement writes each column of the row.
- **The root row has no column diff.** `rootChanged` tells that the root row
  changed. It does not tell which column changed. A root update that writes
  each column fires a trigger with `UPDATE OF` on an unchanged column too.
  Give that trigger a condition, for example
  `WHEN (OLD.name IS DISTINCT FROM NEW.name)`.
- **A table that another table references needs an `update` statement.**
  Without one, the flush removes a changed row and inserts it again. The
  remove then fails on the foreign key, or a cascade removes the rows that
  reference it. A deferred foreign key does not change this rule.
- **The definition knows no schema.** If a foreign key connects two child
  tables, name it with `references`. A foreign key that `references` does not
  name can fail at run time.
- **A replaced row is a new row for the database.** The delete triggers and
  the insert triggers of the table fire. Generated columns get new values.
- **A unique column that is not the key can fail an update.** The fault needs
  a table with an `update` statement and a change that moves a unique value
  between two rows. Examples are two rows that swap a position, and a row that
  goes into the middle of an ordered list. Make the position the key, or make
  the constraint deferrable.
- **A removed row of a referenced table keeps its unique values until the
  update ends.** The removes of a table that another table references run
  last. If a new row or a changed row takes a unique value of that removed
  row in the same write, the statement fails. PostgreSQL gives the error
  `23505`. Make the constraint `DEFERRABLE INITIALLY DEFERRED`.
- **The check of the references needs the key of the referenced table.** The
  kit compares the result of a function of `references` with the keys of the
  referenced table. The foreign key must thus point to the columns that the
  `key` function of the referenced table reads. If the foreign key points to
  other columns, the function cannot give that key. The function must then
  return `undefined`. The reference then gives the reference order only, and
  the kit does not check it.
- **A cascade between two child tables can remove a row that the aggregate
  holds, if the kit does not check the reference.** The kit does not check a
  reference whose function gives `null` or `undefined`. The fault needs an
  aggregate that removes a row while a row of another table references it.
  Without a cascade, the foreign key rejects that update. PostgreSQL gives the
  error `23503`. With `ON DELETE CASCADE`, the database removes the row that
  references the removed row, and the update gives no error. The store then
  does not hold a row that the aggregate holds. Give such a foreign key no
  cascade. Only a table with the `removalCascade` `"schema"` that references a
  table with the `removalCascade` `"definition"` needs that cascade.
- **`removalCascade: "schema"` needs the cascade in the schema.** If a
  foreign key of the table has no cascade, the statement that removes the
  referenced row fails on that foreign key. That statement is the root remove,
  or the `remove` statement of a child table that the table references. If the
  table has no foreign key, its rows stay as orphans without an error.

## Event-sourced flush

For an event-sourced aggregate, the registered event batch is the write model:

```ts
const orderStreamPersistence: PersistenceModel<
  Order,
  number,
  number | undefined
> = {
  capture: (order) => order.version,
  changes: (baseline, order) =>
    baseline === order.version ? undefined : order.version,
  isEmpty: (version) => version === undefined,
};

interface ForAppendingOrderEvents
  extends AggregatePersistence<Order, OrderId> {}

const eventSourcedOrders = defineRepository<ForAppendingOrderEvents>()({
  aggregate: Order,
  persistence: orderStreamPersistence,
  create: (tx: EventStoreTx, tracking: RepositoryTracking<Order>) =>
    new EventSourcedOrderReadAdapter(tx, tracking),
  flush: async (tx: EventStoreTx, write) => {
    await tx.eventStore.append(
      write.aggregateIdentity,
      write.events,
      { expectedVersion: write.expectedVersion ?? 0 },
    );
  },
  mapError: mapOrderPersistenceError,
});
```

Use `write.events`, not `aggregate.pendingEvents`. The receipt is the exact
immutable batch registered by the use case. A retry rebuilds a fresh unit of
work and records a fresh batch. One transaction attempt never reads a
moving pending-event list.

The event-store append and outbox write must share the same transaction. A
failed append or outbox write rolls both back, and the aggregate acknowledges
nothing.

## Snapshots stay outside the aggregate

A snapshot is derived persistence data, not domain behavior. Define its shape
and migration next to the adapter:

```ts
const orderSnapshots = defineSnapshotModel({
  aggregateType: "Order",
  schemaVersion: 2,
  capture: (order: Order): OrderSnapshotV2 => ({
    status: order.status,
    items: order.items.map(toItemSnapshot),
  }),
  migrate: (stored, storedVersion) =>
    migrateOrderSnapshot(stored, storedVersion),
  reconstitute: (id, state, version) =>
    Order.reconstitute(id, fromOrderSnapshot(state), version),
});
```

The application decides when to capture and store it:

```ts
const snapshot = captureAggregateSnapshot(
  orderSnapshots,
  order,
  clock(),
);

await snapshotStore.save(identity, snapshot);
```

Loading creates a fresh aggregate. For event sourcing, replay the events after
`snapshot.version` on that fresh instance and let the kit check that the
replay ends at the stream head:

```ts
const discardSnapshotAndReplay = async (): Promise<Order | undefined> => {
  const replayed = await replayFromZero(orderId);
  await snapshotStore.delete(identity);
  return replayed;
};

const read = await readStreamPages(eventStore, identity, {
  fromVersion: snapshot.version,
  limit: 256,
});
if (!read.reachable) return discardSnapshotAndReplay();

const reconstituted = await reconstituteAggregateFromStreamPages(
  () => reconstituteAggregateFromSnapshot(orderSnapshots, orderId, snapshot),
  read,
);
if (reconstituted.isErr()) return discardSnapshotAndReplay();
const order = reconstituted.value;
```

A snapshot beyond the head outlived its stream. `readStreamPages` reports
that window as `reachable: false`, and the check before the replay discards
the snapshot. `readStreamPages` reads the events after the snapshot page by
page. Pages that end short of the target version throw
`ReplayTargetMismatchError`, and a page that runs past it throws
`InvalidEventStreamPageError`: in both cases the adapter broke its contract.
The complete recipe with the coded discard set is in
[Event Sourcing -> Snapshots](./event-sourcing.md#snapshots).

`captureAggregateSnapshot` supplies no hidden clock and performs no I/O. It
copies the DTO and rejects functions, promises, errors, symbol-keyed fields,
and class instances that cannot round-trip safely. Map child entities and
value objects to persistence DTOs explicitly.

A missing stored schema version means schema `1`. A mismatch without a
`migrate` function throws `SnapshotSchemaMismatchError`. The usual event-store
fallback is to discard the derived snapshot and replay the stream from zero.

## Domain deletion versus physical removal

Most user-facing “delete” actions are domain transitions: cancel, archive,
close, revoke, expire. Put that language on the aggregate and register an
update:

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);

  order.archive(reason, clock());
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

If the row, document, or stream must disappear, use `remove`:

```ts
await new UnitOfWork(deps).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);

  order.recordErasure(erasedAt);
  repositories.orders.remove(order, { expectedVersion: versionAtLoad });
});
```

The removal and its event/outbox batch commit atomically. After commit, the
kit discards the exact pending batch because there is no saved row to observe.
The identity map is tombstoned immediately, so the same identity cannot be
loaded or re-registered later in that run.

The removal also ends the event source of the aggregate in the outbox. The kit
does not support a re-created identity: give the new aggregate a new id. Once
the removed aggregate committed events, an outbox that keeps source heads
rejects the first events of a new aggregate under the same identity. A
re-creation that commits only state passes until the aggregate commits its
first event. `outboxWriterAcceptingEventLoss` keeps no heads and detects
nothing.

This is the standard way to erase personal data from an event-sourced aggregate,
when the application needs no history of it. The event-store port has no delete
method, so the flush of the definition deletes the stream in the adapter. The
stream goes, but other copies stay. Purge them too: a snapshot, outbox records
and dead letters, projections, and idempotency outcomes.

For the snapshot, call `SnapshotStore.endSnapshots(identity)`, not `delete`. An
application saves a snapshot after the commit, so a save can land after the
removal. After `delete`, that save stores the personal data again, and no later
load discards it. After `endSnapshots`, it stores nothing. Run `endSnapshots` in the
transaction of the removal. If the snapshots are in another database, call
`endSnapshots` before the removal. The store keeps the identity as a mark, so keep
personal data out of aggregate ids.

A message
that already left the process cannot come back, so its consumers must react to
the erasure event. Ask your data protection officer whether this meets your
legal duties.

Bulk retention cleanup is a different port. Do not hydrate thousands of
aggregates only to delete rows with no business decision. Define an
infrastructure capability such as `ExpiredOrderPurger.purgeExpired(before)`
and keep its bounded, predicated statement outside the aggregate repository.

## Query methods and specifications

Keep adapter-native query languages out of the port:

```ts
interface InvoiceRepository
  extends AggregatePersistence<Invoice, InvoiceId> {
  findDunningCandidates(
    criteria: DunningCriteria,
    page: DunningPageRequest,
  ): Promise<DunningCandidatePage>;
}
```

A multi-result method needs a stable total order and a hard page bound. If the
result serves a screen or report, use a read-model query instead of loading
write-side aggregates.

When a criterion is genuinely domain language, a `Specification` can carry it:

```ts
class OverdueInvoice extends Specification<Invoice> {
  readonly name = "overdue invoice";

  constructor(readonly today: Date) {
    super();
  }

  isSatisfiedBy(invoice: Invoice): boolean {
    return invoice.status === "open" && invoice.dueDate < this.today;
  }
}
```

An in-memory adapter evaluates it directly. A database adapter translates
known specification types to bounded SQL. Test both paths against the same
fixtures so the predicate and translation cannot drift unnoticed.

## Identity and errors

Generate identities in the application before creating the aggregate. UUID
v4/v7, ULID, KSUID, or another collision-resistant generator works across
concurrent processes. `Date.now()` and process-local counters do not.

Repository failures are specific infrastructure signals:

- `AggregateNotFoundError`: `getById` found no aggregate.
- `DuplicateAggregateError`: `add` collided with an existing identity.
- `ConcurrencyConflictError`: a stale `update` or `remove` lost its OCC race.

A concurrency conflict is retryable only as a new application operation:
reload, reapply the command, and register the new write. A duplicate add is
deterministic for that identity and must not be retried unchanged.

## Certification

Run `createRepositoryContractTests` or
`createEsRepositoryContractTests` against the real adapter and database. The
suites cover explicit lifecycle routing, identity maps, duplicate creation,
stale writers, rollback, no-op writes, exact event batches, outbox atomicity,
and physical removal where declared.

```ts
for (const contract of createRepositoryContractTests(harness)) {
  (contract.skipped ? it.skip : it)(contract.name, contract.run);
}
```

Keep capability skips visible. A skipped test names a rule that applies to
the adapter, but that the adapter or the harness does not yet prove.

A test of an operation that the repository does not have is not in the suite.
An append-only port has no `update`. Set `updatesAreSupported: false` on the
harness, and the suite leaves out every update proof. A port without `remove`
keeps the default `removesAreSupported`, and the suite leaves out the remove
proofs. The suite checks both values against the repository and fails when
one does not match, so a wrong value cannot drop the OCC proofs. The
duplicate-add proof is the concurrency proof that remains for an append-only
port, so it is mandatory there. Provide `createAggregateWithId` and keep
`insertsAreDuplicateChecked`, or the proof fails instead of skipping.

If the store has a unique constraint beside the identity, provide
`createAggregateWithBusinessKeyOf(aggregate)`. It gives a new aggregate with an
id of its own and the business key of `aggregate`. The suite then proves that a
taken business key does not become `DuplicateAggregateError`. The suite cannot
see the constraints of the store. So this test stays a visible skip when the
harness does not provide the function, also for a store without such a
constraint.

The suite is the only proof of the OCC predicate. A missing or wrong predicate
raises no error: the stale write succeeds, and the newer state is lost. The
suite turns that silent loss into a failing test. Bind it to every adapter you
ship.

The harness supplies `committedOutboxEvents()` and `failNextOutboxWrite()`.
Put the adapter's own outbox writer behind them, in the same transaction as
the aggregate write. The suite reads back what the outbox writer received: the
event ids of the batch, and the position facts `aggregateVersion`,
`commitSequence`, and `commitSize`. It proves that a rollback and a failed
outbox write leave no record and roll the aggregate write back. It does not
prove the source head or `previousEventfulAggregateVersion`;
`createOutboxContractTests` proves those. For an in-memory adapter, the
harness in
[`src/testing/repository-contract.test.ts`](https://github.com/shi-rudo/ddd-kit-ts/blob/main/src/testing/repository-contract.test.ts)
is the model: its outbox records live inside the store that the transaction
snapshot covers, so a rollback discards them with the rows.

The suite needs overlapping `run` calls. The stale-writer proofs hold one
transaction open while a second one loads, writes, and commits. So `run` must
give each call its own transaction and connection, and the load must not lock
the row. A single-connection embedded database cannot host the suite: the
second `run` call waits for the first one, and nothing completes. The first
proof of the suite is an environment preflight. It holds one `run` call open
and starts a second one. When the second call does not complete within one
second, the preflight fails and names the requirement. The stale-writer proofs
apply the same bound to their committing `run` call, so they fail with the same
message. Give the harness a real database with a connection pool. Keep the
embedded database for tests that do not overlap. When a second connection or
a commit needs more than one second, set `overlappingCallsBoundMs` on the
harness. A slow network is one cause. The failure path takes up to twice the
bound. Keep that, plus environment creation and teardown, below the test
timeout of the runner.

For the breaking cutover from v2.2 or an earlier v3 release candidate, follow
[Migrating to v3](/guide/migrating-to-v3).
