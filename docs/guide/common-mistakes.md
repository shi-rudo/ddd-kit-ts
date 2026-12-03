# Common Mistakes

This page collects mistakes that have shown up in real kit usage.

Read it less like a list of gotchas and more like a debugging guide. Each mistake points to a small mismatch in the mental model: where aggregate metadata comes from, who owns transaction state, when events are collected, or what a repository is allowed to do.

The sections are ordered by how the mistake usually appears:

- **Compile-time mistakes** are noisy. TypeScript tells you something is wrong.
- **Runtime mistakes** are more dangerous. They compile and often pass happy-path tests.
- **Design and testing mistakes** can work mechanically, but they put the boundary in the wrong place.

## Compile-Time Mistakes

These fail during type-checking. The fix is usually mechanical, but the underlying model is still worth understanding.

### Missing `aggregateType`

Every concrete `StateStoredAggregate` and `EventSourcedAggregate` subclass needs an aggregate type:

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";
}
```

If you omit it, TypeScript reports that the class does not implement the inherited abstract member `aggregateType`.

This field is not decoration and it is not only for logging. It is part of the event routing contract. When an aggregate builds an event through `createEvent`, the kit writes both the aggregate id and the aggregate type into the event. Outbox dispatchers, projection handlers, audit loggers, and cross-cutting subscribers can then route by "this event came from an `Order` with id `order-123`", not just by the event name.

Use the canonical domain name for the aggregate. If your domain calls it `Order`, write `"Order"`. Avoid infrastructure names such as `"orders_table"` or `"OrderAggregateRoot"`. Those names leak implementation details into events, and events tend to outlive implementation details.

Review signal: if an event consumer needs to guess the aggregate type from the event name, the aggregate metadata contract is probably missing or being bypassed. See [Aggregate Roots](./aggregates.md).

### Forgetting the Event Generic

`StateStoredAggregate` defaults its event type to `never`:

```ts
// Wrong: events are locked to `never`
class Order extends StateStoredAggregate<OrderState, OrderId> {}

// Right
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {}
```

The symptom is an error on `addDomainEvent`, `setState(state, event)`, or `apply(event)` saying the event is not assignable to `never`.

This default is deliberate. Many aggregates do not emit events, and those aggregates should not be able to accidentally record one. For event-emitting aggregates, the third generic is how you opt into the event union.

The event union is also a design tool. It forces the aggregate to name the facts it can produce. If an `Order` can emit `OrderConfirmed` and `OrderShipped`, model that explicitly:

```ts
type OrderEvent = OrderConfirmed | OrderShipped;

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";
}
```

Do not work around the error with `any`. That turns a useful compile-time boundary into a runtime surprise. If the aggregate records events, pass the event union as the third generic. See [Aggregates -> A Small Aggregate](./aggregates.md#state-version-domain-events).

### Using Old Domain Event Names

The aggregate event queue is called `pendingEvents`. Older names such as
`domainEvents` and `clearDomainEvents()` are not part of the current interface,
and there is deliberately no public clear method.

The word "pending" matters. These events have happened in memory, but they
have not been safely handed to the transaction/outbox boundary yet. Calling
them `domainEvents` makes them sound like a historical event log. They are not.
They are a short-lived queue owned by the aggregate until `UnitOfWork`
collects and acknowledges the exact registered batch through an internal
capability.

Review signal: application code does not need to stamp events, because the
commit stamps them when a write registers the aggregate. Stamp first with
`stampPendingEvents` only when a write before the registration stores the
events, for example an event store append in a direct `withCommit` callback.
Application code must not persist a manually read `pendingEvents` array. Repository `flush` receives the
immutable batch as `write.events`.

### Calling a repository `save`

The v3 repository protocol has no ambiguous `save` method. Make the aggregate
decision first and then register its lifecycle explicitly:

```ts
await uow.run(async ({ repositories }) => {
  const order = await repositories.orders.getById(orderId);
  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
});
```

Use `add` for a new instance. Use `update` for the exact instance that this
unit of work loaded. Use `remove` only for a repository that supports physical
deletion. Application code never receives the transaction handle. The
definition binds its read adapter and `flush` implementation to that handle.
See [Repository](./repository.md).

### Collecting Events By Hand In `withCommit`

The `withCommit` callback registers each aggregate after its repository write
succeeds and returns its result. It does not collect or return events by hand.

```ts
// Wrong: the callback collects the events itself
await publish(order.pendingEvents);
return order.id;

