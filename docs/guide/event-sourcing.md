# Event Sourcing

`EventSourcedAggregate<TState, TId, TEvent>` is the aggregate root for models
where events are the source of truth.

The aggregate does not store its current state as the primary record. It derives
state by applying events in order. New business methods record new facts by
calling `apply(event)`. Reconstitution reads old facts and folds them back into
state with `replayHistory(...)`. A snapshot model can create a fresh
aggregate from a stored state DTO before the stream tail is replayed.

That split is the whole model:

- `apply(event)` is for new facts and always records a pending event.
- replay methods are for old facts and never record pending events.
- the aggregate version is the event count.
- the event store's stream position is the replay ordering authority.

## A small event-sourced aggregate

```ts
import {
  DomainError,
  EventSourcedAggregate,
  type DomainEvent,
  type Id,
  type UnstampedDomainEventOf,
} from "@shirudo/ddd-kit";

type OrderId = Id<"OrderId">;

type OrderState = {
  customerId?: string;
  status: "empty" | "pending" | "confirmed";
};

type OrderView = Readonly<{
  id: OrderId;
  version: number;
  customerId?: string;
  status: OrderState["status"];
}>;

type OrderCreated = DomainEvent<
  "OrderCreated",
  { customerId: string }
>;

type OrderConfirmed = DomainEvent<
  "OrderConfirmed",
  { orderId: OrderId }
>;

type OrderEvent = OrderCreated | OrderConfirmed;

class OrderNotCreatedError extends DomainError<"ORDER_NOT_CREATED"> {
  constructor(orderId: OrderId) {
    super({
      code: "ORDER_NOT_CREATED",
      message: `Order ${orderId} has not been created.`,
    });
  }
}

class OrderAlreadyConfirmedError extends DomainError<
  "ORDER_ALREADY_CONFIRMED"
> {
  constructor(orderId: OrderId) {
    super({
      code: "ORDER_ALREADY_CONFIRMED",
      message: `Order ${orderId} is already confirmed.`,
    });
  }
}

class Order extends EventSourcedAggregate<
  OrderState,
  OrderId,
  OrderEvent
> {
  protected readonly aggregateType = "Order";

  private constructor(id: OrderId, state: OrderState) {
    super(id, state);
  }

  static create(
    id: OrderId,
    customerId: string,
  ): Order {
    const order = Order.reconstitute(id);
    order.apply(
      order.createEvent("OrderCreated", { customerId }),
    );
    return order;
  }

  static reconstitute(id: OrderId): Order {
    return new Order(id, { status: "empty" });
  }

  confirm(): void {
    this.apply(
      this.createEvent("OrderConfirmed", {
        orderId: this.id,
      }),
    );
  }

  toView(): OrderView {
    return Object.freeze({
      id: this.id,
      version: this.version,
      customerId: this.state.customerId,
      status: this.state.status,
    });
  }

  protected override validateEvent(
    event: UnstampedDomainEventOf<OrderEvent>,
  ): void {
    if (event.type !== "OrderConfirmed") return;

    if (this.state.status === "empty") {
      throw new OrderNotCreatedError(this.id);
    }

    if (this.state.status === "confirmed") {
      throw new OrderAlreadyConfirmedError(this.id);
    }
  }

  protected readonly folds = {
    OrderCreated: (
      _state: OrderState,
      event: UnstampedDomainEventOf<OrderCreated>,
    ): OrderState => ({
      customerId: event.payload.customerId,
      status: "pending",
    }),
    OrderConfirmed: (state: OrderState): OrderState => ({
      ...state,
      status: "confirmed",
    }),
  };
}
```

A domain method records a fact by creating an event and applying it. The fold
is the only code that changes state for that fact. A fold is a pure function
from the current state and one event to the next state. The Decider pattern
calls the same function `evolve`; the kit names it after the left fold that
replay performs over the stream.

`apply(event)` runs in this order:

1. The aggregate identity check runs. The aggregate supplies a missing `aggregateId` or
   `aggregateType`. A foreign aggregate identity throws `MISATTRIBUTED_EVENT` before
   recording. `ForeignEventError` is the replay error for persisted rows.
2. `validateEvent(event)` decides whether this event is allowed in the current
   state.
3. The fold for `event.type` is found. A missing fold throws
   `MISSING_FOLD`.
4. The fold computes the next state. A fold that returns `undefined`
   throws `FOLD_RETURNED_NO_STATE`.
5. The `validateState` function from the constructor config checks the next
   state. This is the same check that `setState` runs on a state-stored
   aggregate.
6. The aggregate stores the new state, records the event in `pendingEvents`, and
   bumps the version.

If validation, fold lookup, state computation, or the state check throws,
the aggregate does not record the event. This behavior is the event-sourcing safety rule. The
aggregate must not publish a fact that did not change state.

There is no `setState(...)` helper and no `addDomainEvent(...)` helper on
`EventSourcedAggregate`. `apply(...)` already ties the event and the state
transition together. `setState` throws `DIRECT_STATE_MUTATION`, and
`addDomainEvent` throws `DIRECT_EVENT_RECORDING`.

