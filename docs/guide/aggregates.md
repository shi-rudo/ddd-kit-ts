# Aggregates

An aggregate root is the object your application loads, changes, and saves as one consistency boundary.

Application code should talk to the root. It should not hold references to child entities or mutate value objects behind the root's back. That keeps the aggregate's business rules in one place: the methods on the root.

In DDD terms, the aggregate boundary is also a consistency boundary. Everything inside the boundary must be valid together at the end of a transaction. Rules that need several objects checked atomically belong inside the same aggregate. Rules that can settle later usually belong in a process manager or saga.

The kit gives you two base classes:

- **`StateStoredAggregate<TState, TId, TEvent>`** for aggregates whose current state is stored directly.
- **`EventSourcedAggregate<TState, TId, TEvent>`** for aggregates whose state is rebuilt from events. See [Event Sourcing](./event-sourcing.md).

<a id="state-version-domain-events"></a>

## A Small Aggregate

```ts
import {
  StateStoredAggregate,
  DomainError,
  type DomainEvent,
  type Id,
} from "@shirudo/ddd-kit";
import type { Money } from "@shirudo/ddd-kit/money";

type OrderId = Id<"OrderId">;

type OrderState = {
  customerId: string;
  items: { id: string; qty: number; price: Money }[];
  status: "draft" | "confirmed" | "shipped";
};

type OrderConfirmed = DomainEvent<"OrderConfirmed", { orderId: OrderId }>;
type OrderShipped = DomainEvent<
  "OrderShipped",
  { orderId: OrderId; tracking: string }
>;
type OrderEvent = OrderConfirmed | OrderShipped;

class OrderAlreadyConfirmedError extends DomainError<"ORDER_ALREADY_CONFIRMED"> {
  constructor(public readonly id: OrderId) {
    super({
      code: "ORDER_ALREADY_CONFIRMED",
      message: `Order ${id} is already confirmed`,
    });
  }
}

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  static draft(id: OrderId, customerId: string): Order {
    return new Order(id, { customerId, items: [], status: "draft" });
  }

  confirm(): void {
    if (this.state.status === "confirmed") {
      throw new OrderAlreadyConfirmedError(this.id);
    }

    this.setState(
      { ...this.state, status: "confirmed" },
      this.createEvent("OrderConfirmed", { orderId: this.id }),
    );
  }
}
```

`aggregateType` and `createEvent` are intentionally visible in every aggregate:

- `aggregateType` tells event dispatchers, outbox processors, and projections what kind of aggregate produced an event.
- `createEvent(type, payload)` adds the aggregate id and aggregate type while
  reading neither a clock nor an id generator.

An aggregate id is unique only within its type: `SalesOrder 1` and
`FulfillmentOrder 1` are different aggregates. So the full identity of an
aggregate is the pair, and every aggregate exposes it as one read-only
value:

```ts
order.aggregateIdentity; // { aggregateType: "Order", aggregateId: "o-1" }
```

The value is frozen and stays the same on every read. Stores, commit
envelopes, and kit errors name an aggregate by this value, so a repository
can pass it on as it is, for example `snapshots.delete(order.aggregateIdentity)`.

Calling `createDomainEvent(...)` directly still works, but inside an aggregate
`createEvent(...)` is the safer default. The commit stamps the pending
decision when it registers the aggregate for persistence.