// Right, after the repository write succeeds
registration.registerSaved(order);
return order.id;
```

The callback's job is to register the repository writes that participated in this invocation. `withCommit` collects every registered aggregate, and only those: touching an aggregate does not make it look saved. The registration capability is sealed when the callback settles, so a late registration rejects inside the transaction. If a registered write should not commit, throw so the transaction rolls back. `withCommit` then collects events from those registered aggregates at the correct point in the lifecycle.

Manual collection is tempting because it looks explicit. The problem is timing. If every caller decides when to read events, clear events, or publish events, the transaction boundary stops being a boundary. Some callers will collect before the repository flush, some after it, and some after an error. The whole point of `withCommit` is to centralize that order:

1. Run the application work. Each registration stamps the pending events.
2. Flush every registered aggregate write.
3. Collect pending events.
4. Write the outbox in the same transaction.
5. Commit.
6. Acknowledge saved aggregates through the kit-internal capability.

Register the writes and let the unit-of-work boundary do its job. See [Outbox & Transactions](./outbox.md).

## Runtime Mistakes

These compile. Some even pass happy-path tests. They are more dangerous because they usually show up as missing events, duplicate events, or false concurrency conflicts.

### Calling `createDomainEvent` Inside an Aggregate

Inside aggregate methods, prefer `this.createEvent(type, payload)`.

```ts
this.setState(
  { ...this.state, status: "confirmed" },
  this.createEvent("OrderConfirmed", { orderId: this.id }),
);
```

`createDomainEvent(...)` is still the right primitive outside aggregates. Process managers, tests, system events, and integration events can use it directly. Inside an aggregate, though, it skips the automatic `aggregateId` and `aggregateType` metadata.

That metadata is not incidental. It is how downstream code connects a fact back to the aggregate that produced it. A projection may need to know which order to update. An outbox dispatcher may need to shard or route by aggregate type. A process manager may need to correlate follow-up work.

`withCommit` has a collection guard that catches events missing aggregate metadata. That guard is a last line of defense, not the preferred workflow. The preferred workflow is to record aggregate events through the aggregate so the metadata cannot be forgotten.

Review signal: `createDomainEvent` inside a method on an `StateStoredAggregate` or `EventSourcedAggregate` should draw attention. Outside aggregates it can be correct; inside aggregates it is usually the wrong abstraction. See [Domain Events](./domain-events.md).

### Putting Post-Commit Behavior In The Aggregate

Aggregates expose neither `markPersisted`, `clearPendingEvents`, nor an
`onPersisted` Template Method. Persistence acknowledgement is application
lifecycle, not domain behavior, and an overridable aggregate hook can break the
pending-event and OCC baseline invariants.

Put logging, metrics, and cache invalidation in the Application Shell through
the optional observer instead:

```ts
await withCommit(
  {
    scope,
    outbox,
    onPersisted: async (aggregate, version) => {
      await aggregateCache.evict(aggregate.id, version);
    },
    onPersistError: (error, aggregate) => logger.error({ error, id: aggregate.id }),
  },
  work,
);
```

The kit first completes the acknowledgement pass for the entire commit set,
then runs the observer for successfully acknowledged saved aggregates. A slow
or failing observer therefore cannot leave a peer aggregate carrying events
that were already committed. Deleted aggregates do not trigger the saved-only
observer. The version argument is captured before any observer runs, so it
remains an honest commit receipt even if application code still holds a mutable
reference to a peer aggregate.

### Trying To Manage Lifecycle From Repository `flush`

`flush` must persist the immutable write receipt. It must not change the
aggregate lifecycle.

Only `withCommit` and `UnitOfWork` hold the internal acknowledgement capability.
If repository code uses a cast or other escape hatch to clear events earlier,
pending events disappear before the transaction boundary can collect them and
the outbox receives nothing.

This mistake usually comes from the following assumption. The assumption is
incorrect.

"I wrote the row, so I can clear the events." That is correct in a simple
Active Record model. It is wrong in an outbox-backed transaction model.

The database write and the aggregate acknowledgement happen at different moments:

1. The domain method changes the aggregate and records pending events.
2. The use case registers `add`, `update`, or `remove`.
3. The unit of work freezes the state change and event batch.
4. The repository definition flushes that receipt.
5. The outbox records are written in the same transaction.
6. The transaction commits.
7. The application boundary acknowledges the registered event batch and clears its
   pending events internally.

If the transaction rolls back after `flush`, the in-memory aggregate must not
pretend its events were flushed. That is why `flush` is pure persistence and the
application boundary owns acknowledgement.

Review signal: repository implementations must not mutate aggregate lifecycle
state through casts or hidden implementation details. See
[Outbox & Transactions](./outbox.md).

### Inferring Insert vs Update From `version`

Do not decide between insert and update with `aggregate.version === 0`.

A new aggregate can change before its first `add`. A factory can record a
creation event and increase the version to 1. A setup method can increase it
again. The database row still does not exist.

That means `version` answers "how many version-worthy changes has this in-memory aggregate seen?" It does not answer "does this aggregate already exist in the database?"

Use the explicit lifecycle methods instead:

```ts
repositories.orders.add(newOrder);
repositories.orders.update(loadedOrder, { expectedVersion: versionAtLoad });
```

The unit of work captures the expected version when the read adapter calls
`tracking.trackLoaded(aggregate)`. The flush receipt carries it as
`write.expectedVersion`:

```sql
UPDATE orders
SET state = ?, version = ?
WHERE id = ? AND version = ?
```

The final placeholder is `write.expectedVersion`. The new value is
`write.version`. Review signal: any insert/update branch based on an aggregate
version is suspect. The use case chooses `add` or `update`. The adapter uses
the corresponding receipt. See
[Repository -> Explicit lifecycle intent](./repository.md#explicit-lifecycle-intent).

### Keeping Unbounded In-Memory Stores Alive

The shipped in-memory stores are semantic reference adapters, not process-wide
caches. When their capacity options are omitted, their maps are unbounded and
supported only for finite-lifetime tests and demos.

For a long-lived demo or worker, configure the concrete adapter explicitly:

```ts
const events = new InMemoryEventStore({
  maxStreams: 1_000,
  maxEvents: 100_000,
});
const outbox = new InMemoryOutbox({
  maxRecords: 10_000,
  maxSources: 50_000,
});
```

Event history, idempotency receipts, projection checkpoints, deadline/outbox
delivery state, and outbox source cursors are correctness state. Their limits
throw `InMemoryCapacityExceededError` before mutation; they never trigger
automatic eviction. Increasing a limit or moving to a durable adapter is an
operator decision, not a retry loop.

Snapshots are different. They are derived from event history and can be
rebuilt, so `InMemorySnapshotStore` supports `maxEntries` with LRU eviction and
optional `ttlMs`. Do not generalize that policy to the other stores: silently
forgetting an idempotency receipt or checkpoint changes behavior.

### Returning Multiple Instances for the Same Aggregate

Within one Unit of Work, repeated `findById(id)` calls should return the same in-memory aggregate instance.

This is the Identity Map pattern from Fowler: one logical object, one in-memory object per unit of work. The reason is not memory optimization. The reason is correctness.

The unit of work rejects this situation before it can become a write:

```ts
const orderA = await repositories.orders.findById(orderId);
const orderB = await repositories.orders.findById(orderId);

