# Design Decisions

This page explains the choices in the kit that are not obvious from the API alone.

Most of these decisions are trade-offs, not universal rules. The point is to show where the kit draws its boundaries, why those boundaries exist, and when a consumer might reasonably choose a different shape on top.

## The kit catches accidents, not misuse

The kit trusts the code that calls it. It catches the mistakes that happen by
accident: a forgotten `update`, a value that a copy would lose, a commit that
fails with an unknown outcome, a sink that hangs on one record. It does not
defend against code that works against it on purpose: a `Proxy` that lies, a
getter with a side effect, a forged prototype, a subclass that turns off a
guard, or a test stub that calls back into the store.

A defense against hostile code in the same process has no end. JavaScript
gives that code every tool to win, so each review round finds a new special
case, and each fix makes the kit slower and harder to read. The defense also
protects nothing: code in the same process can do more harm than any check
can stop.

So the kit spends its effort on the failures of production: timeouts, unknown
commit outcomes, poison records, reads that lag, and a second copy of the kit
in one process. Untrusted input is a different matter. Parse it at the
boundary, for example with a schema, before it reaches the kit.

## One copy of the kit per process

The kit keeps the capabilities of its aggregates, events, and definitions in
module-private maps. A second loaded copy, for example from an adapter
package that bundles the kit, cannot see them. So an object that one copy
built does not work in the other. The kit marks the objects that it builds,
and when a lookup fails, it checks the mark. An object of another copy then
throws `DUPLICATE_KIT_COPY` and names the fix: load one copy, and declare
the kit as a peer dependency of an adapter package. A hand-built object keeps
its own error.

The kit does not let two copies cooperate. Cooperation needed shared
registries on `globalThis` and a version in each key, and two copies whose
versions did not match failed in ways that were hard to trace. A loud failure
at the first contact is easier to fix. The check runs only when a lookup
fails, so a test runner or a hot reload that loads a module twice triggers it
only when an object of the old load reaches the new one.

## Result lives at the App-Service boundary, not in the domain

The kit keeps one clear error axis:

- Domain code throws typed errors.
- Application boundaries decide whether to turn those errors into `Result`.
- Infrastructure replay paths return `Result` when corrupted input is an expected recoverable case.

Aggregates, entities, value-object constructors, instance-bound state validators, and `validateEvent` throw `DomainError` subclasses. That matches the DDD model: an invariant violation means the current operation tried to put the domain into a state the domain rejects. A stack trace and a concrete class such as `OrderAlreadyConfirmedError` are useful there.

The boundary is different. A command handler or HTTP adapter often wants to return `Result` because it is translating an application outcome into a transport response:

```ts
const result = await commandBus.execute({
  type: "ConfirmOrder",
  orderId,
});

if (result.isErr()) {
  return conflictOrBadRequest(result.error);
}
```

Be precise about the APIs:

- `CommandHandler<C, R, E>` returns `Promise<Result<R, E>>`.
- `CommandBus.execute(...)` returns `Promise<Result<R, E>>`.
- `QueryHandler<Q, R>` returns `Promise<R>` because read handlers usually return data directly.
- `QueryBus.execute(...)` wraps query output in `Result<R, E>` for callers that want a safe boundary.
- `QueryBus.executeUnsafe(...)` returns `R` and lets handler failures throw.
- `withCommit(...)` returns the committed result `R`. It is a transaction
  orchestrator, not a `Result` wrapper.

Event-sourced replay is a third case. `replayHistory` returns
`Result<void, DomainError>` because a persisted stream can contain invalid
historical facts. A repository can reject the load or refold from another
source. Snapshot DTO migration and reconstitution live
in an adapter-owned `SnapshotModel` and throw when stored data cannot be
interpreted. Not everything belongs on the recoverable channel:
`ForeignEventError`, for example, means a stream row was addressed to the wrong
aggregate and needs a human. The rule of thumb is that `Err` covers historical
domain input the load recipe can answer, while wiring and misrouted data throw.

The design goal is not "never throw" or "always throw". The design goal is that each layer uses one failure style for the job it owns. See [Result vs Throw](./result-vs-throw.md).

## In-process buses are first-class for edge runtimes

`CommandBus` and `QueryBus` are small in-memory dispatchers. They are not fake production buses. They are the right tool when the handler runs in the same process as the caller:

- Cloudflare Workers, Vercel Edge, Deno Deploy, and similar runtimes
- modular monoliths
- tests
- CLIs and local scripts

The important limitation is equally deliberate: they are not message brokers. They do not provide retries, dead-letter queues, backpressure, cross-process delivery, or transport-level observability.

That split keeps handlers portable. `CommandHandler<C, R>` and `QueryHandler<Q, R>` are the contract. The in-process bus is one dispatcher for that contract. RabbitMQ, Kafka, SQS, NATS, or a framework-specific bus can be another dispatcher.

The kit also avoids middleware pipeline machinery. Logging, authorization, metrics, tracing, and correlation can be added with handler decorators. A library-level pipeline would quickly become an application framework, and this kit intentionally stops before that point.

## Query ports belong to the consumer; Specification has no translator

