# Event Upcasting

`DomainEvent.schemaVersion` is the schema version of the event payload.

It is not the aggregate version. It does not say where the event sits in the
stream. It answers one narrow question: "Which shape does this event payload
have?"

The kit does not ship a built-in upcaster pipeline. That is intentional.
Different stores and teams choose different migration points: upcast on read,
rewrite stored events, rebuild projections, or use a schema registry. The stable
contract is simpler: the aggregate's folds should receive the current event shape.
Adapters decide how old events become that shape.

## When to bump `event.schemaVersion`

Bump `event.schemaVersion` when you keep the same event type but change the payload
shape.

Example: `OrderCreated` originally had only `customerId`. Version 2 adds
`currency`.

```ts
type OrderCreatedV1 = DomainEvent<
  "OrderCreated",
  { customerId: string }
>;

type OrderCreated = DomainEvent<
  "OrderCreated",
  { customerId: string; currency: string }
>;
```

New writes must stamp the new version:

```ts
this.apply(
  this.createEvent(
    "OrderCreated",
    {
      customerId,
      currency,
    },
    { schemaVersion: 2 },
  ),
);
```

If you omit the producer-owned `schemaVersion`, the event is written with the default version
`1`, even though the payload has the new shape. That makes old and new events
ambiguous and forces consumers to infer schema from fields. Do not do that.