orderA.confirm();
orderB.ship("tracking-123");
repositories.orders.update(orderA, { expectedVersion: versionAtLoad });
```

If `orderA` and `orderB` are different objects with the same id, both can carry pending events and both can be registered. Object-identity dedupe cannot help, because these are genuinely two JavaScript objects. Depending on flush order, you can get duplicate events, stale state, or a concurrency conflict that looks random.

An identity map makes the second `findById` return the same object. Now the operation is forced to deal with one aggregate instance and one version history.

Use the [`UnitOfWork` identity map](./unit-of-work.md#read-adapters-and-the-identity-map).
The map is scoped to one `run`. A process-wide identity map leaks stale
state across requests. See [Repository](./repository.md).

### Sharing One Mutable Factory Across Tests or Requests

Mutable module configuration makes the last writer the effective owner. In parallel test runners or overlapping requests, that state leaks across operation boundaries.

This kind of leak is painful because each test passes alone. The failure only appears when the suite runs in a different order or when workers overlap.

Create an immutable factory owned by the test or request:

```ts
const domainEvents = createDomainEventFactory({
  eventIdFactory: () => "deterministic-id",
  clock: () => new Date("2026-01-01T00:00:00.000Z"),
});

const order = makeOrder();
order.confirm();
const events = stampPendingEvents(order, domainEvents);
```

No reset is needed, and awaited code keeps using the same value because nothing
is installed globally. If a test needs deterministic ids or clocks, keep that
dependency visible in the test setup and record the accepted decision
explicitly. See [Domain Events -> Instance-bound factories](./domain-events.md#instance-bound-factories).

### Storing Aggregates in Edge Runtime Globals

Do not keep aggregate instances in module scope on Cloudflare Workers, Vercel Edge, or similar runtimes.

Those isolates can be reused across requests. Module scope is not request scope. A module-scoped aggregate can carry state from one user request into another user's request.

This is especially easy to miss in local development, where the runtime may feel like "one process for my test request." Edge runtimes optimize by keeping isolates warm. Anything in module scope should be treated as shared infrastructure: configuration, clients, immutable lookup tables. Aggregate instances are mutable domain state and belong inside the request or operation.

Correct shape:

```ts
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const orderRepository = makeOrderRepository(env.DB);
    const order = await orderRepository.getById(orderIdFrom(request));

    // Use the aggregate for this request only.
  },
};
```

See [Edge Runtimes](./edge-runtimes.md).

### Replaying Only the First EventStore Page

`EventStore.readStream` returns one bounded page, not the complete stream. A
repository that calls it once and immediately returns the aggregate silently
loads partial state whenever the stream exceeds its chosen `limit`.

Read the stream through `readStreamPages` and replay it through
`reconstituteAggregateFromStreamPages`. `readStreamPages` pins its target
version, the first page's `lastVersion` or a requested `toVersion`, and
passes it as `toVersion` on every later page. It advances `fromVersion` by
the number of events actually returned, because adapters may return fewer
than requested. A zero-length page before the target version is a violated
adapter contract, not end-of-stream. `readStreamPages` throws
`InvalidEventStreamPageError` for it, and so does the replay for an empty
page of an adapter that pages on its own. The aggregate identity of the stream and both
cursors survive into logs and telemetry.
`reconstituteAggregateFromStreamPages` yields the aggregate only when the
replay ends at the target version. Add it to the identity map after that,
never before.

Pinning the head matters. Without it, events appended during a slow load keep
moving the target version, so one request can observe an open-ended mixture of stream
states. See [Event Sourcing](./event-sourcing.md#loading-from-history).

### Using the Event Bus for Work That Must Not Be Lost

The event bus delivers in memory and at most once. It persists nothing, it
retries nothing, and it has no dead-letter path. If the process stops during
`publish`, the remaining handlers never run. Those events are gone.

Use the bus for work that you can rebuild. Projections, caches, and metrics fit
here.

Do not use the bus for an effect that the business cannot lose. An email, a
payment, or a call to another system belongs behind the `Outbox` port. The unit
of work writes the event to the outbox in the same transaction as the
aggregate. A separate dispatcher then delivers it, retries it, and moves it
to the dead-letter queue. Read the outbox guide for that path.

Three facts decide how you write a handler:

1. `timeoutMs` bounds the wait, not the handler. JavaScript cannot stop a
   running promise. A handler that ignores `context.signal` keeps running after
   `publish` rejects, and its side effects still land. The thrown
   `TimeoutError` names the publication, never the handler that hangs. Wire
   `onPublishAborted` to see which handlers had not returned.
2. A retry after a timeout runs the handlers a second time. The first attempt
   can still run. Make the handler idempotent, or do not retry a publish that
   timed out.
3. A handler that publishes must pass `context.publishChain` as
   `publishChain` into that publication. The chain links the nested
   publication to its parent, and the bus stops a cycle at `maxPublishDepth`
   (default 32) with `PUBLISH_DEPTH_EXCEEDED`. If another handler of the
   same event also fails, that error arrives inside an `AggregateError`.

Pass `context.signal` into every call a handler makes, for cancellation. Pass
`context.publishChain` into every publication that the handler awaits, also
through `withCommit` and `UnitOfWork.run`. Without the chain, the nested
publication starts a new chain. A synchronous cycle then overflows the call
stack, and an asynchronous cycle starves the event loop until the process
runs out of memory.

```ts
bus.subscribe("OrderPlaced", async (event, context) => {
  await withCommit(
    { ...deps, signal: context.signal, publishChain: context.publishChain },
    async (tx, registration) => {
      // ...
    },
  );
});
```

The bus counts only the publications of a chain that are still open. A
publication that the handler schedules for later, or does not await, ends the
chain of its parent and never reaches the bound.

```ts
// Rebuildable. The bus is the right home.
bus.subscribe("OrderPlaced", async (event, context) => {
  await readModel.apply(event, { signal: context.signal });
});

