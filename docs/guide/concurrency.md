# Concurrency & Thread Safety

JavaScript runs ordinary user code on one thread, but that does not make a
domain model concurrency-safe. Every `await` is a pause point. While one
request waits, another request, worker, retry, or deployment replica can load
and change the same aggregate.

The kit therefore combines four rules:

- Aggregate instances live for one application operation.
- A `UnitOfWork` returns one instance per aggregate identifier in that operation.
- Repository adapters use optimistic concurrency control.
- domain events become durable in the same transaction as aggregate state.

## One operation, one object graph

An operation is one command, request, queue delivery, scheduled job, or event
reaction. Load the aggregate inside that operation, make the decision, register
the write, and then discard the object.

Do not cache aggregates in module scope or on long-lived services. An
aggregate is an in-memory view of persisted facts at a particular version.
Once the operation ends, that view is stale.

```ts
async function updateQuantity(
  orderId: OrderId,
  itemId: ItemId,
  quantity: number,
): Promise<void> {
  await uow.run(async ({ repositories }) => {
    const order = await repositories.orders.getById(orderId);

    order.updateItemQuantity(itemId, quantity);
    repositories.orders.update(order, { expectedVersion: versionAtLoad });
  });
}
```

Inside `run`, repeated loads of the same aggregate class and id return the same
object from the identity map. This behavior is more than a cache. Two instances
can let incompatible decisions and event batches claim the same
identity in one transaction.

## What the `await` race looks like

This service is unsafe even though no individual stack frame runs in parallel:

```ts
class OrderService {
  private cachedOrder: Order;

  async incrementQuantity(itemId: ItemId): Promise<void> {
    const oldQuantity = this.cachedOrder.itemQuantity(itemId);
    await someAsyncOperation();
    this.cachedOrder.changeItemQuantity(itemId, oldQuantity + 1);
  }
}
```

While the method waits, another operation can commit a newer order. An
in-process mutex protects only one process. It cannot coordinate another
Node worker, serverless isolate, queue consumer, or deployment replica. The
reliable boundary is a database version predicate.

## Where the expected version lives

The aggregate exposes only its current domain version. It does not know which
version a database row or event stream held when this operation loaded it.

The repository read adapter supplies that fact to `RepositoryTracking`:

```ts
const row = await loadOrderRow(tx, id);
if (!row) return undefined;

const order = Order.reconstitute(id, row.state, row.version);
return tracking.trackLoaded(order);
```

`UnitOfWork` captures the loaded version and later supplies it to the adapter's
`flush` callback as `write.expectedVersion`. It also supplies the current
`write.version`, the adapter-owned change set, and the exact event batch
registered by the use case.

The kit does not infer creation from a version number:

```ts
repositories.orders.add(newOrder); // no expected version
repositories.orders.update(loadedOrder, { expectedVersion: versionAtLoad });
```

A new aggregate can already be at version 1 or 2 because its factory recorded
facts. Conversely, an existing aggregate can legitimately be at version 0.
Explicit `add` and `update` make the lifecycle unambiguous.

## Optimistic concurrency in `flush`

An update compares the stored row with `write.expectedVersion` and writes
`write.version` as the new value. An `add` uses an insert that the aggregate
id's unique constraint protects. `versionedFlush` builds that flush from the
store statements and owns the error branches:

```ts
flush: versionedFlush({
  insert: (tx: DrizzleTx, write) => insertOrder(tx, write),
  isDuplicateIdentity: isDuplicateOrderId,
  update: async (tx, write) => {
    const result = await tx
      .update(orders)
      .set({
        ...write.changes.value,
        version: write.version,
      })
      .where(and(
        eq(orders.id, write.aggregateIdentity.aggregateId),
        eq(orders.version, write.expectedVersion),
      ));
    return result.rowsAffected;
  },
  currentVersion: (tx, id) => loadOrderVersion(tx, id),
}),
```