A fold is pure, so it must not record a decision. `validateEvent`, a fold,
and `validateState` must not call `apply(...)` on the same aggregate. Such a
call throws `REENTRANT_APPLY`, and the aggregate keeps its state, its version,
and its pending events. If one decision causes two facts, apply both events in
sequence in the domain method:

```ts
deposit(amount: number): void {
  this.apply(this.createEvent("Deposited", { amount }));
  if (amount >= 1000) {
    this.apply(this.createEvent("BonusGranted", { amount: 10 }));
  }
}
```

A fold must derive state from `type` and `payload` only. A live `apply(...)`
folds the event before the commit stamps it, so `eventId` and
`occurredAt` do not exist yet. Replay folds stamped events through the
same map, so those fields are present there at runtime. The fold
parameter type declares the unstamped shape to keep them out of reach, but
TypeScript cannot protect an `as any` cast or plain JavaScript. A fold
that reads a stamp field puts `undefined` into live state and a value into
every replayed instance, and the two silently diverge. When a time changes a
business decision, pass it in the payload as a domain input.

## Persisting new events

After `apply(...)`, new events sit in `pendingEvents`. The use case makes all
of its decisions and then registers the final lifecycle intent:

```ts
await uow.run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);
  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

The event-store adapter receives an immutable write receipt. Append its exact
event batch and use the version captured by the unit of work during load:

```ts
interface ForStoringOrders
  extends AggregatePersistence<Order, OrderId> {}