// Not rebuildable. This belongs behind the Outbox port.
bus.subscribe("OrderPlaced", async (event) => {
  await paymentProvider.charge(event.payload.orderId);
});
```

### Subscribing Inside a Request Path

`subscribe` and `subscribeAll` return an unsubscribe function. Code that
subscribes for one request and never calls it leaks the handler. The handler
stays, and it runs for every later event. The symptom is memory growth with no
pointer to the cause.

Subscribe once, at startup. If a subscription must follow one request, call the
returned function when that request ends.

For several subscriptions at once, `subscribeMany` returns one release for the
whole set. For subscriptions a module opens over time, keep the releases and
call them together. Both release what you registered and nothing else. The bus
therefore has no call that removes every handler of a type. Such a call would
release the subscriptions of other modules as well.

```ts
const registrations = [
  bus.subscribe("OrderPlaced", onPlaced),
  bus.subscribeMany(["OrderPaid", "OrderShipped"], onMoved),
];

function releaseAll(): void {
  for (const release of registrations) release();
}
```

`DisposableStack` does the same with `using`. Every runtime this kit supports
has it, Node, Cloudflare workerd, Vercel Edge and Bun. TypeScript needs
`esnext.disposable` in `lib` for it, so a project on `lib: es2022` gets
`Cannot find global type 'Disposable'` and the array above stays the simpler
choice.

`once` also holds a subscription. It
releases the subscription when the event arrives, when `timeoutMs` expires, or
when `signal` aborts. Without a timeout and without a signal it waits forever.

The bus reports the leak when one event type crosses
`maxSubscriptionsPerEventType` (default 32). It reports at the crossing
and then at each doubling, because a real leak never drops back and the trend
is the useful part.
The report re-arms once the count drops strictly below the threshold. A short
spike of `once` waiters therefore does not mute the event type. A steady state
on the threshold does not report on every release. The bus never
throws here, because a large fan-out of projections stays possible. Without an
observer the bus reports nothing.

The bus reports three things, and every observer is required once you pass the
bundle. A no-op is then a decision in the code, not a signal you did not know
about.

```ts
const bus = new InProcessEventBus<OrderEvent>({
  observers: {
    // One event type accumulates subscriptions.
    onSubscriptionThresholdExceeded: (report) => {
      logger.warn(report, "event bus subscriptions are accumulating");
    },
    // A handler rejected. An AggregateError cannot name the subscription,
    // the batch position can.
    onHandlerError: ({ event, index, catchAll, error }) => {
      logger.error({ type: event.type, index, catchAll }, error);
    },
    // A timeout ended the publication. These handlers still run.
    onPublishAborted: ({ event, pendingIndices }) => {
      logger.error({ type: event.type, pendingIndices }, "handlers pending");
    },
  },
});
```

### Expecting the Bus to Replay What a Subscriber Missed

The bus holds no past events. A handler receives what is published after it
subscribes, and nothing from before.

Subscribe while you compose the application. The kit publishes domain events
from two places: the unit of work after a commit, and the outbox dispatcher in
its poll loop. Both run after the composition root wired its subscriptions. A
subscriber that arrives after the first publication is therefore a wiring order
to correct, not a gap to fill.

For a consumer that must catch up, the answer is a durable position rather than
memory. A projection reads its checkpoint and continues where it stopped, and
it survives a restart. The event store holds the history itself. A buffer in
memory is the lossy approximation of both.

For recent events in a diagnostic, keep your own ring:

```ts
const recent: OrderEvent[] = [];
bus.subscribeAll((event) => {
  recent.push(event);
  if (recent.length > 100) recent.shift();
});
```

The bus does not own that ring on purpose. Such a ring drops its oldest entry
in silence, so it hands a late subscriber a part of the past that looks whole.
Delivering it on subscribe adds a second cost: the side effects of every
buffered event run again, and one new subscription sends a hundred emails.

### Treating Kit Errors as Unstructured Errors

Older pre-v3 advice said that strict `base-error` helpers could not see kit errors. That is no longer true.

Kit errors now carry `code`, `category`, and `retryable`. Helpers such as `isStructuredError`, `isChainRetryable`, and `getFirstRetryableCause` work with kit errors. `RetryingTransactionScope` lets the nearest `retryable` marker in the cause chain decide, so a retryable error inside a wrapper without a marker still counts. See [Retry classification](./result-vs-throw.md#retry-classification).

The practical point: do not collapse kit errors into plain strings or generic `Error` instances at the boundary where retry, redaction, or user-facing mapping still matters. Preserve the structured error as the cause or return it through the result path your application uses.

Review signal: code that catches `ConcurrencyConflictError` and throws `new Error("conflict")` loses retryability and category information. Prefer wrapping with cause or mapping at the outermost boundary where you no longer need structured behavior. See [Result vs Throw](./result-vs-throw.md).

## Design and Testing Mistakes

These choices can still produce working code, but they usually test the wrong thing or blur a boundary the kit is trying to keep explicit.

### Mocking `CommandBus` or `QueryBus`

The buses are already in-process dispatchers. In most unit tests, register the real handler on a fresh bus instead of mocking the bus itself.

```ts
const bus = new CommandBus<MyCommandMap>();
bus.register("PlaceOrder", placeOrderHandler);