Two wiring guards sit on the recording paths. An event that no kit
constructor built throws `HAND_BUILT_EVENT`. A
state or payload root that carries an own `__proto__` key throws
`PROTOTYPE_POLLUTION`. Both guard against
accidents, not against code in the same process. Validate and strip
untrusted input at the application edge. An event that another loaded copy of
the kit built throws `DUPLICATE_KIT_COPY`; see
[Domain Events -> Shape](./domain-events.md#shape).

`AggregateConfig.maxPendingEvents` limits the pending list. A recording that
would grow the list past the limit throws `PENDING_EVENT_LIMIT_EXCEEDED` before the state moves, on `setState`,
`apply`, and `addDomainEvent`. Replayed history does not count. The default
is unlimited. Treat the limit as a modelling signal, not as a budget to
raise: a decision that emits hundreds of facts in one command points at a
missing aggregate boundary. Split the aggregate, or emit one fact per
decision.

## Creating New Aggregates

Prefer static factory methods over public constructors.

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  static place(
    id: OrderId,
    customerId: string,
  ): Order {
    const order = new Order(id, { customerId, items: [], status: "draft" });

    order.addDomainEvent(
      order.createEvent("OrderPlaced", { customerId }),
    );

    return order;
  }
}
```

The method name should use your domain language. `Order.place(...)`, `User.register(...)`, and `Account.open(...)` tell the reader what happened. `Order.create(...)` is valid, but it usually says less.

A factory gives you one public path for creating a valid aggregate. It can reject bad input before the object exists, set the first valid state, and optionally record the aggregate's birth event.

The library does not emit creation events automatically. Some bounded contexts care about `OrderPlaced` or `UserRegistered`; others do not. That choice belongs to your domain.

`StateStoredAggregate` and `EventSourcedAggregate` use protected constructors, so application code cannot call `new Order(...)` directly. The factory is the public construction API.

The factory above belongs to a `StateStoredAggregate`: the constructor receives the first state, and `addDomainEvent` records the birth event. The factory of an `EventSourcedAggregate` records the birth event through `apply(...)`, and the fold builds the first state from it:

```ts
static place(id: OrderId, customerId: string): Order {
  const order = new Order(id, blankInitialState);

  order.apply(order.createEvent("OrderPlaced", { customerId }));

  return order;
}
```

On an `EventSourcedAggregate`, `addDomainEvent` throws `DIRECT_EVENT_RECORDING`. It would record an event that the state and the version do not show, and the next load from the stream would give a different aggregate.

This is the aggregate-root version of the Factory Method pattern. Vernon describes factories as the place to create whole, valid aggregates. A standalone factory class can still make sense when construction needs dependencies the aggregate should not know about, but most aggregates only need a named static method on the root.

<a id="reconstitution-loading-existing-aggregates-from-persistence"></a>

## Loading Existing Aggregates

Creating an aggregate and loading an aggregate are different operations.

`Order.place(...)` means a new order is entering the system. A repository load means the order already exists and is only being rebuilt in memory. Loading must not record a new domain event.

DDD literature usually calls that second path reconstitution, rehydration, or materialization. The names vary, but the idea is the same: turn persisted facts back into an in-memory aggregate without making new domain facts.

### State-Stored Aggregates

For state-stored aggregates, add a static reconstitution method next to the factory:

```ts
import type { Version } from "@shirudo/ddd-kit";

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  static place(
    id: OrderId,
    customerId: string,
  ): Order {
    const order = new Order(id, { customerId, items: [], status: "draft" });
    order.addDomainEvent(
      order.createEvent("OrderPlaced", { customerId }),
    );
    return order;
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

`markReconstituted(version)` tells the aggregate, "these are the domain facts at
this version." It sets the aggregate's current version without recording an
event. It does not remember a database baseline. The operation-scoped
`UnitOfWork` owns that baseline.

`markReconstituted` has two preconditions. The instance must carry no pending
events, or it throws `UNREPLAYABLE_AGGREGATE`. The current version must not be above the
restored version, or it throws `INVALID_VERSION`. Two factory shapes break these rules:

- A factory that calls `setState(rowState)` before `markReconstituted`. Every
  `setState` advances the version, so the instance is at version 1 before
  the restore, and a row stored at version 0 fails. Pass the stored state
  through the constructor, as the example above does, or use
  `setStateWithoutVersionBump` for a state change that is not a domain
  decision.
- A constructor that records a creation event. Every load then starts with a
  pending event. Record creation events in the business factory
  (`Order.place`) only; the constructor builds the instance and nothing else.

A repository can then be straightforward:

```ts
async findById(id: OrderId): Promise<Order | undefined> {
  const row = await this.db
    .select()
    .from(orders)
    .where(eq(orders.id, id))
    .get();

  if (!row) return undefined;

  const order = Order.reconstitute(
    row.id as OrderId,
    row.state as OrderState,
    toVersion(row.version),
  );

  return this.tracking.trackLoaded(order);
}
```

::: warning Creation and update are explicit
Call `repositories.orders.add(order)` for a new aggregate. For a loaded
aggregate, call `repositories.orders.update(order, { expectedVersion })` with
the exact instance that this unit of work loaded. Do not infer this lifecycle
from `version`. A new aggregate can increase its version before persistence.

See [Repository -> Explicit lifecycle intent](./repository.md#explicit-lifecycle-intent).
:::

### Event-Sourced Aggregates

For event-sourced aggregates, reconstitution means replaying history. Expose a factory for the empty replay target, then let the repository build the aggregate from history through `reconstituteAggregateFromHistory`:

```ts
class Order extends EventSourcedAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  static reconstitute(id: OrderId): Order {
    return new Order(id, blankInitialState);
  }
}

async findById(id: OrderId): Promise<Order | null> {
  const events = await this.eventStore.read(id);
  if (events.length === 0) return null;

  const result = reconstituteAggregateFromHistory(() => Order.reconstitute(id), events);
  if (result.isErr()) throw result.error;

  return result.value;
}
```

`reconstituteAggregateFromHistory(createReplayTarget, events)` builds the replay target through your factory and replays the events into it. It yields the aggregate only in the `Ok`, so a rejected replay leaves you with nothing to return by mistake. The replay advances the version and leaves `pendingEvents` empty. Replayed events are historical facts, not new facts. Every load from an `EventStore` goes through `readStreamPages` and `reconstituteAggregateFromStreamPages`, whatever the stream length. `reconstituteAggregateFromHistory` serves a history that is already in memory. See [Event Sourcing -> Loading from history](./event-sourcing.md#loading-from-history).

The initial state should be inert: enough structure for your folds to build on, but not a new domain event. If you use it often, expose it as something like `Order.empty(id)`.

For longer streams, see [Snapshots](./event-sourcing.md#snapshots).

### Why Loading Must Stay Quiet

A reconstituted aggregate is the same domain object it was before the process restarted. Recording an `OrderRehydrated` event would tell subscribers that something happened, even though nothing did.

That kind of spurious event can double-count projections, re-trigger process managers, or publish outbox messages for work that has already happened. The rule is simple: factories may record new facts; reconstitution must not.

## Changing State with `setState`

Use `setState(newState, events)` for normal aggregate changes.

It does three things in order:

1. Validates and assigns the new state.
2. Bumps the aggregate version.
3. Records the event or events.

If state validation fails, no event is recorded and the version does not change. That makes `setState(newState, events)` safer than a state write followed by `addDomainEvent` by hand. Without events, `setState(newState)` is a plain versioned state change.

```ts
this.setState(
  { ...this.state, status: "confirmed" },
  this.createEvent("OrderConfirmed", { orderId: this.id }),
);

this.setState(newState, [eventA, eventB]);
this.setState({ ...this.state, lastViewedAt: new Date() });
```

The last example changes state without recording an event, but still bumps the version.

::: info `setState()` always bumps the version
Changing aggregate state should normally move the version. If you deliberately need a mutation that does not participate in optimistic concurrency, use `setStateWithoutVersionBump(newState)` directly and do not call `setState`.
:::

## Reading State from Outside

`state` is `protected`. Code outside the aggregate reads it through the
surfaces that the aggregate declares:

- Domain queries such as `order.status`. Application code reads these.
- A plain state: an immutable copy of the state that shares nothing
  with the live graph. A persistence adapter captures the aggregate through
  it.

```ts
import { deepFreeze, copyPlainData } from "@shirudo/ddd-kit";

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  get status(): OrderState["status"] {
    return this.state.status;
  }

  get plainState(): Readonly<OrderState> {
    return deepFreeze(copyPlainData(this.state, { subject: "Order state" }));
  }
}
```

The getter copies the whole state on every read. That cost belongs to the
adapter. The unit of work reads the DTO several times per aggregate: at load,
when it registers the write, and at commit. The snapshot model copies the
captured DTO once more, so a snapshot capture copies twice. Application code
reads domain queries and never the DTO in a loop.

An aggregate with `deepFreezeState: true` can leave out the copy. Its whole
state graph is frozen, and each state change replaces the state object. The
state is then an immutable value already, and the getter returns it as it is:

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  constructor(id: OrderId, state: OrderState) {
    super(id, state, { deepFreezeState: true });
  }

  get plainState(): Readonly<OrderState> {
    return this.state;
  }
}
```

Keep the copy under the default shallow freeze. A nested object of the state
stays open there, so a value that the getter returned can change later. A
persistence baseline that changes with the aggregate hides the write from the
change set.

A state that holds only primitives has no nested object. The shallow freeze
does not guard that property: a later nested field opens the state again. Set
`deepFreezeState` before the getter returns such a state. `deepFreezeState`
is for a plain-data state only; see
[Entities -> State encapsulation, freezing, and ownership](./entities.md#state-encapsulation-freezing-and-ownership).

`copyPlainData` copies under the plain-data rule of the kit (see "One rule
for plain data" in the design decisions). A plain copy of a class instance
would keep its data properties and lose the methods on its prototype, so the
copy throws a `TypeError` that names the field path and the class instead:

```
TypeError: Order state.items[0] is a class instance (OrderItem); map it to plain data
```

The tell is a state field whose type carries behaviour. A type alias hides
it: `type OrderItem = OrderItemImpl` names a class, and a search of the state
type for `class` does not find it. Such a state needs an explicit mapper to
plain data in place of the clone:

```ts
// items hold OrderItem entities: map them, do not clone them
get plainState(): PlainOrderState {
  return deepFreeze({
    customerId: this.state.customerId,
    status: this.state.status,
    items: this.state.items.map((item) => ({
      id: item.id,
      qty: item.qty,
      price: item.price,
    })),
  });
}
```

A subclass of a built-in (`class Tags extends Set`) is a class instance too.
The copy also rejects a function, a symbol, an enumerable symbol-keyed
property, a non-enumerable property on a record or an array, an accessor
property, a `RegExp`, binary data, an `Error`, a `Promise`, a `WeakMap`, and a
`WeakSet`. Plain objects, arrays, `Date`, `Map`, `Set`, and primitives pass.

A `Money` value is a frozen plain object and passes. Its `amountMinor` is a
`bigint`, and JSON cannot carry a `bigint`. A JSON-backed row or snapshot
store needs a mapper from the DTO to JSON-safe data, with `moneyToDto` or
`moneyToSnapshot` for each `Money` field; see
[Money -> Wire And Persistence](./money.md#wire-and-persistence).

The persistence examples in this guide, in
[Repository](./repository.md#adapter-owned-persistence-models), and in
[Unit of Work](./unit-of-work.md) read `order.plainState`.

## Where Invariants Live

An aggregate should reject impossible business states and impossible business operations. The right place for the check depends on what the rule is about.

This is where the theory matters most. Aggregate invariants are not just validation sprinkled around the codebase; they are the rules that protect the aggregate's consistency boundary. Put each rule where the aggregate can enforce it reliably.

| Location | Use it for | Kit seam |
| --- | --- | --- |
| `EntityConfig.validateState(newState)` | Rules that must be true for the state itself, such as non-empty ids or valid quantities | Runs during construction (unless `trustInitialState`), `setState`, and `apply()`; replay skips it |
| `validateEvent(event)` | Event-sourced rules that must hold before an event is applied | Runs during `apply()` |
| Domain method guard | Rules about whether this method can run now | Inline check before mutation |
| Process manager / saga | Rules that span multiple aggregates | Event subscriber plus command dispatch |

### State Invariants

Pass a pure `validateState` function for rules that must always be true when
the aggregate holds a state.

```ts
function validateOrderState(state: OrderState): void {
  if (state.items.length > 100) {
    throw new TooManyItemsError();
  }

  if (state.items.some((item) => item.qty < 1)) {
    throw new InvalidQuantityError();
  }
}

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  constructor(id: OrderId, state: OrderState) {
    super(id, state, { validateState: validateOrderState });
  }
}
```

The validator runs on construction, on every `setState` call (including calls
made by `setState` and state-stored snapshot restoration), and on `apply()` of a
new event-sourced fact. On a state-stored aggregate it catches both bad domain
transitions and corrupt state loaded from persistence.

On an event-sourced aggregate the validator has one more consequence. Replay
does not run it; replay uses historical facts and pure folds rather
than today's decision rules. A snapshot restore runs it by default, because
the `reconstitute` factory passes the stored state to the constructor. If a
rule in `validateState` later tightens, old streams still load from zero, but
every snapshot restore throws. When the validator throws a `DomainError`, the
restore maps it to `SnapshotCorruptedError` and refolds the stream on each
load, with no signal except latency. Any other error propagates as is.

The reconstitution factory of an event-sourced aggregate therefore passes
`trustInitialState: true`. The stored state is then a fact like the history:
the validator does not run on it, and it runs on every new fact through
`apply()`. With that option `validateState` can hold real rules on an
event-sourced aggregate, and "replay from zero" and "snapshot plus tail" load
the same way. Never pass the option for a new aggregate; a factory yields
valid objects only. The `SnapshotModel` keeps the structural gate on the
stored blob.

A state-stored factory keeps the default. Its row is the source of truth,
so a row that fails today's rules is a finding, and the load fails loudly
until the data is migrated. There is no stream to refold, so the option
would only hide the finding.

```ts
class Order extends EventSourcedAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  private constructor(
    id: OrderId,
    state: OrderState,
    config?: AggregateConfig<OrderState>,
  ) {
    super(id, state, { ...config, validateState: validateOrderState });
  }

  static reconstitute(id: OrderId, state: OrderState, version: Version): Order {
    const order = new Order(id, state, { trustInitialState: true });
    order.markReconstituted(version);
    return order;
  }
}
```

This section is the one place that states this rule; the event-sourcing
guide and the `SnapshotModel` docs point here.

### Event-Sourced Invariants

Use `validateEvent` when an event must be valid against the aggregate's current state before it is applied.

```ts
class Order extends EventSourcedAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  protected validateEvent(event: OrderEvent): void {
    if (event.type === "OrderConfirmed" && this.state.status === "confirmed") {
      throw new OrderAlreadyConfirmedError(this.id);
    }

    if (event.type === "OrderShipped" && this.state.status !== "confirmed") {
      throw new OrderCannotShipUnconfirmedError(this.id);
    }
  }
}
```

`validateEvent` runs before the fold calculates the next state. If it throws, state is unchanged and the event is not added to `pendingEvents`.

State-stored aggregates do not have `validateEvent`, because they do not apply events as the source of truth. Put the same kind of guard in the domain method instead.

### Method Guards

Most business rules live at the top of domain methods. The method checks whether the operation is allowed, then changes state.

```ts
class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

  confirm(): void {
    if (this.state.status === "shipped") {
      throw new CannotConfirmShippedOrderError(this.id);
    }

    if (this.state.items.length === 0) {
      throw new CannotConfirmEmptyOrderError(this.id);
    }

    this.setState(
      { ...this.state, status: "confirmed" },
      this.createEvent("OrderConfirmed", { orderId: this.id }),
    );
  }
}
```

Put guards before any mutation. If the method throws, the aggregate should be exactly as it was before the call.

::: tip Method guard or `validateEvent`?
Use a method guard for a rule of one public operation. Use `validateEvent` for a rule that each new event must pass, whichever method records it.

Neither of them runs on replay, because history is an accepted fact. To reject a corrupt or old stored event, decode and upcast it at the read boundary. See [Event Upcasting](./event-upcasting.md).
:::

### Cross-Aggregate Rules

Some rules span more than one aggregate:

- a confirmed order must be paid within 30 minutes
- a failed shipment must trigger a refund
- a subscription cancellation must stop future billing

Those rules cannot be enforced inside one aggregate transaction unless the affected objects are actually one aggregate. If they are separate aggregates, model the rule with eventual consistency.

This is the practical version of the "modify one aggregate per transaction" rule. If two objects must change together immediately, they may be one aggregate. If they can coordinate through events, keep the boundary smaller and compensate when needed.

```ts
eventBus.subscribe("OrderConfirmed", async (event) => {
  // Schedule a timeout check or wait for PaymentReceived.
});