The kit's repository contract stops at aggregate identity and lifecycle. It deliberately ships no generic filter repository. SQL fragments, Prisma `WhereInput`, Mongo filter documents, and similar adapter-native filters would make application code depend on an outbound adapter's language. A generic `find` would also leave the important use-case laws unstated: whether a single result is unique, how a result set is bounded and ordered, and what a continuation cursor means.

Consumer applications declare intent-revealing repository or query ports instead. A unique lookup can be `findByEmail(email)`. A multi-result aggregate selection can be `findDunningCandidates(criteria, { after, limit })`, with a validated maximum page size, stable ordering, and cursor semantics in that port's contract. UI lists, search, reporting, and other read-heavy access normally use projection ports rather than hydrating aggregates. The use case depends on the consumer-owned interface, never on the concrete database adapter.

For criteria that belong to the domain language rather than to a storage language, the kit still ships `Specification<T>`: a named, executable criterion with `isSatisfiedBy`, combinators for `and`/`or`/`not`, and an introspectable composite structure. A consumer-owned port may accept such a specification alongside its explicit bounds and ordering contract.

What the kit still does not ship is translation machinery. A `Specification<T>` powerful enough to translate itself across Drizzle, Prisma, Mongo, and SQL builders would have to become an expression-tree system, and an expression-tree system is a query framework. So predicates stay opaque, evaluation stays in memory, and a storage adapter translates the named leaves explicitly, recursing through the composite structure. The repository guide's Specifications section walks through this, including the drift risk when one rule lives as both a predicate and a query, and the shared-fixture test that contains it.

The same reasoning explains why there is no visitor interface in the kit: a visitor's methods enumerate the specifications of one particular domain, and only that domain's owner can write them. What the kit guarantees instead is that such a layer stays buildable. Subclasses can override the combinators and set the composite structure. The repository guide shows the full double-dispatch construction for teams that want the compiler to enforce translation completeness across several targets.

## Event sourcing structurally enforces "record-after-mutation"

In an event-sourced aggregate, `apply(event)` is the only mutation path for new facts.

The order is:

1. Validate the event against current state.
2. Find the handler.
3. Compute the next state.
4. Assign state, record the event, and bump the version.

If validation, handler lookup, or state computation fails, the aggregate is unchanged and no event is queued.

That is the important event-sourcing rule in code form: an event is a fact that happened. The aggregate must not record an event for a transition that did not successfully change state.

State-stored aggregates get the same safety through `setState(newState, events)`. Lower-level `addDomainEvent` stays available for unusual cases, but the normal path is `setState` with the events of the change, because it preserves the order: state first, version bump, events last.

## One write helper per flavour: `setState(newState, events)` and `apply(event)`

The public aggregate API should be domain language: `confirm()`, `cancel()`, `ship()`, `register()`. Inside those methods, one protected helper says "this state change, this version bump, and these events land together": `setState(newState, events)` on a state-stored aggregate, `apply(event)` on an event-sourced one.

The state-stored helper is the same `setState` that every entity has; the events are an optional second argument, not a second name. A second name would carry no difference the parameter does not already state.

`commit` stays the transaction term: `withCommit`, `committedVersion`, `CommittedDomainEvent`. One word, one meaning.

## Events are deeply frozen at construction

`createDomainEvent` returns a deeply frozen event.

That is not just defensive programming. Domain events are facts. A subscriber should not be able to mutate a fact before the next subscriber sees it. In an in-process `EventBus`, all handlers receive the same event object. Without freezing, one handler could rewrite metadata, payload, or correlation fields and poison its peers.

Freezing makes that failure loud. If a handler needs a derived shape, it should create one.

## One rule for plain data

Event payloads and metadata, value object props, snapshot states, idempotency
outcomes, deadline payloads, and the data of the state machine follow one rule. The kit copies such a value with one
walk. The walk builds the copy and checks each value as it copies it. If a
value is not plain data, the walk throws a `TypeError` that names the path.

| Value | The copy |
| --- | --- |
| `string`, `number`, `boolean`, `bigint`, `undefined`, `null` | keeps it |
| A record whose prototype is `null` or an `Object.prototype` of any realm | copies its own enumerable string keys |
| An array | copies its indexes and its other own enumerable string keys; a hole stays a hole |
| A `Date` of any realm, also a subclass such as the `Date` of fake timers | copies its time into a plain `Date` |
| A `Map` or a `Set` | copies its entries; a key or a member must be a primitive |
| A function, a symbol, a class instance, or another built-in, for example a `RegExp`, an `Error`, a `Promise`, binary data, or a boxed primitive | throws |
| An accessor, an enumerable symbol-keyed property, a non-enumerable string-keyed property, or an own `__proto__` key | throws |
| A non-enumerable symbol-keyed property | leaves it out; it is metadata by convention |
| A record, an array, a `Map`, or a `Set` nested deeper than 100 levels | throws |

A `Map` and a `Set` compare their keys by identity, and a copy cannot keep the
identity of an object. A copied `Map` with object keys would therefore stop
finding its own entries, and equality would fail without an error. So a key or
a member must be a primitive. A cycle and a shared reference survive the copy.
A value object can hold another value object; the copy keeps it by reference.

The copy is the data that the kit keeps, so the walk checks the copy only,
once. Messages that leave the process, the command messages and the
integration messages, follow the stricter JSON rule instead.