const result = await bus.execute({
  type: "PlaceOrder",
  payload: { customerId },
});
```

That test exercises your handler through the same dispatch path application code uses. A mocked bus mostly tests the mock.

The useful seam is usually one level lower. If the handler talks to a repository, fake the repository. If the handler publishes to an external broker, fake the broker adapter. But the in-process bus is not expensive, slow, or nondeterministic. Replacing it with a mock removes the dispatch behavior you actually rely on in production.

Senior review rule: mock across process or infrastructure boundaries, not across cheap in-process control flow. The bus is control flow. See [CQRS & Buses](./cqrs-and-buses.md).

### Testing a retry without an in-memory transaction

A `RetryingTransactionScope` around a scope without a rollback runs the work
again on stores that kept the writes of the failed attempt. The in-memory
outbox then holds events of an attempt that never committed, or rejects the
retry. The test fails for a reason that production does not have. Register the
in-memory stores with one `InMemoryTransactionScope`; see
[In-memory transactions](./unit-of-work.md#in-memory-transactions).

## Review Checklist

When you review code that uses the kit, make sure that these rules apply:

- Create aggregate decisions with `this.createEvent(...)` inside aggregates.
- Stamp pending events in the application shell before persistence.
- Create repositories inside the transaction or Unit-of-Work scope.
- Keep aggregate lifecycle methods out of repository adapters.
- Use explicit `add` or `update` calls. Do not infer lifecycle from `version`.
- Use one aggregate instance for each identifier in one unit of work.
- Load event-sourced aggregates through `readStreamPages` and
  `reconstituteAggregateFromStreamPages`.
- Use a separate test factory for each test scope.
- Load aggregates separately for each edge-runtime request.
- Preserve structured errors until the mapping boundary.
- Put work that the business cannot lose behind the outbox, not on the
  event bus.
- Pass `context.signal` and `context.publishChain` into every publication a
  handler makes.
- Call the unsubscribe function that `subscribe` returns.

Most production bugs in this area come from moving responsibility one layer too early: repositories clearing events, callers collecting events, tests owning globals, or application code bypassing aggregate metadata. Keep each responsibility at its boundary and the kit stays predictable.