eventBus.subscribe("ShippingFailed", async (event) => {
  await commandBus.execute({ type: "RefundPayment", ... });
  await commandBus.execute({ type: "CancelOrder", ... });
});
```

If a cross-aggregate rule must be immediate and transactional, revisit the aggregate boundary. Otherwise, use a process manager or saga to react, wait, and compensate. See [CQRS & Buses -> Process Managers](./cqrs-and-buses.md#process-managers-sagas) and [examples/saga](https://github.com/shi-rudo/ddd-kit-ts/tree/main/examples/saga).

## Optimistic Concurrency

Aggregates carry a version. Repositories use that version to detect concurrent writes.

```ts
import { sameVersion } from "@shirudo/ddd-kit";

const before = await repo.findById(id);

// Time passes. Another writer may update the same aggregate.

const after = await repo.findById(id);

if (!sameVersion(before!, after!)) {
  // Another writer changed the aggregate.
}
```

Repository adapters must throw `ConcurrencyConflictError` when the row or
stream no longer matches the version captured during load. The
`UnitOfWork` owns that baseline and passes it to `flush` as
`write.expectedVersion`. The aggregate does not carry persistence metadata.

The use case registers `add`, `update`, or `remove` only after its domain
decisions are complete. The unit of work then persists the immutable change
set and exact event batch atomically.

See [Repository](./repository.md) and [Outbox & Transactions](./outbox.md) for the full lifecycle.

## Snapshots

Snapshots capture aggregate state and version so an aggregate can be restored
without replaying or rebuilding everything from scratch. Their stored shape is
an adapter concern, so the mapping lives outside the aggregate.

```ts
import {
  captureAggregateSnapshot,
  defineSnapshotModel,
  reconstituteAggregateFromSnapshot,
} from "@shirudo/ddd-kit";