Zero affected rows means that another writer moved the row. The helper then
reads `currentVersion` and raises `ConcurrencyConflictError` with
`expectedVersion` and the stored version. An insert of an id that already
exists becomes `DuplicateAggregateError`. A taken business key does not: its
error reaches `mapError`. The
[repository guide](./repository.md#the-flush-and-the-occ-contract) documents
the statements and the hand-written alternative.

For an event stream, append `write.events` with `write.expectedVersion ?? 0`.
The event store runs the version check, so that flush stays hand-written.

The receipt is immutable. The adapter must not inspect mutable aggregate state
during the flush. `UnitOfWork` compares the registered version, event batch,
and persistence capture before and after the asynchronous flush. If one
value changes, the transaction rolls back with `AGGREGATE_TRACKING`.

## Multi-table aggregates

When one aggregate spans several tables, the root row still owns the OCC
version. The adapter's `PersistenceModel` captures a baseline at load and
derives an explicit change set when the use case registers `update`.

That change set can identify changed child collections or contain a complete
replacement DTO. Either strategy is valid. What matters is that the root-row
version predicate still participates in the same transaction. Updating only a
child table while leaving the root version unchanged permits a later writer to
overwrite the change undetected.

`setStateWithoutVersionBump` remains a deliberate escape hatch for data where
a lost concurrent update is acceptable, such as a disposable display cache.
Do not use it for domain-meaningful state.

## The version that the caller saw

The flush guards the time from the load to the write. It cannot guard the
time before the load.

An editor reads a catalog item at version 3 and submits a rename ten minutes
later. In that time, another editor renames the item, and the store holds
version 4. The command of the first editor loads version 4, and the flush
finds version 4. The write succeeds, and it replaces a name that the first
editor never saw.

Only the caller knows the version that its decision used. Thus each `update`
and each `remove` states that version as `expectedVersion`:

| The decision used | Pass |
| --- | --- |
| only the state that this run loaded | `versionAtLoad` |
| a read that a person or another system made before this run | the version of that read |

The argument has no default. A call without it throws `AGGREGATE_TRACKING`
with the reason `expected_version_missing`.

A rename carries the decision of an editor. The read side gives the editor
the version together with the name, and the command brings it back as
`seenVersion`:

<<< ../../examples/conflict-handling/conflict-handling-example.ts#rename-catalog-item{ts}

If the loaded version differs from `seenVersion`, `update` throws
`ExpectedVersionMismatchError` and registers no write. The error is not
retryable, because a new attempt loads the same newer version. The handler
returns `ITEM_CHANGED_SINCE_READ`. The editor reads the item again and
decides again. `createKitPublicErrors` maps the error to HTTP 409.

The handler also catches a retryable `ConcurrencyConflictError`. A rename
can lose the race between its load and its flush. With a
`RetryingTransactionScope`, the next attempt loads the newer version and
fails with `ExpectedVersionMismatchError`. Without a retry, the conflict
reaches the handler. The two errors mean the same to the editor.

A reservation decides on the stock that the run loads. No person saw a
version, so the handler passes `versionAtLoad`:

<<< ../../examples/conflict-handling/conflict-handling-example.ts#reserve-stock{ts}

Here a retry is correct. Each attempt loads the current stock and decides
again.

Validate a version from a request at the boundary, then brand it with
`toVersion`. An `expectedVersion` that is not a safe integer of at least zero
fails the call with `INVALID_VERSION`. That is a wiring error, not a
validation result. An HTTP API can carry the version in an `ETag` and read it
from `If-Match`. A handler that reads `If-Match` maps
`ExpectedVersionMismatchError` to HTTP 412, the status for a failed request
precondition. The HTTP 409 of `createKitPublicErrors` fits a version that the
request body carries.

## Handling conflicts

When an adapter throws `ConcurrencyConflictError`, the application has three
choices. It can retry the operation, return HTTP 409, or accept
last-write-wins for that path.

Read `retryable` before you retry. Three of the four reasons are retryable:
another writer moved the aggregate (`stale_version`), the aggregate is gone
(`aggregate_absent`), or the version read failed (`version_unknown`). The
fourth, `version_unchanged`, names a defect of the adapter and is not
retryable. The [repository guide](./repository.md#the-flush-and-the-occ-contract)
states the two causes and the fix.

The two flags carry different alerts. A conflict with `retryable: false` is a
defect: alert on any occurrence. A conflict with `retryable: true` is the
expected background of a busy store: alert on a change of the rate, not on the
count.

A conflict that leaves a unit of work names the write that failed in
`intent`: `add`, `update`, or `remove`. The unit of work sets it, because a
flush or an event store reports only what it observed. The intent tells a
responder how serious an `aggregate_absent` is. On an update, another writer
removed the aggregate under a running use case. On a remove, two removals
raced, and the aggregate is gone as intended. A conflict outside a unit of
work, for example from a direct `withCommit` flush, has `intent: null`.

Do not make `version_unchanged` retryable in the `isRetryable` of a retry
policy. A retry of a predicate defect fires on every write and multiplies the
load of a broken deployment. If the version read of the adapter answers from
the snapshot of the transaction, make it a locking read. The repository
contract suites reject an adapter whose version read answers from the snapshot.

Do not catch the conflict inside the same `run` callback and continue using the
aggregate. Its decision was made from stale facts. A retry must start a fresh
unit of work, open a fresh transaction, reload fresh instances, and run the
command again.

## Retrying the operation

`RetryingTransactionScope` keeps retry policy at the transaction boundary:

```ts
const scope = new RetryingTransactionScope(drizzleScope, {
  maxAttempts: 3,
  baseDelayMs: 50,
  maxDelayMs: 1_000,
});

const uow = new UnitOfWork({
  scope,
  outbox: transactionalOutbox,
  repositories,
});
```

Each attempt receives a new transaction, new repository adapters, and a new
identity map. By default, the nearest `retryable` marker in the cause chain
decides, so the scope recognizes a `ConcurrencyConflictError` that an adapter
wrapped in an error without a marker. An error that states `retryable: false`
is not retried, whatever its cause states. The scope uses exponential backoff
with jitter. If a driver exposes serialization failures directly, configure `isRetryable`.
Examples include PostgreSQL `40001` and SQLite `SQLITE_BUSY`. Accept only a
failure that proves that the transaction did not commit. A connection that
fails at the commit does not prove it: the commit can be durable, and a new
attempt then runs the command a second time.

Keep non-transactional effects out of the callback. A rolled-back attempt must
not already have sent email, called a webhook, or published to a broker. Put
durable external delivery behind a transactional outbox.

::: warning Retry needs a transactional outbox
The outbox write must use the same database transaction as aggregate state.
On its own, `InMemoryOutbox` cannot roll back rows from a failed attempt. An
`InMemoryTransactionScope` gives it a rollback for tests. It stays a test and
demo adapter, not a production companion for transaction retries.
:::

## Isolation levels

The OCC pattern works under common `READ COMMITTED` databases:

```sql
UPDATE orders
SET state = ?, version = ?
WHERE id = ? AND version = ?
```

The final placeholder is the version captured during load. If another writer
commits first, the predicate matches no row. Stronger isolation levels can
abort the transaction earlier. Map the serialization error to the same retry
policy for the whole operation.

Pessimistic locking is not part of the repository contract. If a genuinely hot
path needs `SELECT ... FOR UPDATE`, keep it inside an intent-revealing adapter
operation and document why OCC is insufficient there. A row lock at the load
closes the time from the load to the write. It does not close the time before
the load, so the write still states the version that its decision used.

## Publication after commit

`UnitOfWork` writes the registered event batches to the outbox before the
database transaction commits. Only after commit does it acknowledge exactly
those batches and run optional in-process observers or the `EventBus`.

The bus remains an in-process dispatcher. It gives deterministic event order,
but it is not a durability, cross-process delivery, or retry boundary. The
transaction and outbox provide durability.

## Invariants to preserve

- Use one aggregate instance per class and id inside an operation.
- Register `add`, `update`, or `remove` only after domain decisions finish.
- State the version that the decision used on each `update` and `remove`.
- Compare updates and deletes with `write.expectedVersion`.
- If only child tables changed, advance the root version.
- Persist `write.changes` and `write.events`. Do not read the aggregate again.
- Retry conflicts by rerunning the whole operation with fresh state.
- Keep external effects outside retryable transactions or behind the outbox.

With those rules, JavaScript pause points and multi-process execution do not
turn ordinary aggregate updates into silent lost writes.
