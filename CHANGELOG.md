# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Version 3.0.0 contains all changes since 2.2.0 in one breaking window. It
moves persistence into an explicit Unit of Work and makes every kit error a
structured error with one code. It adds the parts that an event-driven
service needs: an outbox with a dispatcher, command idempotency,
projections, snapshots, durable deadlines, and the `@shirudo/ddd-kit/money`
entry point. Every port ships an adapter contract suite.

The [v3 migration guide](docs/guide/migrating-to-v3.md) gives a before and
after for every breaking change below, with the 3.0.0 names. Its appendices
lead a user of a 3.0.0 release candidate to 3.0.0. The release candidates
are not source-compatible with each other, and every rc tag stays
immutable. Run one kit version per process during a cutover.

### Changed (breaking)

#### Persistence and the Unit of Work

- The Unit of Work owns the write tracking of an aggregate. `IRepository`
  and `IUnitOfWorkRepository` are gone. A port extends
  `AggregatePersistence<TAggregate, TId>` or `Repository<TAggregate, TId>`,
  which adds `remove` for a physical removal. `add` and `update` register
  the write intent synchronously, and the flush writes at commit, in the
  transaction of the outbox. `save` and `exists` are gone. See
  [Migrate in this order](docs/guide/migrating-to-v3.md#migrate-in-this-order).
- Loads follow the get/find contract. `findById` returns `undefined` for an
  absent aggregate, and `getById` throws `AggregateNotFoundError`. In 2.2.0,
  `getById` returned `null` and `getByIdOrFail` threw. The compiler does not
  flag a missed old `getById` call; the guide gives the three-step rename.
- `remove(aggregate)` replaces `delete(id)`. It exists only on a definition
  with `physicalRemoval: true`. A business deletion stays aggregate behavior
  followed by `update`.
- `UnitOfWork` takes repository definitions from
  `defineRepository<Port>()({ aggregate, persistence, create, flush, mapError })`.
  The port type argument is explicit, and the Unit of Work installs `add`,
  `update`, and `remove` on the facade, and an adapter that defines them
  itself fails with `INVALID_REPOSITORY_ADAPTER`. A member of the adapter
  that returns the adapter itself returns the facade. A tool that prints the
  object behind the facade, for example `console.log` in Node, can print the
  facade without the fields of its adapter. `Object.keys(repository)` lists
  them. A read adapter returns the result of
  `tracking.trackLoaded`: when two loads of one id overlap, the first tracked
  instance wins. `UnitOfWorkSession`,
  `RepositoryFactories`, and the `rawTransaction` and `session` fields of the
  work context are gone. Every definition supplies `mapError`, which turns a
  flush failure into an `InfrastructureError`.
- An adapter-owned `PersistenceModel` captures the baseline and derives the
  change set. The aggregate loses `persistedVersion`, `hasChanges`,
  `changedKeys`, `markPersisted`, `clearPendingEvents`, and the protected
  `onPersisted` hook. The `onPersisted` and `onPersistError` observers of
  `UnitOfWorkDeps` and `WithCommitDeps` run after the commit. See
  [The persistence lifecycle leaves the aggregate](docs/guide/migrating-to-v3.md#the-persistence-lifecycle-leaves-the-aggregate).
- The flush receives a sealed `AggregatePersistenceWrite` with the intent,
  `aggregateIdentity`, `expectedVersion`, `version`, the change set, and the
  exact event batch. A change to the aggregate after its registration
  rejects the transaction, also while the outbox write runs, and so does a
  change of a loaded aggregate without a write. Registration
  closes when the flush starts: a later `add`, `update`, or `remove` until
  the last check before the commit fails the run, also when the caller
  swallows the error. `withCommit` hands the outbox a frozen array of candidates.
- Snapshots move out of the aggregate into an adapter-owned
  `SnapshotModel`. `createSnapshot`, `restoreFromSnapshot`,
  `restoreFromSnapshotWithEvents`, the snapshot schema members, and the
  `TSnapshotState` type parameter are gone.
- `withCommit` collects the aggregates that the callback registers through
  its registration capability, in place of the touched aggregates, and the
  `deleted` array is gone. The callback returns its result directly. See
  [`withCommit` collects the registered
  aggregates](docs/guide/migrating-to-v3.md#withcommit-collects-the-registered-aggregates).
- The `outbox` dependency of `withCommit` and `UnitOfWork` has the type
  `OutboxWriter`.
- `IQueryableRepository` is gone. A query is a method of the consumer's own
  port, with a uniqueness law or a limit, a stable order, and a cursor. See
  [`IQueryableRepository` is gone](docs/guide/migrating-to-v3.md#iqueryablerepository-is-gone).
- `IdentityMap.set(type, aggregate)` reads the id from the aggregate
  identity; the separate id argument is gone.
- `update` and `remove` take `{ expectedVersion }` as a required second
  argument. It is the version that the decision of the write used: the
  version that the caller saw, or `versionAtLoad` for a use case that decides
  only on the state that it loaded. The Unit of Work compares it with the
  loaded version when the call registers the write. The flush guards only the
  time from the load to the write, so a write that a person decided on an
  earlier read replaced newer state without an error. Work that the callback
  did not await can repeat the call during the flush. That repeat gets the
  same check, and a failed check also fails the run before it commits. A port
  that declares
  `update` or `remove` without the `WriteExpectation` parameter does not
  compile against `defineRepository`. See
  [The version that the caller saw](docs/guide/concurrency.md#the-version-that-the-caller-saw).
- The `CommitError` constructor takes the commit outcome as a required
  second argument. Only code that constructs the error itself, for example a
  test double, changes.
- The default classifier of `RetryingTransactionScope` lets the nearest
  `retryable` marker in the cause chain decide. Before, one retryable error
  anywhere in the chain started a new attempt. So the scope ran the work
  again for a wiring error with a retryable cause, for example
  `REPOSITORY_ERROR_MAPPING_FAILED` around a `ConcurrencyConflictError`, and
  the defect reached nobody when the second attempt had no conflict. An
  error that states `retryable: false` is no longer retried, whatever its
  cause states. An error without a marker that wraps a retryable cause is
  retried as before. See
  [Retry classification](docs/guide/result-vs-throw.md#retry-classification).

#### Aggregates, entities, and events

- One lifecycle vocabulary. `AggregateRoot` is `StateStoredAggregate`,
  `IAggregateRoot` is `Aggregate`, and `IEventSourcedAggregate` is
  `ReplayableAggregate`. `commit(state, events)` is `setState(state, events)`,
  `loadFromHistory` is `replayHistory`, and `markRestored` is
  `markReconstituted`. The `handlers` of an event-sourced aggregate are
  `folds`, and a missing fold throws `MISSING_FOLD`. `DomainEvent.version`
  is `schemaVersion`. Both aggregate classes take `<TState, TId, TEvent>`.
  See
  [One lifecycle vocabulary](docs/guide/migrating-to-v3.md#one-lifecycle-vocabulary).
- `setState(state)` always bumps the version.
  `setStateWithoutVersionBump(state)` is the named exception, and the
  `autoVersionBump` option is gone. `apply(event)` loses its `isNew` flag. An
  event-sourced aggregate that calls `setState` throws
  `DIRECT_STATE_MUTATION`, and one that calls `addDomainEvent` throws
  `DIRECT_EVENT_RECORDING`: it records an event only through `apply()`. The
  compiler does not flag a one-argument `setState` that now bumps; the guide
  says how to audit the call sites.
- The aggregate decides, and the commit stamps. A domain method creates an
  unstamped event with `createEvent`. When a repository write registers the
  aggregate, the commit stamps the event id, the time, and the metadata.
  `eventStampFactory` in the dependencies of `withCommit` and `UnitOfWork`
  names the factory and defaults to `createDomainEventFactory()`.
  `stampOptions` carries the metadata of a run. `stampPendingEvents` stamps
  before the registration when the metadata depends on the event, and the
  commit keeps that stamp. `recordEvent` is gone. Event ids and the clock come
  from an immutable `createDomainEventFactory` value; the six module setters
  and scoped helpers are gone. See [The aggregate decides; the commit
  stamps](docs/guide/migrating-to-v3.md#the-aggregate-decides-the-commit-stamps).
- The default event id is a time-ordered UUID v7 (RFC 9562) from Web Crypto
  random bits, no longer a UUID v4 from `crypto.randomUUID()`. An index on the
  event id stays clustered. The id is no ordering authority across processes;
  order events by aggregate version or stream position.
  Code that expects version 4 in the id must pass its own `eventIdFactory`.
- Events are readonly and kit-built. A recording path accepts only an event
  that a kit constructor built and throws `HAND_BUILT_EVENT` for a hand-built
  object. The event constructors copy the payload and the metadata under the
  plain-data rule of the kit: records, arrays, `Date`, `Map`, `Set`, and
  primitives (see "One rule for plain data" in the design decisions). A value
  outside the rule throws a `TypeError` that names the path, for example a
  function, a symbol, a class instance, a `RegExp`, binary data, an `Error`,
  an accessor, or a symbol-keyed or hidden property. A key of a `Map` and a
  member of a `Set` must be a primitive, and an own `__proto__` key throws
  `PROTOTYPE_POLLUTION` at any depth. Nesting deeper than 100 levels throws a
  `TypeError`; `deepFreeze`, `deepEqual`, and the JSON check of the command
  and integration messages share that limit. A value object with a private field
  no longer becomes an empty record without an error. Map a value object to
  plain data first. `toJSON()` of a kit `ValueObject` is shallow, so map a
  nested value object too. The metadata
  must be a plain object or absent; `null`, a string, a number, an array, or a
  `Map` throws a `TypeError`, also with a factory `source`. `EventMetadata`
  fields are readonly. `DomainEvent` loses `aggregateVersion`; the commit
  envelope carries the position.
- `InMemoryEventStore.append` rejects an event that holds binary data, for
  example a `Uint8Array`, or a `RegExp`, with a `TypeError`, as the event
  constructors do. Before, it stored a copy. Encode binary data as a string,
  for example base64, and keep a pattern as its source and flags.
- `Entity.state` is protected, and `IEntity<TId, TState>` is `IEntity<TId>`.
  A subclass no longer sees `_state` and `freezeState`. A reconstitution
  factory passes `trustInitialState: true` for a persisted state.
- The state validator is a function in `EntityConfig.validateState`, not an
  overridable method. A subclass member named `validateState` fails to
  compile. An event-sourced aggregate runs the validator on each `apply()`.
- Replay trusts history: it runs no `validateEvent`. Both paths check the
  aggregate identity of an event. `apply()`, `setState`, and `addDomainEvent`
  attribute the event: they fill in missing fields and throw
  `MISATTRIBUTED_EVENT` for an event of another aggregate. Replay throws
  `ForeignEventError`. A fold that returns `undefined` throws
  `FOLD_RETURNED_NO_STATE`, and an own `"__proto__"` key in a fold result or
  a payload throws `PROTOTYPE_POLLUTION`. See [Replay trusts history, and
  events name their
  aggregate](docs/guide/migrating-to-v3.md#replay-trusts-history-and-events-name-their-aggregate).
- The `Aggregate` interface has `aggregateIdentity`, the aggregate type and
  the id as one frozen `AggregateIdentity` value. A hand-written
  implementation adds it. An instance that the kit did not construct is
  rejected with `UNMANAGED_INSTANCE`.
- `updateEntityById`, `replaceEntityById`, and `removeEntityById` return
  `ReadonlyArray<T>`, and they return the input array when nothing changed.
  `deepFreeze` takes one argument. The `Entity` constructor rejects a blank
  id with `MISSING_ENTITY_ID`, and a version that is not a safe integer of
  at least zero throws `INVALID_VERSION`.
- `valueObjectEquals` and `deepEqual` compare the class of a value object
  instance. Two instances of different classes with the same props are not
  equal.
- `valueObject()` and `ValueObject` copy the props under the plain-data rule
  of the kit, the same rule as an event payload. A `RegExp`, a boxed
  primitive, an enumerable symbol-keyed property, a non-enumerable
  string-keyed property, and an own `__proto__` key throw. Version 2.2.0
  accepted them or dropped them without an error. A nested value object is
  kept by reference, as before.

#### Event store

- A durable adapter keeps a value exactly or rejects it, and it never changes a
  value without an error. The contract suites of the event store, the outbox,
  both idempotency stores, the deadline store, and the snapshot store check
  this with a `Date`, a `Map`, a `Set`, and `undefined`, each in a write of its
  own. The event store and outbox suites check metadata too. An adapter that passes these values through a raw `JSON.stringify` now
  fails its suite, also when it rejects one value and changes another. A failed
  check of the suite inside the write does not count as a rejection.
  See
  [One rule for plain data](docs/guide/design-decisions.md#one-rule-for-plain-data).
- The identity test of the checkpoint contract suite runs with several separators.
  For a NUL byte, it allows a rejection, because a PostgreSQL text column cannot
  hold one. Before, no PostgreSQL adapter could pass the suite. An adapter that
  keeps a NUL byte must not cut the identity at it.
- The deadline contract suite checks that a failure report without an error
  keeps the reason of an earlier report, as `InMemoryDeadlineStore` does.
- `EventStore.append` and `readStream` take an `AggregateIdentity` in place
  of the raw id. The same id under two aggregate types is two streams. A
  production schema keys a stream on `(aggregate_type, aggregate_id,
  position)`. See
  [Streams take the aggregate identity](docs/guide/migrating-to-v3.md#streams-take-the-aggregate-identity).
- `readStream` returns a `StreamReadResult`, which reports whether the stream
  exists and the real head. Its options object and `limit` are required. An
  invalid option rejects with `RangeError` before the store is read.
- `EventStore.append` rejects an event without an `eventId` with
  `TypeError`, before any write. `InMemoryEventStore` does, and the event
  store contract suite checks it. A direct `withCommit` callback that
  appends before its registration therefore fails instead of storing
  unstamped events.

#### Errors

- Every kit error is a `StructuredError` of `@shirudo/base-error` with a
  stable `code`, a `category`, and `retryable`. `error.name === error.code`,
  so the class name is no longer in `error.name`. `KitErrorCode` lists every
  code the kit produces. See
  [Match an error on its code](docs/guide/migrating-to-v3.md#match-an-error-on-its-code).
- A subclass of `DomainError` or `InfrastructureError` passes `code` and
  `message` in an options object.
- The wiring errors, the programming and configuration bugs, are one class,
  `KitWiringError`, with a closed code union `KitWiringErrorCode`. The classes
  of 2.x, such as `MissingHandlerError` and `AggregateDeletedError`, are gone;
  match `error.code`. The fields of a wiring error are in `error.details`, and
  a second failure that occurred while the kit handled `cause` is
  `error.secondaryCause`. `DomainError` and `InfrastructureError` stay typed
  classes. See
  [Match an error on its code](docs/guide/migrating-to-v3.md#match-an-error-on-its-code).
- Every kit error that names one aggregate carries one `identity` field of
  the shape `{ aggregateType, aggregateId }`, and every kit error takes an
  options object. Every kit message renders an aggregate as `Type(id)`.
- `ConcurrencyConflictError` requires a `reason`: `stale_version`,
  `version_unchanged`, `aggregate_absent`, or `version_unknown`.
  `actualVersion` is `number | null`, and the `-1` sentinel is gone.
  `version_unchanged` is not retryable.
- `toProblemDetails` delegates to `toProblem` and returns
  `{ status, headers, body, outcome }`. The issues are under
  `details.issues`. The `member` option and `ValidationProblemMember` are
  gone.
- The message of a validation issue no longer reaches a client by default.
  `toProblemDetails`, `toPublicErrorView`, and the `createKitPublicErrors()`
  catalog put `path`, `pointer`, and `code` under `details.issues`, because
  the default message of a validator can embed the rejected value. A client
  that shows `issue.message` shows an empty text and gets no error. Pass
  `issueMessages: true` for messages that you wrote. An issue without a
  message now reaches the client, where the kit dropped it. A path segment
  that is no property key reaches the client as `null` in its place, where
  the kit dropped it and the path named the wrong field.
- `toPublicErrorView` returns the `LocalizedPublicError` of
  `@shirudo/base-error`, and its `locale` option is a preference. The view
  carries the locale that resolved.

#### Messaging ports

- `EventBus` has `subscribeAll`, `subscribeMany`, and `close` as required
  members. `publish` accepts `PublishOptions` with a `signal` and a
  `timeoutMs` that defaults to 30 seconds. An `EventHandler` receives an
  `ExecutionContext` as its second argument. After `close()`, the bus throws
  `EVENT_BUS_CLOSED`.
- `OutboxWriter.add` takes `EventCommitCandidate` values. An `OutboxRecord`
  is a `CommittedDomainEvent` with a `dispatchId`: `event`, the `source`
  identity, and the commit `position`. `DispatchTrackingOutbox.markFailed`
  returns the dead-letter record on the call that crosses the attempt
  ceiling. The poll methods accept an optional `ExecutionContext`.
- `DispatchTrackingOutbox.markFailed` takes the record that `getPending`
  returned, in place of its `dispatchId`: `markFailed(record, failure, context?)`.
  It reads the `dispatchId` and the new optional field `claimToken` of
  `OutboxRecord`. An adapter whose `getPending` claims sets a new token for
  each claim of a record. Its `markFailed` ignores a report whose token is
  not the token of the newest claim. Before, a dispatcher whose delivery
  outlasted its claim dead-lettered a record that another dispatcher held.
  The outbox contract suite has a test for this rule.
  `InMemoryOutbox.markFailed` throws a `TypeError` for a report without a
  string `dispatchId`. Without this check, a call with the id in place of the
  record finds no record and counts no attempt.
- An adapter whose `getPending` claims must end each claim of a record at a
  requeue. Its `markFailed` ignores a report with a token from before the
  requeue. The port states the rule, and the outbox contract suite has a test
  for a harness that declares `claimsOnGetPending`. Before, a late failure
  report counted against the fresh attempt budget of a requeued record.
- An adapter whose `getPending` claims must count the failure report for the
  newest claim of a record after the end of that claim. The port states the
  rule, and the outbox contract suite has a test for a harness that declares
  `claimsOnGetPending` and `providesClaimExpiry`. Before, a custom adapter
  that counted a report only during the claim passed the suite. With that
  adapter, a delivery that outlasted its claim counted no attempt, and a slow
  poison record did not dead-letter.
- An adapter whose `getPending` claims must return a record only together
  with each earlier pending record of the same event source. A claim keeps
  an earlier record out of a poll, and a row lock of another statement does
  the same. In each case, the poll must hold back the later records of that
  source. The port states the rule, and the outbox contract suite has a test
  of the claim case for a harness that declares `claimsOnGetPending`.
  `FOR UPDATE SKIP LOCKED` alone does not meet the rule. Before, a custom
  claiming adapter passed the suite and gave two events of one aggregate to
  two dispatchers at the same time. The second dispatcher then delivered the
  later event before its predecessor.
- `DispatchTrackingOutbox.markFailed` takes a failure report in place of the
  error: `markFailed(record, { error, redeliveryDelayMs }, context?)`. The new
  type `FailedOutboxDelivery` describes the report. While the record stays
  pending, the outbox holds it back for `redeliveryDelayMs`, by its own
  clock. The poll holds back the later records of that source too, and it
  returns the records of the other sources. A record that the poll holds
  back does not count against the limit of the poll. A requeue ends the
  delay. An
  adapter must reject a report whose `redeliveryDelayMs` is not a finite
  number of at least `0`. It must count no attempt for that report. The
  port states these rules, and the outbox contract suite has a test for each
  rule. Before, the port had no delay for one record: a dispatcher was able
  to pace a failed record only with a pause of its whole poll loop.
  `InMemoryOutbox` has the new option `clock` for the time of the delay.
- `OutboxDispatcher` passes a redelivery delay with each failure report. The
  new option `redeliveryDelayMs` (default 1 second) is the delay after the
  first counted failure of a record. The delay doubles for each earlier
  attempt of the record, with jitter, up to the new option
  `maxRedeliveryDelayMs` (default 1 hour). The outbox holds back the record
  for that delay. The constructor throws a `RangeError` when
  `redeliveryDelayMs` is above `maxRedeliveryDelayMs`. The failure backoff of
  the poll loop (`baseDelayMs`, `maxDelayMs`) now grows one step for each
  failed cycle. It no longer reads the attempts of the failed record. Before,
  the failure backoff was the only pace of a failed record: a record with
  many attempts stopped every source for up to `maxDelayMs` after each
  failure. When a tracking outbox returns a record without a valid `attempts`
  count, the dispatcher reports a `TypeError` through `onDispatchError` and
  counts no attempt.
- `DispatchTrackingOutbox` has the new required method
  `postpone(record, { redeliveryDelayMs }, context?)`, and
  `TrackedOutboxRecord` has the new required count `postponements`. A
  postponement holds back a pending record for `redeliveryDelayMs`, as a
  failure report does. It counts one postponement and no attempt, so it never
  moves a record to the dead letters. `markFailed` keeps the postponement
  count, and a requeue sets it to `0`. An adapter that claims accepts a
  postponement only with the `claimToken` of the newest claim, and an
  accepted postponement ends that claim. The new type `OutboxPostponement`
  describes the call. The port states these rules, and the outbox contract
  suite has a test for each rule. Before, the port had no call for a failure
  that must not count against the attempt ceiling: a dispatcher was able to
  pace such a record only with a stop of the records of every source.
  `InMemoryOutbox` implements the method.
- `DispatchTrackingOutbox` has the new required method
  `moveToDeadLetters(record, { error }, context?)`. The call moves a pending
  record to the dead-letter set, whatever its attempt count. It counts the
  failed delivery as one attempt, and it returns the dead-letter record. For
  an id that is not pending, the call changes nothing. An adapter that claims
  accepts the call only with the `claimToken` of the newest claim.
  `deadLetters`, `requeueDeadLetters`, and `markDispatched` make no
  difference between this dead letter and a dead letter of `markFailed`. The
  port states these rules, and the outbox contract suite has a test for each
  rule. Before, the port had one answer to a failure that a retry cannot
  repair: the record waited for a redelivery delay after each failure report,
  and it held back its source until the attempt ceiling. `InMemoryOutbox`
  implements the method.
- With a tracking outbox, a failed delivery of `OutboxDispatcher` holds back
  only its source. The pass skips the later records of that source in the
  batch and delivers the records of the other sources. After the batch, the
  outbox holds back the source for the redelivery delay, and the pass
  delivers each record that a later poll returns. A record that the outbox
  dead-letters does not hold back its source. The pass ends at the second
  failed delivery in a row, so an outage of the sink costs two failed
  deliveries for each pass. After a transient failure, the dispatcher calls
  `postpone`. The delay of a postponement starts at `redeliveryDelayMs`. It
  doubles for each earlier postponement of the record, with jitter, up to the
  new option `maxTransientRedeliveryDelayMs` (default 30 seconds). Before,
  the first failed delivery ended the pass. A record whose delivery failed
  with a transient failure got no delay, so it stayed at the head of the
  queue and each pass ended at it. The records of the other sources were not
  delivered until that delivery succeeded. After a counted failure, they
  waited for the next pass. More changes of the dispatcher:
  - `drainOnce` returns `"stopped"` for each pass in which a delivery failed,
    also when the pass delivered every other record.
  - One failed delivery whose record waits for its redelivery delay no longer
    starts the failure backoff of the poll loop. The loop polls again after
    `pollIntervalMs`. Two failed deliveries in a row, and each failure of the
    store, start the failure backoff as before.
  - The constructor throws a `RangeError` when `redeliveryDelayMs` is above
    `maxTransientRedeliveryDelayMs`. It throws a `TypeError` when the outbox
    has `markFailed` and `deadLetters`, and no `postpone`.
  - When a tracking outbox returns a record without a valid `postponements`
    count, the dispatcher reports a `TypeError` through `onDispatchError`
    and postpones nothing.
  - When an outbox returns a record without a valid `source`, the pass ends
    before a delivery of that batch. The dispatcher reports a `TypeError`
    through `onPollError`. Before, the dispatcher did not read the source of
    a record.

  With a plain `Outbox`, the first failed delivery ends the pass as before.
- With a tracking outbox, `OutboxDispatcher` moves a record to the dead
  letters at its first permanent failure. It calls `moveToDeadLetters`, and
  `onDeadLetter` gets the dead letter. The later records of the source flow
  in the same batch. Before, a permanent failure was a failure report: with
  the default ceiling, the dispatcher delivered the record 10 times, and the
  record held back its source for 511 seconds of redelivery delays. More
  points:
  - A failure is permanent only when a custom `classifyFailure` returns
    `"permanent"`. The default classifier never returns it.
  - Two permanent failures in a row end the pass, as each two failed
    deliveries in a row do. As a result, a sink that rejects each record
    dead-letters two records for each cycle, not the backlog.
  - The constructor throws a `TypeError` when the outbox has `markFailed`
    and `deadLetters`, and no `moveToDeadLetters`.
  - With a plain `Outbox`, nothing changes.
- `DispatchTrackingOutbox` has the new required method
  `releaseClaims(records, context?)`. It ends the claims of records that a
  dispatcher claimed and did not deliver, and it counts nothing. An adapter
  that claims accepts it only for the `claimToken` of the newest claim. In an
  adapter that does not claim, such as `InMemoryOutbox`, it does nothing.
  `OutboxDispatcher` calls it at the end of a batch for each claimed record
  that it did not hand to the sink: after a failed delivery of the source, at
  the early end of a pass, and at a shutdown. Before, these records and the
  later records of their sources waited for the end of the lease. A record
  whose delivery a shutdown interrupted keeps its claim, because the sink can
  have the event. `onPollError` gets the error of a failed release, and
  `drainOnce()` then returns `"stopped"`. The
  constructor throws a `TypeError` when the outbox has `markFailed` and
  `deadLetters`, and no `releaseClaims`. The outbox contract suite has a test
  for each rule.
- `DispatchTrackingOutbox` has the new required property `claimLeaseMs`, the
  time that a claim of `getPending` lasts: `undefined` without claims, and
  `Infinity` if no clock ends a claim. `OutboxDispatcher` starts a delivery only
  if the claim covers the delivery and the storage calls after it. If not, it
  acknowledges the delivered records, releases the others, and polls again.
  Before, a batch that lasted longer than the lease reached the sink two times
  when a second dispatcher ran, also when each delivery was shorter than the
  lease. The constructor throws a `TypeError` for a tracking outbox without the
  property, and a `RangeError` for a lease that is not greater than
  `deliveryTimeoutMs` + 2 * `storageTimeoutMs`, 90 seconds with the defaults. If
  a stop of the process leaves no time for a delivery after the poll,
  `onPollError` gets a `TimeoutError` and the pass ends. The outbox contract suite has a test for the
  property.
- `DispatchTrackingOutbox.getPending` returns the new type
  `TrackedOutboxRecord`, whose `attempts` is required. Before, the type
  permitted a tracking adapter without the count, and the fault showed only
  at the first counted failure of a record. Now such an adapter does not
  compile.
- `maxDeliveryAttempts` defaults to 10 in `InMemoryOutbox` and
  `InMemoryDeadlineStore`. Before, the default was 5. With the default
  redelivery delays of `OutboxDispatcher` and `DeadlineProcessor`, work that
  always fails becomes a dead letter 511 seconds after its first attempt (409
  to 613 seconds with jitter). So an outage of a dependency that ends in that
  time moves no work to the dead letters.
- `classifyDeliveryFailure` reads seven connection codes of the platform as
  transient: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`,
  `EHOSTUNREACH`, and `ENETUNREACH`. It reads the `code` property of the error
  and of each cause, for example the cause of a failed `fetch`. Before, such a
  failure was unknown and counted against the attempt ceiling. Now it counts
  no attempt. So the work stays pending while the connection fails, and it
  does not become a dead letter. The nearest marker in the cause chain still
  decides, and `retryable: false` on an error with a connection code counts
  an attempt. Each other code stays unknown, also `ENOTFOUND`.
- `classifyDeliveryFailure` does not let `retryable: false` of a
  `RollbackError`, or of a `CommitError` with the outcome `"not-committed"`,
  decide. It reads the cause of such an error, because the error takes its
  marker from its cause. Before, a lost connection in such an error was
  unknown and counted an attempt. Now it is transient, as the same
  connection error is without the wrapper. A `CommitError` with the outcome
  `"unknown"` still counts an attempt.
- `classifyDeliveryFailure` reads the members of an `AggregateError` if no
  marker in the cause chain decides. The failure is transient if each member is transient, and
  unknown if one member is not. Before, it was always unknown. So two handlers
  of an `eventBusSink` that failed during a database outage counted an attempt,
  and one failed handler did not. An `AggregateError` with one unknown member
  still counts an attempt.
- `OutboxDispatcher` and `DeadlineProcessor` count an attempt for each failure
  that arrives at or after the end of `deliveryTimeoutMs`. Before, a sink that
  ended its own work at that time, such as `eventBusSink`, could reject before
  the timer of the worker fired. Its `TimeoutError` then counted no attempt.
- `classifyDeliveryFailure` returns `"unknown"` for an error whose nearest
  marker in the cause chain is `retryable: false`. Before, it returned
  `"permanent"`. Its return type no longer has `"permanent"`. The failure
  counts one attempt as before, and the attempt ceiling applies. The marker
  states that the error knows no safe retry. It does not state that each
  later attempt fails. Each kit error states `retryable: false` by default,
  also a `CommitError` or a `RollbackError` whose cause is a lost connection.
  As a permanent failure, such an error moves work to the dead letters at its
  first failed delivery. A custom `classifyFailure` names the failures that
  no retry can repair.
- A `DeliveryFailureClassifier` returns a `DeliveryFailureKind` or the new
  `DeliveryFailureClassification`, an object with the kind. Code that calls
  a classifier must read `kind` from an object result. A comparison of an
  object result with a kind compiles, and it is always false. So call the
  classifier through `assessDeliveryFailure`. A classifier that returns a
  kind does not change.
- `OutboxWriter` and `CommandOutboxWriter` receive the transaction:
  `add(candidates, tx)` and `endEventSources(sources, tx)`. Before, a writer had
  no way to reach the transaction that `withCommit` opened. A writer that ignores
  `tx` still compiles, and the rollback tests of its contract suite catch it.
- `OutboxWriter` has a required `endEventSources(sources)`, and so does the
  new `CommandOutboxWriter`. A custom outbox marks the head of each removed
  aggregate's source as ended and rejects a new event of an ended source.
- `DispatchTrackingOutbox` has a required `requeueDeadLetters(dispatchIds)`.
  It returns a dead letter to its commit-order place in `getPending` with a
  fresh attempt budget. A repeated `add` no longer requeues a dead letter: the
  call resolves without an error, and the event stays undelivered. So a late
  retry of a use case cannot revive it, and `INSERT ... ON CONFLICT DO NOTHING`
  stays a correct `add`. Neither the compiler nor the runtime reports an old
  `add` that was meant to requeue. The outbox contract suite also accepts an
  adapter without the `eventId` dedupe that rejects such a retry.
- `Outbox.getPending` promises the commit order within each event source, and
  the order of positions across sources. Two concurrent transactions can commit
  in the other order than their auto-increment positions, so a polling adapter
  never gave a commit order across sources. Subscribers that need an order
  across aggregates model it explicitly, as the outbox guide describes.

#### Command and query buses

- `execute` throws `UNREGISTERED_HANDLER` for a message type without a
  handler, instead of returning it through the error channel.
- The total `errorMapper` option is gone. `mapExpectedError` classifies only
  the failures it names; every other throw propagates unchanged. A mapper
  that fails throws `ERROR_MAPPER_FAILED`.
- With a concrete message map, the map entry is the result type of
  `execute` and `executeUnsafe`.

#### Entry points and platform

- The `@shirudo/ddd-kit/utils` entry point is gone; its functions and types
  come from the package root.
- `@shirudo/ddd-kit/presentation` is `@shirudo/ddd-kit/public-errors`.
- `deepOmit` and its types are no longer exported. `valueObjectEqualsExcept`
  takes a `ValueObjectEqualsExceptOptions`. `computeBackoffDelay` is no
  longer exported.
- The in-memory reference adapters come from `@shirudo/ddd-kit/testing`:
  `InMemoryOutbox`, `InMemoryEventStore`, `InMemorySnapshotStore`,
  `InMemoryDeadlineStore`, `InMemoryProjectionCheckpointStore`,
  `InMemoryIdempotencyStore`, `InMemoryLeasedIdempotencyStore`,
  `InMemoryTransactionScope`, and the `InMemoryTransactionParticipant` and
  `InMemoryTransaction` types. The root entry no longer exports them.
- `engines.node` is `>=24`, because the peer `@shirudo/base-error` 10
  requires Node.js 24. Node 20 reached its end of life on 2026-04-30.
- The peer `@shirudo/base-error` is `^10.0.0`. base-error 9 removes
  `buildLogObject()`: the kit errors contribute their declared fields
  through `buildOwnLogFields()`, at every depth of a cause chain. A subclass
  of `DomainError` or `InfrastructureError` deletes a `buildLogObject`
  override that adds only declared fields, and moves a computed field to
  `buildOwnLogFields`. A kit error has no `timestampIso` property. A `null`
  cause ends every cause-chain walk. See the migration notes of
  `@shirudo/base-error` 9. A field of a kit error that holds a cycle reaches
  the log with a cycle marker, where the kit left the whole field out. A
  field that holds a `BaseError`, for example `secondaryCause`, carries the
  log object of that error, so the redaction policy of that error holds.
  base-error 10 renames `matchError` to `matchErrorCode`, ships only an ES
  module build, and makes the redaction policy of a catalog a floor. See the
  migration notes of `@shirudo/base-error` 10.
- The repository contract suites are the v3 suites under the same names.
  Their failure messages start with "Contract violated:" and "Contract test
  skipped:".
- The stale-writer proofs of the two repository contract suites check the
  conflict itself. Its reason must be `stale_version`. Its `actualVersion`
  must be the version that the other writer committed. The rejection must be
  retryable by the nearest `retryable` marker in its cause chain. Before, the
  proofs accepted a conflict of every reason. An adapter whose version read
  answers from the snapshot of the transaction now fails the proof, and the
  message names the version read. The state-stored suite checks the stale
  remove in the same way.
- A contract suite leaves out a test that does not apply to the adapter: the
  update proofs for an append-only repository, the remove proofs for a
  repository without `remove`, and the dispatch-tracking tests for a plain
  `Outbox`. `skipped` marks only a rule that applies, but that the adapter or
  the harness does not prove. Each suite checks the declaration against the
  adapter: `updatesAreSupported` and `removesAreSupported` must say whether
  the repository has `update` and `remove`, and `failuresToDeadLetter` must
  be present exactly for a `DispatchTrackingOutbox`. A harness with a wrong
  declaration now fails, where the suite skipped tests before.
- The outbox and deadline-store contract suites prove their re-poll rules for
  a claiming adapter. The environment provides `expireClaims`, which ends
  every claim as if each lease ran out, and the harness declares
  `providesClaimExpiry: true`. The suite ends the claims before each re-poll,
  so a claiming adapter runs the tests for head stability, re-ack
  non-disturbance, attempts surfacing, the failure report for a replaced
  claim, the requeue of a pending record, and
  the reschedule race. Without the hook, those tests stay skipped, and the
  capability they name is `providesClaimExpiry`, where it was
  `non-claiming getPending` or `non-claiming due`.
- The domain state machine has its own entry point,
  `@shirudo/ddd-kit/state-machine`: `DomainStateMachine`,
  `transitionDomainState`, `canTransitionDomainState`, its errors, and its
  types. The root entry no longer exports them.
- The data of the domain state machine (context, inputs, outputs, and
  snapshots) follows the plain-data rule of the kit. A `Date`, a `Map`, and a
  `Set` are accepted now; a symbol value and a symbol-keyed property throw.
  The limits of 10,000 object nodes, 100,000 own properties, and 256 levels
  are gone.
- The root entry no longer exports `deepEqualExcept`, `freezeShallow`, and
  `IValueObject`. Use `valueObjectEqualsExcept`, and type a value object with
  `ValueObject`.

#### Names

- The kit uses the vocabulary of the established DDD and event-sourcing
  libraries. See [Names](docs/guide/migrating-to-v3.md#names).
- `vo`, `voEquals`, `voEqualsExcept`, and the type `VO<T>` are `valueObject`,
  `valueObjectEquals`, `valueObjectEqualsExcept`, and `ValueObjectOf<T>`.
- `voWithValidation` is `valueObjectOrError`, and `voValidated` is
  `valueObjectOrIssues`. The names say what a failure returns: one error
  message, or all issues in a `ValidationError`.
- `EventBusImpl` is `InProcessEventBus`.
- `EventHarvestError` is `EVENT_COLLECTION_FAILED`, and `UnenrolledChangesError` is
  `UNREGISTERED_CHANGES`. A caller
  that matches a code must change it.

### Added

#### Persistence

- `ExpectedVersionMismatchError` (code `EXPECTED_VERSION_MISMATCH`) reports
  an `update` or a `remove` whose `expectedVersion` differs from the version
  that the Unit of Work loaded. It carries `identity`, `intent`,
  `expectedVersion`, and `loadedVersion`, and it is not retryable.
  `versionAtLoad` and the `WriteExpectation` type are new exports. A call
  without an expected version throws `AGGREGATE_TRACKING` with the reason
  `expected_version_missing`.
- `assertJsonSafe(value, subject)` throws a `TypeError` that names the path when
  JSON does not keep a value exactly. An adapter that stores plain data as JSON
  calls it before it writes.
- `versionedFlush` builds a flush from the store statements. It owns the
  branches of the flush contract: a unique violation on `add` becomes
  `DuplicateAggregateError`, and a compare-and-set that matches no row
  becomes `ConcurrencyConflictError` with its reason. `VersionedWrite` and
  `MatchedRows` type the statements. A defect in a statement throws
  `INVALID_FLUSH_STATEMENT`, a wiring error that reaches the caller
  unchanged.
- `classifyConcurrencyConflict` builds the conflict of a compare-and-set
  that matched no row. It reads the stored version with the same
  `currentVersion` statement that `versionedFlush` takes, names the reason,
  and turns a read that fails into the cause. A read that returns no version
  throws `INVALID_FLUSH_STATEMENT` with the reason `no_version`.
  `versionedFlush` uses it, and a hand-written flush throws its result.
- `ConcurrencyConflictError` names the write that failed in `intent`: `add`,
  `update`, or `remove`. The unit of work sets it on every conflict that
  leaves a flush, because a flush or an event store reports only what it
  observed. It sets the intent on the conflict object itself, found by its
  code in the cause chain, so a conflict that the flush wraps gets it too,
  and `mapError` receives the error
  that the flush threw. A conflict that `mapError` returns gets the intent as
  well. A conflict outside a unit of work has `intent: null`.
- `defineRepository` accepts an append-only port with `appendOnly: true`,
  for a fact that the domain never changes after `add`.
- `TransactionalOptions.onAttemptStart`. `RetryingTransactionScope` calls it
  before each attempt, and `UnitOfWork.run` labels a failure by the attempt
  that raised it. A retry that cannot open its transaction reaches the
  caller unchanged. The facade of a failed attempt closes before the retry
  waits. A repository factory that throws counts as a failed attempt, so
  `RollbackError` keeps its error when the rollback fails too. A custom
  retrying scope passes the options on unchanged, or `run()` cannot see its
  attempts.
- `TransactionalOptions.onNotCommitted`. A scope calls it with the callback and its
  result when the callback resolved and its transaction surely did not commit.
  Only this call releases a leased idempotency key after a failed commit. An
  error cannot do it, because it does not tell which transaction it is about.
- `nearestRetryableMarker(error)` returns the `retryable` marker of the
  nearest error in the cause chain that states one, or `undefined`. It is
  the rule of `RetryingTransactionScope`. A custom `isRetryable` calls it to
  keep the default and add driver codes.
- A violated port constraint or wiring constraint is one compiler error that
  names it. A port whose `add`, `update`, or `remove` returns a value, for
  example a promise, is such a violation, and so is an adapter type that
  defines one of them. The runtime checks the definition
  and the adapter and throws `INVALID_REPOSITORY_DEFINITION`,
  `INVALID_REPOSITORY_ADAPTER`, `AGGREGATE_TRACKING`, or
  `REPOSITORY_ERROR_MAPPING_FAILED`. `defineRepository` throws a
  `TypeError` for a persistence model without its members and for a
  lifecycle flag that is not a boolean. `AGGREGATE_TRACKING` has the
  reasons `registered_during_flush` and `identity_already_tracked`, and it
  names the operation that failed.
- `SnapshotModel` with `defineSnapshotModel`, `captureAggregateSnapshot`, and
  `reconstituteAggregateFromSnapshot`. The `SnapshotStore` port and
  `InMemorySnapshotStore`, with an optional LRU bound and a time to live. A
  captured snapshot is deep-frozen.
- `SnapshotStore.endSnapshots(identity)` removes the snapshot of a removed
  aggregate and ends its identity. A save that lands after the removal stores nothing,
  so it cannot bring back the state of the removed aggregate. Use
  `endSnapshots` for a removed aggregate and `delete` to discard an unusable
  snapshot. The contract suite checks both. See
  [Domain deletion versus physical removal](docs/guide/repository.md#domain-deletion-versus-physical-removal).
- `readStreamPages` reads a stream in bounded pages toward the head that it
  pins on the first page. `reconstituteAggregateFromStreamPages` replays the
  pages and checks that the replay ends at that head. `pinTargetVersion`
  gives the window decision as a pure function. A point-in-time read passes
  `toVersion`. `InvalidEventStreamPageError`, `ReplayTargetMismatchError`,
  and `ReplayRejectedError` name the failures.
- Contract suites in `@shirudo/ddd-kit/testing`:
  `createRepositoryContractTests`, `createEsRepositoryContractTests`,
  `createEventStoreContractTests`, `createSnapshotStoreContractTests`, and
  `createReplayableStreamPagesContractTests`, with
  `createReplayableStreamPages` for a replay test without a store. The
  types `ContractTest` (one test of any suite),
  `DeadlineStoreContractPayload`, and `SnapshotStoreContractState` (the data
  that the deadline and snapshot suites store) are exported too.
- `Specification<T>` and `specification(name, predicate)` name executable
  domain criteria with `and`, `or`, and `not`.
- The in-memory stores accept fail-loud capacities, and a store beyond its
  capacity throws `InMemoryCapacityExceededError`.
- `InMemoryTransactionScope` gives the in-memory stores a rollback, for tests
  that roll back or retry. Every in-memory store implements
  `InMemoryTransactionParticipant`. A registered store undoes the writes of a
  failed attempt, and a store that is not registered keeps its behavior. The
  scope runs one transaction at a time, and a queued transaction stops
  waiting when its abort signal fires. A store belongs to one scope. While a
  transaction is open, outbox `getPending`, deadline `due`, and checkpoint
  `hasReached` read only committed writes. A rollback of an idempotency
  store undoes the writes of `claim` and `complete`; the lease operations of
  the leased store keep their writes on every other key. The in-memory references pass the rollback tests of the outbox, deadline, and
  checkpoint contract suites.
- `childRowChanges` compares the baseline rows of one child table with its
  current rows. It returns the rows to insert, to update, and to remove.
  `updatedBaseline` holds the baseline row of each updated row, in the same
  order. A
  row has a key of the type `ChildRowKey`: one string, number, or bigint, or
  a tuple of these. The type of each part belongs to the key, so `1`, `"1"`,
  and `1n` are three keys. The default row equality is the structural
  equality of the package, and the `equals` option replaces it. Two rows of
  one row list with the same key throw the wiring error
  `DUPLICATE_CHILD_ROW_KEY`. A key that is `undefined`, `NaN`, an object, or
  an empty tuple throws `INVALID_CHILD_ROW_KEY`. Both errors name the table.
  `KitErrorCode` and `KitWiringErrorCode` list the two codes.
- `relationalPersistence<Aggregate, Tx>()({ rows, root, children })` gives
  the `persistence` and the `flush` of a repository definition for an
  aggregate that a root row and the rows of its child tables store. Spread
  the result into `defineRepository`. `rows` maps the aggregate to its rows.
  `root` holds the statements of `versionedFlush`. `children` holds one entry
  for each child table, by the name of the table: a `key`, an `insert`
  statement, a `remove` statement, and optionally an `update` statement and
  a row equality. A child statement receives all rows of one kind in one
  call, and it never receives an empty list.
  - A child table names with `references` the child tables that its foreign
    key points to. `references` holds one function for each of these
    tables, by the name of the table. The function gives the key of the
    referenced row. For a row that references no row, it gives `null` or
    `undefined`. The reference order places a table after each table that
    it references. Of the tables that can come next, the table with the
    smallest name comes next. The order of the properties of `children` has
    no effect.
  - An add runs the root insert, then the child inserts in reference order.
    An update runs the root update, then the child removes of each table
    that no table references, in reverse reference order. Then, for each
    table in reference order, it runs the child update and the child
    insert. Then it runs the child removes of each table that another
    table references, in reverse reference order. A changed row can thus
    reference a row that the same write inserts, and it can leave a row
    that the same write removes. A removed row of a referenced table
    keeps its unique values until the update ends. A remove runs the root
    lock, then the child removes in reverse reference order, then the
    root remove. The root update runs for an empty change set too. If it
    matches no row, no child statement runs. A remove of a definition
    without a root `remove` statement runs no child statement.
  - A table without an `update` statement replaces a changed row: the flush
    removes the baseline row and inserts the current row. A remove statement
    receives the rows as they were at the baseline.
  - `removalCascade: "schema"` on a child table skips its remove statement
    when the repository removes the aggregate. The foreign key of the table
    must then have `ON DELETE CASCADE`. The default is `"definition"`.
  - `root` takes one more statement, `lock`. It locks the root row where
    the stored version equals `write.expectedVersion`. It writes nothing,
    and it returns the count of rows that it matched. In PostgreSQL, it is
    a `SELECT ... FOR UPDATE`. A remove runs the lock before the first
    child remove. A concurrent update and remove of one aggregate then do
    not end in a deadlock. If the lock matches no row, the flush throws
    `ConcurrencyConflictError` and runs no child statement. If the lock
    returns no row count, the flush throws `INVALID_FLUSH_STATEMENT`, and
    `details.statement` is `"lock"`. If the aggregate has no child row to
    remove, the flush does not run the lock.
  - A definition with a root `remove` statement and a child table with the
    `removalCascade` `"definition"` must have `lock`. Without it, the
    definition throws a `TypeError` when it is built.
  - The definition throws a `TypeError` when it is built for a
    `references` that is no plain object, for an entry of `references` that
    is no function, for a reference to a table that `children` does not
    have, for references that form a cycle, for a referenced table without
    an `update` statement, and for an unknown `removalCascade` value. The
    compiler rejects a reference to an unknown table, a table that
    references itself, and a function of `references` whose result is no
    key.
  - `isDuplicateIdentity` classifies the errors of the root insert only. The
    error of a child statement reaches `mapError` unchanged.
  - The `update` statement and the `remove` statement of a child table
    return the count of the rows that they matched. The `insert` statement
    returns no value. If the count is not the count of the rows that the
    statement received, the flush throws the wiring error
    `CHILD_ROW_COUNT_MISMATCH` and runs no later statement. `details` names
    the table, the statement, the expected count, and the received value.
    `mapError` does not receive the error. `KitErrorCode` and
    `KitWiringErrorCode` list the code.
  - The `persistence` checks each reference of a current row. If the
    function of `references` gives a key that no current row of the
    referenced table has, the change set names the reference in
    `missingReferencedChildRows`. An entry has the type
    `MissingReferencedChildRow`. It holds the table and the key of the row,
    the referenced table, and the referenced key. The flush of an add or of
    an update then throws the wiring error `MISSING_REFERENCED_CHILD_ROW`
    and runs no statement. `details` names the aggregate, the intent, both
    tables, both keys, and the count of the entries. `mapError` does not
    receive the error. For a reference that the kit checks, a foreign key
    with `ON DELETE CASCADE` thus cannot remove a row that the aggregate
    holds. The kit does not check a reference whose function gives `null`
    or `undefined`. A remove does not read the list, and a capture calls no
    function of `references`. An aggregate with such a reference can thus
    load, and the repository can remove it. If a function of `references`
    returns a value that is no key, the `persistence` throws
    `INVALID_CHILD_ROW_KEY`, and `details` names both tables. That error
    comes for each write, also for a remove. `KitErrorCode` and
    `KitWiringErrorCode` list the new code.
  - The root statements read the change set from `write.changes.value`.
    `root` is the current root row. `rootChanged` is `true` for a new
    aggregate and for a changed root row. `children` holds the row changes
    of each child table. `baselineChildren` holds the rows of each child
    table at the baseline.
  - The `persistence` checks the result of `rows` on each call. `rows` can
    give no root row, no array for a child table, or the rows of a table
    that `children` does not declare. The `persistence` then throws the
    wiring error `INVALID_RELATIONAL_ROWS`. `details.reason` names the
    fault, and `details.table` names the table. `KitErrorCode` and
    `KitWiringErrorCode` list the code.
  - The flush reads only a change set that the `persistence` of the same
    definition derived. A change set of another model has no root row, no
    `children`, no `baselineChildren`, no entry of a child table, or no
    `missingReferencedChildRows`. The flush then throws the wiring error `INVALID_RELATIONAL_CHANGE_SET` and
    runs no statement. `details.missing` names the absent part.
    `KitErrorCode` and `KitWiringErrorCode` list the code.
  - The section "A root row and child tables" of the repository guide shows
    the definition and states its limits. `examples/relational-persistence`
    holds the code of the guide.

#### Aggregates and events

- `defineDomainEvent(type, { payload, schemaVersion })` pairs an event type
  with a Standard Schema, for example a zod, valibot, or arktype schema, and
  `DomainEventOf<typeof definition>` names its event. `createEvent`,
  `createDomainEvent`, `DomainEventFactory.create`, and
  `createStampedDomainEvent` take a definition in place of the type. The
  schema output is the payload: the kit copies it under the plain-data rule
  and freezes the copy. A failed schema throws
  `DomainEventValidationError` with the code `EVENT_PAYLOAD_INVALID` and the
  issues. Its message names only the paths of the issues, because a validator
  message can embed the rejected value. A schema that returns a Promise
  throws `EVENT_PAYLOAD_SCHEMA_ASYNC`. If that Promise rejects, the
  rejection has a handler and does not end the process.
  Use strict object schemas: a plain `z.object` drops unknown keys without an
  error. The kit copies the Standard Schema types and adds no dependency.
- The root entry exports the types `Fold` and `CreateEventOptions`. A
  `Fold<State, Event>` takes the event type and fits an entry of
  `EventSourcedAggregate.folds`. `CreateEventOptions` holds what
  `createEvent` takes: the payload schema version.
- `createDomainEventFactory({ eventIdFactory, clock, source })` and the frozen
  `defaultDomainEventFactory`. `eventStampFactory` and `stampOptions` let the
  commit stamp the pending events. `stampPendingEvents` accepts shared stamp
  options for a batch. `createStampedDomainEvent` builds an event whose
  identity and time the caller owns.
- `AggregateConfig.maxPendingEvents` limits the pending list with
  `PENDING_EVENT_LIMIT_EXCEEDED`. `DUPLICATE_EVENT_ID` and
  `REENTRANT_EVENT_RECORDING` protect the recording.
- `EntityConfig.trustInitialState`, `copyPlainData`, `toVersion`, and
  `reconstituteAggregateFromHistory`.
- `DomainEventValidationError` and `SnapshotTimeValidationError` carry a
  `code` and a `field`.
- `isDomainErrorLike`, `isInfrastructureErrorLike`, and `isWiringErrorLike`
  recognize the error families by class or by their `category` field.
- One copy of the kit per process. An aggregate, an entity, an event, an
  event definition, a value object, or a repository definition that a second
  loaded copy built throws `DUPLICATE_KIT_COPY` at the first lookup that fails. Declare the kit as a
  peer dependency of an adapter package. The kit keeps no registry on
  `globalThis`.

#### Messaging and delivery

- `createTransactionScopeContractTests` proves a `TransactionScope` adapter:
  commit, rollback, and the failure of the callback in the cause chain. With
  the optional fixture `loseNextCommitReply`, it fails a scope that marks a
  commit without a reply as retryable, states that nothing committed, calls
  `onNotCommitted` for a commit that can be durable, or runs
  the callback again. With `wrap`, it checks that a wrapping scope passes the
  transactional options on.
- `OutboxDispatcher` delivers the outbox to an `OutboxSink` at least once,
  with bounded retries, dead letters, required observers, and a shared
  `classifyFailure` policy. `eventBusSink` delivers to the in-process bus.
  `outboxWriterAcceptingEventLoss()` names a setup without delivery
  reliability. `createOutboxContractTests` proves an outbox adapter.
- `classifyDeliveryFailure` is the default rule of the `classifyFailure`
  policy. A custom classifier calls it for each error that it does not name,
  and a worker of an external job queue uses it to decide between a retry and
  a dead letter.
- `classifyFailure` of `OutboxDispatcher` and `DeadlineProcessor` can give
  the redelivery delay. It returns a `DeliveryFailureClassification`: an
  object with the kind and `redeliveryDelayMs`, for example the time of a
  `Retry-After` header. That delay is a minimum. The worker uses the
  larger value of it and the delay that it computes, and it adds no jitter
  to the delay of the classifier. A value above `maxRedeliveryDelayMs`
  becomes that ceiling, after a transient failure too. If the value is not
  a finite number of at least `0`, the kind stays,
  the computed delay applies, and the observer gets a `classifierError`.
  An outbox without dispatch tracking cannot store the delay, so the delay
  has no effect there.
  `DeliveryFailureAssessment` has the delay of the classifier in
  `redeliveryDelayMs`. See
  [Dispatch Tracking And Dead Letters](docs/guide/outbox.md#dispatch-tracking-and-dead-letters).
- `classifyFailure` can pause the worker. With `pausesWorker: true` next to
  `redeliveryDelayMs`, `OutboxDispatcher` and `DeadlineProcessor` deliver
  nothing until the delay ends. Without it, a receiver that limits the rate
  still gets the other due deliveries during the time that it named. A
  `drainOnce` call during the pause resolves with the new result `"paused"`.
  The worker keeps the pause in memory. See
  [Pause for a throttled receiver](docs/guide/outbox.md#pause-for-a-throttled-receiver).
- `assessDeliveryFailure(error, classifier?)` applies a classifier and never
  throws. It returns a `DeliveryFailureAssessment` with the kind, the valid
  redelivery delay of the classifier, and a `classifierError` for a
  classifier that throws or returns an invalid value. The worker of an
  external job queue uses it to call a `DeliveryFailureClassifier`.
- `withCommit` composes every event into an `EventCommitCandidate`, and the
  outbox persists a `CommittedDomainEvent` with a gap-proof `CommitPosition`.
  The events of one commit of a state-stored aggregate share the version of
  the commit and differ in `commitSequence`. Each event of an event-sourced
  aggregate carries its stream position, with `commitSequence: 0` and
  `commitSize: 1`. A replay from the event store composes the same position,
  so a projection that was rebuilt from the event store skips the outbox
  records that were pending at the rebuild. The outbox and the
  event-sourced repository contract suites prove it.
  `withCommit` ends the event source of every removed aggregate through
  `endEventSources`, and the outbox then rejects a new event of that
  source. With an outbox that keeps source heads, an aggregate created
  again under a removed identity fails loud when the removed aggregate
  committed events and the new one commits events. `InMemoryOutbox`
  implements it. Registered with an `InMemoryTransactionScope`, it undoes a
  rolled-back end. It still dedupes a retry at the source head after the
  receipt of the event expired, independent of its place in the batch.
- `IntegrationMessage` is the JSON-safe broker contract, with
  `createIntegrationMessage`, `encodeIntegrationMessage`,
  `decodeIntegrationMessage`, and `integrationMessageToCommittedEvent`.
  `correlationId`, `conversationId`, and `causationId` are headers of the
  envelope.
- A process manager routes commands through a transactional command outbox:
  `PublishedCommand`, `CommandOutboxWriter`, `routeEventsToCommandOutbox`,
  and `createCommandOutboxContractTests`.
- `InProcessEventBus` reports handler failures, aborted publications, and
  accumulating subscriptions through optional observers. It bounds one
  publish chain with `maxPublishDepth` and `PUBLISH_DEPTH_EXCEEDED`. A
  handler receives its chain as `context.publishChain` and passes it on as the
  `publishChain` option of `publish`, `withCommit`, or `UnitOfWork.run`.
  `createEventBusContractTests` proves an implementation of the port.
- An observer bundle of `OutboxDispatcher`, `DeadlineProcessor`, or
  `InProcessEventBus` can be a class instance. The kit calls each observer
  on its bundle, so a method can use `this`.
- `ExecutionContext` carries a `signal` and a `deadlineAt` to delivery
  handlers, and every delivery has a default bound of 30 seconds.

#### Application

- `CommandBus`, `QueryBus`, `ICommandBus`, and `IQueryBus` accept a type map
  that is declared as an interface. The type map constraint is `object`, and
  `Record<string, unknown>` stays the default.
- Command idempotency: `withIdempotentCommit` over one of two ports. The
  transactional `IdempotencyStore` has only `claim` and `complete`. The
  `LeasedIdempotencyStore` adds leased claims with `renew`, `confirm`,
  `abandon`, and `reconcile`, and its dependency type requires
  `reconcileIdempotency`. Each port has an in-memory reference
  (`InMemoryIdempotencyStore`, `InMemoryLeasedIdempotencyStore`) and a
  contract suite (`createIdempotencyStoreContractTests`,
  `createLeasedIdempotencyStoreContractTests`). The leased suite calls
  `abandon`, `confirm`, `renew`, and `reconcile` with a stale receipt while a
  successor owns the key, and fails an adapter that finds the record by the
  key alone. The transactional suite proves that a claim is atomic for
  concurrent claimers when the harness declares `providesOverlappingRuns`:
  a claim of a key that an open transaction holds never claims the key again.
- `IdempotentUnitOfWork` runs a use case with repositories at most one time
  for each idempotency key. `run(request, work, options)` claims the key,
  runs the work, and stores its outcome in the transaction of the write. A
  run of a completed key returns the stored outcome and calls neither the
  work nor a repository factory. The deps type is `IdempotentUnitOfWorkDeps`
  for a transactional store and `LeasedIdempotentUnitOfWorkDeps` for a leased
  store. A failure of the store before the commit reaches the caller unchanged.
  So a lost lease is an `IdempotencyClaimLostError`, and the client can send
  the request again with the same key. See
  [With a unit of work](docs/guide/idempotency.md#with-a-unit-of-work).
- Projections: the `ProjectionCheckpointStore` port, the `Projector` runner,
  `InMemoryProjectionCheckpointStore`, `projectionFromHandlers`, and
  `createProjectionCheckpointStoreContractTests`. The projector rejects a gap
  or a changed receipt before it applies an event.
- Durable deadlines: the `DeadlineStore` port, `DeadlineProcessor`,
  `InMemoryDeadlineStore`, and `createDeadlineStoreContractTests`. A deadline
  has the address `(processName, key)`: the name of the waiting process and
  the instance. A deadline whose delivery failed delays only itself. The
  processor postpones it with `DeadlineStore.postpone`, delivers the other due
  deadlines in the same pass, and keeps its poll interval. The postponement
  starts at `redeliveryDelayMs` (default 1 second). After a counted failure, it
  doubles for each earlier attempt of the deadline, with jitter, up to
  `maxRedeliveryDelayMs` (default 1 hour). After a transient failure, it doubles
  for each earlier transient failure, up to `maxTransientRedeliveryDelayMs`
  (default 30 seconds). So a deadline does not wait for up to 1 hour after an
  outage. The store counts the postponements of each incarnation, and
  `DueDeadline.postponements` returns the count. The loop keeps the poll
  interval also when a postponement ends while a pass runs. The failure
  backoff of the processor reacts to a failure of the store or of the clock,
  not to a handler failure. After a permanent failure, the processor moves the
  deadline to the dead letters with `DeadlineStore.moveToDeadLetters`,
  whatever its attempt count. The constructor of the processor throws a
  `TypeError` when the store lacks a method that the processor calls.
- `domainErrorToResult` turns the listed `DomainError` classes into `Err` and
  rethrows everything else.
- `DUPLICATE_HANDLER_REGISTRATION` names a second handler for one message
  type on a bus.
- A state-stored and an event-sourced checkout process manager in
  `examples/saga`.

#### Money

- The `@shirudo/ddd-kit/money` entry point. `Money` is exact, frozen plain
  data with a bigint amount in minor units, a currency, and a scale. The
  operations are exact only: add, subtract, negate, and lossless rescale. The
  kit ships no rounding. `parseMoneyInput` accepts a decimal string exactly or
  rejects it. `createMoneyFactory` binds a currency scale resolver that the
  consumer supplies. `MoneyDto` and the snapshot bridge cross JSON and
  calculation libraries. The `try*` parsers return a `Result`.
- The money errors have two owners. A value from outside that is not valid
  gives the `DomainError` `INVALID_MONEY`, with status 422. A defect of the
  application gives a `KitWiringError`, with status 500:
  `INVALID_MONEY_SCALE`, `INVALID_MONEY_ARGUMENT`, or
  `MONEY_SNAPSHOT_LIMIT_EXCEEDED`. So a broken currency table raises an alert
  and does not blame the client. `currencyScaleFromRecord` rejects such a table
  when you create the resolver. See
  [Errors](docs/guide/money.md#errors).

#### Public errors

- `createKitPublicErrors()` builds a public error catalog of the kit codes,
  which the consumer extends at the composition root. `toPublicErrorView`
  accepts a `catalog` option, and it reports a failure of that catalog to the
  `onCatalogError` observer before it falls back to the generic view.
- `issueMessages` of `createKitPublicErrors` and `toProblemDetails` adds the
  message of each validation issue to `details.issues`.
- `createKitPublicErrors()` maps `EXPECTED_VERSION_MISMATCH` to status 409
  without a retry hint.
- `createKitPublicErrors()` maps six more kit codes, which gave
  `INTERNAL_ERROR` with status 500 before. `IDEMPOTENCY_IN_FLIGHT`,
  `INVALID_DOMAIN_TRANSITION`, and `DOMAIN_TRANSITION_GUARD_REJECTED` give 409.
  `IDEMPOTENCY_KEY_REUSE` gives 422. `IDEMPOTENCY_CLAIM_LOST` and
  `IDEMPOTENCY_RECONCILIATION_REQUIRED` give 503. `IDEMPOTENCY_IN_FLIGHT` and
  `IDEMPOTENCY_CLAIM_LOST` carry `retryable: true`. If you registered one of
  these codes yourself with `registerByCode`, remove that call: a second
  registration of a code throws. The
  [table of the public codes](docs/guide/result-vs-throw.md#public-error-views)
  gives the reason for each status.

#### Documentation and tooling

- `examples/error-responses` shows the HTTP response for an error, with the
  status of the catalog for each code. The guide about errors renders it. It
  maps an error by its code, and no longer by its family.
- `examples/conflict-handling` shows the two kinds of write. A rename states
  the version that the editor saw, and a stock reservation states
  `versionAtLoad` and retries. The concurrency guide renders both handlers.
- `SECURITY.md` maps the security boundaries of the kit: what reaches a
  client, what reaches a log, the checks for untrusted input, and the known
  gaps. It names GitHub private vulnerability reporting as the channel.
- The docs build fails when a public signature names a type that no entry
  exports. typedoc treats its validation warnings as errors.
- The API docs cover every entry point: `@shirudo/ddd-kit`, `/testing`,
  `/http`, `/public-errors`, `/state-machine`, and `/money`. Each entry is
  one module, named by its import path.
- `STABILITY.md` states the stability policy from 3.0.0: what the stable API
  is, what counts as a breaking change, the deprecation rule, the runtime
  support, and that only the newest major version gets releases.
  `@shirudo/ddd-kit/state-machine` and `@shirudo/ddd-kit/money` are
  experimental: a minor release can change them in a breaking way.
- New guides: command idempotency, deadlines, money, sagas, and the v3
  migration guide.
- The guide "Job Queues" states the boundary between the kit and a job queue.
  It shows the wirings with pg-boss: a job that starts a poll loop, a sink
  that sends each event as a job, a drain job in the write transaction, a
  worker that runs a use case from a message, and a transport that sends each
  command of a saga as a job. The tests of the Postgres package run each
  wiring against PostgreSQL and pg-boss.
- CI runs the whole test suite in Bun and imports the packed package there.
- CI runs the package in Cloudflare `workerd` and in the Vercel Edge Runtime,
  and it builds the documentation.
- Mutation testing for the aggregate, the event store, and the money module,
  and property-based tests for the money laws.

### Removed

- The hand-curated `LLM.md`. The documentation build derives `llms.txt` and
  `llms-full.txt` from the guides. The package never contained the file.

### Fixed

- The command idempotency guide used the raw `Idempotency-Key` header as the
  key. The JSDoc of `IdempotentCommitRequest.key` listed a client-supplied
  header as a key. A raw header puts all clients into one key space, so one
  client can replay or block the request of another client. The guide and
  the JSDoc now qualify a client key with the command name and the
  authenticated actor. If you copied the earlier example, qualify your key
  the same way. The store finds a record only under the exact key text. A
  retry of a request from before the switch therefore finds no record and
  runs the command again. Switch only when no retry of an earlier request
  can still arrive. If your key already holds a command name, keep that
  name. For example, keep `edge.confirm-order.v1` of the earlier edge
  runtimes guide, because a new name changes every key.

- A `drainOnce` call of `OutboxDispatcher` or `DeadlineProcessor` during a
  pass of the same instance no longer takes the answer of that pass. Before,
  the call got `"drained"` although the pass made its last read before the
  call, so a record that a commit stored between the two stayed pending
  until a later call. Now the call waits for the next pass, which starts when
  the pass in flight ends. All the calls that arrive during one pass share
  the next pass, so a burst of calls costs one more pass. Such a call
  resolves later than before.
- `OutboxDispatcher` ends a pass when `getPending` returns a record that the
  same pass already acknowledged, and reports
  `AcknowledgedRecordPendingError` (code `ACKNOWLEDGED_RECORD_PENDING`) to
  `onPollError`. Before, an acknowledgement that removed nothing, or a read
  that lagged behind it, made the pass deliver the same records again in a
  loop without backoff.
- A command message and an integration message accept negative zero and
  store it as `0`. Before, `Math.round(-0.4)` or `0 * -5` in a payload threw,
  although the kit's equality treats `-0` and `0` as equal.
- `routeEventsToCommandOutbox` drops an invalid trace context and keeps the
  command. Before, a malformed `traceparent` or `tracestate` threw
  `InvalidCommandMessageError` inside the transaction, so an observability
  header failed the business write. An invalid `traceparent` drops both
  fields, as W3C Trace Context tells a receiver. An invalid `tracestate`
  drops only itself, and a kept one is stored without empty list-members.
- The default delivery classifier of `OutboxDispatcher` and
  `DeadlineProcessor` takes the nearest `retryable` marker in the cause chain.
  Before, a deeper `retryable: true` won over an outer `retryable: false`, so
  the failure counted no attempt.
- `OutboxDispatcher` counts the expiry of its own `deliveryTimeoutMs` as a
  failed attempt, as `DeadlineProcessor` already did. Before, the default
  classifier called the timeout transient. A record that made the sink hang
  then never reached the dead letter, and it blocked every later record. The
  deadlines guide now states the rule of the processor correctly.
- `withIdempotentCommit` keeps a staged outcome when the commit itself fails,
  unless the scope calls `onNotCommitted` for that transaction. Before, it
  released the outcome on a leased store, and the retry ran the command a second
  time, although the failed commit could have written its
  effect. The key now answers `IdempotencyInFlightError` until the lease
  expires, and then `reconciliation-required`. A leased store therefore needs
  `reconcileIdempotency`, and its dependency type requires the callback.
- `withIdempotentCommit` passes the options of `registerSaved` and
  `registerRemoved` to `withCommit`. Before, it dropped `expectedVersion`, so
  a second registration of the same aggregate with a contradicting OCC
  baseline passed without an error.
- `InMemoryOutbox.add` rejects a malformed candidate with
  `EVENT_COLLECTION_FAILED`: a part that is not an object, an `eventId` or `type`
  that is not a string, a source field that is
  not a string, or a position that is not a valid commit position. The message
  names the event, the field, and the value. Before, such a candidate could
  reach the outbox state, and a `NaN` position broke the order of its source.
- The plain-data copy of the kit accepts a structured clone in the Vercel
  Edge runtime, whose objects carry the `Object.prototype` of another realm.
  Before, the checks took every cloned plain object for a class instance, and
  a snapshot restore from `InMemorySnapshotStore` failed there. The edge
  smoke now checks a clone and an event-store append.
- `UnitOfWork.run` also closes the repository facades of an attempt whose
  step after the work failed, for example the outbox write, before a retry
  waits. A leaked write then gets `TRANSACTION_CLOSED`. Before, it got
  `AGGREGATE_TRACKING` with the reason `registered_during_flush`.
- `InMemoryEventStore.append` writes all of a batch or nothing, and it stores
  only plain data. It copies each event under the plain-data rule of the
  event constructors. An event outside the rule rejects with a `TypeError`
  that names the event index and the stream. Examples are a function, a class
  instance, an accessor, an `Error`, and a hidden or symbol-keyed property. A
  batch entry that is not an object, for example `null`, rejects too. Before,
  the store dropped the prototype of a class instance, ran accessors, and
  could keep part of a failed batch.
- `decodeIntegrationMessage` rejects each body that
  `integrationMessageToCommittedEvent` cannot map. Before, it accepted a blank
  `messageId`, `type`, `aggregateType`, or `aggregateId`, and a `version` that
  is no safe integer. The mapper then threw a `DomainEventValidationError`, so
  a consumer that parks an `InvalidIntegrationMessageError` missed the body,
  and the broker could deliver it again without end. A blank relationship id
  and a position that is no safe integer are invalid too. So is an
  `occurredAt` outside the years 0 to 9999 in UTC: before, the encoder wrote
  such a time, and the decoder rejected it.
  `createIntegrationMessage` and `encodeIntegrationMessage` apply the same
  rules.
- The options and dependencies of the kit can be a class instance with
  methods. Before, the kit called many of these methods without the instance
  as `this`, and the failure was often silent. A `RetryPolicy` with an
  `isRetryable` method never retried, and its `onRetry` method saw no retry.
  The `onPersisted`, `onPersistError`, and `onPublishError` methods of a
  `UnitOfWork` or a `withIdempotentCommit` stayed silent or were lost. The
  fix also covers `OutboxDispatcher`, `DeadlineProcessor`, `CommandBus`,
  `QueryBus`, `createDomainEventFactory`, `createMoneyFactory`,
  `projectionFromHandlers`, `childRowChanges`, `versionedFlush`,
  `relationalPersistence`, and the clocks of the in-memory stores.
  `defineRepository` still needs a plain object literal, and it throws for a
  class instance.
- `UnitOfWork` and `IdempotentUnitOfWork` accept a new `run()` on the same
  instance as soon as the transaction of the earlier run ended. Before, the
  instance stayed blocked while `onPersisted` and the event bus ran. An event
  handler that wrote a follow-up through the same instance got
  `NESTED_UNIT_OF_WORK`, and the first `run()` still resolved. The follow-up
  was lost, and only `onPublishError` or `onPersistError` reported it. A
  `run()` while the transaction is open still throws `NESTED_UNIT_OF_WORK`.
  A shared instance runs only one follow-up at a time, so construct one
  `UnitOfWork` per event handler. The guide gives the reasons.
- `UnitOfWork.run` reports a failed rollback as `RollbackError` also when a
  step after the work failed inside the transaction, for example the outbox
  write. Before, it reported a `CommitError` whose cause was the rollback
  failure, and the outbox failure was lost. The `RollbackError` keeps the
  failure inside the transaction as its cause and the scope's error as
  `rollbackCause`.
- A `CommitError` no longer says that the transaction did not commit when
  the kit cannot know it. The new field `commitOutcome` is `"not-committed"`
  or `"unknown"`. It is `"unknown"` when the scope rejects after the work
  completed and does not state how the commit ended, for example when the
  connection fails after the scope sent the commit. The message then says
  that the writes can be durable. Before, each `CommitError` said that the
  transaction did not commit and invited a retry, which can run a command a
  second time. A `TransactionScope` states the outcome with a
  `commitOutcome` property on an error in the cause chain of its rejection.
  Without it, the outcome is `"unknown"`, also for a retryable rejection:
  `retryable` recommends a new attempt and does not prove a rollback. The new
  type `CommitOutcome` names the two values.
  See [The commit outcome](docs/guide/unit-of-work.md#the-commit-outcome).
- `CommitError` and `RollbackError` take `retryable` from their cause.
  Before, each stated `retryable: false`. So the `OutboxDispatcher` and the
  `DeadlineProcessor` counted an attempt when a sink or a handler ran a unit
  of work that lost a retryable conflict, and such a delivery could reach
  the dead letter. A `CommitError` is retryable only when its
  `commitOutcome` is `"not-committed"` and the nearest `retryable` marker
  of its cause is `true`. A `RollbackError` is retryable when the nearest
  marker of the failure inside the transaction is `true`.
- `EventSourcedAggregate.apply` throws `REENTRANT_APPLY` when
  `validateEvent`, a fold, or `validateState` calls `apply()` on the same
  aggregate. Before, a fold that applied a second event recorded that event
  ahead of its cause and lost its state change. The commit succeeded, and
  every later load threw `UNREPLAYABLE_AGGREGATE`. Apply both events in
  sequence in the domain method.
- An own `"__proto__"` key in an entity state, or in event metadata passed to
  `mergeMetadata` or `copyMetadata`, throws `PROTOTYPE_POLLUTION`. Before,
  the state copy replaced its prototype, and the key vanished.
- A value object accepts a nested value object again. Version 2.2.0 rejected
  it as a class instance.
- `deepFreeze` keeps a global or sticky `RegExp` usable. Before, a match on a
  frozen pattern threw.
- A `deepFreeze` that throws, for example on a failing getter, leaves no
  object marked as frozen. Before, a later `deepFreeze` stopped at such an
  object, and the object stayed open without an error.
- `deepOmit` keeps non-enumerable own string properties, and its
  `ignoreKeyPredicate` receives a stable path. `deepEqual` compares an opaque
  object, for example a generator or a `WeakRef`, by identity.
- A throwing retry classifier in `RetryingTransactionScope` no longer
  replaces the transaction error.
- A time option that a timer waits for throws a `RangeError` unless it is a
  finite number from 0 to 2147483647 milliseconds. Before, a larger value
  fired the timer after about 1 ms. `EventBus.once` checks its `timeoutMs`
  too.
- `toPublicErrorView` degrades to the fallback view on any throw, and it no
  longer trusts a duck-typed `publicIssues()` method.
- `analyzeDomainMachineDefinition` honors a prepared definition. The domain
  state machine validates its defensive copy, and the outcomes of
  `transitionDomainState` are frozen.
- The `Entity` constructor and `setState` copy, freeze, and validate in the
  same order. An array state keeps its non-index keys.
- A state-stored aggregate checks the aggregate identity of an event. Before,
  it recorded an event of another aggregate, and `withCommit` published it.
- `InMemoryEventStore.append` costs the size of the batch, not of the stream.
  `InMemoryOutbox.getPending(limit)` stops at the limit.
- The concurrency guide and the JSDoc of the conflict reason
  `version_unchanged` offered a retry of that reason through `isRetryable`,
  for an adapter whose version read answers from the snapshot of the
  transaction. The repository contract suites reject that adapter. The two
  texts now state one rule: the version read must read the current row, for
  example with a locking read.
- An `add` with a taken business key, for example an email address, no longer
  becomes `DuplicateAggregateError` with an id that no aggregate has.
  `versionedFlush` and the root statements of `relationalPersistence` take
  `isDuplicateIdentity` in place of `isDuplicate`. It tells only if the
  identity already exists. The violation of another unique constraint reaches
  `mapError` unchanged, as on an update. The guides and the JSDoc now check the
  constraint name in PostgreSQL, `SQLITE_CONSTRAINT_PRIMARYKEY` in SQLite, and
  the key `PRIMARY` in MySQL.
- The repository contract suite proves that a taken business key does not
  become `DuplicateAggregateError`. The harness provides
  `createAggregateWithBusinessKeyOf` for it. Without it, the test is a visible
  skip.
- A pass of `OutboxDispatcher` remembers a limited number of acknowledged
  dispatch ids: at most 128 times `batchSize`. Before, it kept the id of each
  record that it delivered, so the memory grew until the first empty poll. A
  record that comes back in one of the next 64 batches still ends the pass
  with `AcknowledgedRecordPendingError`, and so does an outbox that returns
  the same records in a longer loop. A single record that comes back later
  can be delivered again without the error. The JSDoc of
  `Outbox.markDispatched` states the rule for the adapter: no poll returns a
  record after its acknowledgement.
- The outbox guide, the deadlines guide, and the JSDoc of `classifyFailure`
  and `deliveryTimeoutMs` give one rule for the expiry of
  `deliveryTimeoutMs`: it counts an attempt, whatever the classifier says.
  The behavior did not change.
- The snapshot recipe in the event sourcing guide loads an aggregate whose
  snapshot has a corrupt stored version, for example `-1`. The recipe discards
  the snapshot and replays the full stream. Before, `readStreamPages` threw a
  `RangeError` for that version, and the aggregate stayed unloadable. The
  recipe now reconstitutes the snapshot first and reads the events after
  `restored.version`. The guide shows the tested code of
  `examples/snapshot-loading`.
- An event payload, its metadata, a snapshot state, and a published command
  can have 100 levels of nesting, as the props of a value object can. Before,
  the freeze counted the envelope around the data as one more level, so
  exactly 100 levels failed with an error that named no path.
  `InMemoryEventStore` and `createReplayableStreamPages` accept each such
  event. A `Date` is a leaf and adds no level in `deepFreeze` and `deepEqual`.
- `replaceEntityById` and `updateEntityById` throw the wiring error
  `ENTITY_ID_MISMATCH` when the replacement or the updater result has another
  id. Before, the collection could end with two entities that share one id.
  Both throw `DUPLICATE_ENTITY_ID` when more than one entity has the id.
  Before, they changed each of these entities.
- The command outbox rejects a command `version` that is no safe integer, and
  `Projector` rejects a position or a stored checkpoint with such a number.
  Before, both accepted a value such as `2 ** 53`, although a comparison with
  the next integer is not exact there.
- `InMemoryIdempotencyStore`, `InMemoryLeasedIdempotencyStore`,
  `InMemorySnapshotStore`, and `InMemoryDeadlineStore` reject a value that is
  not plain data, for example a class instance or a `Result`. The write throws
  a `TypeError` that names the path, and it stores nothing. Before, the stores
  dropped the methods of such a value without an error. So the first call
  returned a `Result` with `isOk`, and the replay returned an object without
  it. The contract suites of the four ports have a case for this rule.
- `InMemoryDeadlineStore.schedule` and `postpone`, and
  `InMemorySnapshotStore.save`, reject a `dueAt`, an `until`, or a
  `snapshotAt` that is not a valid `Date` with a `TypeError` that names the
  field. Before, the store kept such a deadline, and no poll ever returned it.
  The ports state this rule for every adapter, and the deadline and snapshot
  contract suites check it. The new export `assertValidDate` is the check for
  an adapter of your own.
- `InMemoryOutbox` and `InMemoryDeadlineStore` keep the same text as the last
  error of a failed delivery: the name and the message, for example
  `Error: boom`. Before, the outbox kept the message only. A report without an
  error now keeps the earlier text in the outbox too, and it no longer writes
  `unknown`. `InMemoryOutbox.requeueDeadLetters` clears the text. A thrown
  value that `String()` cannot convert now counts as a failed attempt. Before,
  the store threw, counted nothing, and the delivery repeated without end. The
  new export `lastErrorText` is the rule for an adapter of your own, and the
  two contract suites check it.
- `InMemoryDeadlineStore.due` rejects a `now` that is not a valid `Date` with a
  `TypeError`. Before, it returned an empty page, so a caller with a wrong date
  calculation saw no due deadline and no error. The port states this rule for
  every adapter, and the deadline contract suite checks it. `DeadlineProcessor`
  already checked its clock.
- A pass of `DeadlineProcessor` ends after the batch in which it reaches 10000
  failed deadlines, and `drainOnce` returns `"stopped"`. Before, a pass kept
  the id of each failed deadline until the backlog was empty, so the memory
  grew without a limit while handlers failed under steady load. No failure
  backoff follows, and the next pass delivers the deadlines that are still due.
- `InMemoryEventStore.readStream` returns each event as the append stored it. A
  record without a prototype in a payload or in the metadata keeps that shape.
  Before, the read gave it the default prototype.
- `captureAggregateSnapshot` throws the wiring error
  `SNAPSHOT_WITH_PENDING_EVENTS` for an aggregate with pending events. Before,
  it captured events whose commit could still fail. If the commit failed and
  the snapshot was saved, a later load returned a state with events that the
  stream does not have.
- A load detects a snapshot whose events the stream does not have, for example
  after a restore of the event store. Before, it detected such a snapshot only
  above the stream head. Below the head, it replayed the new events on a wrong
  state without an error. `AggregateSnapshot` has the new optional field
  `lastEventId`, and `captureAggregateSnapshot` fills it for an event-sourced
  aggregate. `readStreamPages` takes it as `fromEventId`. The unreachable branch
  has a `reason`: `outside_stream` or `diverged`. The snapshot contract suite
  checks that a store keeps the field. A snapshot without it loads as before.
  With the field, the load also reads the event at the snapshot version, and it
  fails if the store cannot decode that event.
- `createOutboxContractTests` checks three source rules of the port that it did
  not check before. `add` must reject an event with another `commitSize` than
  its stored commit, a new event below the source head, and an `eventId` that is
  reused for another source, sequence, or commit size. The last test applies
  with `dedupesOnEventId`. Before, an adapter that broke a rule passed the suite,
  and a projection could then miss a commit without an error.
- The guides and the JSDoc no longer contradict the code in these places:
  - The saga guide checked `deadline.scope`, a field that does not exist. In
    JavaScript, the handler returned, and the processor acknowledged each
    timeout of the saga without an effect. The snippet is now a tested example.
  - The CQRS guide sends the next command of a workflow through the command
    outbox, not directly through `CommandBus`.
  - A new aggregate instance can be added again after a rollback with a known
    outcome. A loaded instance must be loaded again.
  - `OutboxDispatcher.run(signal)` does not wait for the delivery in flight.
  - A durable store can change the key order of a payload. Do not hash or sign
    the plain `JSON.stringify` of a payload.
  - `validateEvent` does not run on replay, aggregates do not track changes, the
    schema version of a snapshot belongs to its `SnapshotModel`, and the event
    option is `schemaVersion`.

## [2.2.0] - 2026-07-04

### Added: Unit of Work observability

- Add an optional `onPersistError(error, aggregate)` observer to `withCommit`
  and `UnitOfWork`, symmetric with `onPublishError`. Post-commit cleanup
  failures (a throw from `markPersisted`, the user-overridable `onPersisted`
  hook, or `clearPendingEvents`) were previously swallowed silently; they are
  now reported per failing aggregate. The observer never rejects the committed
  write.
- Harden both post-commit observers (`onPersistError`, `onPublishError`)
  against a misbehaving hook: a synchronous throw AND an `async` observer
  whose promise rejects are both neutralised, so neither can surface as an
  unhandled rejection after the transaction has committed. The `=> void`
  signature admits an `async` function, so this guards a real footgun.

### Added: named wiring-bug error for the buses, prepared state machines, curated exports

- New `UnregisteredHandlerError` (`busKind`, `messageType`): dispatching a
  command or query type no handler was registered under is a wiring bug,
  in the same crash-loud `BaseError` family as `MissingHandlerError`. For
  2.x compatibility `execute` still delivers it through the error channel
  via the `errorMapper` (the default string channel keeps its exact
  message, so nothing observable changes there), but typed error channels
  can now route it explicitly instead of pattern-matching message
  strings; `QueryBus.executeUnsafe` throws it directly. v3 makes
  `execute` throw it too. Note for CUSTOM `errorMapper`s: the value they
  receive for this path changes from a plain `Error` to this structured
  `BaseError` subclass (own `name`, `toJSON`, `busKind`, `messageType`),
  the same shape kit errors thrown by handlers have always arrived in;
  a mapper that serializes or branches on the thrown value will see the
  richer structure.
- New `prepareDomainMachineDefinition` (+ `PreparedDomainMachineDefinition`
  type): validates and stabilizes a machine definition ONCE for the pure
  API. `transitionDomainState`, `canTransitionDomainState`,
  `createInitialDomainMachineSnapshot`, and the `DomainStateMachine`
  constructor recognize the prepared handle and skip their per-call
  validate-and-copy of the definition; raw definitions keep the
  documented per-call safety. Snapshots and inputs are still validated
  and copied per call.
- All package entry points now use curated named exports instead of
  `export *`, and a new API-surface test pins the runtime export list of
  every entry, so internals can no longer leak into the public SemVer
  surface by accident. The exported surface is byte-for-byte unchanged
  (verified against the previous build); already-shipped internals
  (`computeBackoffDelay`, `freezeShallow`) stay exported until v3.

### Added: `EventStore` port and event-sourced repository contract suite

- New `EventStore<Evt>` driven port (`append` with an `expectedVersion`
  guard, `readStream` with `fromVersion` for snapshot catch-up), following
  Greg Young's stream-per-aggregate model: the stream id is the aggregate
  id and the stream version is the event count, aligned with the aggregate
  version. Adapters map their store's conflict signal to
  `ConcurrencyConflictError` (for the duplicate-create race specifically,
  an adapter that can distinguish it may throw the non-retryable
  `DuplicateAggregateError` instead, matching the state-stored insert
  path); rejected appends must be atomic, which the contract suite's
  mandatory test now exercises with a two-event stale batch. The port
  documents the one-save-per-aggregate-per-unit-of-work rule (the ES
  spelling of the existing "mutate first, save last" contract).
- New `InMemoryEventStore` reference implementation (tests, single-process
  workers, demos), with the same rollback caveat as `InMemoryOutbox`.
- New `createEsRepositoryContractTests` in `@shirudo/ddd-kit/testing`: the
  event-sourced counterpart to the state-stored suite. Proves the
  two-writer append conflict (expectedVersion guard + atomicity), replay
  equality and fold order, the commit lifecycle (outbox harvest,
  `markPersisted`, rollback purity, retried first save), the
  duplicate-create race (capability-gated), and `fromVersion` slicing.
  The in-repo reference adapter doubles as the example harness and pins
  that the suite exposes blind appends and reversed reads.

### Added: snapshot schema versioning

- `AggregateSnapshot` carries an optional `schemaVersion`, stamped by
  `createSnapshot` from the new overridable `snapshotSchemaVersion` on the
  aggregate (default `1`). Both restore paths (`restoreFromSnapshot`,
  `restoreFromSnapshotWithEvents`) compare it before anything is assigned:
  a mismatched stored snapshot throws the new `SnapshotSchemaMismatchError`
  (an `InfrastructureError`; catch it in the repository, discard the
  snapshot, and refold from the stream), or is upgraded through the new
  overridable `migrateSnapshotState(stored, storedSchemaVersion)` hook.
  A `DomainError` thrown by a `migrateSnapshotState` override (an
  unupgradable snapshot) rides `restoreFromSnapshotWithEvents`'
  documented `Err` channel like every other domain rejection, so the
  repository's discard-and-refold branch sees it.
  Previously a snapshot written against an older `TSnapshotState` shape
  surfaced as an undefined-field crash on the first method call after a
  much later restore. Snapshots from older kit versions (no
  `schemaVersion`) are treated as schema `1`.

### Changed: `AggregateSnapshot` fields are `readonly` at the type level

- `state`, `version`, and `snapshotAt` are now declared `readonly`,
  matching what snapshots are (point-in-time values) and what the kit's
  restore paths already assumed. **Compile impact:** code that assigned to
  these fields after construction (`snapshot.version = ...`) will no
  longer typecheck. That pattern was never supported (a mutated snapshot
  desyncs state from version); construct a new snapshot object instead.
  Object-literal construction is unaffected. Runtime behavior is
  unchanged.

### Added: outbox ordering contract and dead-letter affordances

- `Outbox.getPending` now documents ordering as part of the port
  contract: records come back in the order `add()` persisted them (commit
  order). `withCommit` has always promised subscribers per-aggregate
  causal order; a dispatcher can only honor it when this read is ordered,
  so SQL-backed implementations need a monotonic position column plus an
  `ORDER BY`. This is a contract clarification, not a behavior change in
  the kit; `InMemoryOutbox` already preserved insertion order and now
  pins it with a test.
- New optional `DispatchTrackingOutbox` extension port: `markFailed`
  records a failed delivery attempt (surfaced as the new optional
  `OutboxRecord.attempts`), and records past the implementation's attempt
  ceiling move to a dead-letter set exposed by `deadLetters()` (new
  `DeadLetterRecord` type), so a poison message stops blocking the
  dispatcher instead of being redelivered forever. `InMemoryOutbox`
  implements the extension with a configurable `maxDeliveryAttempts`
  (default `5`). Re-`add` semantics are part of the contract: re-adding a
  pending eventId refreshes the stored copy (a retried commit re-stamps
  `aggregateVersion`) while the delivery attempt count survives, and
  re-adding a dead-lettered event requeues it with a fresh attempts
  budget instead of silently succeeding while the event stays dead. The
  outbox guide documents the retry-then-dead-letter dispatcher loop,
  including stopping the batch on the first failure so later events
  cannot overtake a failed predecessor of the same aggregate.

### Added: opt-in deep freeze for entity and aggregate state

- New `deepFreezeState` option on `EntityConfig` / `AggregateConfig`
  (`super(id, state, { deepFreezeState: true })`): the whole state graph is
  frozen via `deepFreeze` instead of the default shallow freeze, so nested
  outside writes (`order.state.items.push(x)`) throw instead of silently
  bypassing `validateState`, the version bump, and the `changedKeys` dirty
  diff. Applies to construction, `setState`, event-sourced `apply`, and both
  snapshot-restore paths. Only for plain-data states: class-based child
  entities inside the state would be frozen along with the graph, and nested
  input objects are frozen in place (the ownership transfer widens to the
  whole graph). The default stays shallow; nothing changes without the
  opt-in.
- Aggregate and entity subclasses that assign `this._state` directly should
  freeze through the new protected `freezeState(value)` method instead of
  `freezeShallow`, so the configured freeze mode is honored.

### Deprecated: relying on the implicit non-bumping `setState` default

- Calling `AggregateRoot.setState(newState)` without a per-call
  `bumpVersion` argument and without an explicit `autoVersionBump` config is
  deprecated. The implicit default (`false`) permits silent lost updates: a
  save whose version did not move writes `WHERE version = v SET version = v`,
  so a concurrent writer that loaded the same `v` commits over it without a
  `ConcurrencyConflictError`. v3 will make the `bumpVersion` argument
  required so every mutation states its OCC intent at the call site; code
  that already passes `bumpVersion`, sets `autoVersionBump` explicitly, or
  uses `commit()` is unaffected. The JSDoc and the aggregates guide now
  document the lost-update mechanics.

### Fixed: architecture-audit findings

- `toPublicErrorView` no longer throws a `TypeError` when the caught value is
  `null` or `undefined` (`throw null` and `reject(undefined)` happen in real
  systems). It now degrades to the generic `INTERNAL_ERROR` view, as its
  "total over `unknown`" contract always promised.
- `createDomainEvent` now deep-clones `payload` and `metadata` before the
  deep-freeze, so the caller's own object graph is never frozen in place
  (same ownership contract as `vo()` and the existing `occurredAt` copy).
  Previously, passing parts of live aggregate state as a payload, or reusing
  a metadata object across events, froze the caller's objects; the next
  mutation then threw far away from the cause. Behavioral notes: the event's
  `payload` is no longer reference-identical to the input; function-bearing
  payloads and metadata now throw a descriptive `TypeError` (domain events
  are plain data by contract); symbol-keyed properties are not carried over
  (`structuredClone` semantics).
- `EventSourcedAggregate.restoreFromSnapshotWithEvents` now runs the
  `validateState` hook on the restored snapshot state before applying it,
  matching `AggregateRoot.restoreFromSnapshot`. Previously a corrupt snapshot
  store could reconstitute an invalid aggregate; with zero events after the
  snapshot, no validation ran at all. A rejecting `validateState` surfaces as
  `Err` (infrastructure boundary), and the aggregate is left untouched.
- Correct the `aggregateVersion` guidance in the `DomainEvent` and
  `withCommit` JSDoc: all events of one commit share the stamp, so it is not
  a per-event idempotency key; dedup belongs on `eventId`, and a watermark
  keyed on `aggregateVersion` is per-commit only. The outbox guide already
  said this; the JSDoc now matches it.
- `EventSourcedAggregate.loadFromHistory` and
  `restoreFromSnapshotWithEvents` now guard their replay target: an
  aggregate carrying unflushed `pendingEvents`, or (for `loadFromHistory`)
  an in-memory version that was never persisted, throws the new
  `UnreplayableAggregateError` before anything moves. Previously the JSDoc
  even blessed replaying onto a factory-created instance holding its
  creation event; doing so set a `persistedVersion` counting unpersisted
  history, which flipped repository routing from INSERT to UPDATE (a false
  `ConcurrencyConflictError` against a missing row) and let harvested
  events claim a version baseline the stream does not carry. Fresh
  reconstitution and catch-up replay on a persisted aggregate
  (`persistedVersion` set) behave as before. The error extends `BaseError`
  directly (crash-loud posture, like `MissingHandlerError`) and is thrown,
  never returned as `Err`.
- `createSnapshot` now stamps `snapshotAt` from the kit's swappable clock
  instead of a hard `new Date()`, so `setClockFactory` / `withClockFactory`
  pin snapshot timestamps in deterministic tests exactly like event
  `occurredAt`. The clock implementation moved to an internal module; the
  public API (`ClockFactory`, `setClockFactory`, `withClockFactory`,
  `resetClockFactory`) is unchanged.
- `RetryingTransactionScope` now neutralises its `onRetry` observer the
  same way `withCommit` neutralises `onPublishError` / `onPersistError`: a
  synchronous throw or an async rejection from the observer is swallowed,
  so a buggy logging/metrics hook can no longer abort the retry loop and
  mask the original retryable error (typically a
  `ConcurrencyConflictError`) with its own.

### Documentation: audit follow-up corrections

- Align the supported-Node claim with the package's `engines` field:
  README, getting-started, LLM.md, and the edge-runtimes guide now say
  Node 20+ (the previous "Node 18+" contradicted `engines: >=20`).
- Fix the stale `EntityBase` references in the `entity.ts` module header
  (the exported class is `Entity`) and rewrite both JSDoc examples to
  mutate through `setState` instead of assigning `this._state` directly,
  which skipped `validateState` and the freeze the getter contract
  documents.
- Record the decision to keep `commit()`'s transaction-flavored name in
  the design-decisions guide (the atomic semantics are the point; the
  method is `protected`, so aggregates expose domain verbs publicly).
- Move the CQRS guide's non-empty-order rule from `PlaceOrder` handler
  branching into the `Order.place(...)` domain factory. The handler now
  selectively maps `EmptyOrderError`, stores a plain idempotent outcome,
  and remains responsible only for orchestration and application mapping.
  The rendered guide snippets now come from type-checked source exercised
  by domain and handler behavior tests.

### Fixed: Value Object cloning and equality hardening

- Enforce absolute Value Object semantics: reject `Error`, `ArrayBuffer`,
  `SharedArrayBuffer`, TypedArrays, and `DataView` from `vo()` and `ValueObject`
  because they cannot be both deeply immutable and reliably value-compared.
- Require intrinsic prototype evidence for unprobeable `Promise` and `Error`
  tags, so plain records spoofing those names remain ordinary structural data.
- Reject object-valued Map keys and Set members, whose identity-based lookup
  semantics cannot survive defensive cloning while preserving value equality.
- Clone arrays and records through data descriptors, rejecting accessors without
  invoking them while preserving sparse holes and all symbol-keyed properties.
- Read Map and Set contents through captured intrinsic iterators so instance-level
  iterator overrides cannot execute behavior during Value Object construction.
- Include array own properties in deep equality so preserved symbols and sparse
  structure remain part of Value Object equality.
- Preserve sparse holes, descriptors, and custom string and symbol properties
  while omitting array keys, keeping `deepEqualExcept` and `voEqualsExcept`
  aligned with strict array equality.
- Reject Proxy-wrapped user constructors that imitate intrinsic constructor
  names by comparing their exact source with a captured intrinsic allowlist.
- Preserve the complete Array `length` descriptor in `deepOmit`, including a
  non-writable length.
- Document that Value Object inputs must be trusted and Proxy-free because
  portable ECMAScript cannot identify transparent Proxies without invoking
  their traps.
- Reject a global or sticky `RegExp` from `vo()` and `ValueObject`: its
  `lastIndex` is mutable scan state that deep freezing turns non-writable, so
  every `test()`/`exec()` would throw. A plain `RegExp` never touches
  `lastIndex` and stays an admitted immutable value.
- Preserve non-enumerable own properties (including symbols) through
  `ValueObject.clone()`, which previously lost them to its `{ ...props }`
  spread and made `x.equals(x.clone())` false.
- Stop `deepOmit` (and therefore `voEqualsExcept`/`deepEqualExcept`) from
  applying `ignoreKeys`/`ignoreKeyPredicate` to array index keys, which
  silently dropped elements and made structurally different arrays compare
  equal. Key filtering still applies to custom, non-index array properties.
- Compare accessor-defined array elements in `deepEqual` by the value they
  yield, matching how plain-object accessor properties are compared, instead of
  by getter/setter function identity.
- Count non-enumerable own string properties in `deepEqual`, consistent with its
  existing handling of symbols, so two objects that differ only by a hidden
  string property are no longer reported equal.
- Drop non-enumerable string properties on arrays in `vo()`/`ValueObject` just
  like the plain-object clone path already did, so structurally parallel inputs
  clone to the same value surface.

### Changed: Domain State Machine DDD contracts and runtime hardening

- Rename `DomainMachineEvent` to `DomainMachineInput`, including callback fields
  and validation errors, so machine commands, observed facts, and internal
  triggers cannot be confused with published Aggregate Domain Events.
- Let guards return a concrete `DomainError`: `can()` treats it as a rejected
  transition, while `dispatch()` throws the exact typed domain error. Boolean
  `false` keeps the generic `DomainTransitionGuardRejectedError` behavior.
- Add state-local `validateContext` invariants, typed to each concrete state and
  evaluated across creation, reconstitution, functional inputs, and transition
  results; retain `validateSnapshot` for cross-state rules.
- Narrow transition guard and reducer `state` values to their concrete source
  state instead of the full machine state union.
- Add `analyzeDomainMachineDefinition` for deterministic transition matrices and
  sound diagnostics for unreachable states, structural dead ends, and missing
  terminal paths without executing definition callbacks.
- Document versioned snapshot migrations, transactional inbox/outbox
  deduplication, and deadlines supplied as explicit machine input data.
- Reject async reducers, unknown definition/result properties, inherited or
  hidden definition entries, and Array subclasses instead of silently dropping
  behavior or outputs.
- Evaluate functional transitions against stable definition copies and reject
  reentrant evaluation of the same stateful wrapper.
- Restrict machine context, inputs, and outputs to primitives, plain arrays, and
  plain objects. Native built-ins such as `Date`, `RegExp`, `Map`, and `Set` are
  rejected because their internal slots cannot satisfy the machine's strict
  deep-immutability contract.
- Add `ReentrantDomainStateMachineEvaluationError` for structured reentrancy
  failures.
- Preserve non-enumerable transition fields in stable definition copies, so a
  validated `guard`, `reduce`, or `target` cannot disappear during evaluation.
- Add optional `validateSnapshot` invariants across initial creation,
  reconstitution, functional inputs, and transition results.
- Accept cross-Realm plain objects and arrays while normalizing copied values to
  local prototypes; custom classes and Array subclasses remain rejected.
- Verify cross-Realm Object and Array prototypes through native intrinsic
  constructors instead of accepting user functions with matching names.
- Reject Proxy-wrapped user constructors that imitate intrinsic Object or Array
  prototypes.
- Reject own and inherited `Symbol.toStringTag` accessors without invoking them
  while validating machine data, including cross-Realm object and array
  prototypes.
- Expose deeply frozen context, input, snapshot, and output data through the
  recursive `DomainMachineReadonly<T>` type.
- Reuse the stateful wrapper's prepared definition, validated snapshot, and
  unchanged frozen context to avoid redundant validation and deep copies on
  every operation.
- Treat an explicit `undefined` snapshot argument to the `DomainStateMachine`
  constructor as "no snapshot", falling back to the initial snapshot instead of
  failing validation, and widen the reconstitution overload to accept
  `undefined` so a nullable stored snapshot can be passed straight through.
- Bound every context, input, and output copy to 256 levels, 10,000 unique
  object nodes, and 100,000 own properties.
- Document the Proxy-free input precondition and clarify that the machine is a
  domain-consistency component rather than an in-process security sandbox.
- Document snapshot persistence, reconstitution, JSON encoding boundaries, and
  atomic output handoff; update the executable saga example to use the actual
  domain state machine API.

## [2.1.0] - 2026-06-25

The domain-state-machine release. This minor adds a small, framework-free
`DomainStateMachine` building block for finite, named domain states with typed
context. It is meant for aggregate lifecycles, process managers, and
long-running business workflows where the allowed transitions should be explicit
without turning the kit into a workflow engine.

### Added: `DomainStateMachine`

New root export:

- `DomainStateMachine`
- `DomainMachineDefinition`
- `DomainMachineSnapshot`
- `DomainMachineInput`
- `DomainStateNode`
- `DomainTransition`
- `DomainTransitionGuardResult`
- `DomainTransitionResult`
- `DomainTransitionOutcome`
- `createInitialDomainMachineSnapshot`
- `canTransitionDomainState`
- `transitionDomainState`

The machine supports synchronous guards, synchronous reducers, terminal states,
typed transition outputs, validated reconstitution snapshots, and a pure
transition function for aggregate methods that want to decide first and commit
afterward. Transition callbacks are typed by the specific input selected by the
`on` key, so `PaymentReceived` guards/reducers see the `PaymentReceived` input
shape rather than the full input union.

The stateful wrapper defensively copies its definition at construction time, so
mutating the caller's definition object later cannot alter machine behavior.
Snapshots and output arrays returned by the API are shallow-frozen copies, and
constructor snapshots are copied before being stored. Definition copies preserve
own special-property keys such as `__proto__`, and malformed runtime definitions
fail as structured definition errors rather than leaking raw `TypeError`s.
Explicit `null` or `undefined` context updates are preserved when the `context`
property is present in a reducer result. The context object remains
application-owned by design: model it immutably, use value objects where deep
immutability matters, and keep aggregate methods as the public domain language
instead of exposing generic `dispatch(...)` calls to application code.

Domain-rule failures throw `DomainError` subclasses:

- `InvalidDomainTransitionError`
- `DomainTransitionGuardRejectedError`

Definition and reconstitution failures throw structured `BaseError` subclasses:

- `InvalidDomainMachineDefinitionError`
- `InvalidDomainMachineSnapshotError`

### Documentation and release hygiene

- Added the Domain State Machine guide and sidebar entry.
- Enabled Biome's VCS ignore-file integration so generated `dist` and
  VitePress output stay out of `pnpm run lint`.
- Quoted YAML frontmatter strings in the docs home page that contained `:`
  characters, so the docs build parses consistently.
- Ignored known TypeDoc-generated guide-relative dead links in VitePress' API
  media output; the canonical guide links remain intact.

## [2.0.0] - 2026-06-23

The error-stack release. The `@shirudo/base-error` peer dependency moves from `^5.0.0` to `^7.1.1`, which crossed two of its major versions: v6 made base-error's core purely technical (it removed the localization layer and every in-core serializer) and v7 reorganized public output into opt-in subpaths. This release migrates the kit onto v7 and adopts the same posture: technical errors in the core, client-safe and localized output projected at the boundary. The major also irons out two long-standing footguns while the door is open: the swap-prone positional error constructors move to options objects, and the redundant `createDomainEventWithMetadata` is removed. Two additive features round it out: a generic `Result<T, E>` error channel for the buses (default `string`), and a transport-neutral `@shirudo/ddd-kit/presentation` entry. The retry, validation, and class-discrimination surfaces are unchanged. base-error v7 requires Node.js `>=20`.

### Changed (breaking): upgrade the `@shirudo/base-error` peer dependency from `^5.0.0` to `^7.1.1`

base-error v6 made its core purely technical: it removed the localization layer (`withUserMessage` / `getUserMessage` / `addLocalizedMessage`), every public serializer (`toPublicJSON`, `toProblemDetails`, `toErrorResponse`), and the `ProblemDetails` / `ProblemDetailsOptions` types from the package root. Client-safe, localized output now lives in the opt-in `@shirudo/base-error/presentation` subpath (`PublicErrorPresenter`); RFC 9457 mapping lives in `@shirudo/base-error/problem-details`.

- **`AggregateNotFoundError`, `DuplicateAggregateError`, and `ConcurrencyConflictError` no longer ship a default user message.** They previously called the removed `withUserMessage(...)`, so `error.getUserMessage()` returned a client-safe string. That method is gone. The errors still carry their full technical `message`, `name`, `cause` chain, timestamps, and the `retryable` marker. To present a user-facing or localized message at the boundary, register the kit's errors in a base-error `PublicErrorRegistry` and project them through `PublicErrorPresenter` (the `@shirudo/base-error/presentation` subpath); the technical core deliberately stays free of presentation strings.
- **`toProblemDetails` (`@shirudo/ddd-kit/http`) no longer delegates to the removed `ValidationError.toProblemDetails()`.** It now builds the RFC 9457 body directly from `error.publicIssues()` and returns base-error's own `ProblemDetails` type, imported from the new `@shirudo/base-error/problem-details` subpath, so the RFC 9457 shape stays a single source of truth across the ecosystem rather than being re-declared by the kit. Defaults are unchanged (`type: "about:blank"`, `title: "Validation Failed"`, `status: 422`), as are the `member` / `extensions` options and the output shape. `ValidationProblemOptions` no longer extends the removed `ProblemDetailsOptions`; it declares the standard RFC 9457 members (`type`, `title`, `status`, `detail`, `instance`) plus `member` and `extensions` explicitly, and `extensions` is now typed JSON-safe (`ProblemDetailsExtensions`). `traceId` is a plain extension member (pass it via `extensions`), not a recognized top-level field. For the general error-to-Problem-Details mapping, base-error's `defineProblemDetailsAdapter` over a `PublicErrorView` is the catalog-driven path; this helper stays the narrow validation shortcut.

### Packaging

- Declared `engines.node` `">=20"` to match base-error v7's requirement, so an unsupported Node fails at install instead of at runtime.
- Ordered every `package.json` export condition `types`-first (before `import`), so consumer type resolution under `node16` / `nodenext` finds the declarations reliably.

The retry surface is unaffected: `someChainRetryable`, `isRetryable`, `isBaseError`, `ValidationError`, and the `retryable = true` marker on `ConcurrencyConflictError` all behave as before. No source changes are needed in consumer code that does not call `getUserMessage()` or rely on the removed base-error serializers.

### Changed (breaking): error constructors take a single options object

`AggregateNotFoundError`, `DuplicateAggregateError`, and `ConcurrencyConflictError` had adjacent positional parameters of the same type (two strings, and for the conflict two strings plus two numbers), which a repository adapter could silently transpose at the call site. They now take one options object, so every field is named and a swap is impossible:

- `new AggregateNotFoundError({ aggregateType, id, cause? })`
- `new DuplicateAggregateError({ aggregateType, aggregateId, cause? })`
- `new ConcurrencyConflictError({ aggregateType, aggregateId, expectedVersion, actualVersion, cause? })`

The public readonly fields, `name`, message format, `cause` chain, and the `retryable` marker are unchanged; only the constructor signature changed. This sets the kit's convention: positional parameters for one or two clearly distinct values, an options object for three or more, multiple optionals, or any adjacent same-typed parameters.

### Removed (breaking): `createDomainEventWithMetadata`

`createDomainEventWithMetadata(type, payload, metadata, options?)` was a thin wrapper over `createDomainEvent` whose two trailing object parameters (`metadata`, `options`) were themselves transposable. It is removed; `createDomainEvent` already accepts metadata through its options object.

### Added: generic error channel for `CommandBus` / `QueryBus` (`Result<T, E>`, default `E = string`)

The App-Service boundary has always been documented as returning `Result<T, E>`, but `CommandBus`, `QueryBus`, and `CommandHandler` hardcoded `Result<T, string>`, so a thrown `DomainError` was flattened to a string and the documented typed channel was unreachable through the bus. The error type is now a real generic `E` that **defaults to `string`**, so existing code (`new CommandBus<Map>()`, `CommandHandler<C, R>`) compiles and behaves exactly as before.

To carry typed failures, widen `E` and pass an `errorMapper` (`(thrown: unknown) => E`) that maps thrown values (a handler throw, or dispatch to an unregistered type) into the channel; base-error's `toStructuredError` fits this slot directly. The mapper is **required at construction once `E` is widened** (enforced at the type level), so a typed channel can never silently fall back to string values; with the default `string` channel the built-in `describeThrown` mapper applies and construction stays argument-free. A handler may also return `err(typedError)` directly and it passes through unchanged. New exported types: `CommandBusOptions`, `QueryBusOptions`. `QueryHandler` is unchanged (it still returns a bare value; its only error source is a throw, routed through the mapper); `QueryBus.executeUnsafe` still throws the raw error. Additive; nothing changes unless you widen `E`.

### Added: `toPublicErrorView` for transport-neutral error presentation (`@shirudo/ddd-kit/presentation`)

New opt-in entry point `@shirudo/ddd-kit/presentation` with `toPublicErrorView(error, options?)`: it maps a kit error (or any caught value) to a base-error `PublicErrorView` (`code`, `message`, `locale`, optional `details`), the **transport-neutral**, client-safe representation. It carries no HTTP status, header, or exit code on purpose: that mapping is the consumer's, exactly where base-error puts it. Feed the view into base-error's `defineProblemDetailsAdapter` (HTTP / RFC 9457), a gRPC status table, or a CLI exit-code map, whichever boundary you are at.

The helper is total over `unknown`: an unmapped or non-kit value degrades to a generic `INTERNAL_ERROR` view rather than leaking the technical message or throwing. The kit's class-based errors (`AggregateNotFoundError`, `ConcurrencyConflictError`, `DuplicateAggregateError`) match by their pinned `error.name` (no `instanceof`, so it survives minification and duplicate installs) and carry safe, occurrence-free English messages; a `ValidationError` is detected by its `publicIssues()` whitelist and its issues ride along in `details.issues`. This is the opt-in home for the client-safe messages that this release removed from the technical core: the core stays presentation-free, the boundary opts in. For richer, multi-locale messages, register the kit's errors in a base-error `PublicErrorRegistry` and use `PublicErrorPresenter`; this helper is the lean, single-locale default. Additive; nothing changes if you do not import it.

### Migration

1. **Bump the peer dependency** (and the kit) and ensure you are on Node.js `>=20`:

   ```sh
   pnpm add @shirudo/ddd-kit@^2.0.0 @shirudo/base-error@^7.1.1
   ```

2. **Replace `getUserMessage()` on kit errors.** The method is gone from `AggregateNotFoundError`, `DuplicateAggregateError`, `ConcurrencyConflictError`, and every other kit error. For logs, read `error.message` (or `error.toLogObject()`). For a client-safe, localized message, project at the boundary through the presentation subpath:

   ```ts
   // before (1.x)
   return err(e.getUserMessage() ?? e.message);

   // after (2.0): technical fallback
   return err(e.message);

   // after (2.0): client-safe / localized
   import { PublicErrorPresenter, PublicErrorRegistry } from "@shirudo/base-error/presentation";
   const presenter = new PublicErrorPresenter(registry); // registry maps error name/code → public message
   return err(presenter.present(e).message);
   ```

3. **Update Problem Details type imports.** `ProblemDetails` and `ProblemDetailsOptions` are no longer exported from the `@shirudo/base-error` root. `ProblemDetails` now comes from `@shirudo/base-error/problem-details`; `ProblemDetailsOptions` was removed (the adapter takes a `ProblemDetailsContext` instead).

   ```ts
   // before (1.x)
   import type { ProblemDetails } from "@shirudo/base-error";
   // after (2.0)
   import type { ProblemDetails } from "@shirudo/base-error/problem-details";
   ```

4. **`toProblemDetails(...)` call sites need no change.** The defaults, `member` / `extensions` options, and the emitted body shape are identical. The only type-level change: `extensions` is now JSON-safe (`ProblemDetailsExtensions`); pass `traceId` and similar through `extensions` as before.

5. **Replace removed base-error serializers** if you called them directly on errors: `toPublicJSON()` / `toProblemDetails()` / `toErrorResponse()` are gone. Use `@shirudo/base-error/presentation` (`PublicErrorPresenter`) for client output and `@shirudo/base-error/problem-details` (`defineProblemDetailsAdapter`) for RFC 9457 mapping.

6. **Pass error constructor arguments as an options object.** Wherever your repository (or tests) construct the kit's errors, replace positional arguments with named fields:

   ```ts
   // before (1.x)
   throw new AggregateNotFoundError("Order", id);
   throw new ConcurrencyConflictError("Order", id, expected, actual);
   // after (2.0)
   throw new AggregateNotFoundError({ aggregateType: "Order", id });
   throw new ConcurrencyConflictError({
     aggregateType: "Order", aggregateId: id, expectedVersion: expected, actualVersion: actual,
   });
   ```

7. **Replace `createDomainEventWithMetadata` with `createDomainEvent`.** Move the metadata into the options object:

   ```ts
   // before (1.x)
   createDomainEventWithMetadata("OrderConfirmed", payload, { correlationId });
   // after (2.0)
   createDomainEvent("OrderConfirmed", payload, { metadata: { correlationId } });
   ```

If your code only throws/catches the kit's errors by class, reads `error.message` / `error.name`, or uses the retry helpers (`someChainRetryable`, `isRetryable`), no source change is required beyond step 1.

## [1.3.0] - 2026-06-13

A unit-of-work robustness release: closes the backlog from a full review of the 1.2.0 unit of work. Everything is additive, no breaking API changes. Four new error/seam surfaces harden the write path: cooperative cancellation (`AbortSignal` on `UnitOfWork.run` / `withCommit`), a non-retryable `EventHarvestError` so harvest-guard violations stay out of retry loops, an `UnenrolledChangesError` safety net for events recorded on a loaded aggregate but never enrolled, and `RetryingTransactionScope`, a reference retry wrapper (error classification, exponential backoff with jitter, abort-bounded) so consumers stop hand-rolling the OCC retry loop. The repository contract test suite is now documented as mandatory for proving an adapter holds the OCC and enrollment contract. Test suite grew from 667 to 699.

### Added: `RetryingTransactionScope`, a reference retry wrapper for OCC and serialization conflicts

The unit of work has always told you to retry conflicts in a fresh `run()` and to "pair it with a retrying `TransactionScope`", but shipped none, so every consumer hand-rolled the retry loop (the part teams reliably get wrong: classifying which errors are retryable, capping attempts, backing off with jitter). `RetryingTransactionScope` is that wrapper. Compose it as the unit of work's scope (`new UnitOfWork({ scope: new RetryingTransactionScope(inner, policy), ... })`); each attempt opens a fresh transaction and the unit of work resets its per-attempt state, so reload-and-retry is sound. It retries only errors the `isRetryable` predicate accepts (default `someChainRetryable`, so `ConcurrencyConflictError` matches even when wrapped; deterministic kit errors like `EventHarvestError` / `UnenrolledChangesError` / `DomainError` / `DuplicateAggregateError` are surfaced immediately, never looped), uses exponential backoff with a +/-20% jitter band capped at `maxDelayMs`, rethrows the last error unchanged after `maxAttempts` (so callers can still map `ConcurrencyConflictError` to 409), and aborts its backoff waits on the existing `AbortSignal` (`AbortSignal.timeout(ms)` bounds the waits, though not an in-flight attempt unless the driver honors the signal). An invalid policy (`maxAttempts < 1` or non-integer, negative/non-finite delays) throws at construction rather than failing at run time. Defaults: 3 attempts, 50ms base, 1000ms cap. **Retry replays the whole transactional region including `outbox.add`, so it is only safe with a transactional outbox** (the in-memory reference outbox is not transactional and would accumulate events from rolled-back attempts). Additive; nothing changes if you do not wrap your scope.

### Added: `UnenrolledChangesError`, an end-of-run guard against silently dropped events

The unit of work's exactly-once harvest depends on every repository calling `enrollSaved`; a `save()` that forgets it (or a use case that records events on a loaded aggregate and never saves it) previously dropped those events with no error. `UnitOfWork.run` now adds a runtime safety net: when the identity map holds a loaded aggregate that recorded MORE pending events than it carried at load time but was never enrolled (and not deleted), `run()` throws the new `UnenrolledChangesError` (extends `BaseError`, not `InfrastructureError`, so it crashes loud rather than being absorbed by a retry handler) and rolls back. The detection is precise: it compares pending-event count at identity-map registration against commit time, so a read-only load and a "dirty" reconstitution that already carried events do not false-positive. Scope limit (documented): it only sees aggregates loaded via `getById`; a freshly created aggregate that is never enrolled is invisible to the kit, so the repository contract test suite remains the full mitigation.

### Changed: harvest-guard violations throw the new `EventHarvestError` instead of landing in `CommitError`

`withCommit`'s harvest guards (an event missing `aggregateId` / `aggregateType`, or a pre-set `aggregateVersion` ahead of the commit version) are deterministic programming bugs: they fail identically on every retry. They previously surfaced as a plain `Error` from `withCommit` and, through `UnitOfWork.run`, were wrapped in `CommitError` (an `InfrastructureError`), so a retry-on-`InfrastructureError` handler or a retrying `TransactionScope` would loop on them forever. They now throw the new `EventHarvestError`, which extends `BaseError` directly (NOT `InfrastructureError`, same posture as `MissingHandlerError`), so it stays out of retry paths by construction and crashes loud. `UnitOfWork.run` surfaces it even when a wrapping `TransactionScope` nests it (it walks the cause chain, the same treatment the `RollbackError` path uses). `CommitError` now means only the potentially transient post-completion failures (outbox write, the commit itself); decide whether to retry one by inspecting its cause (e.g. `someChainRetryable`), since it composes with the `retryable` marker convention rather than being retryable by class. Behavioral change for code that caught `CommitError`/`InfrastructureError` to handle a harvest-guard violation; catching a programming-bug guard was never the intended path (it should crash), but the thrown type is now `EventHarvestError`.

### Added: cooperative `AbortSignal` for `UnitOfWork.run` and `withCommit`

`UnitOfWork.run(work, { signal })` and `withCommit({ ..., signal })` now accept an optional `AbortSignal` (use `AbortSignal.timeout(ms)` for a deadline). If the signal is already aborted, the call rejects with the signal's `reason` before opening a transaction. Otherwise the signal is forwarded to `TransactionScope.transactional(fn, { signal })` (new `TransactionalOptions`, an additive optional second argument that existing one-argument scopes still satisfy) and exposed on the unit-of-work context as `context.signal`, so a long callback can poll `aborted` between steps and throw `signal.reason` to roll back. The kit does not race the work promise: actual cancellation of an in-flight query happens only when the scope's driver honors the signal, so this is cooperative by design, not a kill switch. Fully additive; no behavior change when no signal is passed.

## [1.2.0] - 2026-06-12

The unit-of-work release. One coherent feature line, built and adversarially reviewed in stages: aggregate-level **dirty tracking** (`changedKeys` / `hasChanges`) makes partial writes for multi-table aggregates affordable; the opt-in **`UnitOfWork` facade** over `withCommit` adds tx-bound repositories, repository-side enrollment, and a per-operation **`IdentityMap`**; the **repository contract test suite** (new `@shirudo/ddd-kit/testing` entry point) turns OCC from a documented pattern into a testable contract; harvested events carry **`aggregateVersion`**; and **`DuplicateAggregateError`** completes the 409 story alongside the OCC conflict. Everything is additive: no breaking API changes; `withCommit` with hand-rolled repositories remains fully supported. Two behavioral notes for existing consumers: the outbox/bus now receive frozen stamped *copies* of harvested events (reference identity with `pendingEvents` no longer holds; `eventId` is the stable handle), and `markRestored` overriders must call `super` first (see the entry below). Test suite grew from 569 to 667.

### Added: dirty tracking on `AggregateRoot` for unit-of-work partial writes: `changedKeys` / `hasChanges`

Repositories for aggregates whose state spans multiple tables (root row + N child-collection tables) previously had to write everything on every save or orchestrate per-collection writes manually, the pattern that breeds forgotten OCC version bumps and manual "touch" methods. `AggregateRoot` now exposes `changedKeys: ReadonlySet<keyof TState & string>` (the top-level state keys whose value or presence changed since `markRestored` / `markPersisted`; never-persisted aggregates report all keys) and `hasChanges` (true when never persisted, `version !== persistedVersion`, there are unflushed `pendingEvents`, any key is dirty, or (for keyless states the per-key diff cannot see, like a primitive `TState`) the state reference changed; `hasChanges === false` is therefore a safe skip-save signal that cannot desync the OCC baseline or drop a decoupled deletion event). The diff is a shallow per-key reference comparison against the state captured at the lifecycle markers: exact under the kit's immutable-`setState` convention, O(top-level keys), no proxies, no deep diff, computed fresh per access. Scoped to `AggregateRoot` only: `EventSourcedAggregate`'s `pendingEvents` are its change record, and `IAggregateRoot` is unchanged. The per-key diff is exact only for plain-record `TState` mutated via `setState` / `commit`; in-place nested mutation bypasses the diff exactly as it bypasses `freezeShallow`. New guide section: repository.md → "Partial writes for multi-table aggregates"; `BaseAggregate.markRestored` docs now carry the same call-`super`-first override warning as `markPersisted`.

**Behavioral note for `markRestored` overriders:** the marker now also captures the dirty-tracking baseline on `AggregateRoot`. A pre-existing subclass override that re-implements version sync without calling `super.markRestored(version)` was functionally equivalent before; after this release it leaves the baseline uncaptured, so `changedKeys` reports all keys and `hasChanges` never returns `false` for that aggregate (the safe degradation direction: full writes, never skipped ones). Call `super` first.

### Added: explicit-save `UnitOfWork` facade over `withCommit`

New `UnitOfWork<Evt, TCtx, TRepos>` (src/app/unit-of-work.ts): one `run()` call is one application-level write operation; all repository writes share one transaction and either persist completely or not at all. Built on top of `withCommit`: outbox-in-transaction, post-commit `markPersisted`, and best-effort publish are inherited, not reimplemented. The facade adds: tx-bound repositories via a factory-map registry (every factory called once per run with the same transaction handle); **repository-side aggregate enrollment** (`UnitOfWorkSession.enrollSaved` / `enrollDeleted`) replacing `withCommit`'s returned-aggregates-array footgun (forgetting to enroll moves from per-call-site to per-repository-implementation, where one test pins it); and a lifecycle error taxonomy: `CommitError` (callback completed, then harvest/outbox/commit rejected), `RollbackError` (callback failed and the scope rejected with an unrelated error; primary error preserved as `cause`, scope error in `rollbackCause`; wrapper-scopes detected via the cause chain and passed through), `NestedUnitOfWorkError` (nesting, or sharing one instance across concurrent operations: one instance owns one operation at a time, sequential reuse is fine), `TransactionClosedError` (context/session use after close), `AggregateDeletedError` (save after delete of the same instance in one unit of work; deleted aggregates still get their recorded deletion events harvested). Callback errors pass through unchanged: a `ConcurrencyConflictError` stays catchable as-is. Deliberately not in v1: auto-flush (explicit `save()` only), savepoints, transaction joining. New guide: docs/guide/unit-of-work.md.

The raw transaction handle on the callback context is named **`rawTransaction`**, deliberately ugly, because it is the escape hatch: writes on it bypass enrollment (events not harvested without manual `session.enrollSaved`) and the identity map. The guide gained the hard contract rules: the UoW is the only write boundary; repositories do not commit; **OCC is a repository contract, not a kit guarantee** (the kit ships boundary, baseline, error, and pattern; the consumer's repository must implement the version predicate); `version` is a **mutation sequence, not a commit revision** (three mutations = +3; the OCC predicate always uses the load-time `persistedVersion`); no external side effects inside the transaction (outbox-first, with the Stripe anti-example); aggregates must not be reused after a rollback; OCC applies to contended deletes; plus an isolation-level section in the concurrency guide.

Hardening from the adversarial review of this feature: the session is **sealed the moment the work callback resolves**, so a late enrollment from an un-awaited `repo.save()` promise throws `TransactionClosedError` instead of being silently accepted-but-never-harvested; a **retrying `TransactionScope`** (serialization-retry wrappers) gets a fresh session, identity map, and error-flag state per attempt, so enrollments from a rolled-back attempt never reach the outbox; `withCommit` gained an optional **`deleted` marker array** in its callback-return shape: deleted aggregates' events are harvested, but `markPersisted` is skipped for them (pending events cleared directly), so the post-save `onPersisted` hook never fires for a row that was just deleted (no cache-resurrection); the `RollbackError`/pass-through detection is hardened against a thrown `undefined` (no longer matches every cause-less scope error) and against throwing `cause` getters on hostile driver errors; `CommitError`'s documentation no longer claims "safe to retry" unconditionally: `withCommit`'s harvest guard (a deterministic programming bug) lands in the same wrapper, so inspect the `cause` before retrying.

### Added: per-unit-of-work `IdentityMap` on the session

New `IdentityMap` (src/repo/identity-map.ts), exposed as `session.identityMap` inside `UnitOfWork.run()`: the shipped implementation of the Fowler Identity Map contract the repository guide previously left to implementer discipline. Two-level storage keyed on the aggregate CLASS (no name strings, no cross-type id collisions), typed `get<TAgg>` without casts. `set` is strict: re-registering the same instance is a no-op; a *different* instance for an occupied type+id throws (the hydrated-twice violation that breaks `withCommit`'s exactly-once dedupe); a type+id deleted in the same unit of work throws `AggregateDeletedError` via deletion tombstones, so a second instance of a deleted aggregate cannot re-enter the operation even through a deferred-write repository. The map is created fresh per `run()` and cleared on close; `session.identityMap` throws `TransactionClosedError` afterwards. `AggregateDeletedError` moved from `src/app/unit-of-work.ts` to `src/core/errors.ts` (same barrel export; both the session gate and the map throw it).

Hardening from the adversarial review: `AggregateClass<TAgg>` accepts classes with **protected constructors** via a prototype-witness branch: the kit's own aggregate convention (protected constructor + static factories) would otherwise fail to compile as a map key on every `get`/`set`/`delete` call; new **`isDeleted(Type, id)`** probe distinguishes deleted-in-this-UoW from never-loaded, so the documented read path returns `null` uniformly for deleted aggregates instead of crashing at registration when the physical delete is deferred; **`enrollDeleted` now does all deletion bookkeeping in one call**: it removes and tombstones the identity-map entry automatically (keyed on the instance's concrete class), and `enrollSaved` consults the tombstone, so deletion-finality holds across instances (a re-created aggregate with the same class+id throws) without a forgettable second `identityMap.delete()` call.

### Added: repository contract test suite, `@shirudo/ddd-kit/testing`

New opt-in entry point shipping `createRepositoryContractTests(harness)`: the kit is ORM-agnostic, so the OCC version predicate lives in the consumer repository's SQL, which makes optimistic concurrency a **repository contract the adapter must prove**, not a kit guarantee. The suite is that proof. Framework-agnostic (assertions throw plain `Error`s; bind with `it(test.name, test.run)` under vitest/jest/node:test), one isolated environment per test via a consumer-supplied harness. **Error matching is by name along the `cause` chain, never `instanceof`**: the suite ships in its own bundle entry, and cross-entry (or cross-install) class identity would otherwise fail every compliant adapter spuriously. Covers: the **mandatory two-writer conflict** (stale writer must reject with `ConcurrencyConflictError`; final version (and, with the `snapshotState` capability, deep-equal state) equals the winner's; the outbox contains *exactly* the winner's events, compared by eventId), insert routing on `persistedVersion === undefined` after pre-save mutations, version arithmetic + predicate baseline, rollback leaving state/version/outbox untouched, identity-map sameness, deletion finality (same instance and, capability-gated, re-created instances), the **stale-delete conflict** (capability-gated: a predicated `DELETE … WHERE version = ?` must reject instead of destroying the concurrent writer's update), event lifecycle (cleared on commit, kept on rollback), and `persistedVersion` syncing only after commit. Tests for absent capabilities come back **marked `skipped`** with a loudly-failing `run()`: bound via `(test.skipped ? it.skip : it)(test.name, test.run)` they stay visible in every report, and a naive binding fails instead of green-no-op'ing; capabilities are captured at suite creation. Outbox eventIds are compared as a sorted multiset (no ordering requirement on `committedOutboxEvents`); `snapshotState` projections must be roundtrip-stable (documented, and the failure message names the projection as a suspect); `env.run` must provide unit-of-work semantics (identity map + deletion gates): `withCommit`-only setups without equivalents are outside the suite's scope. A teardown failure never masks the in-flight contract diagnostic; adapter load failures surface as contract violations, not bare TypeErrors. The suite's JSDoc classifies which tests prove adapter SQL vs read-path/UoW wiring and documents the sequential-deterministic limitation (lock interaction and raw serialization-failure mapping need adapter-specific tests). SQL/ORM adapters must run the suite against a real database (testcontainers); the in-memory reference adapter in `src/testing/repository-contract.test.ts` (repo-only, not shipped to npm; identity-map read path with `isDeleted`, enroll-before-write, real predicates on update AND delete) is the copyable example, and two mutant tests pin that the suite exposes a repository missing the update predicate or the delete predicate.

Companion API: **`IUnitOfWorkRepository<TAgg, TId, Evt>`** (main entry, defined alongside `IRepository` in `src/repo/repository.ts`) is the canonical unit-of-work-facing repository shape (`getById`/`getByIdOrFail`/`save(aggregate)`/`delete(aggregate)`, branded ids end-to-end); the suite's `ContractRepository` is its minimal structural subset. Repository contract refinements: `save()` enrolls **before** the row write, so the deleted-gate throws `AggregateDeletedError` before any SQL instead of surfacing as a confusing conflict against the deleted row. The corollary is now documented as a hard rule (guide rule 10 + `ConcurrencyConflictError` JSDoc): **a repository write rejection aborts the unit of work**; catching it and continuing in the same `run()` would commit the failed aggregate's events, so an OCC retry always means a fresh `run()`.

### Added: `aggregateVersion` on harvested events, distinct from the event schema version

`DomainEvent` gains an optional **`aggregateVersion`** field: the producing aggregate's version at COMMIT time, identical to the OCC version the row write carries. **Deliberately distinct from `event.version`**, which is (and remains) the payload's *schema* version for upcasting. The two must never be conflated. `withCommit` stamps it automatically at the harvest boundary onto a frozen copy of each event (events are deeply frozen at creation; the aggregate's own `pendingEvents` stay untouched; a value pre-set via `CreateDomainEventOptions.aggregateVersion` is never overwritten), so the outbox and the in-process bus receive stamped events with zero changes to the `Outbox` port or to aggregate code. All events of one aggregate in one commit share the version (their relative order within the commit is the harvest order); event-store stream positions for event-sourced aggregates remain the event store's concern. Consumers use it for ordering, per-commit idempotency watermarks, debugging, and projections; the outbox guide now recommends persisting `eventId`/`aggregateId`/`aggregateType`/`aggregateVersion` as indexed columns, **with the safety rules spelled out**: dedup keys on `eventId`, never on `(aggregateId, aggregateVersion)` alone (all events of one commit share the version; a version-keyed dedup would silently drop every event after the first), and watermarks advance only after ALL events of a version are processed. The stamp is a **`withCommit`-harvest-boundary guarantee**: event-store appends from `pendingEvents` (the ES save path), hand-published bus events, and manual `outbox.add` calls do not carry it, documented in the outbox and event-sourcing guides (stream-rebuilt projections see `undefined`; the store's position is the ES ordering authority), and hand-rolled orchestrations must stamp it themselves. Hardening: a pre-set `aggregateVersion` AHEAD of the aggregate's commit version now throws at the harvest (a leaked replay fixture would otherwise advance consumer watermarks past real history); events are documented as plain-data objects (the harvest's stamping spread does not carry class prototypes). The repository contract suite's mandatory test asserts the winner's committed outbox events carry exactly the winner's commit version (and its failure message names the outbox read-back mapping as the first suspect).

### Added: `DuplicateAggregateError`, the insert-path counterpart to the OCC conflict

New `InfrastructureError` subclass for the unique-violation race: a repository's INSERT path hits an existing row because two creators raced on a business-derived id or the id generator collided. Same delegation model as `ConcurrencyConflictError`: the kit ships the class, the consumer repository maps its driver's unique-violation signal to it (Postgres SQLSTATE `23505`, MySQL errno `1062`, SQLite `SQLITE_CONSTRAINT_UNIQUE`) instead of letting a raw driver error escape uncatchable-by-class. NOT retryable (re-running the same INSERT cannot succeed); map to HTTP 409 or, for idempotency-key flows, load the existing aggregate and treat the request as already applied. The repository guide's save() skeleton shows the mapping; the contract test suite gains a capability-gated duplicate-insert test (requires `createAggregateWithId`; the existing row must be untouched by the rejected insert: version AND, with `snapshotState`, deep-equal state, with the duplicate built at a different version so clobbering is visible) plus a mutant test pinning that an unguarded upserting insert fails it; the in-memory reference adapter implements the check. The suite's stance is explicit: `save()` is insert-or-update, never upsert; create-idempotency belongs in the use case; a deliberately upserting adapter opts out of the duplicate test ALONE via `insertsAreDuplicateChecked: false` (default `true`), without losing the deletion-finality coverage that `createAggregateWithId` also gates. The central error guide (result-vs-throw.md) maps it to HTTP 409 alongside `ConcurrencyConflictError`, with opposite retry semantics.

### Changed: kit error classes pin their runtime `name`

All concrete error classes (`ConcurrencyConflictError`, `AggregateNotFoundError`, `AggregateDeletedError`, `MissingHandlerError`, `NestedUnitOfWorkError`, `TransactionClosedError`, `CommitError`, `RollbackError`) now pass an explicit `options.name` to `BaseError` instead of relying on `constructor.name`. Two consequences: the names survive class-name minification in consumer builds, and **subclasses inherit the pinned name** (`class PgConflictError extends ConcurrencyConflictError` still reports `name === "ConcurrencyConflictError"`), which is what the contract suite's name-based error matching keys on, with a prototype-chain fallback for errors from older kit copies.

### Changed: the "no Fowler UoW" stance in the design-decisions guide is consciously revised

`docs/guide/design-decisions.md` no longer claims the kit categorically ships no Fowler-style Unit of Work. The revised section ("TransactionScope stays minimal; the Unit of Work lives above it") explains where the pieces actually landed: change detection on the aggregate (`changedKeys` / `hasChanges`, deliberately not ORM-style), commit orchestration in `withCommit`, and the opt-in `UnitOfWork` facade (tx-bound repository registry, per-operation identity map, repository-side aggregate enrollment) shipped in this release (see the Added entries above). `TransactionScope` remains the minimal port; `withCommit` with hand-rolled repositories remains fully supported. The same revision is reflected in `docs/guide/outbox.md` and the `TransactionScope` JSDoc.

## [1.1.0] - 2026-06-10

Bug-fix and hardening release from a full-library audit (23 fixes: 5 P1 + 8 P2 + 10 P3) plus an adversarial code review of the fix branch itself (7 more). Two additive API surfaces make this a minor: the optional `withCommit` dep **`onPublishError(error, events)`**, and the snapshot mapping hooks **`toSnapshotState`/`fromSnapshotState`** with the trailing `TSnapshotState` generic on `BaseAggregate`/`AggregateRoot`/`EventSourcedAggregate`. Behavioral contract changes to know about: `withCommit` never rejects after the commit; `CommandBus`/`QueryBus` throw on duplicate registration; `vo()`/`ValueObject` reject function-valued props with a `TypeError`; `createSnapshot` fails fast on non-plain-data state. Test suite grew from 470 to 569.

### Fixed: remaining audit P3s: empty-history sentinel, metadata prototype pollution, NaN consistency, `voWithValidation` error path

Four more low-severity fixes. (1) `loadFromHistory([])` no longer calls `markRestored`: it replaced the never-persisted sentinel with `persistedVersion = 0`, flipping repository routing from INSERT to UPDATE against a nonexistent row. (2) `mergeMetadata` copies keys via `defineProperty` instead of `Object.assign`, whose `[[Set]]` semantics invoked the `__proto__` setter for parsed-JSON metadata (outbox rows, message envelopes) and installed an attacker-controlled prototype. (3) `deepEqual`'s documented NaN semantics now hold everywhere numbers are compared: NaN elements in TypedArrays, two invalid Dates, and two NaN `Number` wrappers compare equal (SameValueZero, where `+0 === -0` is preserved, unlike `Object.is`). (4) `voWithValidation`'s default failure message used `JSON.stringify`, which throws for cyclic or BigInt-bearing input, so the error path of a Result-returning function never throws now (best-effort rendering with fallback). Documented: non-data values (functions, Promise/WeakMap/WeakSet) still throw a `TypeError` from `vo()`: they cannot occur in parsed JSON and signal programming errors, not validation failures.

### Changed: shared mutator throwers; documented deny-list limitation; one source of truth for reference-compared built-ins

`deepFreeze`'s Date/Map/Set mutator shadows are now shared module-level functions instead of per-instance closures; `createDomainEvent` freezes a Date per event, so the previous 16 closure allocations per event were pure churn on the hot path. The mutator blocking is documented as deny-by-enumeration (a future runtime mutator like the stage-3 `Map.prototype.getOrInsert` is not blocked until the list is updated; it is a guard rail, not a security boundary). The clone-vs-alias rule between `deepEqual` and `deepOmit` now lives in one exported set (`REFERENCE_COMPARED_TAGS` in `is-built-in.ts`), so the two modules cannot drift; `Entity`'s class-instance state ownership-transfer contract is documented on the public constructor and `setState`.

### Fixed: bus/outbox edge cases: thrown-object diagnostics, duplicate registration, negative `getPending` limit, `markPersisted` isolation

Four low-severity fixes from the bug audit. (1) Handlers throwing non-Error values (driver SDKs commonly throw `{ code: … }` objects) no longer collapse to `err("[object Object]")`; `CommandBus`/`QueryBus` JSON-serialise the thrown value into the error string, and `EventBusImpl` attaches it as the wrapping Error's `cause`. (2) `CommandBus.register`/`QueryBus.register` now throw on duplicate registration instead of silently replacing the previous handler (which became dead code with no signal); wiring bugs surface at startup. (3) `InMemoryOutbox.getPending` clamps negative limits to zero: `slice`'s end-relative indexing previously turned a dispatcher's `batchSize - inFlight` going negative into "dispatch almost the whole backlog". (4) `withCommit`'s post-commit `markPersisted` loop isolates per-aggregate failures: a throwing user `onPersisted` hook no longer leaves the remaining aggregates un-marked (double-emitting their events on the next commit) nor rejects the committed write; the hook is documented as observer-only.

### Fixed: `vo()` no longer silently drops symbol-keyed properties

`vo()` cloned via `structuredClone`, which silently drops symbol-keyed properties, yet `voEquals`/`deepEqual` DO consider symbol keys, so a symbol-keyed value vanished from the VO while still being claimed by the equality contract. (The existing test passed vacuously: `Object.isFrozen(undefined) === true`.) `vo()` now walks plain objects, arrays, and **Map values** itself, preserving symbol keys, shared-reference identity, and cycles through Map values, with `__proto__`-as-data safety. Map keys and Set members must be primitive because their identity-based lookup semantics cannot survive defensive cloning while retaining Value Object equality. Only atomic built-ins (Date, RegExp, TypedArrays, ArrayBuffer, wrappers, Error) delegate to `structuredClone`, brand-verified against `Symbol.toStringTag` spoofing. Function values throw the documented data-not-behaviour `TypeError` everywhere (including inside Map values, previously a raw `DataCloneError`); Promise/WeakMap/WeakSet throw a descriptive `TypeError` ("Value Objects are plain data") instead of `DataCloneError`. Custom class instances and subclasses of built-ins are rejected instead of being cloned into incomplete objects that have lost private fields, non-enumerable state, or internal slots.

### Fixed: `deepOmit` no longer reuses path-sensitive predicate results across shared references

The visited cache served two purposes at once, cycle detection and structure sharing, so an object reached via two paths got the clone computed under the *first* path, even when `ignoreKeyPredicate` decides per path: `deepOmit({ a: s, b: s }, { ignoreKeyPredicate: (k, p) => k === "x" && p[0] === "a" })` wrongly dropped `b.x` too. With a predicate, the cache now only tracks in-progress ancestors (pure cycle detection) and every path gets its own clone; cycles still terminate and are preserved. Without a predicate, results are path-independent and shared references keep deduplicating to a single clone, exactly as before. Transitively fixes `deepEqualExcept`/`voEqualsExcept` with path-sensitive predicates over DAG-shaped inputs. Per-path cloning is inherently exponential on diamond-shaped sharing (a node reachable via 2^n paths is cloned 2^n times), so the path-sensitive walk aborts with a descriptive error after one million node visits instead of hanging the process.

### Fixed: `deepEqual` / `deepOmit` no longer crash (or mis-compare) on `Symbol.toStringTag` spoofing

Type detection was purely tag-based, then type-specific code ran unverified: `deepEqual({ [Symbol.toStringTag]: "Date" }, …)` crashed with `objA.getTime is not a function`, spoofed `"Map"` with `mapA is not iterable` (same class of crash in `deepOmit`'s `cloneBuiltIn`), and two plain objects spoofing `"Array"` compared equal regardless of content (both sides got `length === undefined`, so the element loop never ran). Tags are now brand-verified through internal-slot probes (`Date.prototype.getTime`, the `Map`/`Set` `size` getters, `ArrayBuffer.isView`, wrapper `valueOf`s, …): the one check `Symbol.toStringTag` cannot spoof, still cross-realm safe. Spoofed objects are compared/cloned as the plain objects they are; a genuine built-in never equals a spoofed lookalike; arrays are detected via `Array.isArray` in both modules. Real built-ins behave exactly as before.

### Fixed: snapshots of states with class-based child entities no longer silently corrupt; new `toSnapshotState` / `fromSnapshotState` hooks

`createSnapshot` and both restore paths ran `structuredClone` over the state. For the documented class-children pattern (`OrderState` containing `OrderItem extends Entity`) the clone silently stripped prototypes: snapshot and restore *appeared* to succeed, and the aggregate crashed on the first child-entity method call, arbitrarily far from the cause. Function-valued state members crashed `createSnapshot` outright with a cryptic `DataCloneError`. A prototype-preserving clone was rejected as a fix: a snapshot is a persistence artifact, and prototypes cannot survive the snapshot-store round-trip anyway: the snapshot state *must* be plain data.

Two changes: (1) the default `toSnapshotState` now walks the state graph and **fails fast with the offending path** ("state.items[0] is a class instance (OrderItem); override toSnapshotState()/fromSnapshotState()…") for class instances, functions, Promise/WeakMap/WeakSet, Errors (structuredClone downgrades subclasses to plain `Error` and silently drops custom fields) and enumerable symbol-keyed properties (silently dropped by structuredClone); (2) new overridable hooks `toSnapshotState(state)` / `fromSnapshotState(stored)` plus a trailing `TSnapshotState` generic (default `TState`) on `BaseAggregate`/`AggregateRoot`/`EventSourcedAggregate` let aggregates map class children to a plain DTO shape and reconstruct them on restore, honest across the persistence boundary. The guard's built-in detection is brand-verified (a `Symbol.toStringTag` spoofer cannot smuggle functions past it) and its plain-object walk mirrors `structuredClone` exactly: own enumerable string-keyed values only. Plain-data states are unaffected. Additive API: confirms the next release is a minor (1.1.0).

### Fixed: `loadFromHistory` rolls back on mid-stream failure (all-or-nothing)

When a replayed event threw mid-stream, `loadFromHistory` returned `err` but left the aggregate partially mutated: `_state` already reflected the events before the failure while `version` was never advanced; state and version were mutually inconsistent, and reusing or re-loading the aggregate produced wrong results. Its sibling `restoreFromSnapshotWithEvents` always promised (and implemented) all-or-nothing rollback. `loadFromHistory` now snapshots the pre-call state and restores it in the catch path, both for `DomainError`s (returned as `err`) and for propagating non-domain throws alike. Partial replay is never observable.

### Fixed: `EventSourcedAggregate` handler lookup no longer walks the prototype chain

The `handlers` map is an object literal, so `this.handlers[event.type]` resolved through `Object.prototype` for corrupt or adversarial stream rows: an event with `type: "toString"` invoked `Object.prototype.toString` as the handler and silently replaced the aggregate state with the string `"[object Undefined]"`; `"constructor"` silently no-opped; `"__proto__"` / `"hasOwnProperty"` crashed with a raw `TypeError` instead of the documented `MissingHandlerError`. The lookup is now guarded with `Object.hasOwn`, so every unregistered type, including `Object.prototype` member names, consistently throws `MissingHandlerError` and leaves state and version untouched, in `apply` and in the replay paths (`loadFromHistory`, `restoreFromSnapshotWithEvents`).

### Fixed: `ValueObject` and `Entity` no longer freeze caller-owned objects in place

The class-based `ValueObject` constructor ran `deepFreeze({ ...props })`: the spread only copies the top level, so every nested object of the caller's input was frozen **by reference**: the caller's own graph silently became immutable (later writes throw in strict mode). The constructor now deep-clones `props` with the same clone as `vo()` (with Map/Set entries walked, so caller-owned objects inside collections are never frozen or mutator-shadowed in place, verified down to a Date inside a Map), then freezes the clone; later mutation of the input no longer bleeds into the VO. Aligned with `vo()`, the constructor now also rejects function-valued props and custom class instances with a descriptive `TypeError`. Similarly, `Entity`'s constructor and `setState` froze the very state object the caller passed; they now take a shallow copy first for plain objects and arrays (class instances and primitives pass through unchanged, since spreading would strip an instance's prototype). The shallow-freeze design is unchanged: nested state objects stay shared, there is still no deep clone on reads.

### Fixed: `deepFreeze` now actually delivers deep immutability for Date, Map and Set

`Object.freeze` does not protect internal slots: `event.occurredAt.setTime(0)` succeeded on a frozen event and `vo({ m: new Map() }).m.set(…)` succeeded on a frozen VO: a mutating subscriber could poison the timestamp (or any Map/Set payload) for every subsequent handler, exactly the scenario the deep-freeze guarantee claims to prevent. `deepFreeze` now shadows the mutator methods of Date (`setTime`, `set*`), Map (`set`/`delete`/`clear`) and Set (`add`/`delete`/`clear`) with throwing own properties and recursively freezes Map/Set contents (entries are not own keys, so the regular key walk missed them). The shadows are non-enumerable: invisible to `Object.keys`/spread/`deepEqual`, and `structuredClone` drops them, so `vo()` round-trips are unaffected. Reads work unchanged. Non-extensible built-ins (frozen, sealed, or `preventExtensions`'d) are skipped: they cannot receive shadow properties (best effort, no crash). The Date/Map/Set dispatch is brand-verified via the same internal-slot probes as `deepEqual`/`deepOmit`, so a plain object spoofing one of these tags through `Symbol.toStringTag` is simply frozen as a plain object instead of crashing the freeze (or receiving useless shadow methods). Additionally, `createDomainEvent` now defensively copies `options.occurredAt`: the event no longer shares the caller's live Date instance. Tests that asserted identity (`event.occurredAt === when`) were updated to value equality; that identity was the bug.

### Fixed: `withCommit` no longer rejects when a post-commit `bus.publish` fails; new optional `onPublishError` hook

The `EventBus.publish` contract throws after dispatching when any subscriber failed, so a single throwing in-process subscriber made `withCommit` reject AFTER the transaction had committed and `markPersisted` had run. The caller received a use-case failure for a committed write (and lost the result, e.g. the new order's id); a typical caller retries, double-executing the write. This also contradicted `withCommit`'s own documentation, which frames publish failure as recoverable eventual consistency: the outbox already holds the events and an outbox dispatcher will deliver them.

`bus.publish` failures after the commit are now caught and never reject `withCommit`; the committed `result` is always returned. The error is reported to the new optional `deps.onPublishError(error, events)` hook (wire it to your logger/metrics); the hook is observer-only, so its own failures are swallowed too. Pre-commit failures (use-case errors, the recordEvent guard, `outbox.add`) reject exactly as before and roll the transaction back. Note: `onPublishError` is additive public API, so the next release should be a minor (1.1.0), not a patch.

### Fixed: `deepEqualExcept(x, x)` no longer returns `false` for objects containing an Error or ArrayBuffer

`deepEqual` compares its unhandled built-ins (Error, ArrayBuffer, SharedArrayBuffer) by reference, intentionally, but `deepOmit` cloned them via `structuredClone`, producing two distinct instances. `deepEqualExcept` (deepOmit both sides, then deepEqual) therefore reported even the *same object compared with itself* as unequal: reflexivity was broken, and `voEqualsExcept` inherited the bug. `cloneBuiltIn` now passes every type that `deepEqual` compares by reference (Error, ArrayBuffer, SharedArrayBuffer, plus the already-aliased Promise/WeakMap/WeakSet) through by reference; types `deepEqual` compares by value (Date, RegExp, Map, Set, TypedArrays, DataView, wrappers) are still cloned.

### Fixed: `deepOmit` (and `deepEqualExcept` / `voEqualsExcept`) no longer crash on Promise, WeakMap, WeakSet

`isBuiltInObject` classifies `Promise`/`WeakMap`/`WeakSet` as atomic built-ins, but `cloneBuiltIn` fell through to `structuredClone` for them, which rejects all three with `DataCloneError` (`#<Promise> could not be cloned`). Any `deepOmit` call over a graph containing one of these crashed, and `deepEqualExcept`/`voEqualsExcept` inherited the crash. These types have no meaningful by-value copy, so `cloneBuiltIn` now passes them through by reference, which also keeps `deepEqualExcept` reflexive for them, since `deepEqual` compares unhandled built-ins by reference.

### Fixed: `vo()` / `ValueObject` no longer crash on props containing a non-empty TypedArray

`deepFreeze` called `Object.freeze` on every nested object, but the spec forbids freezing an ArrayBuffer view with elements, so `vo({ data: new Uint8Array([1, 2, 3]) })` (and any class-based `ValueObject` with a TypedArray prop) threw `TypeError: Cannot freeze array buffer views with elements`, even though `deepEqual`/`deepOmit` explicitly support TypedArrays. `deepFreeze` now treats ArrayBuffer views (TypedArrays, DataView) as atomic and passes them through unfrozen, mirroring `deepEqual`'s atomic treatment; the surrounding object graph is still deeply frozen. Documented limitation: view contents remain mutable, since freezing cannot protect the underlying buffer.

### Fixed: `EventBusImpl.publish` no longer lets a synchronously throwing handler bypass the error-aggregation contract

`EventHandler` permits plain synchronous handlers (`Promise<void> | void`), but `publish` invoked handlers directly inside `.map(...)`, so a synchronous throw escaped before `Promise.allSettled` received the array. Consequences: peer handlers subscribed after the thrower were skipped, remaining events in the batch were never dispatched, the raw error surfaced instead of the documented single-Error/`AggregateError`, and already-started peer promises were orphaned (their rejections became unhandled promise rejections, process-fatal in Node by default). The handler invocation is now wrapped in an async closure so a sync throw becomes a rejection and gets the same allSettled treatment as a rejecting async handler, restoring the contract documented on `EventBus.publish`: peers run, the batch completes, errors are collected and thrown at the end.

## [1.0.1] - 2026-06-01

### Fixed: `@shirudo/result` peer dependency aligned to `^1.0.0`

1.0.0 still declared `@shirudo/result` as `^0.0.6`, a pre-1.0 prerelease of the companion Result library. Bumped the peer (and dev) dependency to `^1.0.0` so a stable ddd-kit pairs with stable `@shirudo/result`, and consumers on `@shirudo/result` 1.x no longer hit a peer-range conflict. The API surface ddd-kit uses (`ok`, `err`, `Result`, `isOk`/`isErr`, `.value`/`.error`) is unchanged between `0.0.6` and `1.0.1`; the full suite (468 tests) passes unchanged. No code changes.

## [1.0.0] - 2026-06-01

First stable release. The API is now under Semantic Versioning: breaking changes will bump the major and ship with a migration path here. The kit's surface (Value Objects, Entities, Aggregate Roots, Domain Events, Repositories, CQRS handlers, the outbox/`withCommit` unit-of-work) is frozen as of this release; the two changes below land with it.

### BREAKING: `@shirudo/base-error` peer-dep bumped to `^5.0.0`; new `voValidated` + `@shirudo/ddd-kit/http` Problem Details presenter

base-error v5 ships a `ValidationError` aggregate (collects N field-level issues, ingests [Standard Schema](https://standardschema.dev) output) and safe-by-default `toProblemDetails()` (RFC 9457). The kit adopts v5 and adds thin, Result-first glue on top instead of re-implementing it.

The v5 bump is BREAKING only at the peer-dep level; ddd-kit's own errors are unaffected. v5 preserves `BaseError` `name` / `_tag` inference (only `StructuredError._tag` changed, which the kit does not use), so the class-discriminated hierarchy (`DomainError`, `InfrastructureError`, `AggregateNotFoundError`, `ConcurrencyConflictError`, `MissingHandlerError`) and the `e.name` / `toJSON().name` / `isBaseError` contracts all hold. The full test suite (461 → 468) passes unchanged across the bump.

New surface:

- **`voValidated(t, (issues, value) => …, message?)`** (`src/validation/`): the Result-axis, multi-issue counterpart to `voWithValidation`. Runs every check, collects each violation into one base-error `ValidationError`, and returns a deep-frozen `VO<T>` only when none fired. Returns `Result<VO<T>, ValidationError>`: the failure is a **value you destructure, not a throw you catch**. `ValidationError` is imported from `@shirudo/base-error` (like `Result` from `@shirudo/result`), not re-exported.
- **`toProblemDetails(error, { member?, status?, … })`**: new opt-in entry point **`@shirudo/ddd-kit/http`**. Projects a `ValidationError` to an RFC 9457 Problem Details object, attaching `publicIssues()` under `errors` (default) or `invalid-params`, defaulting to `422` / `"Validation Failed"`. base-error is safe-by-default and hides issues unless whitelisted; this helper performs that explicit projection. Shipped from a separate subpath so transport concerns stay out of the core barrel.

This establishes a deliberate **two-error-style axis**, documented in [Result vs Throw](https://github.com/shi-rudo/ddd-kit-ts/blob/main/docs/guide/result-vs-throw.md): `DomainError` is thrown and caught at the boundary; `ValidationError` is a Result-axis value you destructure. Validation does **not** fold into the `DomainError` hierarchy by design: a kit hands back the value and stays out of your boundary.

Migration:

1. **Bump the peer dep**: `pnpm add @shirudo/base-error@^5.0.0`. No code changes are required for existing ddd-kit error usage.
2. If you call base-error's `StructuredError.toProblemDetails()` directly, review v5's safe-by-default serialization (technical messages / details no longer exposed without an explicit `mapDetails` projection); see base-error's `MIGRATION.md`.

### Documentation: `llms.txt` + `llms-full.txt` auto-generated at docs build; hand-curated guide moved to `LLM.md`

The repo-root file at `/llms.txt` previously served two distinct audiences with one document: a Howard-convention sitemap (for LLM tools that discover docs via the standard endpoint) AND a hand-curated consumer-coding guide (with rc-rename trail, common-mistakes block, "use X not Y" directives). The two never aligned cleanly: the curated content didn't fit the sitemap convention, and the sitemap couldn't carry the curation.

Split into two artifacts:

- **`LLM.md`** at repo root: hand-curated consumer-coding guide (the former `llms.txt` content), audience: LLM coding tools that read directly from the GitHub repo.
- **`llms.txt` + `llms-full.txt`** generated by [`vitepress-plugin-llms`](https://github.com/okineadev/vitepress-plugin-llms) at docs build time, served at the deployed docs site root. `llms.txt` is the Howard-convention sitemap (section-grouped page index); `llms-full.txt` is the full docs concatenated for paste-into-LLM-context use.

No source / API changes.

## [1.0.0-rc.9] - 2026-05-26

One BREAKING change closing a real consumer-reported footgun in OCC routing, plus a quiet internal refactor that deduplicates the aggregate hierarchy without touching the public API.

Highlights:

- **`persistedVersion` is the correct Insert-vs-Update marker.** The pre-rc.9 convention "route on `aggregate.version === 0`" breaks the moment a fresh aggregate is mutated before its first save, which is common in setup wizards, profile editors, and any factory-followed-by-edit flow. The new `persistedVersion: Version | undefined` field tracks the DB baseline explicitly. Repositories route INSERT vs UPDATE on `persistedVersion === undefined` and use it as the OCC predicate's `WHERE version = ?` baseline (NOT `aggregate.version`, which has already advanced by `pendingEvents.length` since load).
- **`markRestored(version)` is the Post-Load lifecycle marker.** Symmetric with `markPersisted(version)` (Post-Save). Consumers' `reconstitute(...)` factories migrate from `setVersion` to `markRestored`. The pair honours Vernon §11's Factory-vs-Reconstitution distinction at the lifecycle-marker level: load fires no hook, save fires `onPersisted`.
- **Internal refactor**: lifecycle machinery (version + persistedVersion + pending events + markPersisted / markRestored / onPersisted / recordEvent / aggregateType) was duplicated across `AggregateRoot` and `EventSourcedAggregate`. Extracted to a new `BaseAggregate<TState, TId, TEvent>` abstract class between `Entity` and the two flavours. Net -257 LOC across the three files; no public API change.

Migration in one paragraph: in every consumer `Repository.save`, swap `aggregate.version === 0` → `aggregate.persistedVersion === undefined` for INSERT vs UPDATE routing, and `expected = aggregate.version` → `baseline = aggregate.persistedVersion` for the OCC predicate. In every `reconstitute(...)` factory, swap `order.setVersion(version)` → `order.markRestored(version)`. No changes needed for ES aggregates loading via `loadFromHistory` / `restoreFromSnapshotWithEvents`; those now align `persistedVersion` automatically.

441 → 461 tests (+20 covering the H1 factory-then-mutate-before-save regression, `markRestored` semantics, hook isolation between load and save, snapshot-rollback baseline preservation, multi-save cycles, `loadFromHistory` failure-path baseline preservation, and `restoreFromSnapshot` failure-path state preservation).

Per-section migration details below.

### BREAKING: `persistedVersion` replaces `version === 0` as the Insert-vs-Update marker

`Repository.save` implementations that routed INSERT vs UPDATE on `aggregate.version === 0` are broken in any flow where a fresh aggregate is mutated before the first save. A setup wizard, profile editor, or any factory-followed-by-edit advances `version` past zero in memory while the DB row still doesn't exist; the save flow tries an UPDATE that affects zero rows and throws a spurious `ConcurrencyConflictError`.

The fix exposes the DB baseline explicitly on the aggregate API:

- **`aggregate.persistedVersion: Version | undefined`** (new). The version the persistence layer currently holds. `undefined` until the aggregate has been persisted or restored at least once. Repository implementations route INSERT vs UPDATE on `persistedVersion === undefined` and use it as the OCC baseline in the UPDATE's `WHERE version = ?` predicate.
- **`aggregate.version`** keeps its current semantics: an in-memory post-mutation value, bumped by every `setState(_, true)` / `commit()` / `apply()`. It is no longer the right field for INSERT vs UPDATE routing.
- **`markRestored(version)`** (new, protected). Lifecycle marker for the Post-Load transition: syncs both `version` and `persistedVersion` to the loaded DB version, does NOT fire `onPersisted`. Consumers' `reconstitute(...)` factories migrate from `order.setVersion(version)` to `order.markRestored(version)`. Vernon §11 Factory-vs-Reconstitution distinction is now enforced at the lifecycle-marker level: load and save are mechanically separate.
- **`markPersisted(version)`** keeps Post-Save semantics: syncs both fields, clears `pendingEvents`, fires `onPersisted`.
- **Internal alignments**: `AggregateRoot.restoreFromSnapshot`, `EventSourcedAggregate.loadFromHistory`, and `EventSourcedAggregate.restoreFromSnapshotWithEvents` now call `markRestored` internally so the kit's own reconstitution paths align `persistedVersion` automatically.

Migration:

1. **In every consumer Repository's `save`**, swap the routing check:
   ```diff
   - if (aggregate.version === 0) {
   + if (aggregate.persistedVersion === undefined) {
       // INSERT
     } else {
   -   const expected = aggregate.version;
   +   const baseline = aggregate.persistedVersion;
       // UPDATE WHERE version = baseline SET version = aggregate.version
     }
   ```
2. **In every consumer `reconstitute(...)` factory**, swap `setVersion` for `markRestored`:
   ```diff
     static reconstitute(id, state, version): Order {
       const order = new Order(id, state);
   -   order.setVersion(version);
   +   order.markRestored(version);
       return order;
     }
   ```
3. No changes needed for ES aggregates that load via `loadFromHistory` / `restoreFromSnapshotWithEvents`; those now sync `persistedVersion` automatically.

Background: the prior `version === 0` convention was internally inconsistent with the kit's own factory pattern. `Order.place(...)` invokes `commit(state, event)` which bumps `version` to 1, so the documented `version === 0 → INSERT` check would already misroute the kit's own examples if those examples persisted via the documented Repository pattern. The `persistedVersion` field surfaces what was always implicit and lets Repository implementations distinguish "row exists at version N in DB" from "in-memory version is N after N mutations from a never-persisted aggregate."

## [1.0.0-rc.8] - 2026-05-26

Two coordinated BREAKING changes: aggregate-event metadata is now framework-enforced (no more silent missing `aggregateId` / `aggregateType` in the outbox), and the `@shirudo/base-error` peer-dep is bumped to `^4.7.0` to unlock `someChainRetryable` for the OCC retry-chain pattern.

Highlights:

- **Aggregate metadata by construction.** `protected abstract readonly aggregateType: string` on both aggregate flavours, `protected recordEvent(type, payload, options?)` helper that auto-injects `aggregateId`/`aggregateType`, and a runtime guard in `withCommit` that throws if any harvested event is missing either. Closes the long-standing "outbox dispatcher routes nothing because the aggregate forgot a field" footgun.
- **`someChainRetryable` is the canonical retry-chain predicate.** `@shirudo/base-error`'s `isChainRetryable` filters strictly on the `StructuredError` shape (`code` + `category` + `retryable`) and returns `false` for ddd-kit's class-based errors (`ConcurrencyConflictError` etc). 4.7.0 ships `someChainRetryable`, which composes `someCauseChain` over the loose `isRetryable` predicate and walks the whole chain. Peer-dep minimum bumped accordingly so docs can recommend it without a pre-4.7 fallback path.
- **Docs**: `result-vs-throw.md` catch example + helper-compatibility callout (loose vs strict helpers from `@shirudo/base-error`); `repository.md` OCC example updated with tip callout distinguishing `isRetryable` / `someChainRetryable` / `isChainRetryable`; `llms.txt` Silent-runtime block now warns about `isChainRetryable` returning `false` silently.
- **Test coverage**: 435 → 441 (+6 covering the new aggregate-metadata helper and guard).

Migration in one paragraph: every concrete `AggregateRoot` / `EventSourcedAggregate` subclass adds `protected readonly aggregateType = "X";` where X is the canonical domain name; optionally migrate internal `createDomainEvent(...)` calls inside aggregate methods to `this.recordEvent(...)`; consumers on `@shirudo/base-error` 4.6.x bump to 4.7.0 (additive over 4.6.x, no API changes).

Per-section migration details below.

### BREAKING: `@shirudo/base-error` peer-dep bumped to `^4.7.0`

`@shirudo/base-error`'s `isChainRetryable` filters strictly on the `StructuredError` shape (`code` + `category` + `retryable`). ddd-kit's errors extend `BaseError<Name>` directly, discriminating by class (Vernon-canonical DDD) rather than RFC 9457 code/category fields, so `isChainRetryable(err)` returns `false` for `ConcurrencyConflictError` and consumers' OCC retry middleware silently skips the conflict.

`@shirudo/base-error` 4.7.0 ships `someChainRetryable`, which walks the cause chain with the loose `retryable === true` predicate (the same one `isRetryable` uses). It is now the canonical retry-chain check across the ddd-kit guides.

Migration:

- Consumers on `@shirudo/base-error` 4.7.x: no action.
- Consumers on `@shirudo/base-error` 4.6.x: bump to `4.7.0`. 4.7.0 is additive over 4.6.x (only new exports; no API changes), so a clean upgrade.

Docs updated to recommend `someChainRetryable`:

- `docs/guide/result-vs-throw.md`: catch example updated, helper-compatibility callout listing the loose helpers that work with ddd-kit errors vs the strict ones that do not.
- `docs/guide/repository.md`: `ConcurrencyConflictError` example updated, callout explaining the choice between `isRetryable` / `someChainRetryable` / `isChainRetryable`.
- `llms.txt`: new Silent-runtime entry warning about `isChainRetryable` returning `false` for ddd-kit errors; base-error helper list expanded to flag strict-shape helpers as incompatible with ddd-kit's class-based hierarchy.

### BREAKING: `recordEvent` helper + `aggregateType` abstract property; `withCommit` validates aggregate metadata

Aggregate-emitted events now carry `aggregateId` and `aggregateType` by construction, not by user discipline. Three coordinated changes:

1. **`protected abstract readonly aggregateType: string`** on both `AggregateRoot` and `EventSourcedAggregate`. Every concrete subclass MUST declare it as a string literal:

   ```diff
     class Order extends AggregateRoot<OrderState, OrderId, OrderEvent> {
   +   protected readonly aggregateType = "Order";
       static place(id, customerId): Order { ... }
     }
   ```

   This is the breaking change. Existing aggregates fail to compile until they declare the property. The string is what downstream consumers (outbox dispatchers, projection handlers, audit logs) route by, so pick the canonical domain name. `constructor.name` was rejected as a default because it's fragile under minification and bundler transforms; the explicit string is robust.

2. **`protected recordEvent<E extends TEvent>(type, payload, options?)`** on both aggregate flavours. Sugar for `createDomainEvent` that auto-injects `aggregateId = this.id` and `aggregateType = this.aggregateType`. The canonical path for recording events from inside aggregate domain methods:

   ```ts
   class Order extends AggregateRoot<OrderState, OrderId, OrderEvent> {
     protected readonly aggregateType = "Order";

     confirm(): void {
       this.commit(
         { ...this.state, status: "confirmed" },
         this.recordEvent("OrderConfirmed", { orderId: this.id }),
       );
     }
   }
   ```

   Direct `createDomainEvent(...)` calls outside aggregates still work and are still appropriate for system events, integration events, or anything the aggregate didn't emit.

3. **Runtime guard in `withCommit`** validates every harvested event has both `aggregateId` and `aggregateType` set. Throws a diagnostic error naming the event type and listing missing fields:

   ```
   withCommit: event "OrderCreated" is missing aggregateId and aggregateType.
   Use this.recordEvent(type, payload) inside aggregate methods instead of
   createDomainEvent(...); recordEvent auto-injects aggregateId and
   aggregateType. Outbox dispatchers and projection handlers rely on these
   fields for routing.
   ```

   This catches the case where someone bypassed `recordEvent` by calling `createDomainEvent` directly inside an aggregate.

**Also tightened**: `AggregateRoot`'s `TEvent` generic now constrains `extends AnyDomainEvent = never` (matches `EventSourcedAggregate`). Tests using ad-hoc `{ type: "X"; value: number }` event shapes were migrated to proper `DomainEvent<T, P>` shapes.

Migration:

- Every existing `AggregateRoot` / `EventSourcedAggregate` subclass adds one line: `protected readonly aggregateType = "X";` where X is the canonical aggregate name.
- Optional but recommended: migrate internal `createDomainEvent(...)` calls inside aggregate domain methods to `this.recordEvent(...)`. The new helper is shorter and removes the chance of forgetting `aggregateId`/`aggregateType`.
- Tests / examples using ad-hoc inline event types (`{ type: "X"; ... }`) must move to proper `DomainEvent<T, P>` shapes, since `AggregateRoot`'s TEvent now requires `AnyDomainEvent`.

Future direction (NOT in this release): the cleaner long-term shape splits `DomainEvent` into a base type and a richer `AggregateDomainEvent` that REQUIRES `aggregateId` and `aggregateType` at the type level. That would eliminate the runtime guard entirely. Candidate for 2.0.

435 → 441 tests (+6 covering the new helper and guard).

## [1.0.0-rc.7] - 2026-05-24

The settling-period release before 1.0. No breaking changes since rc.6; this cycle is dedicated to hardening, doc completeness, and consumer-feedback follow-through. Real-world production usage of rc.5/rc.6 surfaced one footgun (forgotten `super.markPersisted` in a subclass) and the architectural depth of several DDD patterns the kit had implemented but never explicitly documented.

Highlights:

- **`onPersisted(version)` Template-Method hook** on both aggregate flavours. The proper extension point for post-persist logging, metrics, and cache eviction; overriding `markPersisted` directly is now structurally discouraged (silent `pendingEvents` leak if `super` is forgotten). Closed via the GoF Template Method pattern: framework owns the cleanup; subclasses override the hook.
- **`withEventIdFactory` / `withClockFactory`**: scoped factory helpers with try/finally restore + runtime thenable-guard catching the async-misuse footgun. Closes the parallel-test and multi-tenant race conditions inherent to the module-global factory design.
- **Process Manager / Saga example** (`examples/saga/`) showing the canonical Order → Payment → Shipping flow with compensation paths, the last big pedagogical gap.
- **Read-Side Projections guide** (`docs/guide/projections.md`): end-to-end CQRS read flow from outbox dispatcher to QueryBus, including the `last_event_id` idempotency trick and the projection-vs-process-manager distinction.
- **Snapshot policies** documented (`event-sourcing.md`): three canonical strategies (every-N, time-based, background-sweep) with explicit trade-offs.
- **Reconstitution pattern** (state-stored + ES): Vernon §11's factory-vs-reconstitution distinction documented with worked code for both flavours.
- **`InMemoryOutbox<Evt>` reference implementation** alongside `EventBusImpl`.
- **DDD-canonical architectural notes**: where invariants live (per-state/per-event/per-method/cross-aggregate), Domain Services and Bounded Contexts in design-decisions, static-factory convention (Vernon §11 Aggregate Factory), the globals-vs-DI trade-off for clock/id factories.
- **Sharpened contracts**: `withCommit` aggregate-dedupe by reference (defensive), event-ordering contract within vs across aggregates (Vernon §10 distinction made explicit), Identity Map requirement on `IRepository` implementations (Fowler PoEAA), IdGenerator collision/monotonicity requirements.
- **Test coverage** grew from 416 to 435 (+19): dedicated tests for `core/errors` and `repo/scope`, regression tests for every new contract, three Saga end-to-end scenarios.

Several previously-published claims were re-reviewed against the DDD canon (Vernon / Young / Khononov / Evans / Fowler) and sharpened where they overstated. The library's posture is now consistent: ship parts not glue, document the conventions the parts assume, and stay honest about what's pragmatic-default versus what's DDD-canonical.

The next step is 1.0 unless rc.7 surfaces new feedback that requires API-level changes.

### Added: Document IdGenerator collision and monotonicity requirements

`IdGenerator<Tag>` consumers can today implement `next: () => Date.now().toString() as Id<...>`: compiles fine, looks clean in tests, collides silently in production. The kit makes no attempt to dedupe or detect collisions, so a duplicate id either overwrites an earlier row (under unique-key constraints) or silently aliases two different entities (without).

JSDoc on `IdGenerator` in `src/core/id.ts` now states the requirement explicitly with concrete safe choices (`crypto.randomUUID`, ULID, UUIDv7, KSUID) and the unsafe-looking-fine traps (`Date.now()` alone, process-local counter without persistence, sequential id from non-atomic state). One-paragraph echo of the same requirement in `docs/guide/repository.md` next to the `IdGenerator` introduction, plus a note that `EventIdFactory` has identical semantics.

### Added: Document Identity-Map requirement for Repository implementations

`docs/guide/repository.md` gains a new "Identity Map: one instance per aggregate per Unit of Work" section that names the unspoken assumption behind `withCommit`'s aggregate-dedupe: two `getById(id)` calls within the same UoW MUST return the **same in-memory instance**. This is Fowler's Identity Map pattern (*PoEAA*, 2002), implicitly assumed by Evans, Vernon, Khononov, and the broader DDD/CQRS-ES canon, but never previously stated in the kit's docs.

Without the contract spelled out, a consumer could read `withCommit`'s dedupe behaviour as "the kit handles aggregate identity entirely" and build a Repository without Identity-Map semantics, silently corrupting outbox dispatch when two distinct instances with the same id are returned.

The new section covers: the contract verbatim, why it matters (dedupe is by JS object identity, not by aggregate id), how most ORMs provide it for free (Drizzle session, Prisma client, EF Core context, Mongo session), and a worked code snippet for hand-rolled repositories using a per-UoW `Map<TId, TAgg>`. Closes by warning that the identity map's lifetime IS the Unit of Work: caching across UoW boundaries silently bypasses optimistic concurrency.

Cross-referenced from `withCommit`'s JSDoc so a reader landing on the duplicate-aggregate dedupe behaviour sees the Repository requirement that makes it sound.

### Changed: `withCommit` dedupes aggregates by reference

If a use case accidentally returns the same aggregate instance more than once in the `aggregates` array, typically because two repository references resolve to the same identity-map entry, `withCommit` now dedupes by JavaScript object identity before harvesting. Each event lands in the outbox exactly once and `markPersisted` fires exactly once.

Previously the same event would land in the outbox twice (duplicate `dispatchId` collisions in `InMemoryOutbox`, row-uniqueness conflicts in a SQL outbox without `(eventId)` constraints) and `markPersisted` would run twice on the same aggregate (second call a no-op since `pendingEvents` was empty after the first, but version assignment ran twice with the same value).

Dedupe is by object identity (`new Set(aggregates)`). Two **different** instances with the same logical id, which would indicate a separate aggregate-instance-sharing violation upstream, cannot be detected at this layer. Defensive behaviour change, non-breaking: no consumer's existing code does worse after this change.

JSDoc on `withCommit` mentions the dedupe behaviour explicitly so the contract is part of the published surface.

### Added: Doc: globals-vs-DI trade-off for `EventIdFactory` / `ClockFactory`

`docs/guide/design-decisions.md` gains a new section naming the architectural choice the kit made: module-level globals + scoped helpers + per-call overrides for `EventIdFactory` and `ClockFactory`, instead of Vernon IDDD §13's preferred constructor-injection pattern. Reading the docs in order without this section, a consumer sees the global-with-helpers path as THE supported way and either assumes the kit endorses globals as best practice, or rolls Vernon-DI ad-hoc without realising the kit's per-call `{ eventId, occurredAt }` is the canonical hook for it.

The new section spells out:

- **Why globals are the default.** Production fast path (events with default clock + UUID) benefits from minimal aggregate-construction surface.
- **Trade-off table.** Race-free-structurally vs minimal-constructor, edge-runtime plumbing, DDD-canon strictness.
- **Worked code snippet showing Vernon-DI on top.** Constructor-injected `clock` and `idGen`, no globals touched, `createDomainEvent`'s per-call `{ eventId, occurredAt }` doing the work. No library change required.
- **When the scoped helpers still win even in a DI-leaning codebase.** Events constructed deep inside domain methods where threading explicit options through every `createDomainEvent` call is awkward.

Doc-only. Honest framing for Vernon-leaning readers; the kit's design choice is preserved.

### Added: Scoped factory helpers `withEventIdFactory` / `withClockFactory`

`setEventIdFactory` and `setClockFactory` mutate module-level globals, which races under two real workloads:

- **Parallel tests**: vitest's default `pool: "threads"` (and `"forks"`) runs test files concurrently. Test A's `setEventIdFactory(deterministicGen)` leaks into Test B's `createDomainEvent(...)` running in parallel; the "call once at bootstrap" advice in the existing JSDoc breaks down here.
- **Multi-tenant request handlers**: Request A and Request B sharing the same process collide on the global if each wants a tenant-specific factory.

New helpers:

```ts
withEventIdFactory(factory, () => { /* sync work */ });
withClockFactory(factory, () => { /* sync work */ });
```

Both install the supplied factory, run the callback, and restore the previous factory in a `finally` block, so restoration happens even when the callback throws. Composable via nesting: an inner `withEventIdFactory` restores back to the outer's factory; the outer restores to the original.

**Sync-contract enforced at runtime.** If `fn` returns a thenable (a Promise or any object with a `then` method), both helpers throw before returning the value to the caller. This catches the async-misuse footgun where the JS try/finally + return semantics would restore the factory before the awaited body of `fn` ran, leaving the awaited code silently reading the previous factory. For async-scoped factories spanning `await` boundaries, use `AsyncLocalStorage`, which is explicitly out of scope for these helpers; build on top if needed.

`setEventIdFactory` / `setClockFactory` stay as the global-mutation helpers (still appropriate for once-at-bootstrap calls); the new helpers are the safer choice for tests and short-lived contexts. Their JSDoc now points at the scoped variants.

Tests cover: factory installed during fn (eventId + clock variants), restored after fn returns, restored after fn throws, fn's return value propagated, nested composition (inner restores to outer, outer restores to original), and the thenable-guard rejecting both real Promises and raw thenables.

### Added: `onPersisted(version)` Template-Method hook on both aggregate flavours

`AggregateRoot` and `EventSourcedAggregate` both gain a `protected onPersisted(version: Version): void` no-op default. `markPersisted(version)` calls it after the framework's cleanup (`setVersion` + `pendingEvents = []`). Subclasses should override `onPersisted` for post-persist logging, metrics, or cache-eviction; never override `markPersisted` directly.

Why: a consumer shipped an aggregate that overrode `markPersisted(version)` without calling `super.markPersisted(version)`. The framework's `pendingEvents = []` reset never ran; subsequent `withCommit` calls re-harvested the same events and double-dispatched them through the outbox. The bug was in user code (forgotten `super`) but the API surface invited it: `markPersisted` was the only obvious lifecycle hook, with no extension point next to it. This release adds the proper extension point structurally.

Design choices documented in JSDoc:

- **`onPersisted` receives only `version`, not the drained events.** Aggregate-level event-driven logic (audit logging, per-event-type side effects) belongs in `EventBus` subscribers or the outbox dispatcher: that's the Aggregate-Boundary separation Vernon's aggregate discipline is meant to preserve. Building event-aware logic into `onPersisted` recreates exactly the boundary problems the framework wants to keep apart. (Object-shape `onPersisted({ version, drainedEvents })` was considered and rejected for this reason; if a use case appears it can be added additively without breaking.)
- **Cleanup runs BEFORE the hook.** `markPersisted` does `setVersion` + `pendingEvents = []` *then* calls `onPersisted(version)`. Hook code can't accidentally read stale events.
- **`onPersisted` stays off `IAggregateRoot`.** Interface is the repository contract (`markPersisted` callable from outside); the hook is an internal subclass extension point. Keeps mock-shaped consumers (`{ id, version, markPersisted, … }`) compiling without ceremony.

Regression tests on both flavours assert the positive path (subclass overrides `onPersisted`, hook fires with correct version, `pendingEvents` is empty at hook time) and include a **negative example test** documenting the bug pattern with explicit ❌/✅ contrast: the same intent expressed via direct `markPersisted` override (broken) vs `onPersisted` override (correct), so any future reader sees exactly what to avoid.

#### Migration

If you override `markPersisted(version)`, switch to overriding `onPersisted(version)`:

```diff
  class Restaurant extends AggregateRoot<RestaurantState, RestaurantId, RestaurantEvent> {
-   public override markPersisted(version: Version): void {
-     // logger.info("persisted", { id: this.id, version });
-     // ❌ Missing super call: pendingEvents leaks; next save double-dispatches
-   }
+   protected override onPersisted(version: Version): void {
+     // logger.info("persisted", { id: this.id, version });
+     // ✅ Framework cleanup already ran; pendingEvents is empty here.
+   }
  }
```

Direct `markPersisted` overrides without `super.markPersisted(version)` silently leak `pendingEvents`, as observed in production usage on rc.5/rc.6. The kit cannot detect the missing `super` in TypeScript (no `final` keyword), but the JSDoc `@sealed`-style warning now flags it explicitly.

Non-breaking: existing overrides that DO call `super.markPersisted` continue to work; the new hook simply gives consumers a safer place to put their logic.

### Added: Reconstitution pattern documented (state-stored + event-sourced)

The kit shipped the mechanisms but only documented half: `loadFromHistory` is the canonical reconstitution path for event-sourced aggregates, but the state-stored case (`Repository.getById` reading a row and rebuilding an `Order` instance) had no documented pattern at all. Consumers had to discover that `protected constructor` + `protected setVersion` together form the kit's state-stored reconstitution surface, accessed via a `static Order.reconstitute(id, state, version)` helper on the aggregate.

New "Reconstitution" section in `docs/guide/aggregates.md` makes the convention explicit and grounds it in Vernon IDDD §11's explicit factory-vs-reconstitution distinction. Notes the terminology variations across DDD authors (Vernon: *reconstitute* / *materialize*; Khononov: *reconstitute*; Greg Young: *rehydrate*; all the same operation). Covers both aggregate flavours with worked code, and a "why reconstitution must NOT record events" subsection making the no-side-effects-on-the-event-pipeline rule explicit.

`docs/guide/repository.md` updated with the matching `getById` implementation showing `Order.reconstitute(row.id, row.state, row.version)` in context for both flavours.

Bonus: fixed a stale fact in `repository.md`'s `getByIdOrFail` description, where `AggregateNotFoundError` is correctly described as an `InfrastructureError` (post the rc.5 error-hierarchy split), not a `DomainError`.

### Added: Static-factory convention documented in the aggregates guide

Every example in the kit uses `static Order.place(...)` / `static Customer.register(...)` style construction, but the prose never named the pattern. New section in `docs/guide/aggregates.md` makes the convention explicit and grounds it in Vernon IDDD §11 *Factories*, specifically the **Factory Method on the Aggregate Root** shape (§11 also covers standalone factory classes for cases that need external dependencies; both are valid).

Includes a worked code snippet showing `Order.place(id, customerId)` recording an `OrderPlaced` event inside the factory, plus three rationales: two from Vernon §11 (domain language, whole-object validity at construction) and one from ES/CQRS canon (atomic creation event). The section explicitly distinguishes which is which so readers don't conflate Vernon's `§11` argument with the event-recording concern.

Calls out that `Order.create(...)` is the weakest verb choice, because it borrows JS boilerplate instead of the ubiquitous language, and recommends a domain-specific verb (place / draft / register / open / submit) when there is one. Notes that `protected constructor` on `AggregateRoot` and `EventSourcedAggregate` makes `new Order(...)` from outside the aggregate's file a compile error, so the static factory is the only public construction path.

### Added: Domain Services + Bounded Contexts notes in design-decisions.md

Two short prophylactic sections close common consumer questions that the kit's API surface raised but never answered:

- **Domain Services**: Vernon IDDD §7. The kit ships no `IDomainService` marker, no base class, no decorator. The reason: a marker that adds nothing at type or runtime level is just noise. A Domain Service is a function or interface alongside your aggregates; file naming and module structure identify it. With an example showing `calculateShippingCost(order, destination, rates): Money` as the canonical shape. Includes the Vernon §7 rule of thumb: a stateful "service" is a sign you've found a new aggregate.

- **Bounded Contexts**: Evans, *Domain-Driven Design* §14. The kit is BC-agnostic. Each BC is a module / package / repo importing the kit; the library prescribes no layout, no naming, no integration. Inter-BC communication is typically outbox + message broker (the topology the kit is designed for, but enforces nothing); the receiving BC translates incoming events via an Anti-Corruption Layer (Evans §14) using plain functions.

### Added: Event-ordering documented for `withCommit`, with the Vernon/Young caveat

The harvest order of events flowing through `withCommit` is now stated explicitly: events are concatenated in the order aggregates appear in the returned `aggregates` array, then in each aggregate's emission order. A regression test in `handler.test.ts` pins this down across three aggregates with multi-event emissions.

Crucially, the same docs now distinguish the two ordering guarantees that consumers conflate at their peril (Vernon IDDD §10; Greg Young):

- **Within a single aggregate**: causal order. `apply` / `commit` / `addDomainEvent` push to `pendingEvents` in domain-method invocation order, and subscribers MUST process them in that order. Inviolable.
- **Across aggregates within one `withCommit`**: incidental order, not a domain guarantee. Aggregates are independent consistency boundaries; events across them are eventually consistent. Parallel outbox dispatchers or message brokers may reorder them at delivery time.

The practical rule, now stated in `outbox.md` and the `withCommit` JSDoc: if a subscriber depends on the order in which events from *different aggregates* arrive, that's the wrong design: use `EventMetadata.causationId` for explicit causation, or a Process Manager to coordinate. Don't engineer against the harvest-order luck of being in the same batch.

### Added: "Where invariants live" map in the aggregates guide

DDD aggregates enforce business rules at four distinct locations and the kit exposes hooks at each, but consumers were re-deriving the map from scratch every time and often choosing the wrong location. New section in `docs/guide/aggregates.md` provides the canonical table:

| Location | What it guards | Library hook |
|---|---|---|
| **Per-state** | structural invariants ("total ≥ 0") | `validateState` (every `setState` / `commit`) |
| **Per-event (ES only)** | lifecycle invariants ("OrderShipped only after OrderConfirmed") | `validateEvent` (start of `apply()`) |
| **Per-method** | command-side guards ("can't confirm an empty order") | inline `if (...) throw` at the top of the domain method |
| **Cross-aggregate** | spanning invariants ("payment within 30min of order") | `EventBus` + Process Manager (eventual consistency) |

Each row has a worked code snippet and an explicit warning that cross-aggregate invariants cannot be enforced transactionally: Vernon's "modify one aggregate per transaction" rule (IDDD §10). If you want transactional cross-aggregate consistency, the aggregate boundaries are wrong.

Bonus: while in the file, fixed two stale facts in the Optimistic Concurrency section: `ConcurrencyConflictError` is now correctly described as an `InfrastructureError` subclass (post rc.5 hierarchy split), and the rc.5-era "repository calls `aggregate.markPersisted`" claim is replaced with the rc.6 `save()`-is-pure-persistence + `withCommit`-owns-the-lifecycle shape.

### Added: Snapshot-policy guidance in `event-sourcing.md`

`createSnapshot` and `restoreFromSnapshotWithEvents` shipped with mechanics-only docs. The when-to-snapshot question dominates load latency at scale and was nowhere addressed. New "Snapshot policies" subsection covers the three canonical strategies:

- **Every-N-events**: simplest, predictable; oversamples hot streams and undersamples cold ones
- **Time-based**: smooths bursts and idle periods; quiet aggregates still get snapshots eventually
- **On-demand / background job**: moves snapshot pressure off the write path; needs operational machinery

Each strategy has working pseudocode with the appropriate snapshot-store sketches, plus an honest trade-off block. The section explicitly notes what the library does NOT ship (no `SnapshotPolicy` port, no default frequency, no built-in sweeper) and adds a closing note on snapshot invalidation when event schemas change.

Bonus: while in the file, fixed a stale rc.5-era `save()` example that still called `markPersisted` from inside `Repository.save`; replaced with the rc.6 pure-persistence shape and a pointer to the `withCommit` lifecycle.

### Added: Process Manager / Saga example (`examples/saga/`)

A worked example showing how `EventBus`, `CommandBus`, `withCommit`, `IRepository`, and `InMemoryOutbox` compose into a Vernon-style Process Manager (IDDD §12-13). Four aggregates (`Order`, `Payment`, `Shipment`, and `CheckoutSaga`, the Process Manager itself) orchestrate a multi-step checkout flow with three end-to-end tests: happy path, payment-failure compensation, and shipping-failure compensation (payment refunded + order cancelled).

The saga is itself an `AggregateRoot<CheckoutSagaState, OrderId>`. This example takes the strict form (`TEvent = never`, outputs are exclusively dispatched commands), but the README documents the looser alternative where Process Managers also publish progress / observability events, as Vernon's IDDD §12 examples often do.

Includes a `README.md` explaining the pattern, the saga-as-aggregate framing, the Saga-vs-Process-Manager terminology (Garcia-Molina/Salem 1987 vs Hohpe/Woolf), EventBus-subscribers-as-reflexes, the compensation-via-forward-commands principle, and production caveats: outbox-dispatcher for durability, optimistic concurrency on the saga aggregate, **idempotent compensating domain methods** (the example's `Payment.refund()` throws on second call: fine for in-process tests, broken under at-least-once delivery; needs rework for production per Newman, *Building Microservices* §4), subscriber error-handling semantics, and saga-timeout strategies.

The library deliberately ships no `Saga` abstraction: sagas vary too much (choreography vs orchestration, state-machine shapes); the example is the documentation. Cross-linked from `docs/guide/cqrs-and-buses.md`.

### Added: Documentation for `Repository.delete` + domain-event pipeline

`IRepository.delete(id)` is pure persistence: the contract takes only the id, so there's no aggregate to harvest pending events from. Consumers who need an event recorded atomically with the row removal had to figure out the wiring themselves. Now spelled out in three canonical patterns (`docs/guide/repository.md` → "Deletion and Domain Events"), framed around the right question: *"is `delete` even the right domain verb here?"* Most user-facing deletes are state transitions (cancel, archive, close, deactivate, terminate) with proper domain names; they aren't deletes at all.

1. **State transition that records an event**: the most common case. The use case calls a domain method like `order.archive()` or `subscription.cancel()`; `save()` persists the new state; `delete(id)` is never called.
2. **Hard-delete with event harvest**: when the row truly must vanish (privacy/regulatory purge, retention windows, true termination) *and* the disappearance is a domain fact subscribers care about. Inside `withCommit`: record the event on the aggregate, call `delete(id)`, return the aggregate in `aggregates[]` so the outbox receives the event before the row is gone.
3. **Hard-delete without event**: internal GC where deletion is invisible to the domain (abandoned carts, expired sessions). If the entity has identity in the ubiquitous language, you probably want pattern 1 or 2 instead.

The new section also notes that `IRepository.delete` is rarely meaningful in pure event-sourced systems: end-of-lifecycle there lives in the stream as a `Closed` / `Terminated` event, and identity persists in the event log. `delete` applies primarily to state-stored aggregates and snapshot tables.

`IRepository.delete`'s JSDoc points at the doc and summarises the three patterns inline.

### Added: Read-Side Projections guide (`docs/guide/projections.md`)

New documentation page for the canonical CQRS read-side flow: outbox → dispatcher → projection handlers → read-model tables → `QueryBus`. Covers the dispatcher loop pattern (polling + queue-based variants), the event-type-keyed projection-handler shape (mirroring `EventSourcedAggregate.handlers`), the `last_event_id` idempotency trick, the QueryHandler-reads-from-projection wiring, and eventual-consistency UX strategies. Closes a long-standing pedagogical gap where the kit shipped all the pieces but never showed them composed end-to-end.

Includes a full topology snippet wiring `withCommit`, `InMemoryOutbox`, `EventBusImpl`, `CommandBus`, `QueryBus`, and a projection together. Explicitly documents what the library does NOT ship (no `ProjectionHandler` type, no dispatcher impl, no replay tooling) and why: projections are consumer territory; the kit's contract ends at the outbox.

Cross-links from `outbox.md` and `cqrs-and-buses.md`; new sidebar entry under "Application Layer".

### Changed: Document the `version === 0` / `version > 0` insert-vs-update convention

`IRepository.save`'s JSDoc and `docs/guide/repository.md` now explicitly document the library's convention for distinguishing fresh aggregates from existing ones: `aggregate.version === 0` means INSERT, `aggregate.version > 0` means UPDATE with the OCC predicate `WHERE id = ? AND version = expected`. Every persistence-layer adapter has to make this distinction; now it's stated once and pointed at from JSDoc. Also fixes two stale facts in `repository.md`: `save()` no longer instructs implementors to call `markPersisted` (the `withCommit` orchestrator owns the lifecycle since rc.6), and `AggregateNotFoundError` / `ConcurrencyConflictError` are correctly described as `InfrastructureError` subclasses, not `DomainError`.

Docs-only: no API change.

## [1.0.0-rc.6] - 2026-05-24

The big architectural hardening pass. Closes the gap between what the kit's docs promised and what the code actually delivered, particularly around the Repository/withCommit lifecycle, the event-port contract, and the EventSourcedAggregate version model. Six breaking changes, all driven by Vernon / Greg Young / Khononov / Axon / EventFlow research into the canonical DDD patterns; each one removes a footgun rather than adding a feature.

Highlights:

- `withCommit` now owns the post-save event lifecycle (harvest, outbox, mark-persisted, publish). `Repository.save` is pure persistence. The previous documented use-case pattern was latently broken: `repo.save` cleared events before they could be harvested.
- `EventSourcedAggregate` loses the `autoVersionBump` flag entirely. Version IS event count per Greg Young / Vernon §9; there is no canonical use-case for opting out, and the flag was non-functional anyway (it promised `setVersion` access that was private).
- `TransactionScope<TCtx>`, `EventBus`, `Outbox`, `withCommit` all tighten their generic constraints: `TCtx` has no default; events must extend `AnyDomainEvent`. The looser shapes invited misuse the kit's own implementations didn't follow.
- `AggregateRoot.domainEvents` is renamed to `pendingEvents` to unify with `EventSourcedAggregate`. The `IAggregateRoot` interface now exposes `pendingEvents` + `clearPendingEvents` so generic repository code works across both flavours.
- `restoreFromSnapshot*` deep-clones the snapshot input, fixing a latent footgun where caller mutations bled into the live aggregate.
- Three convenience helpers (`hasPendingEvents`, `getEventCount`, `getLatestEvent`) removed; `.length > 0` / `.length` / `.at(-1)` are the idioms.

Plus: `InMemoryOutbox<Evt>` reference implementation shipped, entity-collection helpers widened to `ReadonlyArray<T>`, dedicated test files for `core/errors` and `repo/scope` (+21 tests).

Naming: every example identifier follows Vernon's Persistence-oriented Repository style (`orderRepository`, not `orders`).

### Changed: Entity-collection helpers accept `ReadonlyArray<T>`

`findEntityById`, `hasEntityId`, `removeEntityById`, `updateEntityById`, `replaceEntityById`, and `entityIds` now declare their `entities` parameter as `ReadonlyArray<T>` instead of `T[]`. None of these helpers ever mutated the input; the mutable-array signature was forcing callers holding a `readonly OrderItem[]` (e.g. inside a frozen aggregate state slice) to cast or copy unnecessarily. Mutable arrays continue to work since `T[]` is assignable to `ReadonlyArray<T>`.

### Added: `InMemoryOutbox<Evt>` reference implementation

Ships an in-memory `Outbox<Evt>` implementation alongside `EventBusImpl`, so consumers no longer have to copy-paste the Map-backed boilerplate from the docs for every test or quick-start demo:

```ts
import { InMemoryOutbox } from "@shirudo/ddd-kit";

const outbox = new InMemoryOutbox<OrderEvent>();
await withCommit({ scope, outbox, bus }, async (tx) => { … });
```

Uses each event's own `eventId` as the `dispatchId` and keys storage on `eventId`, so re-adds are naturally idempotent. For production, swap it for an outbox backed by your transactional store.

### BREAKING: `withCommit` use case returns `aggregates`, not `events`; `Repository.save` is pure persistence

`withCommit` now owns the post-save lifecycle (harvest pending events, write outbox, mark persisted after commit, publish to bus). `Repository.save` is responsible for **persistence only** and must NOT call `aggregate.markPersisted(...)` itself. This is the Vernon / Axon / EventFlow unit-of-work pattern: `save` is "I wrote this row"; "this aggregate has been committed" is the orchestrator's call to make.

```diff
  await withCommit({ scope, outbox, bus }, async (tx) => {
    const orderRepository = makeOrderRepository(tx);
    const order = await orderRepository.getByIdOrFail(orderId);
    order.confirm();
-   await orderRepository.save(order);  // also called markPersisted internally
-   return { result: order.id, events: order.pendingEvents };
+   await orderRepository.save(order);  // pure persistence, no markPersisted
+   return { result: order.id, aggregates: [order] };
  });
```

```diff
  // Repository implementation
  async save(aggregate: Order): Promise<void> {
    if (aggregate.version !== currentDbVersion + 1) {
      throw new ConcurrencyConflictError("Order", aggregate.id, currentDbVersion, aggregate.version);
    }
    await db.upsert({ id: aggregate.id, state: aggregate.state, version: aggregate.version });
-   aggregate.markPersisted(aggregate.version);  // DON'T do this anymore
+   // withCommit calls markPersisted after the transaction commits
  }
```

Why this is BREAKING and worth doing: the prior contract had `Repository.save` clear pending events as a side effect, but the documented use-case pattern then read `order.pendingEvents` AFTER the call. With a correct `save` implementation that list would be empty by then, and the outbox would receive nothing. The bug was latent in the kit's docs and tests; no integration test exercised the full path. The new shape closes both ends: pending events are harvested by the library (so the user can't get the order wrong), and `markPersisted` only fires after the transaction commits (so a rolled-back transaction never silently consumes the aggregate's pending events).

Migration:
1. Use-case bodies inside `withCommit`: return `{ result, aggregates: [agg, ...] }` instead of `{ result, events: agg.pendingEvents }`.
2. Repository implementations: remove the `aggregate.markPersisted(...)` call from `save`. `save` should now just write and return.
3. Custom orchestration outside `withCommit`: call `aggregate.markPersisted(aggregate.version)` yourself **after** you have harvested `aggregate.pendingEvents` for downstream dispatch.

### BREAKING: Unify `pendingEvents` accessor across both aggregate flavours

`AggregateRoot.domainEvents` / `clearDomainEvents()` are renamed to `pendingEvents` / `clearPendingEvents()`, matching `EventSourcedAggregate`. The shared accessor is hoisted to the `IAggregateRoot<TId, TEvent = never>` interface so a generic `Repository.save()` can harvest pending events uniformly without branching on the aggregate flavour.

```diff
- aggregate.domainEvents              // ReadonlyArray<TEvent>
- aggregate.clearDomainEvents()
+ aggregate.pendingEvents             // ReadonlyArray<TEvent>
+ aggregate.clearPendingEvents()
```

The protected `addDomainEvent(event)` helper on `AggregateRoot` is **unchanged**: the verb-object pattern names what's being added (a domain event), while the container's lifecycle name (`pendingEvents`) describes the not-yet-flushed state. Both readings coexist consistently.

`IAggregateRoot<TId>` gains a second generic param `TEvent` (default `never`) so the interface can carry the typed `pendingEvents` array. Existing consumers writing `IAggregateRoot<OrderId>` keep compiling; `pendingEvents` is `ReadonlyArray<never>` (always empty) for the no-events case.

### Removed: `hasPendingEvents`, `getEventCount`, `getLatestEvent` helpers on `EventSourcedAggregate`

These three convenience methods are deleted. Each was a trivial wrapper that adds API-surface bloat without earning its keep:

```diff
- aggregate.hasPendingEvents()
- aggregate.getEventCount()
- aggregate.getLatestEvent()
+ aggregate.pendingEvents.length > 0
+ aggregate.pendingEvents.length
+ aggregate.pendingEvents.at(-1)
```

`getEventCount` was actively misleading (a method wrapping `.length`); `getLatestEvent` predates `Array.prototype.at()` being idiomatic. Reduces the symmetric surface across both aggregate flavours.

### Fixed: `restoreFromSnapshot*` now deep-clones the snapshot input

`AggregateRoot.restoreFromSnapshot` and `EventSourcedAggregate.restoreFromSnapshotWithEvents` previously did only `freezeShallow(snapshot.state)`, leaving nested fields aliased to the caller's snapshot object. A caller that mutated a nested field on `snapshot.state` after passing it in would silently bleed the mutation into the live aggregate (only the top-level object was frozen).

`createSnapshot` already clones on the way out; the restore paths now mirror that contract on the way in:

```diff
+ const cloned = structuredClone(snapshot.state);
- this._state = freezeShallow(snapshot.state);
+ this._state = freezeShallow(cloned);
```

Adds tests on both flavours that mutate the original snapshot post-restore and assert the aggregate is unaffected. No API change; non-breaking.

### BREAKING: Remove `EventSourcedAggregateConfig` / `autoVersionBump` from `EventSourcedAggregate`

`EventSourcedAggregate` no longer accepts a config object. The `EventSourcedAggregateConfig` interface and the `autoVersionBump` flag are deleted. Every `apply()` bumps the version by one, with no opt-out.

```diff
- super(id, initialState, { autoVersionBump: false });
+ super(id, initialState);
```

The flag was non-functional in practice: its JSDoc promised user-controlled versioning via `bumpVersion()` / `setVersion()` calls, but `setVersion` was `private`, so consumers had no way to actually set the version. Replay (`loadFromHistory`, `restoreFromSnapshotWithEvents`) also ignored the flag entirely, always deriving version from `history.length`. The escape hatch led nowhere.

DDD literature is unanimous on the canonical rule (Greg Young; Vernon IDDD §9; Khononov *Learning DDD*): for an event-sourced aggregate, **the aggregate version IS the event count**. There is no canonical use-case for manual version control on an event-sourced aggregate. If your event store has a stream-position concept (EventStoreDB `streamRevision`, Marten / Equinox offsets), keep it as a store-layer detail; it is not the aggregate's domain version.

`AggregateRoot.autoVersionBump` is **unchanged**. That flag is well-designed and Vernon-conformant: state-stored aggregates legitimately need a per-call escape hatch for cosmetic / denormalized state mutations that are not domain-meaningful (`setState(newState, false)`). The protected `bumpVersion()` / `setVersion()` methods stay where the user can reach them.

Migration: any subclass passing a config object to `super(...)` drops the third argument. Anyone who relied on `autoVersionBump: false` was almost certainly working around a misunderstanding of the JSDoc; the actual behavior they got never matched the promise. The library now matches the documentation.

### BREAKING: `TransactionScope<TCtx>`: no default for the context generic

`TCtx` no longer defaults to `unknown`. Every implementor names its context type explicitly:

```diff
- interface TransactionScope<TCtx = unknown> {
+ interface TransactionScope<TCtx> {
    transactional<T>(fn: (ctx: TCtx) => Promise<T>): Promise<T>;
  }
```

The `unknown` default in rc.5 was a back-compat convenience but encouraged a degenerate "ignore the ctx" mental model. In practice the ctx is almost always meaningful: the ORM tx handle, a tx-scoped logger, a correlation id. Forcing the type makes consumers articulate what lives in their unit-of-work boundary.

Migration: pick a concrete type. Drizzle / Prisma / Mongo users already write `TransactionScope<DrizzleTx>` etc. and need no change. Context-free scopes (in-memory tests, naive no-tx scopes) spell out `TransactionScope<undefined>`:

```diff
- const scope: TransactionScope = {
-   transactional: <T>(fn: (_ctx: unknown) => Promise<T>) => fn(undefined),
+ const scope: TransactionScope<undefined> = {
+   transactional: <T>(fn: (_ctx: undefined) => Promise<T>) => fn(undefined),
  };
```

`withCommit` loses its `TCtx = unknown` default as well; `TCtx` is inferred from the `scope` argument, so call sites typically need no change.

### BREAKING: Event-port constraints tightened to `AnyDomainEvent`

`EventBus`, `Outbox`, `OutboxRecord`, and `withCommit` previously accepted any `{ type: string }` shape (or, for `Outbox` / `OutboxRecord`, no constraint at all). They now all require `Evt extends AnyDomainEvent`, a new exported alias for `DomainEvent<string, unknown>`:

```diff
- interface EventBus<Evt extends { type: string }> { … }
- interface Outbox<Evt> { … }
- interface OutboxRecord<Evt> { … }
- function withCommit<Evt extends { type: string }, R, TCtx>(…)
+ interface EventBus<Evt extends AnyDomainEvent> { … }
+ interface Outbox<Evt extends AnyDomainEvent> { … }
+ interface OutboxRecord<Evt extends AnyDomainEvent> { … }
+ function withCommit<Evt extends AnyDomainEvent, R, TCtx>(…)
```

The DDD-kit ports are for *domain* events, not arbitrary tagged unions. Previously the concrete `EventBusImpl` already constrained to `DomainEvent<string, unknown>`; the public ports were looser than the only implementation. The new constraint aligns the interfaces with their stated purpose and prevents non-event objects from leaking through the outbox / bus pipeline.

The `unknown` in `AnyDomainEvent` is an upper bound, not a value that flows through methods: when a consumer supplies a concrete event union as the type argument, `EventBus.subscribe<K>` still sees the specific payload via `Extract<Evt, { type: K }>`.

Migration: ad-hoc shapes like `{ type: "OrderCreated"; orderId: string }` need to become proper domain events:

```diff
- type OrderCreated = { type: "OrderCreated"; orderId: string };
+ type OrderCreated = DomainEvent<"OrderCreated", { orderId: string }>;

- const events = [{ type: "OrderCreated", orderId: "o-1" }];
+ const events = [createDomainEvent("OrderCreated", { orderId: "o-1" })];
```

Same alignment landed for `IEventSourcedAggregate`, `EventSourcedAggregate`, and the internal `Handler<TState, TEvent>` type all now reference `AnyDomainEvent` instead of inlining `DomainEvent<string, unknown>`. `copyMetadata` and the `EventUpcaster` examples in the docs follow the same alias.

### BREAKING: `loadFromHistory` / `restoreFromSnapshotWithEvents` accept `ReadonlyArray<TEvent>`

```diff
- loadFromHistory(history: TEvent[]): Result<void, DomainError>;
+ loadFromHistory(history: ReadonlyArray<TEvent>): Result<void, DomainError>;

- restoreFromSnapshotWithEvents(snapshot, eventsAfterSnapshot: TEvent[]): …
+ restoreFromSnapshotWithEvents(snapshot, eventsAfterSnapshot: ReadonlyArray<TEvent>): …
```

The implementations never mutated the input; the mutable-array signature was misleading. The new shape declares the actual contract: the aggregate only consumes the history, it never writes back. Callers passing `TEvent[]` continue to work (mutable arrays are assignable to `ReadonlyArray<T>`); callers whose own variable was already typed `ReadonlyArray<TEvent>` no longer need a copy.

## [1.0.0-rc.5] - 2026-05-24

Adds an explicit transaction context to `TransactionScope` so consumer repositories can bind to the live Drizzle/Prisma/Mongo handle without falling back to `AsyncLocalStorage`. Also polishes the error contract (cause chains now actually propagate through library errors) and fixes JSDoc examples that referenced a non-existent `repo.save(tx, order)` API.

### BREAKING: `TransactionScope<TCtx>`: explicit context generic

`TransactionScope` is now generic over the persistence layer's transaction handle:

```ts
interface TransactionScope<TCtx = unknown> {
  transactional<T>(fn: (ctx: TCtx) => Promise<T>): Promise<T>;
}
```

The previous shape gave `fn` no way to receive Drizzle's `tx`, Prisma's `tx`, or Mongo's session, so consumers had to fall back to `AsyncLocalStorage` or constructor injection to bind their repositories to the live transaction. The new generic lets the scope pass the handle in, and `withCommit` threads it through:

```ts
// Drizzle-flavoured
class DrizzleScope implements TransactionScope<DrizzleTx> {
  constructor(private db: DrizzleDb) {}
  async transactional<T>(fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => fn(tx));
  }
}

await withCommit({ scope, outbox }, async (tx) => {
  // IRepository takes only the aggregate / id; bind tx into the repo
  // at construction (constructor injection / factory / `.withTx()`).
  const orderRepository = makeOrderRepository(tx);
  const order = await orderRepository.getByIdOrFail(orderId);
  order.confirm();
  await orderRepository.save(order);
  return { result: order.id, events: order.domainEvents };
});
```

Default `TCtx = unknown` keeps the no-context callers compiling: `withCommit({ scope, outbox }, async () => ({...}))` still works; the `ctx` parameter is simply ignored.

Migration: any custom `TransactionScope` implementation needs to update its `fn` parameter to accept `(ctx: TCtx) => Promise<T>` (or `(_ctx: unknown) => Promise<T>` for the no-context path). Test fakes typically change `fn()` to `fn(undefined)`.

### Added

- **`cause?: unknown` parameter on every library error constructor.** `AggregateNotFoundError`, `ConcurrencyConflictError`, and `MissingHandlerError` now forward the cause to `BaseError`, so the cause-chain helpers from `@shirudo/base-error` (`getRootCause`, `findInCauseChain`, `filterCauseChain`) traverse into wrapped lower-level errors. A `Repository.save()` implementation can now wrap the driver error without losing context:
  ```ts
  catch (driverError) {
    throw new ConcurrencyConflictError("Order", id, expected, actual, driverError);
  }
  ```

### Changed

- **`withCommit` no longer calls `outbox.add` or `bus.publish` when the use case emits no events.** State-only mutations and audit-only commands now skip the SQL round-trip and the `Promise.allSettled([])` allocation. Functional behaviour is unchanged for use cases that do emit events.
- **`AggregateNotFoundError`'s default user message no longer lowercases the aggregate type.** Compound names like `OrderLineItem` now read naturally in the message instead of `orderlineitem`. Behaviour change for consumers reading `error.getUserMessage()` directly without overriding it via `addLocalizedMessage`.

### Fixed

- **Documentation no longer shows a fictional `repo.save(tx, order)` signature.** `IRepository.save` takes only the aggregate; the tx handle is bound into the repository at construction (constructor injection / factory / `.withTx()` chain). The `TransactionScope` / `withCommit` JSDoc examples and `docs/guide/outbox.md` now show the canonical idiom so copy-paste consumers don't hit a TS error against the kit's own contract.

## [1.0.0-rc.4] - 2026-05-23

Cleanup release on top of rc.3. Drops the redundant `KitError` marker class and adjusts the legal posture of the docs site (Pages deployment disabled until the legal-notice + privacy pages are in place). Repo hygiene: stale `.DS_Store` entries untracked, `.beads/` ignore-rule corrected so project-shared Beads files (hooks, config) stay in git per Beads' own convention.

### BREAKING: Drop `KitError`; `DomainError` / `InfrastructureError` extend `BaseError` directly

`KitError` was a redundant abstraction layer. Semantically it duplicated the `isBaseError(e)` predicate from `@shirudo/base-error`, while the name "kit" said nothing about what the library does, and the boundary it claimed to draw ("library-internal") didn't actually hold: `DomainError` is shared between library and consumer-derived errors. Removing it.

New hierarchy:

```ts
import { BaseError } from "@shirudo/base-error";

abstract class DomainError<Name>         extends BaseError<Name> {}
abstract class InfrastructureError<Name> extends BaseError<Name> {}

class MissingHandlerError       extends BaseError<"MissingHandlerError"> {}
class AggregateNotFoundError    extends InfrastructureError<"AggregateNotFoundError"> {}
class ConcurrencyConflictError  extends InfrastructureError<"ConcurrencyConflictError"> {}
```

Migration: replace `instanceof KitError` at the App-Service catch-all with `isBaseError(e)` from `@shirudo/base-error`:

```diff
- import { KitError } from "@shirudo/ddd-kit";
+ import { isBaseError } from "@shirudo/base-error";

  catch (e) {
-   if (e instanceof KitError) { ... }
+   if (isBaseError(e)) { ... }
  }
```

The discriminators `DomainError` / `InfrastructureError` / `MissingHandlerError` keep the same behaviour and remain the canonical catch points for HTTP 400 / 4xx / re-throw mapping.

### Other

- **GitHub Pages docs deployment disabled** pending a legal-notice page (Germany's TMG §5) and a privacy notice (GDPR Art. 13). The `Deploy Docs` workflow is now `workflow_dispatch`-only with a `legal_pages_in_place` boolean input gating the build job, so a re-deploy can only happen after those pages are published. The docs source stays in the repo and remains fully usable locally via `pnpm docs:dev`. `package.json`'s `homepage` reverted from the docs-site URL to the GitHub README.
- **`.beads/` ignore rule corrected.** The blanket `.beads/` entry in the top-level `.gitignore` was overriding Beads's own intended per-file tracking (`.beads/hooks/`, `config.yaml`, `metadata.json`, `README.md` are project-shared; Beads' nested `.beads/.gitignore` handles per-machine exclusions). Removed the blanket rule.
- **`.DS_Store` untracked.** Two stale entries (`./.DS_Store`, `src/.DS_Store`) committed before the ignore rule existed were removed from the index via `git rm --cached`.

## [1.0.0-rc.3] - 2026-05-23

Tightens the error contract on top of rc.2: every library error now extends `BaseError<Name>` from `@shirudo/base-error`, so timestamps / cause chains / user messages / retryable hints / structured-log serialisation come for free. Also splits the error hierarchy into three honest tiers (`KitError` / `DomainError` / `InfrastructureError`) so a "catch domain errors → HTTP 400" handler at the App boundary can't silently mask a programming bug like a forgotten event handler. Migration mostly mechanical: install `@shirudo/base-error` as a peer dep, switch `instanceof DomainError` to `instanceof InfrastructureError` where you were catching `AggregateNotFoundError` or `ConcurrencyConflictError`.

### BREAKING: New error hierarchy on top of `@shirudo/base-error`

Library-internal errors are reorganised into a three-tier hierarchy that separates **business-rule violations**, **infrastructure failures**, and **programming bugs**, and the abstract bases now extend `BaseError<Name>` from [`@shirudo/base-error`](https://www.npmjs.com/package/@shirudo/base-error) (added as a `peerDependency`, analogous to `@shirudo/result`):

```ts
import { BaseError } from "@shirudo/base-error";

abstract class KitError<Name>            extends BaseError<Name> {}   // marker for App-Service catch
abstract class DomainError<Name>         extends KitError<Name> {}    // invariant violations (consumer-derived)
abstract class InfrastructureError<Name> extends KitError<Name> {}    // persistence + concurrency

class AggregateNotFoundError    extends InfrastructureError<"AggregateNotFoundError"> {}    // was DomainError
class ConcurrencyConflictError  extends InfrastructureError<"ConcurrencyConflictError"> {}  // was DomainError; retryable: true
class MissingHandlerError       extends KitError<"MissingHandlerError"> {}                  // was DomainError, now a programming bug
```

The previous hierarchy had `AggregateNotFoundError`, `ConcurrencyConflictError`, and `MissingHandlerError` all under `DomainError`, conflating three categories. `MissingHandlerError` deliberately no longer extends `DomainError`: it represents "the aggregate's subclass forgot to register a handler", which is a configuration/programming bug, not a business-rule violation. `loadFromHistory` and `restoreFromSnapshotWithEvents` continue to catch only `DomainError` thrown by `apply()`; a `MissingHandlerError` now propagates uncaught, so the bug surfaces loudly instead of being silently wrapped in `Result.Err`.

Because every library error now extends `BaseError<Name>`, consumers get for free:

- **Timestamps** (`error.timestamp`, `error.timestampIso`)
- **`error.toJSON()`** for structured logging
- **`error.getUserMessage()`** + `withUserMessage()` / `addLocalizedMessage()` for i18n-aware end-user messages
- **Cause chains** via the native `error.cause`, with traversal helpers (`getRootCause`, `findInCauseChain`, `filterCauseChain`)
- **`isRetryable(error)`** predicate. `ConcurrencyConflictError` ships with `retryable: true` so the canonical OCC retry-on-conflict pattern is one check away.
- **Typed `error.name`**: the concrete classes set their literal so `error.name` is `"AggregateNotFoundError"` (literal type), not `string`.
- **Cross-environment stack traces** for Node, browser, and edge runtimes.

`AggregateNotFoundError` and `ConcurrencyConflictError` ship with default English user-safe messages via `withUserMessage(...)` in their constructors. Consumers using non-English locales can override with `addLocalizedMessage("de", ...)` at use-site.

Catch-pattern at the App-Service boundary:
- `instanceof DomainError` → HTTP 400 (business rule)
- `instanceof InfrastructureError` → HTTP 404 / 409 (persistence boundary)
- `instanceof KitError` (else) → HTTP 500 / log + alert (currently only `MissingHandlerError`)
- anything else → HTTP 500 (unexpected programmer error)

Migration:
- `pnpm add @shirudo/base-error` (new peer dependency).
- Consumers who did `instanceof DomainError` to catch `AggregateNotFoundError` or `ConcurrencyConflictError` switch to `instanceof InfrastructureError` (or `KitError` if they want both branches).
- Consumers who subclassed the abstract bases without a generic (`class X extends DomainError {}`) keep compiling: the `Name` generic defaults to `string`. For typed `error.name` literals, pass the name: `class FooError extends DomainError<"FooError"> {}`.

### Documentation

- New "Where to bootstrap the factory" subsection in `docs/guide/domain-events.md` shows the three canonical placements for `setEventIdFactory` / `setClockFactory` (Node entry, Cloudflare Worker module-top-level, test setup file). Spells out "call it once per isolate boot, not inside `fetch()`" and routes per-tenant variance to the per-call `options.eventId` override instead of mutating the global per request.
- `docs/guide/domain-events.md` and `docs/guide/edge-runtimes.md` now explicitly tag the default `eventId` as **UUID v4** and recommend time-ordered alternatives (UUID v7 / ULID / KSUID) for production. v4 is random and amplifies B-tree index writes once the event store grows; time-ordered ids stay clustered.
- `EventIdFactory` JSDoc gets the same v4-vs-time-ordered note so IDE hover surfaces the recommendation.
- `package.json` `homepage` now points at the docs site (<https://shi-rudo.github.io/ddd-kit-ts/>) instead of the GitHub repo, so npmjs.com routes visitors through the guide first.


## [1.0.0-rc.2] - 2026-05-23

A consolidation release. Closed 60+ audit items across the entire surface, restructured the kit around DDD-canonical conventions (domain throws, App boundary returns Result), and shipped a documentation site at <https://shi-rudo.github.io/ddd-kit-ts>. Many breaking changes; the kit is in RC explicitly so these can land before the API freezes.

### Migration cheatsheet

```diff
// Result moved to a peer dependency
- import { ok, err, type Result } from "@shirudo/ddd-kit/result";
+ import { ok, err, type Result } from "@shirudo/result";

// Type-guards: properties became methods (functions still exported too)
- if (result.ok) { ... }
+ if (result.isOk()) { ... }
- if (!result.ok) { ... }
+ if (result.isErr()) { ... }

// Unit of Work → Transaction Scope
- import { UnitOfWork } from "@shirudo/ddd-kit";
+ import { TransactionScope } from "@shirudo/ddd-kit";
- withCommit({ uow, outbox, bus }, fn);
+ withCommit({ scope, outbox, bus }, fn);

// guard() removed
- const r = guard(items.length > 0, "EMPTY");
- if (r.isErr()) return err(r.error);
+ if (items.length === 0) throw new EmptyOrderError();

// EventSourcedAggregate.apply() now void, throws on invariant violation
- const r = this.apply(event); if (r.isErr()) throw new Error(r.error);
+ this.apply(event); // throws DomainError-derived

// IRepository.find / findOne moved to IQueryableRepository extension
- interface OrderRepo extends IRepository<Order, OrderId> { /* find(spec) */ }
+ interface OrderRepo extends IQueryableRepository<Order, OrderId, OrderFilter> {}

// Functional aggregate dropped; extend the class
- const order = aggregate<OrderState>(initialState);
- const next  = bump(order);
+ class Order extends AggregateRoot<OrderState, OrderId> { ... }
```

`result.value` / `result.error` field access is unchanged (both fields exist on the new shape; the inactive variant is `undefined`).

### BREAKING: Result moved to `@shirudo/result`

- Internal `Result<T, E>` and the class-based `Outcome` / `Success` / `Erroneous` API removed. Add `@shirudo/result` as a dependency in your app (now declared as a `peerDependency`).
- Shape changed: discriminator is now `_tag: 'Ok' | 'Err'` (was `ok: boolean`); type guards are methods (`result.isOk()` / `result.isErr()`); pure-function variants `isOk(result)` / `isErr(result)` are also exported. `andThen` is now `flatMap` (curried, pipe-style).
- `@shirudo/ddd-kit/result` subpath export removed; import directly from `@shirudo/result`.
- `tanstack-server-fn` examples removed (they demonstrated the now-gone `Outcome` API).

### BREAKING: Domain layer throws, App boundary returns Result

- Domain methods (Aggregates, ValueObject constructors, `validateEvent`) **throw** `DomainError`-derived exceptions. Result is reserved for the App-Service boundary (`CommandBus.execute`, `QueryBus.execute`, `withCommit`) and the Infrastructure boundary where stream corruption is recoverable (`loadFromHistory`, `restoreFromSnapshotWithEvents`).
- `EventSourcedAggregate.apply()` is now `void` (was `Result<void, string>`). Throws `DomainError` on validation failure and `MissingHandlerError` when no handler is registered. State, pending events, and version commit atomically: if the handler or `validateEvent` throws, no mutation occurs.
- `EventSourcedAggregate.applyUnsafe()` removed; `apply()` already throws.
- `validateEvent(event)` is now `void` (was `Result<true, string>`). Subclasses override to throw a concrete `DomainError` subclass.
- `loadFromHistory()` and `restoreFromSnapshotWithEvents()` now return `Result<void, DomainError>` (was `Result<void, string>`). They catch `DomainError` thrown by `apply()` during replay; non-domain throws propagate.
- `guard()` removed. Use inline `if (!cond) throw new YourDomainError(...)`. No replacement helper; the indirection wasn't earning its keep.
- `voWithValidationUnsafe()` removed (redundant with the `ValueObject` base class, whose constructor throws via `validate()`).
- New `DomainError` abstract base in `src/core/errors.ts`. Concrete library-internal subclasses: `MissingHandlerError`, `AggregateNotFoundError`, `ConcurrencyConflictError`.
- `IRepository.getByIdOrFail(id)` added; throws `AggregateNotFoundError` when the aggregate does not exist. Use `getById` when `null` is a valid outcome.

### BREAKING: Aggregate API consolidation

- **Functional aggregate API removed.** `aggregate(state, version)`, `bump(agg)`, and `AggregateState<S>` are gone. Class-based `AggregateRoot` / `EventSourcedAggregate` is the canonical model and pairs with the rest of the kit (Entity, IAggregateRoot, Repository).
- `AggregateRoot<TState, TId, TEvent>`: `TEvent` defaults to `never` (was `unknown`). Forces an explicit event union whenever the subclass actually records events; the no-events path (`setState` only) still works.
- `AggregateRoot.commit(newState, events)` added: the opt-in record-after-mutation helper. Calls `setState(newState, true)` first (which throws on `validateState` failure), then appends the event(s). Always bumps the version (no `bumpVersion` parameter, since recording an event implies a version-worthy change). Use `setState(newState, false)` directly for state-only mutations.
- `AggregateRoot.markPersisted(version)` and `EventSourcedAggregate.markPersisted(version)` added. The post-save hook a `Repository.save()` implementation calls to push the persisted version back into the in-memory aggregate and clear recorded events. Lets `save()` keep its `Promise<void>` return type.
- `EventSourcedAggregate.apply()` is now generic in the event tag (`K extends TEvent["type"]`): concrete callers narrow the dispatched handler at compile time without an `as` cast.
- `loadFromHistory()` advances version **additively** (`startVersion + history.length`); it was previously stomped to `history.length`, breaking continuity for aggregates loaded mid-life.
- `restoreFromSnapshotWithEvents()` is now **all-or-nothing**: a mid-replay `DomainError` rolls back to the pre-call state and version. Partial restoration is never observable.
- `autoVersionBump` defaults documented as pattern-specific: `false` on `AggregateRoot` (because `setState` already takes an explicit `bumpVersion` argument), `true` on `EventSourcedAggregate` (one event = one version bump, canonical ES).

### BREAKING: Interfaces and identity

- `IAggregateRoot.markPersisted(version)` required by the interface (previously only on the abstract classes). Repository implementations can now code against the interface alone.
- `Identifiable<TId extends Id<string>>` constrained: `Identifiable<string>` no longer compiles. Aligns with `IAggregateRoot<TId extends Id<string>>` and `IEntity<TId extends Id<string>, TState>`. The brand discipline of `Id<Tag>` is now uniform across the entire entity surface.
- `IdGenerator<Tag extends string>`: the tag is bound at the generator type, not the call site. The old shape `IdGenerator { next: <T extends string>() => Id<T> }` let callers pick any tag for free, defeating the brand.
- Entity helpers (`sameEntity`, `findEntityById`, `hasEntityId`, `removeEntityById`, `updateEntityById`, `replaceEntityById`, `entityIds`) now compare by `===` (was `deepEqual`) and require `TId extends Id<string>`. Branded ids are primitive strings; deep equality was wasted work.

### BREAKING: Repository + persistence

- `ISpecification<T>` removed (phantom branded interface with no methods; could not be used generically).
- `IRepository.find` / `findOne` moved to the **opt-in** `IQueryableRepository<TAgg, TId, TFilter>` extension. `TFilter` is the persistence layer's native filter shape (Drizzle `SQL`, Prisma `WhereInput`, Mongo filter documents, in-memory predicates, …). The library no longer prescribes a query DSL.
- `IRepository.exists(id): Promise<boolean>` added. Collection-style existence check; cheaper than `getById !== null` when the storage supports `EXISTS`-style queries.
- `UnitOfWork` renamed to `TransactionScope`; `src/repo/uow.ts` → `src/repo/scope.ts`. The implementation was a transaction-scope helper, not Fowler's full UoW (no change tracking). The new name is honest. Consumers update `import { TransactionScope } from "@shirudo/ddd-kit"` and rename `withCommit({ uow, … })` to `withCommit({ scope, … })`.
- `RepoProvider<R>` removed (dead export, never used).
- `withCommit` publishes events **after** the transactional callback resolves (was: inside the transactional callback). Defeats the classic publish-before-commit footgun: in-process subscribers can never react to events from a rolled-back transaction.
- `ConcurrencyConflictError extends DomainError` is the canonical signal a `Repository.save()` implementation throws on optimistic-lock mismatch. Carries `aggregateType`, `aggregateId`, `expectedVersion`, `actualVersion`.

### BREAKING: Domain events

- `DomainEvent<T, P>` gains required `eventId: string` and optional `aggregateId` / `aggregateType`. Idempotent consumers, outbox dispatch tracking, and `metadata.causationId` references now have something concrete to point at.
- `createDomainEvent()` **deep-freezes** the returned event. A mutating subscriber on the `EventBus` throws instead of poisoning subsequent handlers; nested writes to `payload` / `metadata` also throw.
- `createDomainEvent()` payload-shape JSDoc fixed: the field is always present; the value is `undefined` when `P = void` (was documented as "omitted").

### BREAKING: CQRS / Buses

- `CommandBus.register` / `QueryBus.register` are now strictly typed when a `TMap` is supplied. Unknown command/query keys and wrong-typed handlers are compile errors; the no-`TMap` path stays loose for tests.
- `EventBus.subscribe<K extends Evt["type"]>(eventType, handler)` binds the handler's event type to the `eventType` argument. The previous shape let `subscribe<OrderShipped>("OrderCreated", h)` compile silently.
- `EventBus.once<K extends Evt["type"]>(eventType, options?)`: same narrowing. New optional `{ signal?: AbortSignal; timeoutMs?: number }` options bag to abort or time out a wait; the promise rejects synchronously when the signal is already aborted.
- `EventBusImpl` stores handlers in an `Array` instead of a `Set`: subscribing the same handler reference twice now invokes it twice (the canonical pub/sub expectation). The returned unsubscribe removes exactly the matching subscription.
- `Outbox<Evt>` port expanded: `add` plus new `getPending(limit?)` and `markDispatched(dispatchIds)`. Introduces an `OutboxRecord<Evt>` wrapper so implementations choose their own opaque `dispatchId` (typically reuses `eventId`). `markDispatched` is required idempotent.

### BREAKING: Utilities, exports, and types

- `/utils/array` subpath export removed; use `/utils` (or the main entry). The two subpaths resolved to identical code through layered re-exports.
- `sideEffects: false` added to `package.json`: free aggressive tree-shaking. None of the modules have top-level side effects.
- `vo()` deep-clones via `structuredClone` before freezing; the caller's nested object graph is no longer frozen as a side effect. As a side benefit, function-valued payloads now throw at construction time (Value Objects are data, not behaviour).
- `deepFreeze` iterates `Reflect.ownKeys` so Symbol-keyed properties are also frozen (asymmetric vs `deepEqual` before).
- `isBuiltInObject` replaced the `globalThis[name]` + `proto !== Object.prototype` heuristics with an explicit tag allow-list. Cross-realm safe; user classes named after globals (e.g. `class Date {}`) are no longer misclassified as built-ins.
- `deepEqual` cycle tracker switched from `WeakMap<obj, obj>` to `WeakMap<obj, WeakSet<obj>>`: pair-set semantics, can't be poisoned by a previous compare against a different B. Symbol-key membership probed via `Set` (was `Array.includes` in a loop). TypedArray indexed access typed (no more `any` leak).
- `deepOmit` cycle cache via `visited.has(obj)` (was `cached !== undefined`); built-ins **cloned** by type (`Date` / `RegExp` / `Map` / `Set`, fallback `structuredClone`) instead of returned by reference; `__proto__` / `constructor` keys assigned via `Object.defineProperty` so they can't pollute `Object.prototype`; `ignoreKeys` probed via `Set` (was `Array.includes`).

### Added

- **Documentation site**: VitePress + TypeDoc + GitHub Pages workflow at <https://shi-rudo.github.io/ddd-kit-ts>. 13 hand-written guide pages plus auto-generated API reference via `typedoc-vitepress-theme`.
- `EventIdFactory` + `setEventIdFactory(fn)` / `resetEventIdFactory()`: global override for event-id generation (default `crypto.randomUUID()`). Per-call `options.eventId` still wins.
- `ClockFactory` + `setClockFactory(fn)` / `resetClockFactory()`: symmetric global override for `occurredAt`. For deterministic event-sourcing tests / time-travel debugging.
- `AggregateRoot.commit(newState, events)`: record-after-mutation helper.
- `AggregateRoot.markPersisted(version)` / `EventSourcedAggregate.markPersisted(version)`: post-save hook.
- `IQueryableRepository<TAgg, TId, TFilter>` interface.
- `IRepository.exists(id)`, `IRepository.getByIdOrFail(id)`.
- `DomainError` (abstract) + `MissingHandlerError` + `AggregateNotFoundError` + `ConcurrencyConflictError` in `src/core/errors.ts`.
- `DomainEvent.eventId` / `aggregateId` / `aggregateType` fields.
- `OutboxRecord<Evt>` + `Outbox.getPending(limit?)` + `Outbox.markDispatched(dispatchIds)`.
- `EventBus.once(eventType, { signal, timeoutMs })`: abortable / time-limited waits.

### Fixed

- `EventSourcedAggregate.apply()` no longer leaves state partially mutated when the handler throws. Computes the next state in a temporary; only the atomic commit step mutates `_state`, pushes the event, and bumps the version.
- `loadFromHistory()` no longer stomps version to `history.length`; it advances additively from the aggregate's current version.
- `restoreFromSnapshotWithEvents()` rolls back state + version when a mid-replay event throws.
- `AggregateRoot.domainEvents` and `EventSourcedAggregate.pendingEvents` getters return a `Object.freeze(arr.slice())` snapshot (were returning the internal array directly, so outside code could push into it).
- `Entity._state` is shallowly frozen on every assignment (`Object.freeze`); the `state` getter exposes the same frozen object. Direct property writes throw in strict mode; nested mutation still bypasses (deep freeze on every assignment would be too costly on hot paths, as documented).
- `withCommit` publishes events **after** `scope.transactional` resolves (was: inside the transactional callback). No more publish-before-commit.
- `EventBus.once()` no longer leaks the subscription forever when the event never arrives: the optional `signal` / `timeoutMs` paths clean up the handler + the timer + the abort listener atomically.

### Documentation

- README points to the docs site at the top and is no longer the primary entry point for narrative content.
- `addDomainEvent` JSDoc spells out the "record AFTER mutation" rule with a concrete example and the Vernon rationale.
- `Entity.validateState` JSDoc warns about the constructor-order footgun (subclass field initializers haven't run when validateState is called from the base constructor); a pinning test exercises it.
- `EventBus.publish` JSDoc spells out the ordering / parallelism / error-aggregation contract; three tests pin each rule.
- `EventBus.once` JSDoc and a `OnceOptions` interface document the AbortSignal + timeout semantics.
- `IRepository.save` JSDoc states the contract: throw `ConcurrencyConflictError` on version mismatch; call `aggregate.markPersisted(newVersion)` after successful write.
- `IRepository.find` (on `IQueryableRepository`) JSDoc states "returns every match, with no pagination; for unbounded sets prefer read-side projections or declare domain-specific paged methods on the concrete repository."
- `Outbox.add` JSDoc documents the idempotency expectation (dedupe on `eventId`).
- `setEventIdFactory` / `setClockFactory` JSDoc warns "module-scoped, last setter wins; for multi-tenant request isolation prefer the per-call `options` override."
- README event-ordering callout points to both `EventSourcedAggregate.apply()` (structural enforcement) and `AggregateRoot.commit()` (opt-in helper) instead of treating record-after-mutation as a convention.
- New "Event-Sourcing Schema Evolution (Upcasting)" section in README documents the recommended consumer pattern. The library deliberately ships no `EventUpcaster` port.
- ValueObject section in README spells out: `voWithValidation` for parsing untrusted input at the App boundary; `ValueObject` base class for Domain construction.

## [1.0.0-rc.1] - 2026-03-16

First Release Candidate. The API is considered stable.

### Added

- **Value Objects**: `vo()`, `voEquals()`, `voEqualsExcept()`, `voWithValidation()`, `deepFreeze()` for functional immutable value objects
- **Value Objects (class-based)**: `ValueObject<T>` base class with `equals()`, `clone()`, `toJSON()`
- **Entities**: `Entity<TState, TId>` base class, `Identifiable<TId>` interface, and collection helpers (`findEntityById`, `removeEntityById`, `updateEntityById`, `replaceEntityById`, `entityIds`)
- **Aggregate Roots**: `AggregateRoot<TState, TId, TEvent>` with version management, domain events, and snapshot support
- **Event-Sourced Aggregates**: `EventSourcedAggregate<TState, TEvent, TId>` with event handlers, history replay, snapshot+events restore, and event validation
- **Functional Aggregates**: `aggregate()`, `bump()` for lightweight state+version patterns without classes
- **Domain Events**: `DomainEvent<T, P>` with versioning and `EventMetadata` (correlationId, causationId, userId, source). Helpers: `createDomainEvent()`, `createDomainEventWithMetadata()`, `copyMetadata()`, `mergeMetadata()`
- **Event Bus**: `EventBusImpl<Evt>` with pub/sub, `subscribe()` (returns unsubscribe fn), `once()`, and `AggregateError` on multiple handler failures
- **Command Bus**: `CommandBus<TMap>` with type-safe dispatch, `Result`-based error handling, and optional `TMap` for return type inference
- **Query Bus**: `QueryBus<TMap>` with `execute()` (returns `Result`) and `executeUnsafe()` (throws), optional `TMap` for return type inference
- **CQRS Types**: `Command`, `CommandHandler<C, R>`, `Query`, `QueryHandler<Q, R>` marker interfaces for use with any bus implementation
- **Transaction Helper**: `withCommit()` for executing commands within a `UnitOfWork` transaction with outbox and optional event bus publishing
- **Repository**: `IRepository<TAgg, TId>` interface with `getById`, `findOne`, `find`, `save`, `delete`
- **Specification**: `ISpecification<T>` branded marker interface for query specifications
- **Unit of Work**: `UnitOfWork` interface and `RepoProvider<R>` type
- **Result Type**: Functional API: `ok()`, `err()`, `isOk()`, `isErr()`, `andThen()`, `map()`, `mapErr()`, `match()`, `matchAsync()`, `matchResult()`, `pipe()`, `tryCatch()`, `tryCatchAsync()`, `unwrapOr()`, `unwrapOrElse()`
- **Result Type (class-based)**: `Outcome<T, E>`, `Success<T>`, `Erroneous<E>` with method chaining (`map`, `andThen`, `mapErr`, `unwrap`, `match`)
- **Guard**: `guard(cond, error)` for concise precondition checks returning `Result`
- **ID**: Branded `Id<Tag>` type and `IdGenerator` interface
- **Utilities**: Deep equality (`deepEqual`), deep equality with exclusions (`deepEqualExcept`), deep omit (`deepOmit`)
- **Sub-path exports**: `@shirudo/ddd-kit/result`, `@shirudo/ddd-kit/utils`, `@shirudo/ddd-kit/utils/array`

### Changed (since 0.x beta)

- **EventBus type safety**: `subscribe()` and `once()` now require `Evt["type"]` instead of `string`, preventing typos in event type names
- **CommandBus/QueryBus type inference**: Both buses accept an optional `TMap` generic for automatic return type inference from command/query type
- **ISpecification**: Replaced phantom `_type: T` field with a branded symbol. Implementors no longer need to add a dummy field
- **Entity hierarchy**: Unified to single `Entity<TState, TId>` base class. `AggregateRoot` extends `Entity`
- **`Aggregate` → `AggregateState`**: Renamed to clarify it's a state projection, not a full aggregate with identity
- **`AggregateRoot.version`**: Now encapsulated (`private` + `get version()`). External code can read but not set the version
- **`DomainEvent.version`**: Now required (`number` instead of `number?`). Essential for schema evolution in event sourcing
- **`sameAggregate()` → `sameVersion()`**: Renamed to reflect actual semantics (concurrency check, not identity check)
- **`IRepository`**: Simplified from `<TState, TEvent, TAgg, TId>` to `<TAgg, TId>`. Works with both `AggregateRoot` and `EventSourcedAggregate`
- **`createSnapshot()`**: Now uses `structuredClone()` for deep copy. Snapshots are fully isolated from the aggregate
- **`AggregateEventSourced` → `EventSourcedAggregate`**: Renamed to match Vernon's IDDD terminology. Now extends `Entity` directly (not `AggregateRoot`), so `setState()` and `addDomainEvent()` are not available; state changes can only happen through event handlers
- **Functional API**: `AggregateState` is now state+version only (no `pendingEvents`). Event sourcing is exclusively class-based via `EventSourcedAggregate`

### Removed (since 0.x beta)

- **`AggregateBase`**: Removed dead code (`entity/aggregate-base.ts`). Use `AggregateRoot` instead
- **`Clock` interface**: Removed unused interface from `ports.ts`
- **`withEvent()`**: Removed from functional API. It appended events without applying state changes, which is not event sourcing. Use `EventSourcedAggregate` for proper ES
- **`sameAggregate()`**: Replaced by `sameVersion()` with correct semantics
- **Minified output**: Library now ships unminified for better debugging and consumer bundler compatibility

## [0.9.0 – 0.16.0] - Beta

Beta development phase with rapid iteration. Key milestones:

- 0.9.0: Initial public API: aggregates, entities, value objects, events, repository, Result type
- 0.9.1: Aggregate Root / child entity distinction, improved docs
- 0.9.3: `matchAsync`, object syntax for `match`
- 0.9.5: `pipe`, `tryCatch`, `tryCatchAsync`, dedicated `/result` export path
- 0.9.6: `/utils` and `/utils/array` export paths
- 0.9.7: `voEqualsExcept` for partial VO comparison
- 0.16.0: `EventBus.once()`, `withCommit` handler, hardened event handling, `TEvent` generic on `AggregateRoot`