With an [event definition](./domain-events.md#event-definitions-with-a-schema),
the definition holds the version next to its schema. Raise both together:

```ts
const OrderCreated = defineDomainEvent("OrderCreated", {
  payload: z.strictObject({ customerId: z.string(), currency: z.string() }),
  schemaVersion: 2,
});

this.apply(this.createEvent(OrderCreated, { customerId, currency }));
```

## Upcast at the boundary

Upcast after reading from storage and before events reach the aggregate:

```ts
function upcastPages(
  pages: AsyncIterable<ReadonlyArray<AnyDomainEvent>>,
): AsyncIterable<ReadonlyArray<OrderEvent>> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const page of pages) {
        yield page.map(upcastOrderEvent) as OrderEvent[];
      }
    },
  };
}

const identity = { aggregateType: "Order", aggregateId: orderId };
const stored = await readStreamPages(eventStore, identity, { limit: 256 });
if (!stored.reachable) return null;

const loaded = await reconstituteAggregateFromStreamPages(
  () => Order.reconstitute(orderId),
  { ...stored, pages: upcastPages(stored.pages) },
);
if (loaded.isErr()) throw loaded.error;
```

Upcast one bounded page at a time and preserve each stored envelope's
identity. The cast in `upcastPages` is the boundary: after the upcaster, the
page holds the current union. `upcastPages` returns an object whose
iterator method starts a new pass over `pages`. So every iteration starts
again from the first page, as `ReplayableStreamPages` requires. An async
generator function alone returns a generator object, which iterates once.

Keep the upcaster one-to-one. `readStreamPages` counts one version per
stored event, and the replay counts one version per event it receives. An
upcaster that splits a stored event into several makes a page run past its
window: `InvalidEventStreamPageError` with the reason `page_past_target`.
An upcaster that merges stored events ends the replay short of the target
version: `ReplayTargetMismatchError` with the reason `pages_short_of_target`.
Split and merge migrations need an explicit storage position cursor
outside the event array.

The aggregate only handles the current union:

```ts
type OrderEvent = OrderCreated | OrderConfirmed | OrderShipped;
```

It should not contain `OrderCreatedV1` folds, migration branches, or checks
like `if (event.schemaVersion === 1)`. That logic belongs at the infrastructure
boundary. Otherwise every aggregate method slowly turns into an archive of old
storage formats.

## A minimal upcaster

An upcaster preserves the event envelope and changes only the schema fields it
owns: usually `schemaVersion` and `payload`. It returns a new event and never
changes the stored one in place: a stored event is a fact, and a later replay
of the same read must see it unchanged.

Do not call `createDomainEvent(...)` to upcast a stored event. That would create
a new `eventId`, `occurredAt`, and metadata unless you copied every option
perfectly. The event already happened. Preserve its identity.

```ts
import type {
  AnyDomainEvent,
  DomainEvent,
} from "@shirudo/ddd-kit";

type OrderCreatedV1 = DomainEvent<
  "OrderCreated",
  { customerId: string }
>;

type OrderCreatedV2 = DomainEvent<
  "OrderCreated",
  { customerId: string; currency: string }
>;

type UpcastFn = (event: AnyDomainEvent) => AnyDomainEvent;

function convertOrderCreatedV1ToV2(
  event: OrderCreatedV1,
): OrderCreatedV2 {
  return {
    ...event,
    schemaVersion: 2,
    payload: {
      ...event.payload,
      currency: "EUR",
    },
  };
}

function upcastOrderCreatedV1ToV2(
  event: AnyDomainEvent,
): AnyDomainEvent {
  if (event.type !== "OrderCreated" || event.schemaVersion !== 1) {
    return event;
  }

  return convertOrderCreatedV1ToV2(event as OrderCreatedV1);
}

function rejectUnknownOrderCreatedVersion(
  event: AnyDomainEvent,
): AnyDomainEvent {
  if (event.type === "OrderCreated" && event.schemaVersion !== 2) {
    throw new Error(
      `Unsupported OrderCreated version ${event.schemaVersion}`,
    );
  }

  return event;
}

const upcastOrderEvent: UpcastFn = (event) =>
  rejectUnknownOrderCreatedVersion(
    upcastOrderCreatedV1ToV2(event),
  );
```

Reject unknown future versions. Silently replaying an event with a newer shape
is worse than failing the load, because the aggregate may interpret missing or
renamed fields as valid domain data.

## Chain small steps

For long-lived streams, keep each migration small and explicit.

```ts
type UpcastFn = (event: AnyDomainEvent) => AnyDomainEvent;

function chain(...steps: UpcastFn[]): UpcastFn {
  return (event) =>
    steps.reduce((current, step) => step(current), event);
}

const latestVersions = new Map<string, number>([
  ["OrderCreated", 3],
  ["OrderShipped", 2],
]);

const rejectUnknownOrderEventVersions: UpcastFn = (event) => {
  const latest = latestVersions.get(event.type);
  if (latest !== undefined && event.schemaVersion !== latest) {
    throw new Error(
      `Unsupported ${event.type} version ${event.schemaVersion}`,
    );
  }

  return event;
};

const upcastOrderEvent = chain(
  upcastOrderCreatedV1ToV2,
  upcastOrderCreatedV2ToV3,
  upcastOrderShippedV1ToV2,
  rejectUnknownOrderEventVersions,
);
```

Each step should match exactly one `(type, schemaVersion)` pair and return the event
unchanged when it does not apply. That keeps ordering boring and makes test
fixtures easy to read.

Keep load-path upcasters synchronous and deterministic. They should not call a
database, service, cache, or feature flag provider. Aggregate hydration should
not become a network cascade.

## If migration needs I/O

Some changes cannot be derived from the old event alone. For example, an old
event may need a customer country from another table to choose the right
currency.

Do not do that lookup inside `replayHistory(...)`.

Use one of these instead:

| Situation | Better path |
| --- | --- |
| projections need the new shape | rebuild the projection with an async migration job |
| all consumers need the new shape and the data is known | rewrite or backfill events in storage with operational controls |
| only new behavior needs the data | emit a new event type when the new fact becomes known |

The load path should stay fast, local, and predictable.

## When not to upcast

Upcasting is for structural changes:

- added field with a safe default
- renamed field
- split one field into several fields
- normalized a payload representation

Do not upcast when the meaning changed.

If `OrderCreated` used to mean "cart opened" and the business now needs
"order accepted by sales", that is not version 2 of the same fact. Emit a new
event type such as `OrderAccepted`.

Old facts should remain true. Upcasting should make old facts readable by new
code, not rewrite history into a different business event.

## Read-time vs storage-time migration

Read-time upcasting is the usual first choice:

- old events remain unchanged
- the migration is easy to deploy with application code
- rollback is simple
- every read pays the migration cost

Storage-time migration rewrites or backfills events:

- reads become simpler and faster
- the migration needs operational safety, backups, and idempotency
- rollback is harder
- audit rules may forbid rewriting historical records

Both are valid. For most teams, read-time upcasting is the safer default until
the migration cost is measurable.

## Snapshots need a plan too

Snapshots are state derived from events. If a fold change or event migration
would produce different state from a full replay, an old snapshot may no longer
match current code.

Use one of these strategies:

- raise the `schemaVersion` of the `SnapshotModel` and discard mismatched
  snapshots
- add a `migrate` function to the `SnapshotModel` when the old snapshot shape
  can be upgraded safely
- rebuild affected snapshots as part of the migration

Do not update event upcasters and forget snapshots. That creates the classic
bug where fresh replay and snapshot restore produce different aggregates.

## Test with old fixtures

For every historical event version you support, keep at least one fixture:

```ts
const orderCreatedV1: OrderCreatedV1 = {
  eventId: "evt-1",
  type: "OrderCreated",
  aggregateId: "order-1",
  aggregateType: "Order",
  payload: { customerId: "customer-1" },
  occurredAt: new Date("2026-01-01T00:00:00Z"),
  schemaVersion: 1,
};

expect(upcastOrderEvent(orderCreatedV1)).toMatchObject({
  eventId: "evt-1",
  occurredAt: new Date("2026-01-01T00:00:00Z"),
  schemaVersion: 2,
  payload: {
    customerId: "customer-1",
    currency: "EUR",
  },
});
```

The test should prove three things:

- old payloads become the current payload shape
- envelope fields such as `eventId`, `occurredAt`, `metadata`,
  `aggregateId`, and `aggregateType` survive
- unknown versions fail loudly

Also run an aggregate replay test with mixed-version history. A unit test for
the upcaster alone is not enough; the real contract is "old streams still load
into a valid current aggregate."

## Why there is no `EventUpcaster` port

An `EventUpcaster` interface would be easy to add and hard to make correct for
everyone.

Some teams upcast on read. Some migrate storage. Some use schema registries.
Some need async rebuild jobs. Some stores expose revision metadata that should
drive the migration. A library-level port would either be too weak to help or
too opinionated for real event stores.

Keep the seam at the adapter boundary. Read old events, turn them into the
current event union, then hand them to the aggregate.

## Deploy a new schema version

During a deployment, an older and a newer application run at the same time. The
older one cannot read a payload that only the newer one knows. So deploy the
change in two steps:

1. Deploy an application that reads both versions and still writes the old one.
   Deploy it to each process that reads: the dispatchers, the consumers, the
   deadline pollers, and each process that loads an aggregate from its events.
2. When no older process runs, deploy the application that writes the new
   version.

If you skip step 1, this happens to a record that the older application cannot
read:

| Path | What you see | Other sources | Later records of the source |
| --- | --- | --- | --- |
| `PgOutbox` | Each poll of the older dispatcher reports `PG_EVENT_DECODE_FAILED` to `onUndecodableEvent`, and it counts no attempt | Continue | Wait, and keep their order |
| pg-boss, policy `key_strict_fifo` | A dead letter, if the classifier calls the version permanent, and a blocked key | Continue | Wait, and keep their order |
| pg-boss, unordered queue | A dead letter, if the classifier calls the version permanent | Continue | Pass the unreadable message |
| `PgDeadlineStore` | A counted failure for each delivery, then a dead letter | Continue | Not applicable |

Reject an unknown version in each reader. A reader that ignores the version
turns this visible failure into a wrong effect. An event and an integration
message carry their version. A deadline payload does not, so put a version
field in it.

### Recover after the upgrade

First deploy the application that reads the new version. Then:

- **`PgOutbox`:** the next poll delivers the records in their order. If only drain
  jobs start your polls, send one drain job after the deployment. The job of the
  older worker completed, because a pass that finds only held records has no
  work.
- **An ordered pg-boss queue:** call `retry` with the id of the failed job. The
  later messages of the source follow. The dead letter queue keeps a copy of the
  job. Delete it, or send it back with `redrive`.
- **An unordered pg-boss queue:** call `redrive` for the dead letter queue. The
  message arrives after later messages of its source, so the consumer must accept
  that order.
- **`PgDeadlineStore`:** in one transaction, call `schedule` with the dead letter
  and `markDelivered` with its `deliveryId`. If the address got a new pending
  deadline in the meantime, `schedule` replaces it. Then only delete the dead
  letter.

A `redrive` gives the job a new id. So take the idempotency key from the message
or from the business data, and not from the job. Each record then has one
effect, also when you use `retry` and `redrive` for the same message.

### Roll back

You can roll back step 2 at any time, because the application of step 1 reads
both versions.

Do not roll back to an application that reads only the old version while a
record of the new version exists. No newer process then runs that could deliver
it. A `PgOutbox` holds back its source until you deploy the newer application
again. Go back in this order:

1. Deploy the application of step 1 to each process. It reads both versions and
   writes only the old one. Do not drain with the application of step 2: its
   consumers and deadline handlers can write new records while they drain.
2. When no process of step 2 runs, let the application of step 1 drain each
   record of the new version from the outbox, the queues, and the due deadlines.
   Look at the dead letters too, because a later requeue brings them back.
3. For a deadline that is due later, schedule it again with the old payload.
4. When no record of the new version is left, deploy the application that reads
   only the old version.

An event stream has no drain. When one event of the new version is in a stream,
an older application cannot load that aggregate again. Then keep a version
that reads both, and do not roll back past it.

Test file: `packages/ddd-kit-pg/test/mixed-application-versions.test.ts`.
