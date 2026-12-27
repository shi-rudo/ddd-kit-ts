# Deadlines

Some processes wait, and waiting needs a wake-up call. A checkout saga gives
the payment provider thirty minutes before it compensates. A reservation hold
expires after fifteen minutes. An offer lapses at the end of the month. In
every one of these, the interesting event is that nothing happened, and
nothing happening does not show up on an event bus by itself.

The kit's answer is the `DeadlineStore`: durable timeout-as-input. Whoever
starts a wait schedules a deadline; a poll loop later delivers it back as a
plain record, and the process that owns the decision treats it like any other
input. The store never runs your code. Firing a deadline means handing you a
record, nothing more.

This page shows the wiring. The port itself is small: `schedule` and `cancel`
on the write side, `due`, `markDelivered`, `markFailed`, `postpone`,
`moveToDeadLetters`, and `deadLetters` on the poll side.

## Scheduling belongs in the write transaction

The address of a deadline is a `(processName, key)` pair, so one table serves
every waiting process in the application. `processName` names the process,
`key` the instance:

```ts
await withCommit({ scope, outbox }, async (tx, registration) => {
  // Both bound to THIS transaction, like every repository in the callback.
  const loaded = await loadSagaForDirectCommit(tx, sagaId);
  const deadlines = makeDeadlineStore(tx);

  const saga = loaded.aggregate;
  saga.awaitPayment(paymentId);
  await updateSagaForDirectCommit(tx, saga, loaded.expectedVersion);

  // Same transaction as the state change. This is the rule that matters:
  // a saga that committed "waiting for payment" without its deadline is a
  // process that never wakes up.
  await deadlines.schedule({
    processName: "checkout-saga",
    key: String(saga.id),
    dueAt: addMinutes(now, 30),
    payload: { kind: "payment-timeout", paymentId },
  });

  registration.registerSaved(saga);
  return saga.id;
});
```

Use a transaction-bound store instance inside the callback, the same way your
outbox adapter joins the transaction. The reverse case is just as important:
a deadline scheduled in a transaction that rolls back would be a ghost input
for a state change that never happened, which is why the contract suite
proves rollback purity for both `schedule` and `cancel`.

When the awaited input arrives in time, the same write that processes it
cancels the wait:

```ts
saga.paymentReceived(event);
await updateSagaForDirectCommit(tx, saga, loaded.expectedVersion);
await deadlines.cancel("checkout-saga", String(saga.id));
```

This example uses the lower-level `withCommit` seam because the aggregate
write and a second transaction-bound port must be coordinated manually. For
ordinary aggregate-only application writes, prefer the standard
[`UnitOfWork`](./unit-of-work.md) repository protocol.

`schedule` rejects a `dueAt` that is not a valid `Date` with a `TypeError`, and
`postpone` does the same with its `until`. A date calculation with a missing
field gives such a value, and no poll would ever return the deadline. A custom
adapter calls `assertValidDate` before it writes.

There is at most one pending deadline per address. Scheduling an occupied
address replaces it, which is also how you reschedule: no separate operation,
just schedule again with the new due time. Each scheduling is a fresh
incarnation with a fresh `deliveryId`, so an acknowledgement that races a
reschedule cannot accidentally consume the successor.

One race no store can remove: a deadline that was already polled when your
cancel committed still gets delivered. A delivered deadline is therefore a
proposal, not a verdict; the process that owns it checks its current state
and ignores a timeout for a wait that has ended. That check costs one guard
in the handler, and a saga fed through its state machine gets it for free:
the "payment timeout" input simply has no transition out of the "payment
received" state.

## Delivery: the processor runs the loop, you bring the handler

The delivery loop itself looks trivial, and its core is: fetch what is due,
hand each record to a handler, acknowledge or report the failure. What is
not trivial is everything around that core. What happens when `due()` throws
because the database blinked? Who backs off under a persistent fault instead
of spinning hot? How does the loop stop cleanly on deploy? What if two cron
ticks overlap and deliver the same deadlines twice? Those are exactly the
questions the outbox dispatcher answers, so the kit ships the same hardening
for deadlines as `DeadlineProcessor`:

```ts
const processor = new DeadlineProcessor({
  store: deadlines,
  deliveryTimeoutMs: 10_000,
  storageTimeoutMs: 5_000,
  handler: async (deadline, context) => {
    // Feed it to the owner as an input; check current state first,
    // a delivered deadline is a proposal (see above).
    await handleTimeout(deadline, context);
  },
  observers: {
    onDeliveryError: (error, deadline) =>
      log.warn({ error, key: deadline.key }, "deadline delivery failed"),
    onPollError: (error) => log.warn({ error }, "deadline poll failed"),
    onDeadLetter: (deadline) =>
      alerts.page({ key: deadline.key }, "deadline dead letter"),
  },
});

const stop = new AbortController();
void processor.run(stop.signal);
// on shutdown: stop.abort();
```

