# Outbox And Transactions

A domain event is useful only if it survives the same commit as the state
change that produced it. The transactional outbox is the pattern for that:
write the aggregate and enqueue its events in one database transaction, then
deliver the events after the commit.

The kit gives you five pieces:

- `TransactionScope<TCtx>`: opens the storage transaction.
- `UnitOfWork`: owns repository tracking, immutable write receipts, and the
  standard aggregate write protocol.
- `withCommit`: runs the use case, collects aggregate events, writes the
  outbox row, commits, then publishes optional in-process notifications. The
  unit of work builds on it. Custom infrastructure can also use it directly.
- `OutboxWriter<Evt>` / `Outbox<Evt>`: the durable queue boundary.
- `OutboxDispatcher`: a small poller for setups that do not already have CDC
  or broker-owned delivery.

The main path looks like this:

```ts
import { UnitOfWork, versionAtLoad } from "@shirudo/ddd-kit";
import { InMemoryOutbox } from "@shirudo/ddd-kit/testing";

const outbox = new InMemoryOutbox<OrderEvent>();

const orderId = await new UnitOfWork({
  scope,
  outbox,
  repositories: { orders: orderRepositoryDefinition },
}).run(async ({ repositories }) => {
  const order = await repositories.orders.getById(id);

  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
  return order.id;
});
```

The important line is the call of `repositories.orders.update`. It registers
the persistence intent after the domain decision and event recording. The unit of
work freezes the change set and exact event batch. It flushes both values in
the transaction. `withCommit` owns the outbox and post-commit acknowledgement.

An unregistered change rejects the operation. It cannot commit state without
its events.

## What Happens On Commit

`withCommit` does the same sequence every time:

1. It calls `scope.transactional(...)`.
2. The unit of work builds transaction-bound read adapters and tracking.
3. Your callback loads aggregates, makes domain decisions, and registers
   explicit writes. Each registration stamps the pending events of its
   aggregate that are still unstamped, with `eventStampFactory` and
   `stampOptions` from the dependencies.
4. Still inside the transaction, the unit of work freezes and flushes the
   registered receipts. `withCommit` collects every registered aggregate
   and calls `outbox.add(events, tx)` with the exact batches and the
   transaction of the scope.
5. The transaction commits.
6. After commit, `withCommit` acknowledges every saved aggregate through a
   non-exported capability and discards collected events for deleted rows.
7. The optional application observer
   `onPersisted(aggregate, version, context)` runs for successfully acknowledged
   saved aggregates only, after every commit record has completed its
   acknowledgement attempt. Its version argument is the commit-time value
   captured before any observer ran.
8. If a `bus` was supplied, it publishes the same committed events to
   in-process subscribers.