const orderSnapshots = defineSnapshotModel({
  aggregateType: "Order",
  schemaVersion: 2,
  capture: (order: Order) => order.plainState,
  reconstitute: (id: OrderId, state: OrderState, version: Version) =>
    Order.reconstitute(id, state, version),
  migrate: (stored, storedSchemaVersion) =>
    migrateOrderSnapshot(stored, storedSchemaVersion),
});
```

This model stores the DTO as it is. `OrderState` carries `Money`, whose
`amountMinor` is a `bigint`. A JSON-backed snapshot store needs `capture` to
map each `Money` field to JSON-safe data and `reconstitute` to map it back;
`examples/order/order-snapshot-model.ts` shows that pair with
`moneyToSnapshot` and `moneyFromSnapshot`.

```ts

const snapshot = captureAggregateSnapshot(
  orderSnapshots,
  order,
  clock(),
);
const fresh = reconstituteAggregateFromSnapshot(
  orderSnapshots,
  order.id,
  snapshot,
);
```

`captureAggregateSnapshot` rejects an invalid application-supplied time. It also
copies the persistence DTO and deep-freezes the snapshot, its `state` and
`snapshotAt` included. A later change to the aggregate, or to the DTO that
`capture` returned, cannot alter the snapshot. A write into the snapshot
between capture and save throws a `TypeError`. The DTO follows the plain-data
rule of the kit (see "One rule for plain data" in the design decisions), so a
`RegExp` or binary data in it throws. A `Map` or `Set` blocks only the
mutators the kit knows. See `deepFreeze` for the list.
Reconstitution always creates a fresh aggregate through the model. It never
mutates a live instance or records a new domain fact. A factory that forgets
`markReconstituted(version)` returns an aggregate at the wrong version; the
restore then throws `SNAPSHOT_VERSION_NOT_RESTORED`.

Live aggregate state remains `protected`. The model captures the aggregate
through its plain state (`order.plainState`) or through domain queries,
never through a public state getter. See
[Reading State from Outside](#reading-state-from-outside). For
event-sourced aggregates, restore the
snapshot first, call `replayHistory` with only the stream tail, and check
that the final version equals the stream head (see
[Event Sourcing -> Snapshots](./event-sourcing.md#snapshots)).

## When to Skip the Version Bump

`setState()` is the default for aggregate changes. Reach for lower-level methods only when you need behavior `setState` deliberately does not provide:

- state changes that should not bump the version, such as cosmetic cache fields
- audit-only events that do not change state still use
  `setState({ ...this.state }, event)` so their persisted commit gets a unique
  version/cursor
- a multi-step operation where you want exactly one version bump at the end

When you do this, mutate state first and record events second. An
already-persisted aggregate may not collect events without advancing its
version: `withCommit` rejects that cursor collision.

::: warning Un-bumped mutations can lose concurrent writes
A mutation that does not bump the version is invisible to optimistic concurrency. Another writer can load the same version, update successfully, and overwrite your change without a `ConcurrencyConflictError`.

That is why the method is named `setStateWithoutVersionBump`. Use it only for data where a lost update is acceptable.
:::

## Glossary

One term per lifecycle step. Code, guides, and errors use these words and
no synonyms.

| Term | Meaning | Kit surface |
| --- | --- | --- |
| aggregate | The class you write is the root of its aggregate; the kit calls it the aggregate, and `Entity` names the children inside it. | `Aggregate` (the contract both flavours share), `ReplayableAggregate` (adds `replayHistory`), `StateStoredAggregate`, `EventSourcedAggregate` |
| create | A business factory makes a new aggregate and records its first facts. | `Order.place(...)`, `this.createEvent(...)` |
| setState | A state-stored aggregate replaces its state, advances its version, and records the events of the change. | `setState(newState, events)` |
| apply | An event-sourced aggregate folds a new fact into its state and records it. | `apply(event)` |
| stamp | The commit stamps the event id, the time, and the metadata on pending decisions when it registers the aggregate. | `eventStampFactory`, `stampOptions`, `stampPendingEvents(aggregate, factory)` |
| reconstitute | A factory builds an aggregate from persisted facts and yields it only on success. | `reconstituteAggregateFromHistory`, `reconstituteAggregateFromSnapshot`, `markReconstituted` |
| replay | A built aggregate folds a later page of history into itself. | `replayHistory(history)` |
| commit | The transaction that persists registered aggregates and publishes their events. | `withCommit`, `committedVersion`, `CommittedDomainEvent` |
| version | The optimistic-concurrency version of the aggregate. | `aggregate.version`, `expectedVersion` |
| schemaVersion | The payload schema version of one event or snapshot. | `event.schemaVersion`, `SnapshotModel.schemaVersion` |