Every handler receives an `ExecutionContext`. Its signal combines worker shutdown
with the per-delivery bound; `deadlineAt` is the matching absolute Unix epoch
millisecond. The default `deliveryTimeoutMs` is 30 seconds. The processor can
stop waiting at that boundary, but it cannot terminate an arbitrary promise.
Pass `context.signal` all the way to the I/O client—for example,
`fetch(url, { signal: context.signal })`. If the client does not accept an
`AbortSignal`, configure its native timeout from the remaining budget:
`Math.max(0, context.deadlineAt - Date.now())`. A handler that does neither is
not production-safe: abandoned I/O can continue as zombie work and overlap the
retry. The expiry of `deliveryTimeoutMs` consumes an attempt, whatever the
classifier says, so a handler that hangs on one deadline reaches the dead
letter. A `TimeoutError` that the handler raises before that budget expires
follows the classifier.
Worker shutdown is different: it aborts a never-settling handler, leaves the
deadline pending, and does not consume the poison-message ceiling.

`classifyFailure` uses the same policy as the outbox dispatcher. Return
`"transient"`, `"permanent"`, or `"unknown"`. An unknown failure consumes one
attempt. After a permanent failure, the processor calls `moveToDeadLetters`,
and the deadline is a dead letter at once, whatever its attempt count.
Without a custom classifier, the nearest marker in the
cause chain decides: native `TimeoutError`, `retryable: true`, and a
connection code of the platform such as `ECONNREFUSED` are transient.
`retryable: false` and unmapped errors are unknown. If a `RollbackError`, or
a `CommitError` with the outcome `"not-committed"`, states
`retryable: false`, the default rule reads its cause. If no
marker decides, an `AggregateError` is transient only if each member is
transient.
The default rule never
answers `"permanent"`. The
[outbox guide](./outbox.md#dispatch-tracking-and-dead-letters) lists the
connection codes, and it shows how to classify the errors of a client library.
`classifyDeliveryFailure` is this default rule. A custom classifier calls it
for each error that it does not name. A broken
classifier cannot break the worker: the original handler error is preserved,
the assessment falls back to unknown, and `onDeliveryError` receives the
classifier failure in its optional third argument.

A classifier can also give the redelivery delay. It then returns an object
with the kind and `redeliveryDelayMs`:

```ts
const processor = new DeadlineProcessor({
  store: deadlines,
  handler,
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

`RateLimitedError` holds the `Retry-After` header of an HTTP response, and
`retryAfterMs` reads it. The
[outbox guide](./outbox.md#dispatch-tracking-and-dead-letters) shows the two.
The delay of the classifier is a minimum. The processor postpones the
deadline for the larger value of that delay and the delay that it computes,
and it adds no jitter to the delay of the classifier. A value above
`maxRedeliveryDelayMs` becomes that ceiling. If the value is not a finite
number of at least `0`, the kind of the classifier stays, and the computed
delay applies. `onDeliveryError` then gets the `classifierError` in its
assessment. A permanent failure has no next delivery, so the delay has no
effect there.

The delay holds back one deadline. The processor delivers the other due
deadlines, so a receiver that limits the rate gets a request for each of them.
If all the deadlines go to one receiver, add `pausesWorker: true` to the
answer. The processor then acknowledges the delivered deadlines, ends the
pass, and delivers nothing until the pause ends. The
[outbox guide](./outbox.md#pause-for-a-throttled-receiver) states the rules.
They are the same here. If the handler calls two or more receivers, do not use
the pause.

A transient failure consumes no attempt, except when `deliveryTimeoutMs`
expired. So a deadline that fails as transient each time before that expiry
stays pending and never reaches the dead letters. If a failure can
stay with one deadline for good, let `classifyFailure` report it as
`"permanent"` or `"unknown"`. Return `"permanent"` only for a failure that no
retry can repair, because the deadline gets no second attempt.

The processor postpones a deadline after a transient failure too. So after an
outage, a deadline waits for the end of its postponement, which is at most
`maxTransientRedeliveryDelayMs` (default 30 seconds), and then for its turn in a
pass.

The default `storageTimeoutMs` is also 30 seconds. `due`, `markDelivered`,
`markFailed`, `postpone`, and `moveToDeadLetters` receive an
`ExecutionContext`; adapters must honor
its signal or a native deadline. A timeout only bounds the processor's wait, so
the outcome of a store write is unknown. `markDelivered` must remain idempotent
when a late completion arrives. A late `markFailed` may count its original
handler attempt; it must no-op if the incarnation was delivered or replaced in
the meantime. The same holds for a late `postpone` and a late
`moveToDeadLetters`.
The processor never resubmits the same timed-out store call.

For cron triggers and serverless runtimes, call `processor.drainOnce()` per
tick instead of the long-running `run`; overlapping ticks are safe, a tick
that fires while a pass is still running starts no competing poll. The tick
waits for the next pass, which starts when the pass in flight ends; see
[Dispatching Events](./outbox.md#dispatching-events) for the rule. One caveat
for bounded invocations: a pass loops batch by batch until nothing is due or
until 10000 deadlines failed, which can outlast a serverless deadline after downtime left a large backlog.
Pass a signal wired to your runtime's budget
(`drainOnce(AbortSignal.timeout(remainingMs))`) so the pass ends cleanly;
acknowledged work stays done, the rest waits for the next tick. [Job
Queues](./job-queues.md) shows a schedule of pg-boss that sends such a tick.

The delivery semantics are simpler than the outbox dispatcher's, on purpose.
Deadlines carry no ordering obligation between addresses, so a handler that
throws does not stop the pass. The processor reports a failure that counts via
`markFailed` (bounded retries, then the dead-letter set). If the deadline
stays pending, the processor then calls `postpone`: `due` does not return the
deadline again before the redelivery delay passes. It reports a permanent
failure via `moveToDeadLetters`, and no redelivery follows. The neighbors
keep flowing
in the same pass, acknowledged together in one `markDelivered` call. So a
deadline that keeps failing delays only itself, also when a full batch of such
deadlines is due. A pass delivers each deadline at most one time.

For that rule, a pass remembers each deadline that failed in it. To limit that
memory, a pass ends after the batch in which it reaches 10000 failed deadlines.
`drainOnce` then returns `"stopped"`. The deadlines that are still due stay in
the store, and the next pass delivers them: under `run`, after
`pollIntervalMs`, and with `drainOnce`, at the next tick.

The redelivery delay grows. After the first failed delivery it is
`redeliveryDelayMs` (default 1 second). It then doubles for each earlier failure
of the same kind of the same deadline:

- After a counted failure, up to `maxRedeliveryDelayMs` (default 1 hour).
- After a transient failure, up to `maxTransientRedeliveryDelayMs` (default 30
  seconds). No attempt ceiling ends an outage, so this ceiling is low.

So an outage does not make the delay after a later counted failure longer. Each
delay has a jitter of 20 percent in each direction. The store counts the
attempts and the postponements of each incarnation, so a reschedule starts again
at `redeliveryDelayMs`. For a delay that does not grow, set the ceiling to the
value of `redeliveryDelayMs`. The constructor throws a `RangeError` when
`redeliveryDelayMs` is above one of the two ceilings.

The store moves a deadline to the dead letters at its tenth counted failure
(`maxDeliveryAttempts`, default 10). With the default delays, that is 511
seconds after the first delivery, or 409 to 613 seconds with the jitter. So
an outage that ends in that time moves no deadline to the dead letters. That
is also true when the classifier does not read its error as transient. The
[outbox guide](./outbox.md#dispatch-tracking-and-dead-letters) has the times
for other ceilings.

The growth protects the healthy deadlines from deadlines that fail slowly. A
pass delivers one deadline after another. So `N` deadlines that each fail
after the time `T` take the processor for `N × T`. With a delay below
`N × T`, each pass delivers all of them again, and a healthy deadline waits up
to `N × T`. At the ceiling of its kind of failure, each failing deadline comes
back one time per ceiling, and they take the fraction `N × T / ceiling` of the
processor's time. Keep that fraction far below 1.

An outage with failures that come fast stays below the ceiling of 30 seconds: a
refused connection takes some milliseconds. Slow failures do not. For example,
32 deadlines whose handlers fail after 10 seconds give an `N × T` of 320
seconds. With the defaults, a healthy deadline then waits up to about 5 minutes
while the outage continues. If your handlers fail slowly, set
`maxTransientRedeliveryDelayMs` far above `N × T`. The cost is a longer wait
after the outage. With a ceiling of 1 hour, a healthy deadline in the example
waits up to 5 minutes during the first hour, and less than 30 seconds after
that.

The delays first must grow above `N × T`. That takes about
`log2(N × T / redeliveryDelayMs)` passes of the length `N × T`. To shorten this
phase, lower `deliveryTimeoutMs`, which is the upper limit of `T`. Let
`classifyFailure` report a failure that cannot heal as `"permanent"`, so that
the deadline moves to the dead-letter set at its first failed delivery.

A failure that counts needs two store writes. If the process stops between
them, the attempt is counted and the deadline is due again at once.

A store write failure is different. A failed `markDelivered`, `markFailed`,
`postpone`, or `moveToDeadLetters` signals the store's write path, not a
poison record. It ends the
pass instead of re-running every remaining handler against a dead write path,
and the handled-but-unacked deadlines redeliver later as the documented
duplicates.

Under `run(signal)`, a cycle in which the store or the clock failed sleeps a
jittered, growing backoff before the next poll, so a persistent fault degrades
to a slow, observable retry cadence rather than a hot loop. A handler failure
does not start that backoff: the postponement paces the failed deadline, and
the loop keeps its poll interval for the others. A bare `drainOnce`
returns immediately by design; there the tick cadence is the pacing, so do
not wrap it in a tight `while` loop without your own delay. The `"stopped"`
return value tells you that the pass ended before the backlog was empty: the
store failed, the signal aborted, a postponement ended while the pass ran, or
the pass reached 10000 failed deadlines. In the last case, the backlog can also
be empty. `"paused"` tells you that the call started no pass, because the
classifier requested a pause.
`"drained"` does not tell you that each handler succeeded; `onDeliveryError`
reports a handler failure.

The clock is injectable (`clock` option, handed to `due` on every poll), which
keeps adapters deterministic and lets tests fire deadlines without waiting for
real time. Omit it to use the system clock. Once you provide a clock, the
processor treats it as an explicit dependency: if it throws or returns an
invalid `Date`, the processor does not silently change time sources.
`DeadlineStore.due` is not called, `onPollError` receives the clock error, and
the cycle returns `"stopped"`. Under `run(signal)`, repeated clock failures grow
the same jittered backoff as store-read failures; a later valid clock read lets
polling recover normally.

Delivery is at-least-once: a crash or a failed acknowledgement after
handling redelivers on a later poll, deliberately without counting toward
the poison ceiling, since the deadline WAS handled. Make the handling
idempotent; the idempotency store with the `deliveryId` as the key is the
ready-made answer, and if the handler feeds a saga, the saga's own inbox
already covers it.

Each dead letter has the last reported error in `lastError`, as the name and the
message of the error. The outbox keeps the same text (`lastErrorText`).

`deadLetters()` is the set to wire into durable alerting. A growing dead-letter
set means processes that stopped waking up. The required `onDeadLetter`
observer gives an immediate signal from the exact ceiling-crossing
`markFailed` call and from each `moveToDeadLetters` call that returns a dead
letter. The signal is best-effort: the poller can stop after the store
commits the transition and before the callback runs. Reconcile by polling the
store; observer throws and rejected promises are neutralized so monitoring
cannot change delivery state.

Run one logical processor per store unless your adapter's `due` claims
records for competing pollers; the same rule as the outbox dispatcher. And
the port stays open: if your runtime already has a delivery loop, poll
`due`/`markDelivered`/`markFailed`/`postpone`/`moveToDeadLetters` yourself;
the processor is convenience, not a requirement.

## What this deliberately is not

There is no recurrence, no cron abstraction, no execution engine, and no
callback registration. Those belong to scheduler infrastructure, and the kit
stops at the port: durable storage for "wake this process at this time with
this payload" plus the delivery bookkeeping. If you need "every night at
three", use your platform's scheduler to run the poll loop; the deadlines
themselves stay single-shot inputs. [Job Queues](./job-queues.md) shows this
with pg-boss.

`InMemoryDeadlineStore` is the reference implementation for tests and demos.
It rolls back only when you register it with an `InMemoryTransactionScope`;
see [In-memory transactions](./unit-of-work.md#in-memory-transactions).
While a transaction is open, `due` returns only committed deadlines. An
adapter proves itself with `createDeadlineStoreContractTests` from
`@shirudo/ddd-kit/testing`; a Postgres implementation is a single table with
an index on the time at which each deadline becomes deliverable (its due time,
or the end of its postponement) and the usual `ON CONFLICT` upsert for the
one-per-address rule.

Without `maxRecords`, pending and dead-letter records are unbounded for the
instance lifetime. Long-lived demos may set the option; once pending plus dead
letters reaches it, scheduling a new address throws
`InMemoryCapacityExceededError` before mutation. Rescheduling an existing
pending address remains legal, and cancellation, acknowledgement, or explicit
dead-letter delivery releases capacity. The store never discards a deadline
silently.