A durable adapter follows one more rule: it keeps a value exactly or rejects
it, and it never changes a value without an error. JSON does not keep a `Date`,
a `Map`, a `Set`, a `bigint`, or `undefined`. An adapter that stores JSON
therefore calls `assertJsonSafe` before it writes. An application that uses
such a value maps it at the adapter boundary, per event type: to JSON on the
write, and back on the read. Upcasting runs at the same place. The contract
suites check this rule.

"Exactly" means equal by the structural equality of the kit, which ignores the
order of the keys of a record. A store can return the keys in another order:
`jsonb` of PostgreSQL sorts them. The in-memory adapters keep the order, so a
test against them does not show the difference. If the order has a meaning,
store an array. If you hash or sign a payload, use a canonical form with sorted
keys, not the plain `JSON.stringify(payload)`.

The kit does not put type tags into the stored JSON. A stored event is a
long-lived contract. A reader in SQL or in another language would have to know
the tag format, and that format could never change. The in-memory adapters keep
every plain value, so a test against them does not show a missing mapping. Run
the contract suites against the real store.

Every walk of the kit stops at 100 levels of nesting: the plain-data copy, the
JSON rule, `deepFreeze`, and `deepEqual`. A recursive walk overflows the stack
of Node.js and workerd after about 1,100 levels, and the stack that the caller
already uses lowers that number. A fixed limit therefore fails the same way on
every runtime. The copy and the JSON rule name the path in the error. The log
of `@shirudo/base-error` keeps the same depth.

The limit counts from the root of the data. An event payload, its metadata, and
a snapshot state can each have 100 levels, as the props of a value object can.
The event or the snapshot around them does not count. A `Date` is a leaf and
adds no level. For a message, the root is the JSON value that the kit checks:
the envelope of an integration message, and the command in a command message.
The payload of each can therefore have 99 levels.

## Identity ids are branded strings, generated app-side

`Id<Tag>` is a branded string:

```ts
type UserId = Id<"UserId">;

const userIds: IdGenerator<"UserId"> = {
  next: () => ulid() as UserId,
};
```

The brand keeps ids from different concepts from being accidentally passed to the wrong API. A `UserId` and an `OrderId` are both strings at runtime, but they are not interchangeable in TypeScript.

Identifier generation belongs in the application, not in the repository. The
repository persists and loads aggregates. It does not decide their identity.
This rule makes identifiers available before the first insert. Domain events,
child references, idempotency keys, and API responses can then use them.

The kit provides event id and clock factories because events need ids and timestamps even when the consumer does not care about custom generation. Aggregate ids stay app-side.

## Event identity and time cross the application boundary explicitly

The top-level `createDomainEvent(...)` uses one immutable
`defaultDomainEventFactory`: a UUID v7 from Web Crypto random bits plus the
platform clock. It is not replaceable. Consumers that need another policy call
`createDomainEventFactory({ eventIdFactory, clock })` and receive a frozen
factory object that permanently captures those dependencies.

This draws a deliberate boundary:

- The zero-configuration path uses nondeterministic values.
- The application composition owns each custom policy.
- Request and test isolation use object identity, not restore discipline.
- Per-event options remain available for an exceptional identifier or timestamp.

Mutable module factories were rejected because their effective owner is the
last caller. A synchronous scoped helper can restore a global with
`try/finally`, but it cannot make that global request-local across overlapping
async work. The correct fix is to remove the shared write location.

### Aggregates decide and the commit stamps

An aggregate first produces an immutable, unstamped domain event. The value
is already a domain fact. The aggregate accepted the type and payload after its
state changed. The value is not yet a technical event record. It has no
generated identifier, stamp time, or trace metadata.

The commit adds them. When `add`, `update`, or `remove` registers an
aggregate, the commit stamps every pending event that is still unstamped. It
stamps each event once, with the factory of the unit of work:

```ts
const uow = new UnitOfWork({
  ...deps,
  eventStampFactory: createDomainEventFactory({ clock: requestClock }),
});

await uow.run(
  async ({ repositories }) => {
    const order = await repositories.orders.getById(command.orderId);
    order.confirm();
    repositories.orders.update(order, { expectedVersion: versionAtLoad });
  },
  { stampOptions: { metadata: { correlationId: command.correlationId } } },
);
```

Inside the aggregate, `createEvent(type, payload, { schemaVersion })` adds the
aggregate identity and payload schema version but does not read the factory,
clock, or Web Crypto. Equal aggregate state and command data therefore produce
equal decisions. Without `eventStampFactory`, the commit uses
`createDomainEventFactory()`: a time-ordered UUID v7 from Web Crypto random
bits and the system clock.

The established event-sourcing libraries draw the same line. Marten,
EventSauce, Eventuous, Commanded, and Emmett stamp in the infrastructure. They
fill only what is still unset, and they take the correlation data from a
context that the application sets once per run. No use case calls a stamping
step.

An explicit `stampPendingEvents(aggregate, factory)` call before the write
stays possible, and the commit keeps the stamps that it set. Use it when the
metadata depends on the concrete decision, for an import, or for a test that
needs fixed ids.

A retry that runs the work again loads the aggregate again. Its decisions are
new, so they get new identities. The rolled-back attempt stored nothing. An
instance that a retried attempt registers again keeps the stamps of the first
attempt.