If the transaction rolls back, step 5 never happens. The aggregate still has
its pending events. Discard a loaded instance and load it again. For a new
instance, see [After a failed run](./unit-of-work.md#after-a-failed-run).

A direct `withCommit` callback writes before it registers. If that write
stores the events themselves, for example an event store append, stamp them
first with `stampPendingEvents`. The registration keeps those stamps.

`onPersisted` can run asynchronously. `withCommit` waits for it, but it is not a
delivery guarantee. All invocations and the optional bus publication share one
absolute `postCommitTimeoutMs` budget (30 seconds by default), rather than
receiving a fresh budget each. Every invocation receives an `ExecutionContext`
with the corresponding `signal` and shared absolute `deadlineAt`. If the
deadline expires, observers and bus work that did not start are skipped.

A throw, timeout, or request abort is reported to `onPersistError`. It never
rejects the committed result.

Use the outbox for side effects that must survive a process crash. The same
failure observer reports a runtime failure in the internal acknowledgement
step. Peer aggregates are still processed. Only successfully acknowledged
aggregates reach `onPersisted`.

If `bus.publish` fails, times out, or is aborted after the commit, `withCommit`
does not reject. The write already succeeded, and returning an error would make
normal callers retry a committed command. It receives whatever remains of the
same post-commit budget after application observers. Wire `onPublishError` to
logs or metrics, and let the outbox deliver the durable copy.

## TransactionScope

`TransactionScope<TCtx>` is intentionally small:

```ts
interface TransactionalOptions {
  readonly signal?: AbortSignal;
  readonly onAttemptStart?: () => void;
  readonly onNotCommitted?: (transaction: {
    readonly callback: unknown;
    readonly result: unknown;
  }) => void;
}

interface TransactionScope<TCtx> {
  transactional<T>(
    fn: (ctx: TCtx) => Promise<T>,
    options?: TransactionalOptions,
  ): Promise<T>;
}
```

A scope that can open more than one transaction for one call, for example a
retrying scope, calls `onAttemptStart` before each attempt opens its
transaction. `UnitOfWork.run` uses it to label a failure by the attempt that
raised it. `RetryingTransactionScope` calls it. A scope that opens one
transaction per call ignores it. A scope that
wraps another scope passes the options object on unchanged: a copy such as
`{ signal }` drops the hooks.

A scope can reject after `fn` resolved although the commit is durable, for
example when the connection fails after the scope sent the commit. A scope
that knows how its commit ended states it: an error in the cause chain of the
rejection carries a `commitOutcome` property. The type `CommitOutcome` has
the two values. `"not-committed"` states that no write of the transaction is
durable. `"unknown"` states that the writes can be durable.

```ts
import type { CommitOutcome } from "@shirudo/ddd-kit";

class CommitWithoutAnswerError extends Error {
  readonly commitOutcome = "unknown" satisfies CommitOutcome;
}
```

Without that property, the outcome is unknown. `retryable: true` does not
change this: it recommends a new attempt and states nothing about the commit.
So a scope that knows of a rollback, for example after a serialization failure,
states `commitOutcome: "not-committed"` and `retryable: true`.

The scope that owns the transaction also calls `onNotCommitted` before it
rejects, if `fn` resolved and nothing committed. It passes `fn` and the
value that `fn` resolved with:

```ts
const result = await fn(tx);
try {
  await commit(tx);
} catch (failure) {
  if (isSerializationFailure(failure)) {
    options?.onNotCommitted?.({ callback: fn, result });
  }
  throw failure;
}
```

`fn` names the transaction, and the value names the attempt. An error cannot do
that: it can come from a later attempt, or from a second transaction of a
wrapping scope. So only this call releases a [leased idempotency key](/guide/idempotency#the-staged-crash-window).
Without the call, the key stays locked until its lease expires. Do not make the
call when the commit is durable or its outcome is unknown: a command, such as a
payment, can then run two times.

If your scope gives the scope that it wraps its own callback, for example to map
the transaction handle, it must report the callback that it received:

```ts
transactional: (fn, options) =>
  inner.transactional((tx) => fn(mapTransaction(tx)), {
    signal: options?.signal,
    onAttemptStart: options?.onAttemptStart,
    onNotCommitted: ({ result }) =>
      options?.onNotCommitted?.({ callback: fn, result }),
  }),
```

If it passes the hook on unchanged instead, the key stays locked after a rollback.

::: warning
Do not mark a connection that failed during the commit as retryable.
`RetryingTransactionScope` runs the callback again after each retryable
rejection, and the first commit can be durable. For a command that must not run
two times, such as a payment, also use an idempotency key. See
[Idempotency](/guide/idempotency).
:::

`UnitOfWork.run` reports the outcome as
[`CommitError.commitOutcome`](/guide/unit-of-work#the-commit-outcome).
Prove these rules for your scope with `createTransactionScopeContractTests`, see
[Contract tests](/guide/unit-of-work#contract-tests).

`TCtx` is whatever your persistence layer exposes inside a transaction:
Drizzle `tx`, Prisma `tx`, a Mongo session, or `undefined` for a fake test
scope. Name it explicitly. A context-free scope should be
`TransactionScope<undefined>`, not an accidental `unknown`.

<<< ../../packages/ddd-kit-pg/test/drizzle/drizzle-transaction-scope.ts#drizzle-scope{ts}

Give the scope the configuration of your Drizzle database, for example `schema`
and `casing`. The scope creates its own Drizzle database for each transaction.

The scope takes the connection from the pool itself. These guards are necessary
with `drizzle-orm` 0.45.4 over `pg`:

- **The listener.** Drizzle does not listen to the `error` event of the client
  of a transaction. If the connection fails, that event ends the process.
- **The release.** If the `begin` fails, Drizzle does not give the connection
  back, and the pool loses one place. If the rollback fails, Drizzle gives the
  connection back with a transaction that can still be open. The scope destroys
  the connection in both cases.
- **The last statement.** If the callback catches the failure of a statement,
  PostgreSQL answers the commit with a rollback. Drizzle does not read that
  answer, so its `transaction` resolves although nothing committed.

This scope states no `commitOutcome` and does not call `onNotCommitted`. After a commit without a reply, Drizzle
sends a rollback, and the failure of that rollback hides the failure of the
commit. `UnitOfWork.run` and `IdempotentUnitOfWork.run` report the outcome
`"unknown"`. `withCommit` and `withIdempotentCommit` reject with the error of
Drizzle, so read each rejection without a `commitOutcome` as unknown. The scope
also marks no serialization failure as retryable. If you retry, add those errors
to `isRetryable` of `RetryingTransactionScope`. Your `isRetryable` replaces the
default rule, so keep that rule in it:

```ts
isRetryable: (error) =>
  nearestRetryableMarker(error) === true || hasCode(error, "40001"),
```

Here `hasCode` is a function of yours that looks for the code in the cause chain.

Await each statement inside the callback. Drizzle does not refuse a statement
that starts after its transaction ended.

Test file: `packages/ddd-kit-pg/test/drizzle/drizzle-transaction-boundary.test.ts`.

Repository definitions bind their read adapter and flush callback to that
transaction handle. Application code sees neither `tx` nor registration:

```ts
await uow.run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);

  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
  return order.id;
});
```

For a no-context test scope:

```ts
const scope: TransactionScope<undefined> = {
  transactional: (fn) => fn(undefined),
};

await withCommit({ scope, outbox }, async () => "ok");
```

This scope has no rollback. For a test that rolls back or retries, use
`InMemoryTransactionScope`; see
[In-memory transactions](./unit-of-work.md#in-memory-transactions).

`TransactionScope` does not track aggregates, repository intent, or deletes.
That lives in `UnitOfWork` above it. `withCommit` remains the lower-level commit
lifecycle for custom infrastructure compositions.
If you need transaction-bound repositories, registration, and an identity map,
use `UnitOfWork`.

## The Outbox Ports

The write side depends only on `OutboxWriter`:

```ts
interface OutboxWriter<Evt extends AnyDomainEvent, TCtx = unknown> {
  add(
    events: ReadonlyArray<EventCommitCandidate<Evt>>,
    tx: TCtx,
  ): Promise<void>;
  endEventSources(
    sources: ReadonlyArray<AggregateIdentity>,
    tx: TCtx,
  ): Promise<void>;
}
```

`withCommit` calls `add()` inside the same transaction as the aggregate
write, and it hands over the transaction that the `TransactionScope` opened. So
one writer instance can serve every request. Write with `tx`: a writer that
ignores it still compiles, but its write does not roll back with the aggregate.
The rollback tests of `createOutboxContractTests` catch this. An outbox without
a transaction, such as `InMemoryOutbox`, leaves the parameter out.

The candidate array is frozen, because the in-process bus publishes the
events of the same candidates. An adapter cannot change it: a `sort`, `push`,
or `splice` throws, and so does an assignment in strict-mode code. To reorder
the candidates, copy the array first.
The candidate contains the aggregate source, current aggregate version,
commit sequence, and commit size. The writer owns the durable event-source
head: it links the candidate to the preceding eventful commit and persists the
resulting `CommittedDomainEvent`. That is the delivery and continuity
guarantee. The actual delivery mechanism is a separate decision.

When a use case removes an aggregate, `withCommit` calls `endEventSources()`
in the same transaction, after `add()`. The writer marks the head of each
source as ended, and a later `add()` rejects a new event of that source. The
kit does not support an aggregate that is created again under a removed
identity: give the new aggregate a new id. An exact retry of a stored event
stays idempotent. A source without events has no head: it stays open, and its
first event starts a new head. The kit detects a re-created identity only when
both the removed and the new aggregate commit events.

If the kit's dispatcher will poll the outbox, implement the full `Outbox`
port:

```ts
interface OutboxRecord<Evt extends AnyDomainEvent> {
  dispatchId: string;
  event: Evt;
  source: AggregateIdentity;
  position: CommitPosition;
  attempts?: number;
}

interface Outbox<Evt extends AnyDomainEvent, TCtx = unknown>
  extends OutboxWriter<Evt, TCtx> {
  getPending(
    limit?: number,
    context?: ExecutionContext,
  ): Promise<ReadonlyArray<OutboxRecord<Evt>>>;
  markDispatched(
    dispatchIds: ReadonlyArray<string>,
    context?: ExecutionContext,
  ): Promise<void>;
}
```

`getPending` must return records in the order of their positions. Within one
event source, that is the commit order, because the writers of a source run one
after the other. Across sources, two concurrent transactions can commit in the
other order than their positions, so the port promises no order between
sources. In SQL, the position is a monotonic column with an `ORDER BY`. A bare
`SELECT` is not an ordering guarantee.

`markDispatched` must be idempotent. Re-acking a dispatched id or an unknown
id should be a no-op. This lets the dispatcher recover from partial failures,
including a write that completes after its caller timed out, without turning
duplicates into crashes. The context is optional for source compatibility, but
the bundled dispatcher always supplies it.

`add()` should dedupe on `eventId`. The usual implementation is a unique
constraint plus an idempotent insert, not a unique-constraint exception. The
table therefore needs the event identity and qualified source as routing
columns:

```sql
create table outbox (
  position bigserial primary key,
  event_id text not null unique,
  aggregate_id text not null,
  aggregate_type text not null,
  aggregate_version integer not null,
  commit_sequence integer not null,
  commit_size integer not null,
  previous_eventful_aggregate_version integer,
  event_type text not null,
  payload jsonb not null,
  dispatched_at timestamptz,
  unique (aggregate_type, aggregate_id, aggregate_version, commit_sequence)
);

create table event_source_head (
  aggregate_type text not null,
  aggregate_id text not null,
  last_eventful_aggregate_version integer not null,
  ended boolean not null default false,
  primary key (aggregate_type, aggregate_id)
);
```

The `payload` column holds JSON, and JSON does not keep a `Date`, a `Map`, a
`Set`, a `bigint`, or `undefined`. Map such a value to JSON before the write, or
call `assertJsonSafe` and reject it. Never let `JSON.stringify` change it. See
[One rule for plain data](./design-decisions.md#one-rule-for-plain-data).

That idempotency rule assumes the ID still identifies the same qualified source
and candidate commit position. The same `eventId` arriving for another
`aggregateType`, `aggregateId`, aggregate version, commit sequence, or commit
size is a caller bug, not a redelivery. Do not overwrite the existing row.
Where the retained row makes the mismatch provable, compare the full candidate
receipt and reject loudly; a bare `ON CONFLICT DO NOTHING` prevents duplicate
rows but cannot diagnose this collision without reading the conflicting row.

Persist routing columns, not only the JSON payload. `withCommit` composes every
bare domain event into an `EventCommitCandidate`; the outbox source finalizes
it as a `CommittedDomainEvent` whose `source` identifies the aggregate and
whose `position` carries the full projection cursor.

The envelope fields have a specific meaning:

- `envelope.event.schemaVersion` is the event payload schema version used for upcasting.
- `envelope.position.aggregateVersion` is the producing aggregate's state version at
  commit time. For an event-sourced aggregate, it is the stream position of
  the event.
- `envelope.position.commitSequence` is the zero-based order of that event within the
  aggregate's commit batch. It is always 0 for an event-sourced aggregate.
- `envelope.position.commitSize` is the total number of events in that commit.
  It is always 1 for an event-sourced aggregate: each event holds its own
  version, so one `add` can carry successive versions of one source.
- `envelope.position.previousEventfulAggregateVersion` links to the aggregate
  version of the immediately preceding eventful commit (`null` for the
  source's first eventful commit). State-only saves do not appear in this
  chain.

Genesis is deliberately represented by an explicit `null`, not `undefined`:
the full cursor therefore survives JSON serialization. SQL adapters must map
the nullable predecessor column to JavaScript `null` when hydrating an
envelope; omitting the property produces an invalid legacy cursor.

Do not infer the predecessor from `write.expectedVersion`. That value is the
OCC baseline and also advances on state-only writes. A durable adapter needs a
source-head record for `(aggregate_type, aggregate_id)`.

Lock the source-head record. Read its `last_eventful_aggregate_version`. Insert
each event with that predecessor. Then advance the head to the candidate
`aggregateVersion` in the same transaction.

Use `(aggregate_type, aggregate_id, aggregate_version, commit_sequence)` as the
unique key for the commit position. All rows for one aggregate version must use
the same `commit_size`. Make sure that these invariants hold before you advance
the source head.

The first source-head row also needs race-safe insert-or-lock behavior. Use the
primary key and retry the losing transaction. Do not continue two concurrent
genesis writes from separate missing-row reads.

Reject a new event whose `aggregateVersion` is below the source head: the
head only moves forward. Keep an `ended` flag on the source-head record.
`endEventSources` sets it in the same transaction as the removal, and `add()`
rejects a new event of an ended source, also above its head. Never prune an
ended head: without it, the source opens again and a re-created identity
passes.

For a projection, the four fields form a gap-proof cursor: the consumer can
reject missing sequences and commits. For general deduplication across all
event sources, use `eventId`.

## InMemoryOutbox

`InMemoryOutbox` is the reference implementation. Use it for tests, examples,
and finite-lifetime demos where process restart losing pending events is
acceptable. It retains one event-source cursor per qualified
aggregate even after dispatch so later eventful commits can be linked. Its
memory therefore grows with distinct aggregate sources, not only with pending
messages. It also retains a bounded, insertion-ordered cache of recently
dispatched receipts -- event ID, qualified source, and candidate commit
position (10,000 by default) -- so an exact post-ack retry remains an idempotent
no-op without touching the source head. Unbounded production
workloads need a durable adapter with an explicit source-head retention policy
that keeps ended heads, and a transactional unique key on `eventId`.

`add` rejects a malformed candidate with `EVENT_COLLECTION_FAILED`: a part that
is not an object, an `eventId` or `type` that is not a string, a source field
that is not a string, or a position that is not a valid commit
position. A valid position has integer fields, an `aggregateVersion` of at
least 0, and a `commitSequence` below `commitSize`. The candidates that
`withCommit` builds pass.

On its own, `InMemoryOutbox` cannot see a rollback. If `endEventSources` ends
a source inside a transaction that rolls back, the source stays ended. The
outbox then rejects every later event of the aggregate, which still exists.
This also happens on the retry of a `RetryingTransactionScope`. Register the
outbox with an `InMemoryTransactionScope` for a test that rolls back or
retries; see [In-memory transactions](./unit-of-work.md#in-memory-transactions).
While a transaction is open, `getPending` returns only committed records.

```ts
import { type DomainEvent } from "@shirudo/ddd-kit";
import { InMemoryOutbox } from "@shirudo/ddd-kit/testing";

type OrderCreated = DomainEvent<"OrderCreated", { orderId: string }>;

const outbox = new InMemoryOutbox<OrderCreated>({
  maxDeliveryAttempts: 10,
  maxRecords: 10_000,
  maxSources: 50_000,
  maxRetainedDispatchedEventIds: 10_000,
});
```

`maxRecords` counts pending plus dead-letter records; moving between those
states does not consume another slot, and acknowledgement releases it.
`maxSources` bounds the permanent per-aggregate source cursors. If either limit
would be crossed, the complete `add()` batch rejects before records or cursors
move. Existing retries remain usable at capacity. Omitting either option leaves
that collection unbounded, supported only for finite-lifetime tests and demos.
Neither collection is silently evicted because forgetting it would weaken
delivery or source-order guarantees.

It uses `envelope.event.eventId` as `dispatchId`, preserves insertion order,
dedupes exact pending, dead-lettered, and recently dispatched re-adds by
`eventId`, and implements dispatch tracking. A contradictory source or commit
position rejects instead of being mistaken for a retry. Once a dispatched
receipt is evicted, a candidate behind the current source head fails with
`EVENT_COLLECTION_FAILED` rather than rewinding the head. `endEventSources` marks the
cursor of a removed aggregate as ended, and a new event of that source fails
with `EVENT_COLLECTION_FAILED` too. A retry of an event at the
current source head still dedupes, because the source cursor names it. This is
intentionally fail-safe, not an unbounded idempotency promise. Durable outboxes keep the
event-ID receipt in storage.

It is not a production outbox for a database-backed app. It is not part of
your database transaction, and it does not roll back when the database rolls
back. If you use it without a dispatcher, pending records accumulate in
memory. For a deliberate no-delivery setup, use the explicit writer:

```ts
import { outboxWriterAcceptingEventLoss } from "@shirudo/ddd-kit";

const outbox = outboxWriterAcceptingEventLoss<OrderEvent>();
```

The name is long because the decision is serious. Use it only when the
events are deliberately best-effort or when the aggregate cannot emit events.

## Dispatching Events

If you do not already have CDC, a broker-owned outbox, or another delivery
system, use `OutboxDispatcher`.

```ts
import {
  OutboxDispatcher,
  eventBusSink,
  type OutboxDispatcherObservers,
} from "@shirudo/ddd-kit";

const outboxObservers: OutboxDispatcherObservers<OrderEvent> = {
  onDispatchError: (error, record) =>
    log.warn({ error, eventId: record.event.eventId }, "dispatch failed"),
  onPollError: (error) => log.warn({ error }, "outbox poll failed"),
  onDeadLetter: (record) =>
    alerts.page({ eventId: record.event.eventId }, "outbox dead letter"),
};

const dispatcher = new OutboxDispatcher({
  outbox,
  sink: eventBusSink(bus),
  observers: outboxObservers,
  deliveryTimeoutMs: 10_000,
  storageTimeoutMs: 5_000,
});

const stop = new AbortController();
void dispatcher.run(stop.signal);

// On shutdown:
stop.abort();
```

The dispatcher has a narrow contract:

- It is at-least-once. A crash after publish but before ack means the record
  will be delivered again.
- It dispatches sequentially in the order of `getPending`: the commit order
  within each event source.
- With a tracking outbox, a failed delivery holds back only its source. The
  pass skips the later records of that source in the batch and delivers the
  records of the other sources. After the batch, the outbox holds back the
  source for the redelivery delay, and the pass delivers each record that a
  later poll returns. A record that the outbox dead-letters does not hold
  back its source. The pass ends at the second failed delivery in a row, so
  an outage of the sink costs two failed deliveries for each pass. With a
  plain `Outbox`, the first failed delivery ends the pass.
- With a tracking outbox, it reports a counted failure with `markFailed` and
  a transient failure with `postpone`, each with a redelivery delay. The
  outbox holds back the record and the later records of its source until the
  delay ends. After a permanent failure, it calls `moveToDeadLetters`, and
  the record is a dead letter at once.
  [Dispatch Tracking And Dead Letters](#dispatch-tracking-and-dead-letters)
  has the delays and the time to a dead letter.
- After a failed cycle, `run()` pauses for the failure backoff. It starts at
  `baseDelayMs` (50 ms by default) and doubles for each failed cycle in a
  row, up to `maxDelayMs` (5 seconds by default). A cycle fails when the
  store fails, when two deliveries fail in a row, or when a delivery fails
  with a plain `Outbox`. One failed delivery whose record waits for its
  redelivery delay is not a failed cycle, and `run()` polls again after
  `pollIntervalMs`. With `redeliveryDelayMs: 0`, no delay holds back the
  failed record. The next poll of the pass returns the record, and the pass
  delivers it again. If no other delivery succeeds between the two failed
  deliveries, the pass ends, and the failure backoff is the pace of the
  record.
- It aborts each sink through its `ExecutionContext` after `deliveryTimeoutMs`
  (30 seconds by default). A sink that ignores the signal cannot keep the
  dispatcher pending, but its foreign I/O can continue as zombie work. With a
  tracking outbox, the expiry of this budget consumes an attempt, whatever the
  classifier says. So a record that makes the sink hang reaches the dead
  letter instead of blocking the outbox forever.
- It bounds `getPending`, `markDispatched`, `markFailed`, `postpone`,
  `moveToDeadLetters`, and `releaseClaims` through `storageTimeoutMs`
  (30 seconds by default) and passes the same context to the store.
- It releases the claims of the records that it did not hand to the sink, if a
  tracking outbox claims its records. [End the claims of records without a
  delivery](#end-the-claims-of-records-without-a-delivery) has the rules.
- It ends a batch before its claims end, if a tracking outbox claims its
  records. [Choose the lease of a claim](#choose-the-lease-of-a-claim) has the
  rules.
- It never rejects from `run()` or `drainOnce()`. Failures go to observers
  and the loop backs off.
- It ends a pass when `getPending` returns a record that the same pass
  already acknowledged. `onPollError` then receives
  `AcknowledgedRecordPendingError`, and the loop backs off. The cause is an
  acknowledgement that did not take effect, or a read that lags behind it.
  After `markDispatched` resolves, a correct adapter never returns the record
  again. The memory of a pass has a limit: it keeps the ids of the last 64
  batches, and of 64 batches from an earlier part of the pass. So a pass
  ends when the outbox returns all its records again and again, also if the
  loop is long. A single record that comes back after more than 64 batches
  can be delivered again without this error.
- It ends a pass when `getPending` returns a record without a valid source.
  It delivers no record of that batch. `onPollError` then receives a
  `TypeError`, and the loop backs off.
- It does not coordinate multiple process instances. If several dispatchers
  poll the same outbox, your adapter must claim records in `getPending`
  (leases, visibility timeouts, row locks, or equivalent). A poll must
  return a record only together with each earlier pending record of the same
  event source. A claim keeps an earlier record out of a poll, and a row lock
  of another statement does the same. In each case, the poll must hold back
  the later records of that source. Without this rule, a second dispatcher
  delivers a later event of an aggregate before its predecessor.
  `FOR UPDATE SKIP LOCKED` alone does not meet this rule: the poll skips the
  locked record and returns the later record of its source. The outbox
  contract suite has a test for the case of a claim. The test runs its polls
  one after the other, so it proves nothing for polls that run at the same
  time. Test concurrent polls in the suite of your adapter.

For cron and serverless runtimes, call `drainOnce()` instead of running a
permanent loop. [Job Queues](./job-queues.md) shows a job of pg-boss that
starts the pass.

```ts
const result = await dispatcher.drainOnce(AbortSignal.timeout(25_000));

if (result === "stopped") {
  log.info("outbox drain stopped before the backlog was empty");
}
```

A `drainOnce()` call during a pass of the same dispatcher instance starts no
competing pass. The call waits for the next pass, which starts when the pass
in flight ends. All the calls that arrive during one pass share the next
pass. So each call gets a read that starts after the call, and `"drained"`
includes a record that a commit stored before the call.

The next pass runs with the signal of the first call that waits for it. The
signal of each other call ends only the wait of that call, and that call
then resolves with `"stopped"`.

A `drainOnce()` call in which a delivery failed returns `"stopped"`, also
when the pass delivered every other record. A later call before the end of
the redelivery delay does not get the record, and it can return `"drained"`. So `"drained"` states that no record is deliverable
now. It does not state that the outbox is empty. Call `drainOnce()` on a
schedule, because the record that waits needs a later call.

## Dispatch Tracking And Dead Letters

A plain `Outbox` can retry forever. That may be acceptable in tests, but it
is usually not acceptable in production. A poison event can block every later
record behind it.

Use `DispatchTrackingOutbox` when you run a poller:

```ts
interface TrackedOutboxRecord<Evt extends AnyDomainEvent>
  extends OutboxRecord<Evt> {
  attempts: number;
  postponements: number;
}

interface DispatchTrackingOutbox<Evt extends AnyDomainEvent, TCtx = unknown>
  extends Outbox<Evt, TCtx> {
  getPending(
    limit?: number,
    context?: ExecutionContext,
  ): Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>>;
  markFailed(
    record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
    failure: FailedOutboxDelivery,
    context?: ExecutionContext,
  ): Promise<DeadLetterRecord<Evt> | undefined>;
  postpone(
    record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
    postponement: OutboxPostponement,
    context?: ExecutionContext,
  ): Promise<void>;
  moveToDeadLetters(
    record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
    failure: Pick<FailedOutboxDelivery, "error">,
    context?: ExecutionContext,
  ): Promise<DeadLetterRecord<Evt> | undefined>;
  readonly claimLeaseMs: number | undefined;
  releaseClaims(
    records: ReadonlyArray<Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">>,
    context?: ExecutionContext,
  ): Promise<void>;
  deadLetters(): Promise<ReadonlyArray<DeadLetterRecord<Evt>>>;
  requeueDeadLetters(
    dispatchIds: ReadonlyArray<string>,
    context?: ExecutionContext,
  ): Promise<void>;
}
```

On a counted delivery failure, the dispatcher calls `markFailed` with the
record that `getPending` returned, if the outbox exposes
both `markFailed` and `deadLetters`. Such an outbox must have `postpone`,
`moveToDeadLetters`, `releaseClaims`, and `claimLeaseMs` too: without one of
them, the constructor of the dispatcher throws a `TypeError`. The store
counts attempts and moves the
record to a dead-letter set when it reaches the configured ceiling. The
ceiling-crossing call returns that exact record, which lets the dispatcher's
required `onDeadLetter` observer emit a low-latency alarm without scanning the
whole set.

The failure report is a `FailedOutboxDelivery`: the `error` and a
`redeliveryDelayMs`. While the record stays pending, the store holds it back
until the delay ends, by the clock of the store. The poll holds back the
later records of that source too. The records of the other sources flow.

The dispatcher computes the delay. After the first counted failure of a
record, the delay is `redeliveryDelayMs` (1 second by default). It doubles
for each earlier attempt of the record, up to `maxRedeliveryDelayMs` (1 hour
by default). Each delay has a jitter of 20 percent in each direction. The
dispatcher reads the earlier attempts from `attempts`, so each pending
record of a tracking outbox has that count.

After a transient failure, the dispatcher calls `postpone` and not
`markFailed`. A postponement holds back the record as a failure report does.
It counts one postponement and no attempt, so it never moves a record to the
dead letters. The delay starts at `redeliveryDelayMs` too. It doubles for
each earlier postponement of the record, up to
`maxTransientRedeliveryDelayMs` (30 seconds by default), with the same
jitter. The dispatcher reads the earlier postponements from `postponements`.

No attempt ceiling ends a row of postponements, so their ceiling is low.
When an outage ends, a postponed record waits at most 30 seconds, and then
for the next poll. `redeliveryDelayMs` must not be above
`maxRedeliveryDelayMs` or `maxTransientRedeliveryDelayMs`: the constructor
throws a `RangeError`.

After a permanent failure, the dispatcher calls `moveToDeadLetters` and not
`markFailed`. The store counts the failed delivery as one attempt and moves
the record to the dead-letter set, whatever its attempt count. The call
returns the dead letter, and the dispatcher gives it to `onDeadLetter`. No
redelivery delay applies. A dead letter does not hold back its source, so the
next poll returns the later records of the source.

A permanent failure counts as a failed delivery of the pass, so the pass ends
at the second one in a row. If a classifier answers `"permanent"` for an
outage, each pass moves two records to the dead letters, and not each pending
record. So a series of permanent failures costs one failure backoff for each
two records.

The ceiling and the delays give the time from the first attempt to the dead
letter. A record that fails each time gets that time. An outage that the
classifier does not read as transient gets the same time. With the default
delays:

| `maxDeliveryAttempts` | Time to the dead letter |
| --- | --- |
| 5 | 15 seconds |
| 8 | 127 seconds |
| 10 (default) | 511 seconds, about 8.5 minutes |
| 13 | 4095 seconds, about 68 minutes |

The jitter changes each time by at most 20 percent. Above 13 attempts, each
attempt adds 1 hour. Set the ceiling for the longest outage that must not
move a record to the dead letters. The cost is a later alert for a poison
record, and the later records of its source wait for that time.

Dead-lettering is a trade-off. Once the poison record leaves the pending set,
later records can flow again, but strict ordering for that aggregate has been
forfeited. That is why `deadLetters()` must be wired to alerting. A growing
dead-letter set is an incident, not background noise. The callback is
best-effort and cannot be the only alarm: a process can stop after the store
commits the transition and before the observer runs. Poll `deadLetters()` from
durable monitoring for reconciliation; use `onDeadLetter` for the immediate
signal. Observer throws and rejected promises are neutralized so monitoring
cannot alter delivery state.

Each dead letter has the last reported error in `lastError`: the name and the
message, for example `RangeError: payload too large`. A deadline store keeps the
same text, so one search finds a failure in both sets. A report without an error
keeps the earlier text. An adapter of your own gets the text from
`lastErrorText`, which never throws.

Recovery is explicit:

- Fix the cause and call `requeueDeadLetters` with the `dispatchId` of each
  record. The record returns to its commit-order place in `getPending`, with a
  fresh attempt budget. A repeated call does nothing. Call it outside the write
  transaction.
- Deliver the event manually and call `markDispatched` to clear it.

A repeated `add` does not requeue. The call resolves without an error, and the
record stays dead. `add` dedupes on the `eventId`, so a late retry of a use case
cannot revive a dead letter.

The dispatcher classifies delivery failures before consuming the poison
ceiling:

```ts
const dispatcher = new OutboxDispatcher({
  outbox,
  sink,
  observers: outboxObservers,
  classifyFailure: (error) => {
    if (isTransportOutage(error)) return "transient";
    if (isPermanentDeliveryError(error)) return "permanent";
    return classifyDeliveryFailure(error);
  },
});
```

A `transient` failure postpones the record and does not consume the
poison-message budget. An `unknown` failure consumes one attempt of it. A
`permanent` failure moves the record to the dead letters at once. A custom
classifier replaces the default rule. So give each error that it does not
name to `classifyDeliveryFailure`, which is the default rule. It
walks the error cause chain, and the nearest marker decides: native
`TimeoutError`, `retryable: true`, and a connection code of the platform are
transient, while `retryable: false` is unknown. The connection codes are
`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`,
`EHOSTUNREACH`, and `ENETUNREACH`, in the `code` property of an error.
Unmapped errors remain unknown. The default rule never answers
`"permanent"`: `retryable: false` states that the error knows no safe retry,
and it does not state that each later attempt fails. A sink that runs a unit
of work can reject with a `CommitError` or a `RollbackError`. Each takes its
marker
from its cause, so a commit that failed with a retryable conflict is
transient. A `RollbackError`, and a `CommitError` with the outcome
`"not-committed"`, state that the transaction did not commit. If such an
error has `retryable: false`, the default rule reads its cause. So a lost
connection in the cause is transient there too. A `CommitError` with the
outcome `"unknown"` has `retryable: false`, and its writes can be durable.
The default rule reads it as unknown, so the failure counts an attempt.

If two or more handlers of an `eventBusSink` fail, the bus rejects with an
`AggregateError`. If no marker in the cause chain decides, the default rule
reads the members: the failure is transient only if each member is transient. If one member is
unknown, the failure counts an attempt. So a handler with a defect reaches the
attempt ceiling, also while a second handler waits for its database.

The expiry of the dispatcher's own `deliveryTimeoutMs` consumes an
attempt in every case. A `TimeoutError` that the sink raises before that
budget expires follows the classifier. If a custom classifier throws or returns an invalid kind, the
original delivery error remains the primary error, the failure counts as
unknown, and `onDispatchError` receives a third assessment argument containing
`classifierError`.

A classifier can also give the redelivery delay. It then returns an object
with the kind and `redeliveryDelayMs`. Use this form when the error states the
time of the next attempt, for example with the `Retry-After` header of an
HTTP response:

```ts
class RateLimitedError extends Error {
  constructor(readonly retryAfter: string | null) {
    super("The receiver limits the rate of the requests");
  }
}

// The header holds a count of seconds or an HTTP date.
function retryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  // `Date.parse` reads some numbers as a date, so the count comes first.
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds < 0 ? undefined : seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const dispatcher = new OutboxDispatcher({
  outbox,
  sink,
  observers: outboxObservers,
  classifyFailure: (error) => {
    if (error instanceof RateLimitedError) {
      return {
        kind: "transient",
        redeliveryDelayMs: retryAfterMs(error.retryAfter),
      };
    }
    return classifyDeliveryFailure(error);
  },
});
```

The sink throws `RateLimitedError` with the header of a 429 or 503 response.
The delay of the classifier is a minimum. The dispatcher uses the larger
value of that delay and the delay that it computes, and it adds no jitter to
the delay of the classifier. These rules apply:

- A delay of the classifier below the computed delay has no effect. So a
  header with the value `0` cannot stop the growth of the computed delay.
- A value above `maxRedeliveryDelayMs` becomes that ceiling, after a
  transient failure too. So a wrong header cannot hold back a source for more
  than that time after one failed delivery.
- Without the property, or with the value `undefined`, the dispatcher
  computes the delay.
- If the value is not a finite number of at least `0`, the kind of the
  classifier stays, and the computed delay applies. `onDispatchError` gets
  the `classifierError` in its assessment.
- A permanent failure has no next delivery, so the delay has no effect there.
- An outbox without dispatch tracking cannot store a delay. So the delay of
  the classifier has no effect there, and the failure backoff of the
  dispatcher applies.
- The assessment that `onDispatchError` gets has the delay of the classifier
  in `redeliveryDelayMs`, before the ceiling and the computed delay.

### Pause for a throttled receiver

The redelivery delay holds back one record and the later records of its
source. The records of the other sources flow, so a receiver that limits the
rate still gets requests. If one receiver gets all the records of the
dispatcher, add `pausesWorker: true`:

```ts
if (error instanceof RateLimitedError) {
  return {
    kind: "transient",
    redeliveryDelayMs: retryAfterMs(error.retryAfter) ?? 30_000,
    pausesWorker: true,
  };
}
```

The dispatcher then acknowledges the delivered records, reports the failure,
and ends the pass. It sends nothing until the pause ends. These rules apply:

- The pause lasts for `redeliveryDelayMs`, up to `maxRedeliveryDelayMs`. It
  lasts at least for the failure backoff of the dispatcher, which ends at
  `maxDelayMs`. So without a delay, or with the delay `0`, the pause is short.
  Give a default, as the example does.
- `run` sleeps until the pause ends. A `drainOnce` call during the pause does
  not poll, and it returns `"paused"`. The pass that requested the pause
  returns `"stopped"`. A `"paused"` call resolves at once, so do not call
  `drainOnce` in a loop without a delay of your own.
- The pause applies after each kind of failure, and also without a tracking
  outbox.
- Each dispatcher instance keeps its pause in memory. With two instances, each
  one sends one record before it pauses. After a restart, or with a new
  instance for each tick, the dispatcher sends one record again.
- With a claiming outbox, the dispatcher releases the other records of the
  batch, so another dispatcher can deliver them during the pause.
- If the value is not a boolean, the dispatcher does not pause.
  `onDispatchError` gets the `classifierError` in its assessment.

Do not use the pause when the sink sends to two or more receivers. One
throttled receiver then stops the deliveries to the others. A rate limiter in
the sink for each receiver is the alternative.

### End the claims of records without a delivery

A poll of a claiming outbox claims the full batch. The dispatcher does not
deliver each record of it: it skips the later records of a failed source, and
it leaves the remainder of the batch after a second failed delivery in a row,
a store failure, a pause, or a shutdown, and when the claims end soon. At the end of the batch, it calls
`releaseClaims` for these records. The next poll of each dispatcher can then
return them, and they do not wait for the end of their lease. A release counts
no attempt and no postponement.

These records keep their claim until the lease ends:

- A record whose delivery a shutdown interrupted. The sink can have the event,
  so the claim holds back the second delivery. The later records of its source
  wait with it.
- A record whose acknowledgement or failure report the store did not accept.
- The records of a process that crashed.
- A record that the outbox returned again after its acknowledgement, and a
  record without a valid source. The pass ends at such a record and releases
  the other records of the batch. A release of this record too would return it
  to the head of the next poll, and each pass would stop at it.

If `releaseClaims` fails, `onPollError` gets the error, and the records wait
for the end of their lease. `drainOnce()` then returns `"stopped"`, because an
empty poll does not show these records. If the batch ended early because of its
lease, the pass also ends, and the backoff of `run()` grows with each such pass.
So the dispatcher claims fewer pages while the fault continues.
During a shutdown, the call can delay the end of `run()` by up to
`storageTimeoutMs`.

### Choose the lease of a claim

A poll claims all its records at the same time, but the dispatcher delivers
them one after the other. So the claims of a slow batch can end before its last
delivery. A second dispatcher then delivers these records too, and also the
records that the first dispatcher delivered and did not acknowledge yet.

The dispatcher prevents this. It reads `claimLeaseMs` of the outbox and starts a
delivery only if the claim lasts longer than `deliveryTimeoutMs` and the storage
calls after the delivery, each with `storageTimeoutMs`. There is one call for the
first record. There are two calls if delivered records wait for their
acknowledgement: this acknowledgement, and the report if the delivery fails. If
the claim is too short, the dispatcher acknowledges the delivered records,
releases the others, and polls again. It measures the lease from the
start of the poll with its own clock, so a difference to the clock of the store
has no effect.

- **The lower limit.** The lease must cover the poll, one delivery, and its
  acknowledgement or failure report. So it must be greater than `deliveryTimeoutMs` +
  2 * `storageTimeoutMs`, which is 90 seconds with the defaults. The constructor
  of the dispatcher throws a `RangeError` for a lease that is not greater.
- **The time after a crash.** The records of a crashed process wait for the end
  of the lease. For a shorter wait, decrease the two timeouts and then the
  lease.
- **The size of a batch.** The lease need not cover a full batch. If it does not
  cover one, the dispatcher polls more frequently.
- **A process that stops for a time.** If it stops after the poll and no time is
  left for a delivery, `onPollError` gets a `TimeoutError`. The dispatcher then
  releases the batch, and the pass ends.

Delivery stays at least once. A second delivery can occur if a process stops
for a time and then continues, if a sink ignores the abort after
`deliveryTimeoutMs`, or if an acknowledgement fails. So a receiver must still
find duplicates by the event id.

An adapter that does not claim states `undefined`. An adapter whose claims no
clock ends states `Infinity`. The dispatcher then ends no batch early.

### Choose the kind of a failure

The default rule reads no marker of a client library. Such a marker states
the retry policy of that client, and each library gives it another shape and
another default. For example, the AWS SDK sets the object `$retryable`.
KafkaJS sets the boolean `retriable`, which defaults to `true`. So an outage
that the client reports with its own error is unknown, and it counts. Name
these errors in `classifyFailure`, as the example shows. As an alternative,
let the sink wrap them in an error with `retryable`.

Return `"transient"` only for a failure that does not come from the record.
A record that fails as transient each time never reaches the dead letters.
The dispatcher postpones it again and again, each 30 seconds by default
after the first postponements. The later records of its source wait behind
it, and the records of the other sources flow. The postponement count of the
record and the age of the oldest pending record show this case.

Return `"permanent"` only for a failure that no retry can repair, for example
a message that the broker rejects as invalid. The record is a dead letter
after its first failed delivery, and the attempt ceiling does not apply. The
sink then gets the later records of the source without that record. If the
classifier cannot tell, return `"unknown"`: the record then gets each attempt
up to the ceiling.

The former boolean `countsTowardCeiling` option is removed in v3. Migrate its
`false` branch to `"transient"` and its `true` branch to `"unknown"`. Return
`"permanent"` only for a failure that no retry can repair.

## Sinks And Brokers

An `OutboxSink` is the adapter from an outbox record to a real delivery
target:

```ts
interface OutboxSink<Evt extends AnyDomainEvent> {
  publish(record: OutboxRecord<Evt>, context: ExecutionContext): Promise<void>;
}
```

The rule is simple: pass `context.signal` to the transport (or configure a
native timeout no later than `context.deadlineAt`) and resolve
`publish` only after the transport has accepted the message. Await the Kafka
producer ack, RabbitMQ publisher confirm, SQS response, JetStream publish ack,
or HTTP `2xx`. The shell timeout bounds how long the dispatcher waits; it cannot
terminate an arbitrary promise. Ignoring both signal and deadline can overlap a
late publish with its retry and is not a production-safe adapter. If you
fire-and-forget and return early, the dispatcher will
mark the record as dispatched even though the broker may never store it.

With a tracking outbox, the expiry of the shell timeout (`deliveryTimeoutMs`)
consumes an attempt, whatever the classifier says. So a record whose delivery
always reaches that timeout becomes a dead letter at the attempt ceiling. A
`TimeoutError` that the sink raises before `deliveryTimeoutMs` expires is a
transient delivery failure by default. It leaves the record pending and
consumes no attempt. So a record whose delivery fails with such a timeout
each time never reaches the dead letters. This favors recovery from common
outages over the rarer slow-poison case. If a sink needs the opposite policy,
let `classifyFailure` return `"unknown"` for timeouts. Worker
shutdown likewise does not count; records not yet acknowledged stay pending
for the next worker.

The same rule applies to poll-store adapters. The dispatcher always passes an
`ExecutionContext` to `getPending`, `markDispatched`, `markFailed`,
`postpone`, `moveToDeadLetters`, and `releaseClaims`. The optional
parameter preserves source compatibility for existing adapters. A storage
timeout means the operation's outcome is unknown. Acknowledgements must be
idempotent: a late acknowledgement may validly complete after the worker
stopped waiting, and a later ack remains safe. A late `markFailed` may count its
original delivery attempt; it must no-op if the record was dispatched in the
meantime. The same rule applies to a late `postpone` and its postponement,
and to a late `moveToDeadLetters`. The
worker never resubmits the same timed-out store call.

An adapter whose `getPending` claims its records has one more rule. A delivery
can outlast its claim, and another dispatcher then claims the record. The
failure report of the first dispatcher must not count against that record.
So the adapter sets `claimToken` on each record that `getPending` returns,
with a new token for each claim of a record. Its `markFailed` accepts a report
only with the token of the newest claim of the record. A report with an older
token counts no attempt and dead-letters nothing. A requeue ends each claim of
the record, so a report with a token from before the requeue counts no attempt.
The end of a claim does not replace it: the report for the newest claim counts
until a later claim or a requeue. The outbox contract suite has a test for each
of the three cases. `postpone`, `moveToDeadLetters`, and `releaseClaims` have
the same rule: the adapter accepts the call only with the token of the newest
claim of the record. An adapter that does not claim implements `releaseClaims`
as a method that does nothing.

Broker mapping is usually straightforward:

For a `Projector`, all mappings below mean a complete feed per aggregate
identity. Partition or group by the aggregate source, but do not filter its
subscription by `event.type`: even a projection-irrelevant envelope occupies a
commit cursor position and must reach `Projection.apply` as an explicit no-op.
Type-filtered topics are suitable only for consumers that do not use the
aggregate commit cursor, unless the router assigns a new projection-specific
contiguous cursor after filtering.

| Broker | Mapping |
| --- | --- |
| Kafka | partition key = `aggregateId`, consumer dedup = `eventId` |
| RabbitMQ | publisher confirms, projector routing key from context / `aggregateType` (not event `type`) |
| SQS FIFO | `MessageGroupId` = `aggregateId`, `MessageDeduplicationId` = `eventId` |
| SNS FIFO | same group and dedup mapping as SQS FIFO |
| Google Pub/Sub | `orderingKey` = `aggregateId`, consumer dedup = `eventId` |
| NATS JetStream | `Nats-Msg-Id` = `eventId`; projector subject from context / `aggregateType` (not event `type`) |
| Redis Streams | stream per context or topic, consumer dedup = `eventId` |

Example SQS FIFO sink:

```ts
import {
  createIntegrationMessage,
  encodeIntegrationMessage,
  type DomainEvent,
  type IntegrationMessageMapper,
  type OutboxSink,
} from "@shirudo/ddd-kit";

type OrderPlaced = DomainEvent<"OrderPlaced", {
  orderId: string;
  placedAt: Date;
  amounts: ReadonlyMap<string, number>;
  tags: ReadonlySet<string>;
}>;

const publishOrderPlaced: IntegrationMessageMapper<
  OrderPlaced,
  "sales.order-placed.v1",
  {
    orderId: string;
    placedAt: string;
    amounts: ReadonlyArray<readonly [string, number]>;
    tags: ReadonlyArray<string>;
  }
> = (event) => ({
  type: "sales.order-placed.v1",
  version: 1,
  payload: {
    orderId: event.payload.orderId,
    placedAt: event.payload.placedAt.toISOString(),
    amounts: [...event.payload.amounts],
    tags: [...event.payload.tags],
  },
  correlationId: event.metadata?.correlationId,
  conversationId: event.metadata?.conversationId,
  causationId: event.metadata?.causationId,
});

const sqsSink: OutboxSink<OrderPlaced> = {
  publish: async (record, context) => {
    const message = createIntegrationMessage(record, publishOrderPlaced);
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: encodeIntegrationMessage(message),
        MessageGroupId: message.source.aggregateId,
        MessageDeduplicationId: message.messageId,
      }),
      { abortSignal: context.signal },
    );
  },
};
```

`CommittedDomainEvent` is an in-process persistence envelope, not a JSON wire
contract: its domain payload and metadata may legally contain `Date`, `Map`, or
`Set`. `createIntegrationMessage` therefore requires an explicit
domain-to-integration mapping. The mapper above chooses the public message
name/schema and converts those values to strings and arrays. The codec rejects
an unmapped special value instead of letting `JSON.stringify` silently turn a
`Map` or `Set` into `{}`. It also preserves and validates the complete source
cursor, including the explicit `null` at genesis.

The public envelope carries optional `correlationId`, `conversationId`, and
`causationId` headers. The boundary mapper explicitly selects which
relationships belong in the public contract. `createIntegrationMessage` never
copies private domain-event metadata implicitly. Custom `metadata` must not
repeat the reserved names, and no header is invented when the relationship is
unknown.

Decode and validate before handing a broker body to a projector:

```ts
import {
  decodeIntegrationMessage,
  integrationMessageToCommittedEvent,
} from "@shirudo/ddd-kit";

const message = decodeIntegrationMessage(sqsRecord.body);
await publishedOrderProjector.project([
  integrationMessageToCommittedEvent(message),
]);
```

The converted event represents the published integration schema; it does not
reconstruct the producer's private domain event or turn ISO strings back into
domain `Date` objects. A receiving bounded context owns any further mapping to
its own commands or model. The three relationship headers are copied into the
kit-built local event metadata so tracing and process context survive the boundary.

The dispatcher preserves order up to the sink. After that, broker
configuration decides what consumers observe. If the broker cannot preserve
per-aggregate order, projection consumers reject discontinuities through the
full commit cursor; general consumers dedupe with `eventId`.

## EventBus And Outbox

The in-process bus and the outbox solve different problems.

Use the bus for same-process, post-commit reactions whose loss is acceptable:
metrics, dev logging, local cache cleanup, tests, and live UI notifications
that can be recomputed.

Use the outbox for consequences that must survive a crash: emails, billing,
workflow triggers, projections you do not want to rebuild, and anything that
leaves the process or bounded context.

The litmus test is: would it be a bug if this reaction disappeared after the
state commit? If yes, it belongs behind the outbox.

You may use both channels for different audiences:

```ts
await withCommit({ scope, outbox, bus }, async (tx) => {
  // bus: in-process fast path after commit
  // outbox: durable handoff for dispatchers
});
```

Do not point `OutboxDispatcher` with `eventBusSink(bus)` at the same bus that
you passed to `withCommit`. `withCommit` already publishes to that bus after
the commit, and the outbox record remains pending. The dispatcher would later
deliver the same event to the same subscribers again.

Pick one of these:

- Durable in-process delivery: omit `bus` from `withCommit`, then use
  `OutboxDispatcher` with `eventBusSink(bus)`.
- Fast in-process delivery plus durable external delivery: pass `bus` to
  `withCommit`, and point the dispatcher at a broker sink, not the same bus.

If you use `eventBusSink`, register subscribers before starting the
dispatcher. Publishing to a bus with no subscribers is still a successful
publish; the dispatcher will ack the outbox record.

## Ordering Rules

There are two different ordering stories.

Within one aggregate, event order is causal. If an aggregate emits
`OrderPlaced` and then `OrderConfirmed`, subscribers must process those in
that order. `withCommit` collects events in the order the aggregate recorded
them, and a sequential outbox dispatcher preserves that order.

Across aggregates, order is not a domain guarantee. Registering `a`, then
`b`, creates a deterministic collection order, but brokers, parallel
dispatchers, and separate processes may reorder events from `a` against events
from `b`.

If a consumer depends on the order of events from different aggregates, model
the dependency explicitly. Use `metadata.causationId`, a process manager, or a
read-model policy that tolerates eventual consistency. Do not rely on the
array order of one `withCommit` call as a cross-aggregate contract.

## External Dispatchers

If another system already owns delivery, implement only `OutboxWriter`.
`withCommit` does not care whether delivery is done by the kit dispatcher,
Debezium, a delivery library, or a platform outbox.

The port has two methods, but it is not a thin adapter. The writer owns the
source-head rules, also when the other system has its own event table:

- It keeps one head for each event source and locks it in the transaction of
  the commit.
- It writes the `previousEventfulAggregateVersion` of the head on each event,
  and then moves the head forward.
- It accepts an exact retry of a stored event, and it rejects a different event
  at a stored position.
- It marks the head of a removed aggregate as ended, and it rejects new events
  of that source.

On PostgreSQL, do not write these rules yourself. `PgOutbox` of
`@shirudo/ddd-kit-pg` keeps them, and that package is not published yet. Your
writer forwards its two methods:

- `add` calls `PgOutbox.addForDeliveryByCaller`. The call returns the stored
  records, and your writer hands them to the other system in the same
  transaction.
- `endEventSources` calls `PgOutbox.endEventSources`. Without this call, a
  removed source stays open and accepts new events.

**The kit gives this path no order across commits.** The dispatcher of the kit
is not involved, so the other system decides the order. Some queues order by
the start time of a transaction. If the transaction that started first commits
last, such a queue gives its events the earlier place, although their commit is
the later one. The events of one commit can also have the same time. The
position of each event shows the order: the `previousEventfulAggregateVersion`
names the commit that must come first, and `commitSequence` gives the order in
one commit.

- **If a receiver needs the order of one source, keep the dispatcher of the
  kit.** It keeps the commit order. A job queue then only starts its passes; see
  [A write transaction sends the drain job](./job-queues.md#a-write-transaction-sends-the-drain-job).
- **Otherwise, write the receiver so that it accepts each order.**
- **Do not reject an early event behind a strict FIFO queue**, for example
  pg-boss with the policy `key_strict_fifo`. The rejected job waits for its
  retry and holds back the later jobs of its key. The missing commit is one of
  these jobs, so each retry fails and the key stays blocked.

A job queue is a different case. It does not replace the outbox: the kit
dispatcher stays, and the queue starts its passes or carries its messages. See
[Job Queues](./job-queues.md).

```ts
import type { AnyDomainEvent, OutboxWriter } from "@shirudo/ddd-kit";

const outboxWriter: OutboxWriter<AnyDomainEvent, YourTxHandle> = {
  add: async (candidates, tx) => {
    for (const commit of groupByAggregateCommit(candidates)) {
      // SELECT ... FOR UPDATE, keyed by aggregateType + aggregateId.
      const head = await lockEventSourceHead(tx, commit.source);
      // An ended source rejects new events; a stored event id is a retry.
      await rejectNewEventsOfEndedSource(tx, head, commit);

      for (const candidate of commit.events) {
        await insertIntoDeliveryOutbox(tx, {
          id: candidate.event.eventId,
          aggregateId: candidate.source.aggregateId,
          aggregateType: candidate.source.aggregateType,
          aggregateVersion: candidate.position.aggregateVersion,
          commitSequence: candidate.position.commitSequence,
          commitSize: candidate.position.commitSize,
          previousEventfulAggregateVersion:
            head.lastEventfulAggregateVersion,
          type: candidate.event.type,
          payload: candidate.event,
        });
      }

      await advanceEventSourceHead(
        tx,
        commit.source,
        commit.aggregateVersion,
      );
    }
  },
  endEventSources: async (sources, tx) => {
    for (const source of sources) {
      // UPDATE ... SET ended = true, keyed by aggregateType + aggregateId.
      await endEventSourceHead(tx, source);
    }
  },
};
```

The helper names above are application-specific pseudocode. The hard
requirements are transaction participation and serialized source-head
advancement. The enqueue and head update must join the same transaction as the
aggregate write. If the external API cannot do that, you are back to a dual
write and cannot promise gap-proof projection continuity.

Common variants:

- CDC or transaction-log tailing: write the outbox row; a connector reads the
  WAL/binlog and publishes to the broker.
- Delivery library: write through the library's outbox table inside the same
  transaction and let its listener deliver.
- Broker-native outbox: valid only when the broker/framework enqueue truly
  joins your database transaction.
- Inbox side: if the external solution brings an inbox, do not also model the
  same dedup table with `IdempotencyStore` unless you intentionally need both.

## Production Checklist

Use this checklist before calling an outbox production-ready:

- Transactional adapter: outbox rows commit and roll back with aggregate rows.
- Contract tests: run `@shirudo/ddd-kit/testing` outbox contracts against the
  real storage adapter. They prove commit sequence/size finalization, eventful
  predecessor linkage, qualified source-head isolation, immutable
  source-position identity, and ended event sources in addition to delivery
  behavior. Enable both rollback capabilities to prove that a rolled-back add
  advances neither rows nor the source head, and that a rolled-back end leaves
  the source open.
  They also prove that `add` rejects an event with another `commitSize` than
  its stored commit, a new event below the source head, and, with
  `dedupesOnEventId`, an `eventId` that is reused for another event source,
  sequence, or commit size.
- Commit-order reads: `getPending` is ordered by a monotonic position.
- Multi-instance claiming: if more than one dispatcher runs, `getPending`
  claims records or uses visibility timeouts. It holds back the later records
  of an event source while a poll does not return an earlier pending record.
- Idempotent add and ack: exact retries on `eventId` do not create duplicate
  records, contradictory receipts reject, and repeated `markDispatched` calls
  are safe.
- Dispatch tracking: poison records have bounded retries and dead-lettering.
- Attempt ceiling: with `maxDeliveryAttempts` and the redelivery delays, the
  time to a dead letter is longer than a usual outage of the sink.
- Failure classification: `classifyFailure` names the outage errors of the
  client library as transient and the rejected messages as permanent.
- Alerting: the required observers expose poll, dispatch, ack, and immediate
  dead-letter transitions; durable monitoring also reconciles
  `deadLetters()` and tracks oldest pending age.
- Consumer dedup: every subscriber tolerates at-least-once delivery.
- Shutdown: `run(signal)` receives the runtime stop signal, or `drainOnce` is
  bounded by a deadline.
- Schedule: a runtime without `run` calls `drainOnce` on a schedule, so a
  record that waits for its redelivery delay gets a later pass.

## Which Piece Do I Need?

| Situation | Use |
| --- | --- |
| Tests or examples | `InMemoryOutbox` |
| No events, or accepted event loss | `outboxWriterAcceptingEventLoss()` |
| Single process with durable in-process subscribers | `OutboxDispatcher` + `eventBusSink(bus)`, omit `bus` from `withCommit` |
| Modular monolith with fast local reactions and external consumers | `withCommit({ scope, outbox, bus })` plus dispatcher to a broker sink |
| Pure external delivery | `Outbox` + `OutboxDispatcher` to a broker sink |
| Existing CDC or delivery platform | `OutboxWriter` adapter only |
| Multiple dispatcher instances | Outbox adapter with claiming reads |
