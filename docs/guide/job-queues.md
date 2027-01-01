# Job Queues

A job queue stores jobs, runs them on workers, retries them, and starts them
on a schedule. The kit does none of this work. The kit owns the write of your
state together with its events, the order of the events of one aggregate, and
the deadlines of a process. This page states the boundary between the two and
shows the wiring at each place where they meet.

The examples use [pg-boss](https://github.com/timgit/pg-boss), a job queue
that keeps its jobs in PostgreSQL. A test runs each wiring against PostgreSQL
18 and pg-boss 12.40.1, and each section names its test file. pg-boss 12 needs
Node 22.12 or later and PostgreSQL 13 or later.

::: warning The examples use the Postgres adapters of the kit
`PgOutbox`, `PgCommandOutbox`, `PgDeadlineStore`, `PgIdempotencyStore`,
`PgTransactionScope`, `fromPgPool`, and the type `PgQueryExecutor` come from
`@shirudo/ddd-kit-pg`.
That package is not published yet. The wirings of this page are not part of a
package: copy them into your application. With adapters of your own, a wiring
needs one thing from your transaction handle: a method
`query(text, values, context)` that runs a statement and resolves with
`{ rows }`.
:::

## The boundary

| Concern | Owner |
| --- | --- |
| The storage of a job, its states, and its deletion | pg-boss |
| The retry count, the retry delay, and the backoff of a job | pg-boss |
| A schedule that sends a job at a cron time | pg-boss |
| The polling, the concurrency, the expiry, and the shutdown of a worker | pg-boss |
| The dead letter queue of a job | pg-boss |
| The atomic write of state and events | The kit: `withCommit`, `UnitOfWork`, and the outbox |
| The order of the events of one aggregate | The kit: the outbox and `OutboxDispatcher` |
| The envelope of a message and its codec | The kit: `IntegrationMessage` |
| One commit for each message | The kit: `withIdempotentCommit` and `IdempotentUnitOfWork` |
| The decision between a retry and a dead letter | The kit: `DeliveryFailureClassifier` |
| The deadlines of a process | The kit: `DeadlineStore` and `DeadlineProcessor` |

The two meet at six joints:

1. A job starts a poll loop of the kit.
2. pg-boss is the transport behind the outbox.
3. A write transaction sends the job that starts the outbox loop.
4. A pg-boss worker runs a use case from a message.
5. A deadline stays in the `DeadlineStore`, and a schedule starts its loop.
6. pg-boss carries the commands of a saga behind the command outbox.

## A pg-boss call on the transaction of the kit

Each pg-boss call accepts the option `db`. pg-boss then runs the statements of
the call on that object, not on its own pool. `onExecutor` makes this object
from an executor of the Postgres package:

<<< ../../packages/ddd-kit-pg/test/pg-boss/pg-boss-db.ts#on-executor{ts}

`send` resolves with `null` in two cases, and the two need different answers:

- A job with the given id exists. This is a repeat, and it is correct.
- The policy of the queue refused the job. This is a loss, and the wiring
  throws:

<<< ../../packages/ddd-kit-pg/test/pg-boss/job-refused-error.ts#job-refused-error{ts}

Three facts of pg-boss decide the wirings. The test file
`packages/ddd-kit-pg/test/pg-boss/pg-boss-behavior.test.ts` pins each one.

- `send` with the id of a job that exists creates no second job and resolves
  with `null`. This holds for a queued job and for a completed job that pg-boss
  still keeps. pg-boss deletes a completed job after `deleteAfterSeconds`,
  which is 7 days by default. After that, the id is free again.
- The id of a job is a UUID. `send` rejects another id with SQLSTATE `22P02`.
- A worker with the option `transactional: true` gives its handler an object
  with the one method `executeSql`. pg-boss commits after the handler resolves
  and rolls back when the handler rejects. The handler does not control the
  transaction.

## A job starts a poll loop

`OutboxDispatcher` and `DeadlineProcessor` each have the method `drainOnce`.
It runs one pass: it delivers all work that is pending and then resolves. A
pg-boss handler calls it for each job:

<<< ../../packages/ddd-kit-pg/test/pg-boss/drain-on-job.ts#drain-on-job{ts}

A worker runs the handler, and a job starts a pass:

```ts
const dispatcher = new OutboxDispatcher<OrderEvent>({
  outbox,
  sink,
  observers,
});

await boss.createQueue("drain-outbox");
await boss.work("drain-outbox", drainOnJob(dispatcher));

await boss.send("drain-outbox");
```

Test file: `packages/ddd-kit-pg/test/pg-boss/drain-on-job.test.ts`.

- **A pass that stopped fails the job.** `drainOnce` resolves with `"stopped"`
  when a delivery failed, a release of claims failed, or the signal aborted. The handler then rejects, and
  pg-boss runs the job again. The options `retryLimit`, `retryDelay`, and
  `retryBackoff` of the queue set the pace of that retry. The work stays
  pending in the store of the kit, so a job that used up its retries loses
  nothing. The next job delivers the work.
- **The work that failed waits for its redelivery delay.** The store of the
  kit holds back the work after a failed delivery, and the delay grows with
  each failure of that work. A retry that runs before the end of the delay finds no work,
  and the job completes. So the retry of the queue is not sufficient for this
  work. Keep a schedule that sends a drain job. The first job after the end of
  the delay delivers the work. The interval of the schedule is the longest
  additional wait. [Design Decisions](./design-decisions.md#a-failed-delivery-waits-in-the-store-for-a-growing-delay)
  tells why `drainOnce` does not return the time of the next delivery.
- **A job during a pause completes.** If the classifier requested a
  [pause](./outbox.md#pause-for-a-throttled-receiver), `drainOnce` resolves
  with `"paused"` and starts no pass. The first job after the pause delivers
  the work, so the schedule is necessary here too.
- **An event that the codec cannot decode does not fail the job.** `PgOutbox`
  holds back the event and reports it to `onUndecodableEvent`. The pass delivers
  the other events, and the job completes. After you deploy a codec that decodes
  the event, a later drain job delivers it. The schedule sends that job.
- **The signal of the job ends the pass.** pg-boss aborts the signal when the
  job expires (`expireInSeconds`). It also aborts the signal when a shutdown
  uses up its grace time, and when the worker lost its claim on the job. A
  delivery that the signal aborted counts no attempt.
- **Two processes need a claim.** If two processes drain one outbox at the
  same time, an event can reach the sink two times. Give `PgOutbox` the option
  `claim: { leaseMs }`. Each pass then claims its records, and no other pass
  gets them before the lease ends. The lease must be greater than
  `deliveryTimeoutMs` + 2 * `storageTimeoutMs` of the dispatcher, 90 seconds with
  the defaults. It need not cover a full batch. See [Choose the lease of a
  claim](./outbox.md#choose-the-lease-of-a-claim). A
  pass that pg-boss aborted releases the events that it did not hand to the
  sink, and the next job delivers them. The event whose delivery the abort
  interrupted keeps its claim until the lease ends, and the later events of its
  source wait with it.
- **A queue with the policy `singleton` is the alternative.** pg-boss accepts
  each job of such a queue and hands one job over at a time. So one pass runs
  at a time, in all processes. The policies `stately` and `exclusive` do not
  fit: they refuse a job while another job waits.
- **One dispatcher runs one pass at a time.** A call of `drainOnce` during a
  pass of the same dispatcher starts no competing read. The call waits for
  the next pass, which starts when the pass in flight ends. All the calls
  that arrive during one pass share the next pass. So each job gets a read
  that starts after the job started, also with a `localConcurrency` above 1.

## pg-boss carries the events behind the outbox

The outbox stays the place where a commit stores its events. A sink of the
dispatcher then sends each event to a pg-boss queue as one job:

<<< ../../packages/ddd-kit-pg/test/pg-boss/pg-boss-sink.ts#pg-boss-sink{ts}

The queue has the policy `key_strict_fifo`, and the dispatcher gets the sink:

```ts
await boss.createQueue("notes", {
  policy: "key_strict_fifo",
  retryLimit: 1,
  retryDelay: 1,
});

const dispatcher = new OutboxDispatcher<NoteWritten>({
  outbox,
  sink: pgBossSink<NoteWritten>({
    boss,
    queue: "notes",
    executor: fromPgPool(pool),
    toMessage: (record) =>
      createIntegrationMessage(record, (event) => ({
        type: "note.written",
        version: 1,
        payload: event.payload,
      })),
  }),
  observers,
});
```

Test file: `packages/ddd-kit-pg/test/pg-boss/pg-boss-sink.test.ts`.

- **The job data is the encoded message.** `encodeIntegrationMessage` writes
  the body, and the consumer reads it with `decodeIntegrationMessage`. So the
  codec of the kit is the one serializer of the message.
- **The id of the message is the id of the job.** A second publication of an
  event creates no second job. The id must be a UUID. The default `eventId` of
  the kit is a UUID. If your application makes its own event ids, make sure
  that they are UUIDs before you use this sink.
- **pg-boss deletes a completed job.** A publication after that time creates a
  second job. So the consumer must also dedupe by the id of the message.
- **Give the sink `fromPgPool(pool)`.** The database then cancels a send at the
  deadline of the publication (SQLSTATE `57014`). A send on the pool of
  pg-boss has no such bound. The dispatcher stops its wait at
  `deliveryTimeoutMs`, but the statement stays in the database and holds a
  connection.
- **The aggregate is the `singletonKey`.** A queue with the policy
  `key_strict_fifo` hands the jobs of one key over in their order. A batch
  holds one job of each key, and the next job of a key waits until the first
  one completed. So a batch size above 1 keeps the order of one aggregate.
  pg-boss states no order between the keys of one batch.
- **A failed job stops its aggregate.** A job that is active, that waits for a
  retry, or that failed holds the later jobs of its key back. This also holds
  when the dead letter queue has a copy of the failed job. `getBlockedKeys`
  lists such keys. Call `retry` to run the failed job again, or `deleteJob` to
  let the next job of the key through. The outbox of the kit decides in the
  other direction: after a dead letter, the later records of the aggregate
  flow again. Alert on a blocked key as you alert on a dead letter.

## A write transaction sends the drain job

A schedule adds a delay between a commit and its delivery. A job that commits
with the events removes that delay:

<<< ../../packages/ddd-kit-pg/test/pg-boss/drain-job-on-commit.ts#drain-job-on-commit{ts}

Give the writer to `withCommit` or `UnitOfWork` in the place of the outbox. A
worker runs `drainOnJob` with the dispatcher of the same outbox:

```ts
const outbox = new PgOutbox<NoteWritten>({ pool });
const writer = withDrainJobOnCommit(outbox, { boss, queue: "drain-outbox" });

await boss.createQueue("drain-outbox");
await boss.work(
  "drain-outbox",
  drainOnJob(new OutboxDispatcher<NoteWritten>({ outbox, sink, observers })),
);

const unitOfWork = new UnitOfWork({ scope, outbox: writer, repositories });
```

Test file: `packages/ddd-kit-pg/test/pg-boss/drain-job-on-commit.test.ts`.

- **Do not send the events themselves as jobs in the write transaction.**
  pg-boss orders the jobs of one key by the start time of their transactions,
  and then by the job id. The transaction that started first can commit last,
  and the jobs of one commit have no order by id. So the order of one
  aggregate breaks. The events stay in the outbox, which keeps that order, and
  the job only starts the pass.
- **A worker sees the job at the commit, and not before.** A transaction that
  rolls back sends no job.
- **The queue must accept each job.** With a policy that holds one queued job,
  a send conflicts with a job that waits, and that job can run before this
  commit. The writer rejects a refused job with the code `JOB_REFUSED`, and the
  transaction rolls back.
- **A failed event needs a later job.** After a counted failure, the outbox
  holds back the event for its redelivery delay. If no commit follows, no job
  arrives after that delay. The same applies to an event that the codec cannot
  decode, after the deployment of a newer codec. Keep a schedule that sends a
  drain job as a net.
- **One commit is one job.** Each job costs at least one read of the outbox.
  pg-boss deletes the completed jobs after `deleteAfterSeconds`.
- **Keep the default `localConcurrency` of 1** for the worker of a dispatcher,
  or keep a schedule as a net. The section [A job starts a poll
  loop](#a-job-starts-a-poll-loop) gives the reason.
- **An event store of your own needs more.** `withDrainJobOnCommit` wraps an
  `OutboxWriter` that keeps the rules of the outbox contract. An application
  that writes its events to another table must keep those rules itself. See
  [External Dispatchers](./outbox.md#external-dispatchers). On PostgreSQL,
  `PgOutbox.addForDeliveryByCaller` keeps the rules for such a writer, and
  returns the records for its own delivery.

## A pg-boss worker runs a use case

A pg-boss worker is a driving adapter. Its handler decodes the message of each
job, runs the use case, and tells pg-boss the result:

<<< ../../packages/ddd-kit-pg/test/pg-boss/integration-message-job-handler.ts#integration-message-job-handler{ts}

The queue has a dead letter queue, and the worker has the option
`perJobResults: true`. The classifier names `DigestClosedError`, a failure of
the use case that no retry can repair:

```ts
await boss.createQueue("notes-dead");
await boss.createQueue("notes", { deadLetter: "notes-dead", retryLimit: 2 });

await boss.work<IntegrationMessageJob>(
  "notes",
  { perJobResults: true },
  integrationMessageJobHandler(addToDigest, (error) =>
    error instanceof DigestClosedError
      ? "permanent"
      : classifyDeliveryFailure(error),
  ),
);
```

The use case commits one time for each message:

<<< ../../packages/ddd-kit-pg/test/pg-boss/integration-message-job-handler.test.ts#idempotent-use-case{ts}

Test file:
`packages/ddd-kit-pg/test/pg-boss/integration-message-job-handler.test.ts`.

- **pg-boss can deliver a job more than one time.** pg-boss completes the job
  after the use case committed. A crash between the two delivers the job
  again. `withIdempotentCommit` then replays the stored result and writes
  nothing. The key holds the name of the reaction and the id of the message.
  The fingerprint is a hash of the payload. A use case that works with
  repositories uses `IdempotentUnitOfWork` with the same key and fingerprint;
  see [With a unit of work](./idempotency.md#with-a-unit-of-work). Do not run
  the use case of a worker in a plain `UnitOfWork`. See
  [Choose the unit of work for an entry point](./idempotency.md#choose-the-unit-of-work-for-an-entry-point).
- **A worker that stops inside a transaction keeps the key.** Each redelivery
  then fails with `IdempotencyInFlightError`, and each one counts against
  `retryLimit`. Set `idle_in_transaction_session_timeout` on the pool of the
  worker, longer than the longest pause between two statements of the use case.
  PostgreSQL then ends the transaction, and the next delivery runs the use
  case. Set `retryLimit` and `retryDelay` so that the retries take longer than
  this time. If they are used up first, the job fails for good. Test file: `packages/ddd-kit-pg/test/worker-crash.test.ts`.
- **A classifier decides the answer.** The handler takes a
  `DeliveryFailureClassifier`, as `OutboxDispatcher` does. A permanent
  failure answers `deadletter`: pg-boss fails the job, copies it to the dead
  letter queue, and makes no further attempt. Each other failure answers
  `failed`, and pg-boss delivers the job again. The handler calls the
  classifier through `assessDeliveryFailure`, which never throws. If the
  classifier throws or returns an invalid kind, the job answers `failed`.
  An invalid redelivery delay does not change the answer. In each of these
  cases, the output holds the failure and the error of the classifier. A
  classifier can return an object with the kind and a redelivery delay. The
  handler reads only the kind, because pg-boss owns the retry delay.
- **The default rule never answers permanent.** `classifyDeliveryFailure`
  reads `retryable: false` as unknown. So pass a classifier that names the
  failures that no retry can repair, and let it give each other error to
  `classifyDeliveryFailure`. A job that holds no valid message always
  answers `deadletter`, with the code `INVALID_INTEGRATION_MESSAGE`.
- **The queue needs a dead letter queue.** Without one, the answer
  `deadletter` only fails the job.
- **Each retry counts.** `OutboxDispatcher` does not count a transient failure
  against its ceiling. pg-boss has no retry that does not count. So set
  `retryLimit` and `retryBackoff` high enough for a failure that goes away
  after some time.
- **The failure is the output of the job.** The output holds the code of the
  error and its cause chain.
- **Do not use a worker with `transactional: true` for a commit of the kit.**
  The handler does not control that transaction. `withCommit` resolves, and
  pg-boss can still fail at its own commit and discard the write. The kit then
  reported a commit that did not happen. The option also excludes
  `perJobResults`.

## Deadlines

`PgDeadlineStore` stays the store of the deadlines. A job with a start time is
a poor fit for the `DeadlineStore` port. The port replaces the pending
deadline of an address and gives each scheduling a new `deliveryId`. It also
counts the failed deliveries against its own ceiling. So pg-boss only starts
the `DeadlineProcessor`, with the handler of [A job starts a poll
loop](#a-job-starts-a-poll-loop):

```ts
const processor = new DeadlineProcessor<CheckoutTimeout>({
  store: new PgDeadlineStore<CheckoutTimeout>(fromPgPool(pool)),
  handler,
  observers,
});

await boss.createQueue("drain-deadlines");
await boss.work("drain-deadlines", drainOnJob(processor));
await boss.schedule("drain-deadlines", "* * * * * *", null, {
  precision: "second",
});
```

Test file: `packages/ddd-kit-pg/test/pg-boss/drain-on-job.test.ts`.

- **A tick below one minute needs two things:** a cron expression with a
  seconds field and the option `precision: "second"`. Without the option,
  pg-boss sends at most one job each minute.
- **Run one pass at a time.** `PgDeadlineStore.due` does not claim its
  records, so a second pass at the same time delivers a deadline two times.
  With more than one worker process, create the queue with the policy
  `singleton`.
- **`run` stays the direct way.** If a worker process lives long, `run(signal)`
  in that process needs no job and has the lowest delay.

## Commands of a saga

`CommandOutboxWriter` is a write-only port, so a queue looks like a fit. A
queue alone does not keep the contract of the port. It stores no receipt for a
commit that has no commands, and it does not refuse the commands of a source
that ended. `PgCommandOutbox` keeps these rules in tables of its own. It gives
the commands of each new commit to a transport, and this transport sends each
command as one job:

<<< ../../packages/ddd-kit-pg/test/pg-boss/pg-boss-command-transport.ts#pg-boss-command-transport{ts}

Give the routed writer to `withCommit` or `UnitOfWork` in the place of the
outbox:

```ts
const commandOutbox = new PgCommandOutbox<RequestPayment>({
  transport: pgBossCommandTransport(boss),
});
const outbox = routeEventsToCommandOutbox(commandOutbox, commandsOfEvent);

await boss.createQueue("payment-commands");
await withCommit({ scope, outbox }, async (tx, registration) => {
  // Append the events of the saga step, and register the saga.
});
```

Test file: `packages/ddd-kit-pg/test/pg-boss/pg-boss-command-transport.test.ts`.

- **The destination of a command is the name of its queue.** Create each queue
  before the first commit. A send to a queue that does not exist fails, and
  the transaction rolls back.
- **A worker sees the command at the commit, and not before.** A transaction
  that rolls back sends no job.
- **The receipt decides a repeat, and the job does not.** A retry of a stored
  commit sends no job, also after pg-boss deleted the job of the first
  attempt.
- **A commit without commands sends no job.** Its receipt stays, and the head
  of its source moves to that commit.
- **The queue must accept each job.** The transport rejects a job that pg-boss
  did not create with the code `JOB_REFUSED`, and the transaction rolls back.
- **pg-boss keeps no order between the jobs of a saga.** Two commands of one
  saga can reach their workers in another order than their commits. Let a
  saga send its next command after the answer to the last one, or let the
  participant accept each order.
- **The participant uses `message.messageId` as its idempotency key.** pg-boss
  can run a job more than one time.