Snapshot creation follows the same boundary. The application supplies a time
to `captureAggregateSnapshot(snapshotModel, aggregate, snapshotAt)`, while the
adapter-owned model projects a plain persistence DTO. The aggregate neither
reads a clock nor knows the stored snapshot schema.

`occurredAt` is stamp information, not a universal business clock. If a
time changes a business decision, pass it as a domain input. Put this time in
the payload. The application can use the same instant for both roles. It then
supplies the value as business input and as the stamp time. This
equality becomes an explicit decision instead of an effect of a hidden clock.

### A schema can own the payload of an event

Every event payload is plain data, and the kit freezes it. The constructors
copy the payload with the one walk of the plain-data rule (see "One rule for
plain data"), so the copy is the check.

No established event-sourcing library checks payloads deeply at creation.
Axon, EventSauce, Rails Event Store, Marten, Eventuous, Emmett, and Castore
leave the payload to convention and types. They enforce the data boundary
with the serializer on append, and they upcast on read. Where a library
validates a payload, a schema that belongs to the event type does it, for
example in the Effect event log or in Castore event types.

So an event can also have a definition: `defineDomainEvent` pairs the type
with a [Standard Schema](https://standardschema.dev) and the schema version.
For a defined event, the schema decides what the payload may contain, and
the schema output is the payload. The kit copies the output with the same
walk and freezes the copy, because a schema does not promise plain data:
`z.date()`, `z.any()`, and `z.custom()` pass the caller's objects through,
and arktype returns the input object itself.

A schema can also lose data: `z.object` and `v.object` leave out unknown keys
without an error. The kit cannot tell a dropped key from an intended reshape
of the output, so it does not compare the input with the output. The guides
use strict object schemas (`z.strictObject`, `v.strictObject`), which reject
an unknown key, and say why.

The kit copies the Standard Schema types instead of depending on
`@standard-schema/spec`, as zod and arktype do. A schema must validate
synchronously, because an event is created synchronously.

The measurement of 2026-10-21 (Node 24, built kit, median per event, without
a definition): an event costs about 17 µs for a payload with three lines and
48 µs for twenty lines, the copy and the freeze included. A definition adds
the cost of its schema. In workerd, zod cannot generate code at runtime and
validates about three times slower than on Node; valibot generates no code
and costs the same in both runtimes.

The kit keeps the copy at creation. Moving the boundary to the serializer on
append, as the other libraries do, would give up the frozen, plain events
that in-process subscribers receive.

## Private process facts do not double as participant commands

An event-sourced Process Manager needs durable history and durable outgoing
work, but those are two different contracts. Its stream contains private facts
such as `CheckoutAdvancedToShipping`: completed decisions that rebuild the
coordinator's own state. A participant receives `RequestShipping`: an
imperative request addressed to one handler. Publishing the first value to one
subscriber and treating it as the second hides command semantics behind an
event-shaped object.

Three designs were considered:

1. A dedicated command outbox stores addressed commands beside the process
   commit.
2. One generalized message outbox stores both publish/subscribe events and
   point-to-point commands behind a common envelope.
3. The process stream stores pending effects that a worker later claims and
   runs.

The kit chooses the first, narrow seam. A generalized envelope makes
destination, subscriber cardinality, and acknowledgement rules conditional on
a message-kind flag. Those differences define the boundary. Persisted effects
put delivery lifecycle into the process model. Replay must then distinguish
history from unfinished work.
A dedicated command outbox keeps both meanings honest without introducing a
workflow engine.

`routeEventsToCommandOutbox` adapts the event-candidate port used by
`withCommit`. It runs the application's fact-to-command mapper inside the
transaction and passes a `CommandOutboxWriter` only an origin receipt and the
exact addressed messages. It never attaches the private fact or copies its
payload automatically. The application mapper selects the fields that belong
in each command contract.

That mapper is also the Published-Language boundary. A local `Command` can use
domain value objects because it never has to survive another runtime.
`PublishedCommand`, by contrast, has the stable shape
`{ type, version, payload }`. Its payload must be JSON-safe.

A payment mapper therefore converts `Money` to `MoneyDto`. It does not give
`bigint` or a domain object to an adapter. The route copies the complete command
and rejects invalid values before it calls the port. Values that JSON discards
or changes fail inside the same transaction.

An empty command batch retains its origin receipt. The adapter can then advance
the process source cursor. It can also distinguish an exact retry from a
missing write.

Command message identifiers derive from the private event identifier and
command order. This rule keeps transaction retries stable. It also keeps
commands from the same decision distinct. It does not guarantee delivery
order. A process waits when one compensating action depends on another.

The private fact identifies the input in its metadata. The command identifies
that fact as its direct cause. The participant result identifies the command
message. `conversationId` follows the full business interaction.

`traceparent` and `tracestate` contain the W3C Trace Context. Business
correlation identifies the journey. Trace context connects its technical spans.

The write seam deliberately stops at transactional handoff. A database-backed
adapter or broker-native outbox owns polling, claiming, acknowledgements,
retry, and dead letters. Because delivery is at least once, the receiving
application still uses `withIdempotentCommit` with the command `messageId` and
stores the handler result before acknowledging.

The port's prose is backed by
`createCommandOutboxContractTests`. Every adapter must prove atomic batches,
stable order, exact-retry deduplication, rejection of conflicting origin reuse,
empty-receipt cursor progress, ended sources, and rollback participation.

## Collection helpers practice structural sharing

`updateEntityById`, `replaceEntityById`, and `removeEntityById` preserve references when nothing changed.

That means:

- no matching entity returns the original array
- an updater that returns the same entity reference returns the original array
- replacing with the same reference returns the original array
- unchanged siblings keep their identity

This is the immutable-update method that Redux, Immer, and persistent data
structures use. It also gives an adapter-owned `PersistenceModel` a reliable
signal. A no-op does not appear as a child-table change.

The return type is `ReadonlyArray<T>` because the returned value can be the
shallow-frozen input. If a caller needs a mutable copy, it can spread the
result.

A missing child is also a silent no-op at the helper level. The helper does not know whether "missing" is a domain error. The aggregate method does:

```ts
const nextItems = updateEntityById(this.state.items, itemId, update);

if (nextItems === this.state.items) {
  throw new OrderItemNotFoundError(itemId);
}
```

The structural sharing gives the aggregate a cheap way to decide.

## Live state is protected and reads are explicit

`Entity.state` is `protected`. A generic public getter cannot safely return a
live graph. A generic copy destroys the prototypes of class-based child
entities, so the kit offers no generic reader. Concrete models expose domain
queries or a plain state. `copyPlainData` builds it from a plain-data
state and refuses a class instance with its field path; see
[Aggregates -> Reading State from Outside](./aggregates.md#reading-state-from-outside).
Persistence adapters define state and snapshot projections outside the
aggregate.

State is still shallowly frozen on assignment. A deep copy or deep freeze adds
cost to every internal read and write. Many models do not need that guarantee.

The contract is:

- Replace state through `setState`, `setStateWithoutVersionBump`, or event-sourced `apply`.
- Do not widen the protected `state` accessor in a concrete entity.
- Expose domain queries or an immutable plain state to consumers.
- Model deeply immutable data with `valueObject()` or `ValueObject`.
- If state is deeply nested, use an immutable-update library in the application.

Do not mutate nested state in place. Aggregate state changes use whole-state
replacement with shallow structural sharing. An adapter defines deeper changes
in its `PersistenceModel`.

## Version lives on the aggregate boundary, not on entities or value objects

The current domain `version` belongs to the aggregate, not to every entity and
value object. The persistence baseline captured during load belongs to the
operation-scoped `UnitOfWork`.

That follows directly from the DDD consistency boundary.

Value objects have no identity. They are values. Two value objects with the
same attributes are the same value. A version implies identity over time. If
you need that identity, use an entity.

Child entities do have identity, but they do not own persistence. They live inside the aggregate boundary. The aggregate is loaded, changed, and saved as one consistency unit, so optimistic concurrency belongs on the aggregate root.

If a child needs independent concurrent editing, it is probably not a child entity. Promote it to its own aggregate root.

| What you want | Better model |
| --- | --- |
| independently edited child state | a separate aggregate root |
| audit history for a child | domain events |
| migration of embedded state shape | event upcasting or state schema migration |
| conflict detection for one part of a large aggregate | reconsider the aggregate boundary |

A generic `version` field on `Entity` invites consumers to split one
consistency boundary. The kit omits this field deliberately.

### Persistence tracking belongs to the Unit of Work

The v3 protocol deliberately removes persistence lifecycle from tactical
aggregates. Whether an object represents a new row, which version was loaded,
and which table fields changed are not business facts. A domain method must
never ask whether an order has already been inserted or whether a menu table is
dirty.

`UnitOfWork` therefore owns an identity-bound tracked entry for every loaded or
new aggregate. The adapter contributes a `PersistenceModel` that captures an
opaque baseline and derives its own change set. The application contributes an
explicit lifecycle verb:

- `add` means that the identity is new in this operation.
- `update` means that this operation loaded the exact instance.
- `remove` means physical deletion and exists only on repositories that opt in.

This makes the mandatory write path slightly more structured than calling a
repository directly. That cost buys several guarantees that a detachable
version receipt cannot provide as safely:

- The baseline cannot pair with a different instance.
- One class and identifier map to one object for the operation.
- Insert and update do not depend on a version convention.
- Adapters derive partial or replacement writes from their own model.
- The write receipt freezes the version, change set, and exact event batch.
- The Unit of Work rejects mutation after registration.
- A rollback acknowledges no events and changes no persistence baseline.

The unit of work is consequently the public repository write context in v3.
Low-level `withCommit` remains available for infrastructure compositions that
do not present the standard aggregate repository protocol, but there is no
parallel direct-repository `save` path. Two paths create different owners for
the same OCC and event-collection rules.

## TransactionScope stays minimal and the Unit of Work lives above it

`TransactionScope` has one job:

```ts
transactional<T>(fn: (ctx: TCtx) => Promise<T>): Promise<T>
```

It delegates to the persistence layer's native transaction and returns the callback result. It does not track dirty objects, register new aggregates, flush changes, or own an identity map.

That minimal shape supports Drizzle, Prisma, Mongo sessions, custom SQL
adapters, and in-memory tests. ORMs use different methods for row-level change
tracking. A generic transaction port does not solve that difference.

The higher-level pieces live above it:

- Repository adapters reconstitute aggregates and give loaded instances to
  `RepositoryTracking`.
- Adapter-owned `PersistenceModel`s capture baselines and derive writes.
- Application code registers explicit `add`, `update`, or `remove` intent.
- `UnitOfWork` owns the identity map, freezes receipts, flushes writes, and
  delegates transaction/outbox/post-commit orchestration to `withCommit`.

In Fowler's terms, this is a Unit of Work with explicit registration and an
Identity Map. It does not watch arbitrary objects or flush them automatically.
Domain decisions come first. One explicit persistence registration comes
last. That keeps the mechanism persistence-oriented without turning the kit
into an ORM.

### The nesting check covers one instance

A `UnitOfWork` knows only that a transaction of its own instance is open. So it
rejects a nested and a parallel `run()` on that instance alike, and it does not
see a nested `run()` on a second instance.

`AsyncLocalStorage` can tell these cases apart, but not each supported runtime
has it. A lookup with a fallback would give the same code different behavior on
each runtime, and the check would be absent without a message. So the kit does
not use it.

The cost of the decision: no error reports a nested `run()` on a second
instance. [Do not start a run inside a run](./unit-of-work.md#do-not-start-a-run-inside-a-run)
gives the risks and the alternatives.

## Domain Services are consumer constructs, no library marker

A Domain Service holds domain logic that does not naturally belong to one aggregate or value object.

Examples:

- calculate a shipping cost from an order, destination, and rate table
- evaluate a credit policy across several inputs
- check inventory across warehouses

The kit does not ship `DomainService`, `IDomainService`, or a decorator. A marker would not enforce any useful rule. It would only add ceremony.

Use a function or interface in your domain module:

```ts
export function calculateShippingCost(
  order: Order,
  destination: Address,
  rates: ExchangeRateTable,
): Money {
  // Pure domain logic, no state of its own.
}
```

If the service starts carrying identity, lifecycle, state transitions, or versioned persistence, it is no longer a stateless domain service. That is a signal to look for a missing aggregate.

## Bounded Contexts: the kit is agnostic

The kit does not prescribe a bounded-context layout.

A bounded context can be a directory, a package, a repository, or a deployable service. The kit provides tactical building blocks inside that context: aggregates, value objects, repositories, events, buses, and unit-of-work orchestration.

Inter-context communication is a boundary concern. A common shape is:

1. One bounded context publishes domain events through an outbox.
2. Another bounded context receives those events through a broker or dispatcher.
3. The receiver translates the incoming event into its own language at the boundary.

That translation is the Anti-Corruption Layer. It can be a function, adapter, mapper, or application service. The kit does not need a special class for it.

Small systems can host several bounded contexts in one TypeScript codebase. Larger systems can split them across packages or repositories. In both cases, the important rule is the same: do not let another context's model leak directly into your domain objects.

## Ports speak the domain's language {#ports-speak-the-domains-language}

A driven port belongs to the core that declares it, so its signature is
written in the core's types. Whatever shape the outside world uses, the
translation into the domain's language happens inside the adapter, on
the far side of the port. The consequences differ by port, but the rule
is the same one four times over:

- A **repository** returns fully reconstituted aggregates, never rows,
  ORM entities, or DTOs. Evans described the repository as the illusion
  of an in-memory collection of aggregate roots, and that illusion only
  holds when what comes out is the real domain object with its
  invariants intact. The mapping from storage shape to aggregate lives
  in the adapter; see [Repository](./repository.md).
- A **gateway** to an external system (a payment provider, an exchange
  rate source) returns value objects the core owns. The provider's
  response DTO exists only inside the adapter, and folding it into the
  core's type is exactly the Anti-Corruption Layer described above. A
  port like `rateFor(pair): ExchangeRate` hands the caller a validated
  value object, not the provider's JSON with a new name.
- A **query port** serving a view may return flat read models. That is
  the legitimate DTO case, and it works precisely because the result
  never feeds domain logic. The shape is still a type the core defines
  for its screens, not a persistence or wire format passed through; see
  [CQRS and Buses](./cqrs-and-buses.md).
- A **technical port** such as `OutboxStore` or `DeadlineStore` returns
  records of its own mechanic. Those look like DTOs but are not:
  delivery and dueness are the ubiquitous language of that port, and
  there is no richer model behind them being flattened away.

The litmus test: the moment a returned value is going to feed domain
logic, it must already be a validated domain object when it crosses the
port. If the caller has to map or re-validate first, the translation
has leaked out of the adapter.

## An error carries one code, and a reason names the case

Some kit errors cover several cases that a caller acts on the same way. A
concurrency conflict is one error whether the aggregate moved, vanished, or
could not be read. A flush statement is invalid whether it is absent or
returns no row count.

Those cases do not become their own codes. The rule is one code per outcome a
caller acts on, so a caller matches the code and reads the rest. A second code
would force a `switch` for a decision that is always the same.

The case is a `reason` on the error, and its type carries the field's name:
`ConcurrencyConflictReason`, `FlushStatementReason`, `AggregateTrackingReason`.
The reason is diagnostic. It explains a failure in a log, and it does not ask
the caller to branch. Where the case changes what a caller should do, the flag
that says so moves with it: a concurrency conflict whose reason is
`version_unchanged` reports `retryable: false`, so a caller that reads
`retryable` needs no knowledge of the reason at all.

## A failed delivery waits in the store for a growing delay

A delivery fails for one of two reasons. The record is a poison record, or a
dependency of the sink is down. A poison record must go to the dead letters,
because the later records of its source wait behind it. A record in an outage
must wait, because the first attempt after the outage delivers it. The error
frequently does not show which reason applies. These decisions follow.

**The store keeps a redelivery delay for each failed delivery.** After a
counted failure, the dispatcher passes the delay with the failure report,
and the delay doubles with each attempt of the record. After a transient
failure, the dispatcher postpones the record, and the delay doubles with
each postponement. The poll holds back the record and the later records of
its source until the delay ends. The alternative is a pause of the poll
loop. That pause stops every source for one record, a restart loses it, and
a second dispatcher does not know it. The deadline processor postpones a
deadline after each failed delivery, also after a transient failure.

The delay of a postponement stops its growth at 30 seconds. A postponement
counts no attempt, so no attempt ceiling ends an outage with transient
failures. The ceiling of the delay is then the longest wait after the end
of the outage. The cost is one delivery attempt for each postponed record
each 30 seconds while the outage continues.

The deadline processor has the same ceiling after a transient failure, because
a deadline for a payment must not wait for up to 1 hour after an outage. The
cost is higher there: a failed delivery does not end its pass, so each pass
delivers each postponed deadline whose delay ended. Handlers that fail slowly
can then delay the healthy deadlines while the outage continues. The option
`maxTransientRedeliveryDelayMs` sets another ceiling.

**A failed delivery holds back only its source.** The pass skips the later
records of that source in the batch, because a delivery past a failed record
breaks the order of its source. It delivers the records of the other
sources. After the batch, the redelivery delay in the outbox holds back the
source, so the pass keeps no list of failed sources. A list for the full
pass holds back a source after the end of its delay too. With an outbox that
claims its records, each later poll then claims records that the pass does
not deliver, and the pass must release them again. A record that the outbox
dead-letters does not hold back its source, because it is not pending.

**The dispatcher releases only what it did not hand to the sink.** A claimed
record that waits for the end of its lease costs time after each deployment
and each outage. So the dispatcher ends the claims of the records whose
delivery did not begin. A record whose delivery a shutdown interrupted keeps
its claim, because the sink can have the event. An early release gives that
event to a second dispatcher while the first delivery can still run. The cost
is the wait of that record, and of the later records of its source, until the
lease ends. For a payment, a double delivery weighs more than a delay.

**The dispatcher ends a batch before its claims end.** It starts a delivery
only if the claim covers the delivery and its acknowledgement. The alternative
is to renew the claims during the batch. A renewal permits a lease that is
shorter than one delivery, so the records of a crashed process return earlier.
But a renewal can fail during a delivery, and the sink can already have the
event. The dispatcher then has no safe step, and it still needs the rule to stop
in time. The cost of the rule without a renewal is a lease that is longer than
`deliveryTimeoutMs` + 2 * `storageTimeoutMs`, and that wait after a crash. The
second `storageTimeoutMs` is for the poll, because the claims begin during it.
Without it, a lease can pass the check of the constructor and leave no time for
a delivery.

**The pass ends at the second failed delivery in a row.** One failed
delivery is evidence against one record. A second failed delivery with no
delivery between the two is evidence against the sink, so the pass ends
there. An outage then costs two failed deliveries for each pass. A stop at
the first failed delivery makes one record stop every source. A pass that
never stops is expensive in an outage that the classifier does not read as
transient. Each pass then spends one attempt of each pending source. The
cost of the rule: two poison records at the head of a batch end the pass,
and the records behind them wait for the next pass.

**`drainOnce` does not tell when held-back work becomes deliverable.** A
schedule must call it again. The alternative is a read on the outbox port and on
the deadline store port that returns the next time. A runtime could then plan
one job for that time. But the answer can be wrong immediately: a later commit
can store a deadline that is due earlier. The planned job can also get lost. So
the schedule stays necessary in each case, and the read only makes a delivery
more punctual. Each adapter would also need to calculate the time, with its
claims and the order of each source. An error there delays work in silence. The
cost of the decision: without `run()`, held-back work waits up to one interval
of the schedule longer, and some calls find no work.

**The defaults give an outage 511 seconds.** The attempt ceiling is 10, and
the nine delays go from 1 second to 256 seconds. A restart or a failover of a
broker usually ends in that time. A poison record still reaches the dead
letters in less than 11 minutes. The cost is a later alert for the poison
record. A lower ceiling gives an earlier alert and a shorter time for an
outage: a ceiling of 5 gives 15 seconds.

**A permanent failure moves the record to the dead letters at once.** A
retry cannot repair a permanent failure. Each further attempt costs a
delivery, and the redelivery delays hold back the source: 511 seconds with
the defaults. So the dispatcher calls `moveToDeadLetters`, and the deadline
processor does the same for a deadline. The call is a method of its own in
each port. The alternative is a field in the failure report. An adapter that
does not know the field ignores it in silence. An adapter without the method
fails at the construction of the dispatcher. The cost: a wrong `"permanent"`
gets no second attempt. The record waits in the dead letters for a requeue,
and the sink gets the later records of its source without it.

**Only a custom classifier answers permanent.** The default classifier reads
`retryable: false` as unknown, so the failure counts an attempt. The marker
states that the error knows no safe retry. It does not state that each later
attempt fails. For example, a unit of work that loses its connection at the
commit rejects with such an error. The application knows the failures that
no retry can repair, and it names them in `classifyFailure`. The cost: with
the default classifier, a failure that no retry can repair gets each attempt
up to the ceiling.

**The classifier can give the redelivery delay.** An error can state the
time of the next attempt, for example with the `Retry-After` header of an
HTTP response. The classifier reads the error for the kind, so it returns
the delay together with the kind. A second option for the delay must repeat
the decision of the classifier on the same error. The worker adds no jitter,
because the peer named the time. `maxRedeliveryDelayMs` is the ceiling after
each kind of failure. So a wrong value cannot hold back work for more than
one hour with the default. An invalid delay keeps the kind, and only the
delay comes from the rule of the worker.

The delay of the classifier is a minimum, and the worker uses the larger
value of it and the computed delay. A peer states the earliest time of the
next attempt, and the computed delay protects the worker and the peer. A
transient failure counts no attempt. So a peer that names the time `0` for
each failure must not stop the growth of the delay.

The costs: a classifier cannot make the delay shorter than the computed
delay. A `DeliveryFailureClassifier` returns a kind or an object, so code
that calls a classifier uses `assessDeliveryFailure`, which reads the two
forms. Deliveries that got the same delay from one peer come back at the
same time, except when the classifier requests a pause.

**The classifier can pause the worker.** A redelivery delay belongs to one
delivery. A receiver that limits the rate states a time for all of them. With
`pausesWorker: true`, the worker delivers nothing during the delay. The
classifier requests the pause, because only the application knows whether all
the deliveries go to one receiver. Jitter is not the solution: it spreads the
next requests, and the receiver still gets requests during its delay. A
limiter in the handler cannot stop the worker, which continues to read and
postpone each delivery.

The costs: a pause holds back the deliveries to each receiver of the worker.
The worker keeps the pause in memory, so each instance finds the limit with
one delivery of its own, and a restart ends the pause. A stored pause would
need a write in each port.

**The default classifier reads the connection codes of the platform.** An
error with `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`,
`EHOSTUNREACH`, or `ENETUNREACH` is transient and counts no attempt. The
runtime sets these codes, and each one states that the connection failed. An
unmapped error stays unknown and counts, so a failure that the kit cannot
read has a limit. The cost: a record that makes the peer close the connection
each time never reaches the dead letters. The dispatcher postpones it again
and again, and the later records of its source wait behind it. The
postponement count of the record and the age of the oldest pending record
show that case.

If a `RollbackError`, or a `CommitError` with the outcome `"not-committed"`,
states `retryable: false`, the classifier reads its cause. Such an error
takes its marker from its cause, so its `false` adds no fact to the cause.
One lost connection thus gets the same kind with the wrapper and without it.
The transaction did not commit, so a later delivery cannot apply its writes
two times.

The costs: the classifier knows two error codes of the unit of work. For
such an error, the classifier and a caller that reads `retryable` decide
differently. A record whose work makes the connection close each time never
reaches the dead letters, as with the bare connection error. The marker
stays `false`, because an adapter sets the marker, and the kit reads no
error code of a driver for it.

The classifier reads no marker of a client library, for example `$retryable`
of the AWS SDK or `retriable` of KafkaJS. Such a marker states the retry
policy of the client. Its shape and its default are different for each
library, and the kit cannot test a library that it does not depend on. The
application knows its client. So the application names these errors in
`classifyFailure`.
[Dispatch Tracking And Dead Letters](./outbox.md#dispatch-tracking-and-dead-letters)
shows how.

## The kit is small on purpose

The kit is not trying to be a full application framework.

It ships DDD-specific shapes:

- aggregate and entity bases
- domain events
- repository and transaction ports
- command, query, and event buses
- outbox and projection support
- value-object helpers
- testing contracts for adapters

It relies on peer dependencies and the TypeScript ecosystem for general-purpose concerns such as `Result`, structured errors, HTTP frameworks, and database clients.

The root entry also exports a few structural helpers: `deepEqual`, `deepFreeze`, and `copyPlainData`, the copy under the plain-data rule. They are not general-purpose utilities. They implement the equality, the freeze, and the copy that the value objects, the persistence models, and the snapshot models of the kit rely on, so an adapter can use the same rule as the kit.

Optional capabilities have their own entries, so the root entry stays the core:

- `@shirudo/ddd-kit/state-machine`: the domain state machine
- `@shirudo/ddd-kit/money`: exact money values with a currency
- `@shirudo/ddd-kit/http` and `@shirudo/ddd-kit/public-errors`: mapping kit errors to responses
- `@shirudo/ddd-kit/testing`: the contract suites for adapters, and the in-memory reference adapters for tests and demos

That keeps the surface area small enough to understand. The trade-off is that the kit asks you to compose it with your application architecture instead of hiding that architecture behind framework magic.