const eventSourcedOrders = defineRepository<ForStoringOrders>()({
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

Use `add` for a new stream and `update` for an aggregate loaded by this unit of
work. Do not derive the distinction from `version`. `write.expectedVersion` is
absent for a new stream and contains the load-time stream version for an
update.

The append and outbox write share one transaction. Only after that transaction
commits does `UnitOfWork` acknowledge exactly the registered batch on the
aggregate. If append, outbox, or commit fails, the transaction rolls back and
the events remain pending on that in-memory instance. A retry starts a fresh
unit of work and replays the command from fresh history.

### Stream events and outbox events

The event store receives the stamped pending events. The outbox receives
envelopes that reference those same immutable objects. An instance that a
retried attempt registers again keeps its stamps.

The outbox source finalizes those envelopes with the full cursor under `position`:
`aggregateVersion`, `commitSequence`, `commitSize`, and
`previousEventfulAggregateVersion`. The stream originals do not. The cursor of
an event is its stream position: `aggregateVersion` is the position of the
event in the stream, `commitSequence` is 0, and `commitSize` is 1. A commit
of three events on a new aggregate writes the versions 1, 2, and 3 to the
outbox.

A projection rebuilt from the event stream composes each event with the same
cursor before it calls `projector.project(...)`. The outbox records of those
events can still be pending at that time. The projector skips them as
duplicates. See
[The cursor of an event-sourced aggregate](./projections.md#the-cursor-of-an-event-sourced-aggregate).

Projection handlers remain independent of cursor provenance. In event-sourced
systems, the event store's own stream position is the replay ordering authority.

## The EventStore port

The kit defines a small driven port for stream persistence:

```ts
interface EventStreamReader<Evt extends AnyDomainEvent> {
  readStream(
    stream: AggregateIdentity,
    options: {
      limit: number;
      fromVersion?: number;
      toVersion?: number;
      signal?: AbortSignal;
    },
  ): Promise<StreamReadResult<Evt>>;
}

interface EventStore<Evt extends AnyDomainEvent>
  extends EventStreamReader<Evt> {
  append(
    stream: AggregateIdentity,
    events: readonly Evt[],
    options: { expectedVersion: number },
  ): Promise<void>;
}

type StreamReadResult<Evt> =
  | { exists: false; lastVersion: 0; events: readonly [] }
  | { exists: true; lastVersion: number; events: readonly Evt[] };
```

`EventStreamReader` is the read half. `readStreamPages` asks for that role
alone, so a read-only store implements it without `append`.

Use one stream per aggregate. Its key is the tuple `(aggregateType,
aggregateId)`, not the raw id alone: `SalesOrder 1` and `FulfillmentOrder 1`
are independent streams. The stream version is the number of events in that
qualified stream, so it aligns with the aggregate version.

Persist both key fields in every primary/unique key, OCC predicate, and read
predicate. Treat `aggregateType` as a stable technical category. When bounded
contexts with the same domain name share storage, qualify it at the source
(`sales.order`, `fulfillment.order`); renaming it requires a stream migration.

`append(...)` must be atomic and guarded by optimistic concurrency:

- if the stream currently has exactly `expectedVersion` events, append the new
  events in order
- if not, throw `ConcurrencyConflictError`
- for a duplicate-create race on `expectedVersion: 0`, an adapter may throw
  `DuplicateAggregateError` when it can distinguish that case
- rejected appends must leave the stream unchanged
- equal raw ids under different aggregate types must remain isolated
- an event without an `eventId` rejects with `TypeError`, before any write

`readStream(stream, options)` reports both stream state and one bounded event
page. `limit` is mandatory, so no port call can accidentally materialize an
unbounded stream. It must be a positive safe integer. An adapter may return
fewer events than requested, for example when it clamps `limit` to a
maximum of its own. But an unread window must return at least one event so
continuation makes progress. Each returned event occupies one stream
position, so the events of a page fill the positions after `fromVersion`
without a gap.

An absent stream is
`{ exists: false, lastVersion: 0, events: [] }`. An existing stream stays
`exists: true` even when its requested window is empty. An existing stream has
at least one event. Thus, `exists: true` implies `lastVersion >= 1`. Report
metadata or tombstones without events as absent.

`lastVersion` always reports the actual head (the event count). `fromVersion`
is the exclusive lower bound. `toVersion` is the inclusive upper bound. Both
values use 1-based stream positions. Together they select
`(fromVersion, toVersion]` without changing `lastVersion`.

`toVersion: 0` returns an empty window. A value beyond the head clamps to the
head. `fromVersion >= toVersion` describes an empty interval, not an error.
These rules distinguish an absent aggregate from a snapshot at the head. They
also make sure that the requested historical position does not exceed the
actual head.

`limit` must be a positive safe integer. Present stream bounds must be
non-negative safe integers.

Invalid options reject with `RangeError`.

`signal` is the cancellation signal of the surrounding operation.
`readStreamPages` passes it to every page read. An adapter either rejects
with the `reason` of an aborted signal, or bounds each page read with the
timeout of its driver. So a page read that hangs cannot hang the load.

Adapters must compute `exists`, `lastVersion`, and `events` from one consistent
view of the page. Do not assemble the result from racing reads.

Separate pages are separate store reads. For a stable replay:

1. Record the first page's `lastVersion`.
2. Pass it as `toVersion` on every continuation.
3. Advance `fromVersion` by the number of returned events.

New appends can move
the reported head while the load runs, but they cannot enter that pinned
prefix. The next repository load sees them. An update from the older prefix still
meets the normal OCC guard.

A database adapter must also reject duplicate or non-contiguous persisted
positions rather than silently folding a truncated stream.

`InMemoryEventStore` is the reference implementation for finite-lifetime tests
and demos. It is memory-only. It stores a plain copy of each event and
rejects an event that is not plain data, for example one with a class
instance, binary data, or a `RegExp` in its payload. It rolls back only when you
register it with an `InMemoryTransactionScope`; see
[In-memory transactions](./unit-of-work.md#in-memory-transactions). Without
options, its streams and events are unbounded. A
long-lived process must configure both `maxStreams` and `maxEvents`; crossing a
limit throws `InMemoryCapacityExceededError` before the append changes any
stream. History is never evicted automatically. Production adapters must
implement the same contract against durable storage.

Run both the EventStore and event-sourced repository contract suites against
your adapter:

```ts
import {
  createEsRepositoryContractTests,
  createEventStoreContractTests,
} from "@shirudo/ddd-kit/testing";

describe("PgEventStore", () => {
  for (const test of createEventStoreContractTests(eventStoreHarness)) {
    it(test.name, test.run);
  }
});

describe("PgOrderEventRepository", () => {
  for (const test of createEsRepositoryContractTests(harness)) {
    (test.skipped ? it.skip : it)(test.name, test.run);
  }
});
```

The store suite proves qualified-key isolation, OCC/atomicity, stream-state
reporting, per-page bounds, gapless continuation, ordering, and both position
bounds. The repository suite covers append
conflicts, duplicate creates, replay equality, rollback purity, commit
lifecycle, and point-in-time windows through the repository adapter. When the
harness provides `captureSnapshot`, the suite also proves that a snapshot
catch-up ends at the stream head and replays only the events after the
snapshot.

Both suites need overlapping `run` calls: the stale-writer proofs hold one
transaction open while a second one commits. A single-connection embedded
database cannot host them. See
[Certification](/guide/repository#certification) for the requirement and the
preflight that names it.

## Loading from history

Reconstitution reads the stream in bounded pages up to a pinned target
version and replays them into a fresh replay target. Two kit calls carry
that recipe:

```ts
async function findById(id: OrderId): Promise<Order | null> {
  const identity = { aggregateType: "Order", aggregateId: id };
  const read = await readStreamPages(eventStore, identity, { limit: 256 });
  if (!read.reachable) return null;

  const loaded = await reconstituteAggregateFromStreamPages(
    () => Order.reconstitute(id),
    read,
  );
  if (loaded.isErr()) throw loaded.error;
  return loaded.value;
}
```

`limit: 256` is a starting value, not a measured one. A load of `n` events
after the cursor takes at least `max(1, ceil(n / limit))` page reads, and
each page read is one round trip to the store. An adapter can clamp `limit`
to a maximum of its own, and then the load needs more round trips. Measure
the stream lengths and the event sizes of your system, then set the value.

`readStreamPages(eventStore, identity, { fromVersion, toVersion, limit })`
reads the first page and decides the state of the stream once, in three
branches:

- An absent stream returns `{ exists: false, reachable: false }`.
- An existing stream whose window lies outside it returns
  `reachable: false` with the actual head as `lastVersion`. The window lies
  outside when the cursor lies beyond the target version, or when
  `toVersion` lies beyond the head. The `reason` is then `outside_stream`.
  `pinTargetVersion` makes this decision; the
  [point-in-time read](#point-in-time-reconstruction) shows why it never clamps.
  A read that continues a snapshot also passes `fromEventId`. If another
  event stands at the cursor, the `reason` is `diverged`: see
  [A snapshot of a diverged history](#a-snapshot-of-a-diverged-history).
- The remaining branch returns the `stream` identity, `fromVersion`, the
  pinned `targetVersion`, and `pages`. The target version is `toVersion`
  when the read asked for one, else the head of the first page.

The pages hold the events after the cursor through the target version, in
append order, one bounded page per iteration. The first iteration of
`pages` yields the first page that `readStreamPages` read and then reads the
continuation pages. Every later iteration reads all pages from the store
again, so a second replay of one read sees the same prefix and shares no
event object with the first. Each of these reads passes the target version
as `toVersion` and starts after the events that the earlier pages
returned. A writer that appends during the load therefore cannot move the
target version.

`readStreamPages` checks every page against the `readStream` contract. A
page that breaks it throws `InvalidEventStreamPageError`, and its `reason`
names the defect: a head that is not a safe integer of at least 1, an
empty page while events remain in the window, a page with more events than
its window has left or than `limit`, or a continuation page that reports
the stream absent or a head below the head of the first page.

The caller decides what the two `reachable: false` branches mean before the
replay: `null` here, a snapshot to discard in the
[snapshot path](#snapshots), or a version that the stream has not reached in
a [point-in-time read](#point-in-time-reconstruction). One guard on
`reachable` narrows a kit read to the branch that the replay accepts. The
other two branches carry no pages, so they cannot reach it.

`reconstituteAggregateFromStreamPages(create, read)` builds the replay
target through your factory, replays every page into it through
`replayHistory`, and returns `Result<Order, ReplayRejectedError>`. The
aggregate exists only in the `Ok`. The call checks the read at three
points:

- Before the first page, the replay target must stand at
  `read.fromVersion`. Else the call throws `ReplayTargetMismatchError`.
- An empty page, and a page that would run past `targetVersion`, throw
  `InvalidEventStreamPageError` before any row of them reaches the
  aggregate, as in `readStreamPages`.
- After the last page, the aggregate must stand at `targetVersion`. Else
  the call throws `ReplayTargetMismatchError`. Its `reason` names the
  check.

When the aggregate rejects a stored event with a `DomainError`, the call
stops, and the kit reads no further page. The `Err` is a
`ReplayRejectedError`: it names the stream and the window of the rejected
page, and it holds the `DomainError` as `cause`. A stored stream that the
domain cannot replay is a defect of the data, not a request that the client
can correct. So `ReplayRejectedError` is an `InfrastructureError`, and a
repository that rethrows `loaded.error` does not report a business
rejection. Allocation stays bounded by the page limit: each page goes
through `replayHistory` once, and the read releases the first page after
the first iteration.

The same recipe in long form, for an adapter that pages on its own, is in
the [appendix](#appendix-an-adapter-that-pages-on-its-own).

`reconstituteAggregateFromHistory(create, history)` is the one-page form of
the same call. It returns `Result<Order, DomainError>` for a history that is
already in memory, and the aggregate exists only in the `Ok`. It knows no
stream, so its `Err` is the `DomainError` of the aggregate itself.
`replayHistory(...)` returns `Result<void, DomainError>` because a persisted
stream can be corrupt in ways the domain can name (a fold that rejects a
payload it cannot map). Two groups of failures deliberately do NOT ride the
`Result`. The wiring errors `MISSING_FOLD`, `FOLD_RETURNED_NO_STATE`,
`PROTOTYPE_POLLUTION`, and `UNREPLAYABLE_AGGREGATE` throw, after the
rollback, because a code bug must not look like a corrupt stream.
`HAND_BUILT_EVENT` belongs to `apply()` only: replay input comes from
storage rows, and the kit-built check does not run on it. And an
event that belongs to a different aggregate (`ForeignEventError`,
when a history event carries an `aggregateId` or `aggregateType` that does not
match the target) is an `InfrastructureError` and THROWS, because a wrong
stream read is wiring or data corruption, never an expected business
rejection a generic `Err` branch should absorb. The state rollback is the
same on both paths.

Replay does not run `validateEvent(...)`. History is already accepted fact,
and decision rules change over time; a stream that was valid when written must
stay loadable under tomorrow's rules. `validateEvent` guards new facts on the
`apply(...)` path only. Old storage shapes are not a replay-validation concern
either: decode and upcast persisted events at the read boundary (see
[Event Upcasting](./event-upcasting.md)) so the folds always receive
the current event shape. Replay does not run `validateState(...)` either:
`replayHistory` stores each fold result as is, and only `apply(...)` runs
both gates for new facts. The constructor runs `validateState` once on the
initial state, unless the factory passes `trustInitialState: true`. A
snapshot `reconstitute` factory does. The stored state is then a fact like
the history, and a rule that tightened later does not break every restore.
The section [Where Invariants Live](./aggregates.md#where-invariants-live)
states the rule and the factory shape. Snapshots do get their own
STRUCTURAL gate: the adapter-owned `SnapshotModel` rejects blobs no version
of the model could have produced (missing fields, wrong types) by throwing
`SnapshotCorruptedError` from `migrate` or `reconstitute`. When a
reconstitution factory does run current rules and throws a `DomainError`,
`reconstituteAggregateFromSnapshot` surfaces it as `SnapshotCorruptedError`
too, and the load recipe answers both the same way: discard the snapshot and
replay from the stream. Rules and structure are different questions, and only
the first one is frozen in history.

Only `DomainError` is caught into the `Result`. Programmer errors still throw.
`MISSING_FOLD` and `FOLD_RETURNED_NO_STATE` also throw, because a
forgotten fold or a fold without a `return` is a code bug, not a
recoverable domain rejection.

Replay is all-or-nothing. If an event in the middle fails with a `DomainError`,
the aggregate rolls back to its pre-replay state and version before returning
`Err`. The rollback restores the previous state object by reference. Under the
default shallow freeze, a fold that writes into a nested object of that state
in place is not detected, and the write survives the rollback. Folds return a
new state; `deepFreezeState` makes such a write throw at the write site.

Version advances additively:

- a fresh aggregate at version `0` loading three events ends at version `3`
- a persisted aggregate at version `10` catching up on two newer events ends at
  version `12`

Events carry no stream position, so the aggregate cannot detect events that
overlap its version: a snapshot at version `10` fed five events of which two
were already replayed ends at version `15`. The caller passes only the
events after the version the aggregate was reconstituted at.
`readStreamPages` pins the target version on the first page, and
`reconstituteAggregateFromStreamPages` checks the final version against it.
On a mismatch it throws `ReplayTargetMismatchError` (code
`REPLAY_TARGET_MISMATCH`).

The replay target must be clean. If it carries unflushed `pendingEvents`,
`replayHistory(...)` throws `UNREPLAYABLE_AGGREGATE` before anything
moves. The Unit of Work owns the factory-versus-load lifecycle, so the
aggregate carries no persistence flag and replay does not check one.

Use a fresh `Order.reconstitute(id)` target for normal loads.

### Point-in-time reconstruction

An audit or debugging query can replay only the history that existed at
stream position `N`. Keep that query outside the normal write repository. It
creates a historical view, not a live aggregate for updates.

```ts
async function findOrderAtVersion(
  id: OrderId,
  toVersion: number,
): Promise<OrderView | null> {
  const identity = { aggregateType: "Order", aggregateId: id };
  const read = await readStreamPages(eventStore, identity, {
    toVersion,
    limit: 256,
  });
  if (!read.reachable) return null;

  const loaded = await reconstituteAggregateFromStreamPages(
    () => Order.reconstitute(id),
    read,
  );
  if (loaded.isErr()) throw loaded.error;
  return loaded.value.toView();
}
```

A request for version `10` of a stream that ends at version `7` returns
`reachable: false` with `lastVersion: 7`. It never becomes "latest" by
accident: the target version is `toVersion`, not the head, and the replay
must end there. What the caller answers on that branch is its own decision.
This query answers `null`, like an absent stream. `lastVersion` is on the branch
for a query that reports the head instead. `readStreamPages` rejects
`toVersion: 0` with `RangeError` before it reads. Version `0` is the state
before the first event, and no replay can end there.

A combined snapshot and point-in-time read reconstitutes the snapshot first, as
the [snapshot recipe](#snapshots) does. If the snapshot is corrupt or has
another schema, discard it and replay from zero up to `toVersion`. Else the read
passes both bounds and the event id:
`{ fromVersion: restored.version, fromEventId: snapshot.lastEventId, toVersion, limit }`.
On `reachable: false` the caller tells four cases apart from the `reason` and
its own inputs:

```ts
if (!read.reachable) {
  if (
    !read.exists ||
    read.reason === "diverged" ||
    restored.version > read.lastVersion
  ) {
    await snapshots.delete(identity);
  }
  if (!read.exists || toVersion > read.lastVersion) return null;
  return replayFromZeroAt(id, toVersion);
}
```

A diverged snapshot contains events that the stream does not have: discard it,
then replay from zero up to `toVersion`.
A snapshot above the head outlived its stream: discard it, then replay from
zero up to `toVersion`, never to the head. A `toVersion` above the head is a
version that the stream has not reached: answer not found and keep the
snapshot. A snapshot above `toVersion` is too new for the request: keep it
and replay from zero up to `toVersion`. Only the first two cases discard the
snapshot, and no case answers the latest state. `UnreachableStreamPages`
carries the same table in the API reference.

## Snapshots

Snapshots are an optimization. The stream remains the source of truth.

When a stream gets long, loading from event zero on every request can dominate
latency. The snapshot path is:

1. Load the latest snapshot.
2. Reconstitute a fresh aggregate through its adapter-owned `SnapshotModel`.
3. Read and replay the stream events after the version of that aggregate.
4. If the snapshot is missing or invalid, fall back to full replay.

<<< ../../examples/snapshot-loading/snapshot-loading-example.ts#find-order-by-id{ts}

`replayFromZero` is the full load from
[Loading from history](#loading-from-history). The complete code is in
`examples/snapshot-loading`.

Reconstitute the snapshot before you read the stream, and start the read after
`restored.version`, never after `snapshot.version`. The stored version can be
corrupt, for example `-1`. `reconstituteAggregateFromSnapshot` reports it as
`SnapshotCorruptedError`, and the recipe discards the snapshot.
`readStreamPages` rejects the same value with a `RangeError`. If the read starts
at `snapshot.version`, that error escapes the recipe, and the aggregate stays
unloadable until someone deletes the snapshot.

Pass `snapshot.lastEventId` as `fromEventId`. Without it, the load makes no check
against the stream: see
[A snapshot of a diverged history](#a-snapshot-of-a-diverged-history).

Every failure that the derived snapshot can explain discards it and replays
from the stream. An absent stream means that the snapshot cannot establish
aggregate existence. A snapshot beyond the head outlived its stream: the
stream was removed and created again (see
[Domain deletion versus physical removal](./repository.md#domain-deletion-versus-physical-removal)),
or a backup restored one store and not the other. `readStreamPages` reports
that window as `reachable: false`, so the check runs before the replay. It
reports a diverged snapshot in the same way. A `ReplayRejectedError` (`Err`) means that the stream after the snapshot holds
a row the aggregate cannot replay. Two coded errors mean the same:
`SnapshotSchemaMismatchError` and `SnapshotCorruptedError`, both from the
reconstitution. None of these paths can return the partially reconstituted
aggregate. A repository reports each discard with its trigger before it
replays from zero: a snapshot that is deleted on every load is a signal,
not a state. Match on the code, not on the class or the message: the code
is the contract.
`isInfrastructureErrorLike` recognizes a kit error from another loaded copy
of the kit, which a plain `instanceof` misses. The typed `Set` rejects a
misspelled code at compile time.

`ReplayTargetMismatchError` and `InvalidEventStreamPageError` stay outside
the discard set on purpose. After the check above, both mean that the read
broke its contract. An EventStore adapter broke the port, for example with
an inclusive `fromVersion` slice or a continuation that returns nothing. Or
an adapter that pages on its own broke its paging. A replay from zero
cannot see such a defect, because position zero has no off-by-one. A
discard would hide it behind a snapshot that the recipe deletes and
rebuilds on every load. Every other error escapes too.
`SNAPSHOT_VERSION_NOT_RESTORED` is a wiring bug in the model. A
`ForeignEventError` is a wrong stream read. A failure of the store itself
is not a snapshot problem.

`replayHistory(...)` keeps its `Result<void, DomainError>` boundary for
invalid historical facts. Snapshot DTO validation, migration, and
reconstitution belong to the adapter model and throw when stored data cannot
be interpreted. The repository can discard that derived snapshot and replay
from zero. Other infrastructure failures must still escape.

A schema mismatch throws `SnapshotSchemaMismatchError` unless the model
provides `migrate(stored, storedSchemaVersion)`. A missing schema version means
schema `1`, which lets v3 adapters migrate snapshots written by earlier
versions.

During a physical removal, call `endSnapshots`, not `delete`, in the
transaction of the removal. A save runs after its commit, so it can land after
the removal. After `delete`, that save stores the state of the removed
aggregate again. After `endSnapshots`, it stores nothing.

If the snapshots are in another database, call `endSnapshots` before the
removal. The reverse order has a bad crash window: a stale snapshot can survive
after the stream is gone and resurrect the aggregate. If the removal fails
after `endSnapshots`, each load replays the stream from zero. See
[Domain deletion versus physical removal](./repository.md#domain-deletion-versus-physical-removal).

### A snapshot of a diverged history

A snapshot can contain an event that the stream does not have. Examples are a
restore of the event store to an older backup, or a failover that lost the last
commits. When the stream grows past the version of the snapshot, the version
alone does not show the difference. The replay would then put new events on a
wrong state.

`captureAggregateSnapshot` therefore stores the id of the last event that the
aggregate replayed or committed, as `lastEventId`. `readStreamPages` compares it
with the event at `fromVersion`. On a difference, the read is `reachable: false`
with the reason `diverged`, and the recipe discards the snapshot. The check costs
one more event in the first page and no additional read. An adapter that clamps
`limit` can need one more page.

The check has these limits:

- It compares ids. It does not find an event that someone changed in place, and it
  does not find a damaged snapshot state.
- It needs random event ids. An id that repeats after the restore looks equal.
- The store decodes the event at the snapshot version. If it cannot, the load
  fails with the error of the store and keeps the snapshot. A replay from zero
  reads the same event and fails too, so a discard does not help.
- A snapshot without `lastEventId` loads without the check. It can be from an
  earlier version of the kit, or a custom store drops the field. A snapshot that
  you capture after such a load and newer events has an id, but the check then
  covers only the newer events.

#### After a restore of the event store

A full backup of one database restores the events and the snapshots from one
moment. If you restore the events without the snapshots, delete the snapshots
before you start the application:

1. Stop the application.
2. Restore the event store.
3. Delete all snapshots. For `PgSnapshotStore`, run
   `DELETE FROM ddd_kit_snapshot WHERE NOT ended`. Keep the ended rows: they stop
   a late save for a removed aggregate. For `InMemorySnapshotStore`, create a new
   instance. The port has no call for this step, so a custom store needs a
   statement of its own.
4. Start the application.

The check finds a snapshot that you forget, but not one without `lastEventId`.

### Snapshot storage

`SnapshotStore` stores the latest snapshot for `(aggregateType, aggregateId)`:

```ts
interface SnapshotStore<TState = unknown> {
  load(
    identity: AggregateIdentity,
  ): Promise<AggregateSnapshot<TState> | undefined>;

  save(
    identity: AggregateIdentity,
    snapshot: AggregateSnapshot<TState>,
  ): Promise<void>;

  delete(identity: AggregateIdentity): Promise<void>;

  endSnapshots(identity: AggregateIdentity): Promise<void>;
}
```

A snapshot is derived data. Save it after the write transaction commits, not
inside the transaction. If a snapshot save is lost, correctness is unchanged and
the next load replays more events. That is also why `SnapshotStore` has no
transaction context. `endSnapshots` is the exception. To run it in the
transaction of a removal, build the store on the executor of that transaction.

`InMemorySnapshotStore` is the reference implementation. Without retention
options it is unbounded and intended only for finite-lifetime tests and demos.
Snapshots are rebuildable derived data. Thus, this in-memory store can forget
a snapshot safely. The marks of `endSnapshots` are not derived data, so the
retention options do not apply to them. If you register the store with an `InMemoryTransactionScope`, a
rollback restores the snapshots, their LRU order, their expiry, and the marks
from the start of the transaction. It also undoes a save or a delete that code
made outside the transaction meanwhile. A snapshot is derived data, so a later
load replays more events or discards a restored snapshot again. The rollback
also undoes a call of `endSnapshots` outside the transaction, so call it inside
the transaction of the removal.

`maxEntries` enables least-recently-used eviction. `ttlMs` expires
entries relative to an optional instance-bound `clock`. Loading a snapshot
updates LRU recency but does not extend its TTL. Saving a snapshot extends it.
Production adapters must pass `createSnapshotStoreContractTests` from
`@shirudo/ddd-kit/testing`.

### Plain snapshot state

Snapshots must round-trip through storage as plain data.
`captureAggregateSnapshot(model, aggregate, snapshotAt)` copies the model's
DTO under the plain-data rule of the kit (see "One rule for plain data" in
the design decisions). It fails fast, with the path, if the DTO contains a
value that cannot restore faithfully, for example:

- class instances
- functions
- `Promise`, `WeakMap`, `WeakSet`, or `Error` instances
- a `RegExp` or binary data
- symbol-keyed state

Keep a pattern as its source and flags, and encode binary data as a string,
for example base64.

If live state contains class-based child entities, define a plain snapshot DTO
and map both directions:

```ts
type OrderWithItemsState = {
  items: OrderItem[];
};

type OrderSnapshotState = {
  items: Array<{ id: ItemId; productId: string; quantity: number }>;
};

const orderSnapshots = defineSnapshotModel({
  aggregateType: "Order",
  schemaVersion: 2,
  capture: (order: Order): OrderSnapshotState => ({
    items: order.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      quantity: item.quantity,
    })),
  }),
  reconstitute: (id, stored, version) =>
    Order.reconstituteFromSnapshot(
      id,
      {
        items: stored.items.map(
          (item) => new OrderItem(
            item.id,
            item.productId,
            item.quantity,
          ),
        ),
      },
      version,
    ),
  migrate: migrateOrderSnapshot,
});
```

The mapping must return fresh objects. Do not return references into the live
aggregate state or into the snapshot object loaded from storage.

### When to snapshot

The kit gives you the mechanism, not a policy. Choose the policy next to your
event-store adapter.

For short streams, skip snapshots. For long-lived streams, use one of these
shapes:

| Policy | When it fits | Trade-off |
| --- | --- | --- |
| Every N events | aggregates have similar event volume | simple, but hot streams can snapshot too often |
| Max snapshot age | traffic varies widely | quiet streams eventually get snapshots, but every save checks time |
| Background sweep | write-path latency matters | operationally heavier, but snapshot cost leaves the hot path |

The most common starting point is every N events after commit:

```ts
const SNAPSHOT_EVERY = 100;

async function snapshotAfterCommit(
  order: Order,
  snapshotAt: Date,
): Promise<void> {
  const lastSnapshotVersion =
    (await snapshotVersions.lastVersion("Order", order.id)) ?? 0;

  if (order.version - lastSnapshotVersion < SNAPSHOT_EVERY) return;

  await snapshots.save(
    { aggregateType: "Order", aggregateId: order.id },
    captureAggregateSnapshot(orderSnapshots, order, snapshotAt),
  );
}
```

Capture the snapshot after the commit, as its name says. An aggregate with
pending events has a version that counts them, but their commit can still fail.
`captureAggregateSnapshot` rejects such an aggregate with the wiring error
`SNAPSHOT_WITH_PENDING_EVENTS`.

At scale, move the decision to a background worker:

```ts
async function snapshotSweep(snapshotClock: () => Date): Promise<void> {
  const candidates = await snapshotVersions.findDue({
    aggregateType: "Order",
    minEventsSinceSnapshot: 100,
    limit: 1000,
  });

  for (const candidate of candidates) {
    const order = await orderRepository.getById(candidate.aggregateId);
    if (order === null) continue;

    await snapshots.save(
      { aggregateType: "Order", aggregateId: order.id },
      captureAggregateSnapshot(orderSnapshots, order, snapshotClock()),
    );
  }
}
```

There is no `SnapshotPolicy` port, no default frequency, and no built-in
sweeper. Different stores have different native snapshot facilities, and the
right policy depends on stream length, latency budget, and operational tooling.

When event schemas change, snapshots can need attention too. A snapshot is
state derived from historical events and old fold code. Increment the
model's `schemaVersion` and provide a migration, discard incompatible
snapshots, or rebuild them during the event-schema migration.

## Versioning

Every new `apply(...)` bumps the aggregate version by one. There is no opt-out.
For event-sourced aggregates, version means event count.

That gives the repository its optimistic-concurrency baseline:

```ts
await eventStore.append(
  { aggregateType: "Order", aggregateId: order.id },
  write.events,
  {
    expectedVersion: write.expectedVersion ?? 0,
  },
);
```

`write.expectedVersion` comes from the unit-of-work load record. `write.version`
is the aggregate version after the registered decision. Neither baseline is
stored as persistence metadata on the aggregate.

Keep this separate from store-specific positions. EventStoreDB revisions,
database sequence numbers, Kafka offsets, or projection checkpoints are
infrastructure positions. The aggregate version is the domain stream version
used to protect writes.

## Schema evolution

Domain events carry a `schemaVersion` field for payload schema evolution. The
kit does not ship a built-in upcaster because strategies differ by store and
deployment style.

The usual rule is simple: upcast at the infrastructure boundary before events
reach the aggregate. The folds should see the current event shape, not
every historical shape the system has ever emitted.

See [Event Upcasting](./event-upcasting.md).

A snapshot carries its own `schemaVersion` for the stored state shape (see
[Snapshots](#snapshots)). The two fields evolve independently. An upcaster
changes event payloads and bumps `DomainEvent.schemaVersion`. A snapshot model
migration changes stored state and bumps `AggregateSnapshot.schemaVersion`. A
snapshot never carries the event schema version, and an event never carries the
snapshot one.

## Appendix: an adapter that pages on its own

`readStreamPages` and `reconstituteAggregateFromStreamPages` carry the
recipe. An adapter that pages on its own, for example over a database
cursor, keeps the replay in the kit. It hands its pages to
`reconstituteAggregateFromStreamPages` as a `ReplayableStreamPages` value:
the stream, the window, and the pages. The cursor check, the target version
check, and the `Result` boundary stay in the kit:

```ts
const head = await streamHead(identity); // your own query; 0 when absent
if (head === 0) return null;
const pinned = pinTargetVersion({ fromVersion: 0, lastVersion: head });
if (!pinned.reachable) return null;

const read: ReplayableStreamPages<OrderEvent> = {
  stream: identity,
  fromVersion: 0,
  targetVersion: pinned.targetVersion,
  pages: {
    [Symbol.asyncIterator]: () =>
      cursorPages(identity, 0, pinned.targetVersion),
  },
};
const loaded = await reconstituteAggregateFromStreamPages(
  () => Order.reconstitute(id),
  read,
);
```

`cursorPages` is your async generator of event pages after `fromVersion`
through the target version, in append order. The `pages` object calls it on
every iteration, so every iteration starts again from the first page. A
generator object alone iterates once and breaks that rule. A store failure
inside `pages` throws as is: the replay translates nothing, and the edge
maps it.

Such an adapter keeps six rules:

1. Decide existence before the replay: a head of `0` means absent.
2. Pin the target version with `pinTargetVersion`, the decision that
   `readStreamPages` makes on its first page. An unreachable window, like an
   absent stream, never reaches the replay.
3. Pass the target version as the upper bound of every later page.
4. Advance the cursor by the number of events actually returned.
5. Reject a page that makes no progress.
6. Hand the pages to the kit replay. It validates the window, checks the
   start against the cursor, rejects an empty page and a page past the
   target version, and checks the end against the target version.

Run `createReplayableStreamPagesContractTests` from
`@shirudo/ddd-kit/testing` against the adapter. The suite proves the pages,
the target version, the iteration rules, and the windows that give no
replayable read. A test of the code that consumes such a read, a repository
or the replay itself, builds the value from an in-memory tail with
`createReplayableStreamPages` from the same entry. That value stands in for
the adapter. Its optional `limit` slices the tail into pages, so a
repository test can cross a page boundary.

The snapshot catch-up differs in four places. The replay target comes from
`reconstituteAggregateFromSnapshot`, and it exists before the first query. The
cursor is the version of that replay target, and a snapshot above the head makes
the window unreachable (rule 2). The discard set of the
[snapshot recipe](#snapshots) applies. And the adapter compares the event id
itself, before the replay, because no kit read does it:

```ts
if (
  snapshot.lastEventId !== undefined &&
  (await eventIdAt(identity, restored.version)) !== snapshot.lastEventId
) {
  return discardSnapshotAndReplay();
}
```

`eventIdAt` is your own query for the id of the event at one version. Run it after
rule 2, so that the version lies in the stream.
