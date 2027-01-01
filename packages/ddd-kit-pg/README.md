# @shirudo/ddd-kit-pg

PostgreSQL adapters for `@shirudo/ddd-kit`. The adapters run the contract suites
of the kit against a real database in CI.

This package is not published yet.

The adapters are tested on PostgreSQL 18 and 19. CI runs the whole suite in
three configurations: Node 24 with PostgreSQL 18, Node 26 with PostgreSQL 19,
and Bun 1.5 with PostgreSQL 19. A run on your computer uses PostgreSQL 19. To run
the suite on PostgreSQL 18, use this command in the root of the repository:

```sh
KIT_POSTGRES_IMAGE=postgres:18-alpine pnpm test:pg
```

## The executor

An adapter owns no connection. It runs its statements on a `PgQueryExecutor`, so
the statements join your transaction. `fromPg` passes each statement to the
client at once. A `pg` client runs one statement at a time, and `pg` deprecates
starting a statement while another one runs. So await each statement on a
`fromPg` executor. To start statements together, for example with `Promise.all`,
use the executor of `PgTransactionScope`.

```ts
import { fromPg } from "@shirudo/ddd-kit-pg";

const client = await pool.connect();
const executor = fromPg(client);
```

## The transaction scope

`PgTransactionScope` is a `TransactionScope` for a project that uses `pg`
directly. Wrap it in `RetryingTransactionScope` to retry a serialization failure
or a deadlock. A failure with a kit wiring error in its cause chain is not
retryable, also when PostgreSQL reported a serialization failure or a deadlock.

```ts
import { RetryingTransactionScope } from "@shirudo/ddd-kit";
import { PgTransactionScope } from "@shirudo/ddd-kit-pg";

const scope = new RetryingTransactionScope(new PgTransactionScope(pool));
```

The executor runs statements that start together one after another, in call
order. `COMMIT` and `ROLLBACK` wait for the statements that your callback
started.

Each transaction runs at the default isolation level of the database. To set a
level, pass `isolationLevel`, for example
`new PgTransactionScope(pool, { isolationLevel: "read committed" })`.

The scope sends the `BEGIN` when your callback runs its first statement. If that
statement has values and the pool gives the JavaScript client of `pg`, the
`BEGIN` and the statement go to PostgreSQL in one round trip. A tracer at the
driver then sees no separate `BEGIN`. In each other case, the `BEGIN` goes to
PostgreSQL in a round trip of its own. For a callback that runs no statement,
the scope sends no statement to PostgreSQL. It still takes a connection from the
pool.

If PostgreSQL does not confirm the `BEGIN`, each statement of your callback
rejects with that failure, and the scope destroys the connection. If your
callback rejects, the scope rejects with the failure of your callback. If your
callback caught the failure of the `BEGIN` and resolves, the scope rejects with
the failure of the `BEGIN`.

A statement that carries the `BEGIN` can fail before the answer of PostgreSQL
arrives, for example with a read timeout of the client (`query_timeout`), or
with a value that the driver cannot serialize. The scope treats that failure as
a `BEGIN` without confirmation. The scope does the same with a
`PgTransactionNotOpenError`: the statement that carries the `BEGIN` succeeded,
and the client then reported no open transaction.

A failed statement aborts a PostgreSQL transaction, and `COMMIT` then rolls back
without an error. If your callback catches that failure and resolves, the scope
rejects with `PgCommitRolledBackError`. Rethrow the failure, or run the statement
in a savepoint.

If PostgreSQL starts or shuts down, it refuses a new connection. During a restart,
no server listens, and the connect fails with a code such as `ECONNREFUSED`. In
both cases the scope rejects with a `PgConnectionUnavailableError`, and your
callback does not run. The error is retryable, so `RetryingTransactionScope`
connects again, and a delivery that fails with it counts no attempt. A wrong port
gives `ECONNREFUSED` too, so its failure comes after the last retry. A wrong password or a wrong database name is a defect, and
the driver error reaches you unchanged. The same applies if PostgreSQL has no free
connection (`53300`), and to a timeout of the pool (`connectionTimeoutMillis`):
your work can hold the connections itself. A delivery then counts an attempt.
A failed lookup of the password also reaches you unchanged, whatever its cause is.

If the connection fails before the scope sends the `COMMIT`, nothing committed.
The scope then rejects with a `PgConnectionLostError`, for example after a
restart of PostgreSQL. The error is retryable, so `RetryingTransactionScope` runs
the work again, and a delivery that fails with it counts no attempt. If the
callback rejects for another reason, for example with a domain rejection, that
reason stays: the scope rejects with a `PgRollbackFailedError`, which is not
retryable. The end of a session by `transaction_timeout` or
`idle_in_transaction_session_timeout` is not a lost connection: slow work can meet
the limit in each attempt. Such a failure is not retryable, and a delivery counts
an attempt.

A connection can also close while a statement runs, without an answer of
PostgreSQL and without a connection code such as `ECONNRESET`. The statement can
be the cause, for example if it crashes its backend. The client cannot tell this
from a network failure, so the scope does not make the failure retryable, and a
delivery counts an attempt.

If no answer arrives for the `COMMIT`, for example because the connection
fails, the scope rejects with `PgCommitOutcomeUnknownError` and destroys the
connection. PostgreSQL possibly committed the transaction. Run the work again
only if it is idempotent, or read the state first. `UnitOfWork` reports this
case as a `CommitError` with `commitOutcome: "unknown"`. After a `COMMIT` that
rolled back, and after a serialization failure or a deadlock at the `COMMIT`,
the `commitOutcome` is `"not-committed"`. Another error that PostgreSQL sends as
the answer to the `COMMIT` reaches the caller unchanged, and its `commitOutcome`
is `"unknown"`.

A deferred constraint fails at the `COMMIT`, before PostgreSQL commits. The scope
then rejects with a `PgCommitConstraintViolationError`, and its `commitOutcome` is
`"not-committed"`. The error is not retryable, because the same work breaks the
constraint again. `constraint` holds the name of the constraint, and `sqlState`
holds the SQLSTATE, for example `23505`. The driver error is the `cause`, so
code that reads `error.code === "23505"` must read `error.sqlState`.

A violation without the name of a constraint stays `"unknown"`, because
`postgres_fdw` and `dblink` report a constraint of a foreign server in this way.
A constraint trigger that raises its own
error can name its constraint:
`RAISE EXCEPTION ... USING ERRCODE = '23514', CONSTRAINT = 'the_name'`.

**Do not write to a foreign server in a transaction that can run again.** The
scope speaks only for the database of its pool. `postgres_fdw` commits each
foreign server on its own, before this database commits. If the `COMMIT` of a
foreign server fails, another foreign server possibly committed. The scope then
passes the error on unchanged, also a `40001`: it is not retryable, its
`commitOutcome` is `"unknown"`, and a leased key stays locked. But at the level
SERIALIZABLE, this database can fail with `40001` after a foreign server
committed, and nothing in the error shows it. The scope reports it as retryable,
and a retry writes to the foreign server a second time. Use an outbox for the
second system.

After an answer to the `COMMIT` with the severity `ERROR`, the connection returns
to the pool. A `FATAL` or a `PANIC`, for example from `pg_terminate_backend`, ends the
session, so the scope destroys the connection. The driver gives only the
severity in the language of `lc_messages`. If your server translates `ERROR`,
the scope destroys the connection after each error at the `COMMIT`, and the pool
opens a new one.

### A restart of PostgreSQL

`test/postgres-restart.test.ts` kills PostgreSQL during a write and during the
delivery of an outbox, of pg-boss jobs and of a deadline. The application stays
alive, and the pool opens new connections without a restart of the application.
These rules make each effect durable one time and keep the application responsive:

- Give each command an idempotency key, and send the command again with the same
  key. A key with a durable effect replays, and a key without one runs the work.
- Listen to the `error` event of the pool and of pg-boss. Without a listener,
  the event of a lost connection ends the process.
- Set `connectionTimeoutMillis` on each pool. A host that does not answer can
  otherwise hold a caller for a long time.
- Set `keepAlive: true` and `keepAliveInitialDelayMillis` on each pool. If the
  network loses the end of a connection, a statement can otherwise wait for an
  answer that never comes.
- Set `expireInSeconds` on each pg-boss queue. pg-boss tries a lost
  acknowledgement again for about one second. If the restart takes longer,
  pg-boss gives the job to a worker again only after `expireInSeconds`. The
  default is 15 minutes.

`RetryingTransactionScope` makes three attempts in less than one second by
default. A restart can take longer, so set `maxAttempts` and `maxDelayMs` for
your server, or let the caller send the command again.

### A worker that dies or stops

`test/worker-crash.test.ts` runs workers in processes of their own. It kills a
worker before and after the commit of its effect. It also suspends a worker,
lets a replacement work, and then resumes the first one. Each consumer keeps one
effect for each message, and a late report of the old worker changes nothing.
These rules make that possible:

- Give each delivery a stable key, for example the name of the consumer and the
  id of the message, and commit the effect with `withIdempotentCommit`.
- Set `idle_in_transaction_session_timeout` on the pool of a worker, for example
  with `options: "-c idle_in_transaction_session_timeout=60000"`. A worker that
  stops inside a transaction otherwise keeps the key. Each redelivery then fails
  with `IdempotencyInFlightError`, and pg-boss counts each one against
  `retryLimit`. Choose a time longer than the longest pause between two
  statements of your work. Set `retryLimit` and `retryDelay` so that the retries
  take longer than this time. The defaults of pg-boss are two retries without a
  delay, and they are used up before PostgreSQL frees the key.
- A stable key protects your own database only. For an effect in a remote system,
  see "An effect in a remote system" in the saga guide of the kit.
- After a restore of an older backup, do not start the workers at once. The same
  section of the guide shows how to compare the copy with the remote system first.
- Run one poll loop per `PgDeadlineStore`. Two loops deliver a deadline two
  times. The key then keeps one effect, but the handler runs two times.

The recovery time follows from your settings. pg-boss gives the job of a dead
worker to another worker after `expireInSeconds`, the next check of its
supervisor and `retryDelay`. An outbox record returns when its `leaseMs` ends. A
deadline has no claim, so the next poll returns it.

### With Drizzle

`test/drizzle/drizzle-on-pg-transaction-scope.ts` shows a scope in which
`PgTransactionScope` owns the transaction and Drizzle runs statements in it. Use
this wiring if you write with Drizzle and with the stores of this package. The
callback gets both a Drizzle database and the executor for the stores. The scope
keeps the errors and the `commitOutcome` that this section describes, with one
difference: `PgTransactionScope` does not see the statements of Drizzle. If the
connection fails under such a statement, the scope rejects with a
`PgRollbackFailedError`, also if the callback catches the failure. A delivery
then counts an attempt.

The statements of Drizzle and of the executor run one after another. A statement
that starts after the transaction ended rejects with `TRANSACTION_CLOSED`. After a
statement without an answer from PostgreSQL, or one that met
`transaction_timeout`, each later statement rejects with the same failure.

Give the scope the configuration of your Drizzle database, for example `schema`
and `casing`. The scope creates its own Drizzle database for each transaction.

Do not call `transaction` on that Drizzle database. Its `commit` would end the
transaction of the scope. Use a savepoint.

A scope over the `transaction` function of Drizzle needs guards of its own. The
outbox guide of the kit shows them. Both scopes run the contract suite for a
`TransactionScope` with `drizzle-orm` 0.45.4 and a socket that fails.

## The tables

The package ships each table as a SQL file in `sql/`. Run the files that you need
with your migration tool, in the schema of your aggregates. A store then writes
in the transaction of your command. The locks of a store name its table, so two
roles whose search paths resolve the same table block each other, and two
schemas with tables of their own do not.

| Store | File |
| --- | --- |
| `PgIdempotencyStore` | `sql/idempotency.sql` |
| `PgEventStore` | `sql/event-stream.sql` |
| `PgOutbox` | `sql/outbox.sql` |
| `PgCommandOutbox` | `sql/command-outbox.sql` |
| `PgDeadlineStore` | `sql/deadline.sql` |
| `PgProjectionCheckpointStore` | `sql/projection-checkpoint.sql` |
| `PgSnapshotStore` | `sql/snapshot.sql` |

Check the tables at the start of your application, before the first write:

```ts
import { assertPgSchema, fromPgPool } from "@shirudo/ddd-kit-pg";

await assertPgSchema(fromPgPool(pool), ["outbox", "idempotency"]);
```

The names are the names of the files in `sql/`. If a table or a column is
missing, the call rejects with a `PgSchemaMismatchError` that names it. The check
only reads. It does not compare types, constraints or indexes.

### Key order

The tables use `jsonb`, which sorts the keys of an object. A read therefore
returns the same keys and values, but not the order in which you wrote the keys.
If the order has a meaning, store an array. If you hash or sign a payload, use a
canonical form with sorted keys.

### Timestamps and type parsers

The stores return the same values whatever type parsers your pool sets for
`timestamptz`, `bigint`, and `jsonb`, and each timestamp is a `Date`. A timestamp
keeps its milliseconds exactly. A `Date` has no microseconds, so a read drops the
microseconds that another writer stored.

The stores write each `Date` from 24 November 4714 BC, the earliest `timestamptz`
of PostgreSQL, to the latest `Date` in the year 275760. A write of an earlier
time rejects with a `RangeError` that names the field. A poll of the deadlines
with an earlier time finds no deadline that a store wrote. A postponement until
an earlier time ends at the due time.

Another writer can store a time that a `Date` cannot hold, for example
`infinity`. The stores treat such a row as follows:

- **An event** gives a `PgEventDecodeError` with a `RangeError` as its `cause`. A
  read of its stream rejects with it. If `PgOutbox` has the option
  `onUndecodableEvent`, a poll reports the event to it and holds back only its
  aggregate. Without the option, which only a `codec` requires, the poll rejects,
  and the dispatcher reports the error to `onPollError`.
- **A deadline** is delivered with the earliest or the latest valid `Date` as its
  `dueAt`. So `-infinity` in `due_at` and `deliverable_at` makes a deadline due at
  once, and such a row does not block the others.
- **A snapshot** loads with an invalid `Date` as its `snapshotAt`. A restore does
  not read that time.

### Upgrade the tables

The package describes a change of its tables, and your migration tool runs it.
The package never changes a table itself. A file in `sql/` is always the complete
install for an empty schema. A change of a released table also ships as
`sql/upgrades/<file>/<number>-<change>.sql`, for example
`sql/upgrades/outbox/0002-claim-count.sql`. No upgrade ships before the first
release of the package.

The first line of a file in `sql/` states its version. That is the number of the
last upgrade that the file already contains. Keep this line in your migration,
because the database does not store the version.

1. Make a backup, and prove that you can restore it.
2. Read the first lines of each new file. They say if the older application can
   run during and after the upgrade. If it cannot, stop it first.
3. Find the version of each table: the version that you installed, or the number
   of the last upgrade that you ran. Copy each file with a higher number into
   your migrations, in the order of the numbers. Do not run a file with the same
   or a lower number, because your tables already contain its change.
4. Set a `lock_timeout` for the migration. An `ALTER TABLE` waits for each open
   transaction on the table, and later statements wait behind it. A
   `CREATE INDEX` blocks the writes to the table while it runs.
5. Run each file in a transaction of its own. Then deploy the new application.

If a file fails, or if the session ends, PostgreSQL rolls back that file. The
files before it stay. Correct the cause, and continue at the file that failed.

There is no file for the way back. If the first lines of a file allow the older
application, you can deploy it again and keep the upgraded tables. If they do
not, the first write of the new application is the point of no return. After
it, correct the problem with a newer version, or restore the backup and lose
the writes since then.

`test/schema-upgrade.test.ts` runs this procedure with an earlier state of the
tables. It compares the result with a new install, and
it proves that pending events, claims, receipts, idempotency outcomes, deadlines
and ended sources survive.

## Idempotency

`PgIdempotencyStore` keeps each record until you delete it. Delete old records
with your own job, for example by `completed_at`. A retry of a deleted key runs
the command again.

A store rejects an outcome that JSON does not keep exactly, for example one with
a `Date`. Return plain JSON from the use case.

## Events

`PgEventStore` runs on the executor of one transaction. Build it inside the
callback of the scope.

The table keeps JSON. JSON does not keep a `Date`, a `Map`, a `Set`, a `bigint`,
or `undefined` inside a payload, so `append` rejects such a value and names its
path. If your events hold such a value, map it with a `PgEventCodec`. Upcasting
runs in the same place. The codec must keep the `eventId`, and `append` rejects an
event whose id the codec changed. If `decode` throws for a stored event, a read of
its stream stops there with `PgEventDecodeError`, which names the event. A poll
of the outbox holds back that event and the later events of its aggregate. So deploy a codec that decodes a new event type to every
process before any process writes that type.

```ts
import { type PgEventCodec, PgEventStore } from "@shirudo/ddd-kit-pg";

const codec: PgEventCodec<OrderEvent> = {
  encode: (event) =>
    event.type === "OrderShipped"
      ? {
          ...event,
          payload: { shippedAt: event.payload.shippedAt.toISOString() },
        }
      : event,
  decode: (stored) =>
    stored.type === "OrderShipped"
      ? {
          ...stored,
          type: "OrderShipped",
          payload: { shippedAt: new Date(stored.payload.shippedAt) },
        }
      : (stored as OrderEvent),
};

const store = new PgEventStore<OrderEvent>(executor, { codec });
```

A test against `InMemoryEventStore` does not show a missing mapping, because that
store keeps every plain value. Run the contract suites against PostgreSQL.

To erase the personal data of an aggregate, call `removeStream` from the flush
of a repository definition with `physicalRemoval: true`. The history of the
aggregate is then gone. End its snapshots in the same flush, as the section
"Snapshots" describes. `PgOutbox` deletes the records
of the aggregate itself, as the outbox section describes. Purge the other copies
of the data: projections and idempotency outcomes.

A read rejects a gap in a stream with `PgEventStreamCorruptError`. A read cannot
see missing events at the end of a stream, because the highest position is the
head. Set `statement_timeout`: an abort signal stops the wait of a read, not the
statement on the connection.

An append and a removal take a lock per stream, so they run one after the other. A
transaction that writes several streams can deadlock with another one in the
opposite order. `PgTransactionScope` reports this as retryable, so wrap it in
`RetryingTransactionScope`. A removal runs only at READ COMMITTED, the default of
PostgreSQL. At another level, it throws `PgUnsupportedIsolationLevelError` and
deletes nothing. An append can run at REPEATABLE READ or SERIALIZABLE. If a
removal of its stream committed during its transaction, the append fails with
the retryable SQLSTATE 40001, and the retry reports the conflict.

## Outbox

One `PgOutbox` can serve every request, because `withCommit` hands it the open
transaction. The dispatcher polls on the pool.

```ts
import { PgOutbox, PgTransactionScope } from "@shirudo/ddd-kit-pg";

const outbox = new PgOutbox<OrderEvent>({
  pool,
  codec,
  onUndecodableEvent: (error) => alerts.page(error, "outbox event held back"),
});
const scope = new PgTransactionScope(pool);
```

Without `claim`, run one dispatcher per outbox. With `claim: { leaseMs }`, several
dispatchers can run at once. A poll holds back a later event of an aggregate while
an earlier one is claimed or locked by another statement, so the order per
aggregate stays. A record returns to the other dispatchers when its lease ends.
So the lease must be greater than `deliveryTimeoutMs` + 2 * `storageTimeoutMs` of
the `OutboxDispatcher`, 90 seconds with the defaults. Its constructor throws a
`RangeError` for a lease that is not greater. The lease need not cover a full batch: the
dispatcher reads `claimLeaseMs` of the outbox and ends a batch before the claims
end. If you poll with your own loop, start no delivery that can outlast the lease.

`markFailed` counts a failed delivery and holds back the record for the
redelivery delay of the failure report. The column `deliverable_at` keeps the
end of the delay, by the clock of the database. Until that time, a poll holds
back the record and the later events of its aggregate. It returns the events of
the other aggregates, and a record that it holds back does not count against
its limit. With `claim`, the report also ends the claim of the record, so the
delay decides when the record returns, and not the lease.

`postpone` holds back a record in the same way and counts no attempt. The
dispatcher calls it after a transient failure. The column `postponements`
keeps the count of the postponements of a record. With `claim`, a
postponement also ends the claim of the record. A record whose dispatcher
stops before the report or the postponement waits for the end of its lease.

`releaseClaims` ends the claims of records that a dispatcher claimed and did
not deliver, and counts nothing. The dispatcher calls it at the end of a batch,
for example at a shutdown, for the records that it did not hand to the sink.
Another dispatcher can then claim them at once. Without `claim`, the call does
nothing.

`moveToDeadLetters` moves a pending record to the dead letters, whatever its
attempt count, and counts one attempt. The dispatcher calls it after a
permanent failure.

Each claim gives its record a new `claimToken`. `markFailed` counts a failure
only for the newest claim of a record. So a dispatcher whose delivery outlasted
its lease cannot dead-letter a record that another dispatcher holds. A requeue
ends the claim of a record, so a late failure report does not count against the
fresh attempts. A requeue also ends the redelivery delay. `postpone` follows
the same rules for the claim and for its arguments. `moveToDeadLetters`
follows the same rules for the claim and for the `dispatchId`. Pass
`markFailed` the record that `getPending` returned. A report without a string
`dispatchId` throws a `TypeError`. With `claim`, a report without a `claimToken` throws a
`TypeError` too. A report whose `redeliveryDelayMs` is not a finite number of at least `0`
throws a `RangeError`. A rejected report counts no attempt.

The claims of all dispatchers run one after another, each in a short
transaction at READ COMMITTED. A dispatcher deadline cancels a poll in the
database. If the caller aborts a claim before its `COMMIT`, the claim rolls back.
An abort during the `COMMIT` cannot stop it, and the records then wait for the
end of their lease.

If the codec of a dispatcher cannot decode a record, a poll holds back the record
and the later records of its aggregate. The records of the other aggregates go
out, and a held record does not count against the limit of the poll. The poll
claims no held record, so a dispatcher whose codec decodes it can claim it at
once. During a deployment, an older dispatcher meets this case at the first event
of a new schema version. The event upcasting guide of the kit gives the order of
a deployment and the steps before a rollback.

`onUndecodableEvent` gets a `PgEventDecodeError` that names the `eventId`. The
option `codec` needs this option, because no other signal shows a held record. The
dispatcher sees an empty outbox, and the attempt ceiling does not apply, because
no delivery happens. Each poll that meets the record reports it again, so group
your alerts by the `eventId`. Each poll reads past every held record, so many held
aggregates make a poll slow. With `claim`, the other dispatchers wait for that
time. To release the aggregate, do one of these two
actions:

- Deploy a codec that decodes the event. The dispatchers then deliver the
  event in its order.
- Skip the event with `outbox.markDispatched([eventId])`. This call does not
  decode the record. No subscriber receives the event, and the later events of
  its aggregate go out without it.

`deadLetters()` returns no partial list. If one of the dead letters cannot be
decoded, the call rejects with `PgEventDecodeError`.

The table keeps delivered records and dead letters. Wire `deadLetters()` to your
alerts, and delete old delivered records with your own job. Never delete a row of
`ddd_kit_outbox_source_head` whose `ended` is true: the removed aggregate could
then come back under its old id.

A removed aggregate is the exception. In the commit of the removal,
`endEventSources` deletes its delivered records. `markDispatched` then deletes
each later record of it at its delivery, also a dead letter that an operator marks
delivered. An acknowledgement waits for an open removal, so that no delivered
record of the aggregate stays. Run the removal at READ COMMITTED. At a snapshot
isolation level, a record that a dispatcher acknowledges during the removal can
stay. The source head keeps the aggregate id for ever, so keep personal data out
of aggregate ids.

### A writer that delivers the events itself

An `OutboxWriter` can write the events to a delivery store of your own, in the
transaction of the commit. `addForDeliveryByCaller` gives such a writer the rules
of `add`. It returns each record that it stored, with the predecessor link of its
commit.

```ts
const writer: OutboxWriter<OrderEvent, PgQueryExecutor> = {
	add: async (candidates, tx) => {
		const records = await outbox.addForDeliveryByCaller(candidates, tx);
		await writeToYourStore(records, tx);
	},
	endEventSources: (sources, tx) => outbox.endEventSources(sources, tx),
};
```

Deliver the returned records on the same `tx`. A retry of a stored event returns
no record, because the first call returned it. If the delivery runs outside the
transaction, a failure after the commit loses the events.

No dispatcher reads these records. The table keeps them as delivered records, so
the rules for old records and for a removed aggregate apply to them.

Use `add` or this call for one aggregate, not the two. A pending record of
`add` does not hold back a record of this call. The receiver then sees the order
of an aggregate in the predecessor links only.

## Command outbox

`PgCommandOutbox` is the `CommandOutboxWriter` of the package. It has no
dispatcher. A transport of yours stores the commands for their delivery, for
example as jobs of a queue that keeps its jobs in the same database.

```ts
import { PgCommandOutbox } from "@shirudo/ddd-kit-pg";

const commandOutbox = new PgCommandOutbox<PaymentCommand>({
	transport: {
		send: async (commits, tx) => {
			for (const { messages } of commits) {
				await writeToYourQueue(messages, tx);
			}
		},
	},
});
const outbox = routeEventsToCommandOutbox(commandOutbox, commandsOfEvent);
```

For each commit, the outbox stores a receipt: the origin of the commit and a
fingerprint of its command messages. The receipt holds no command. The outbox
then calls `send` one time with the new commits of the call, in input order.
Write on the `tx` of `send`, so that the commands commit or roll back with their
receipts. If the transport writes outside the transaction, a failure after the
commit loses the commands.

A retry of a stored commit sends nothing. A stored origin that comes with other
command messages, another source, or another position is rejected. The key order
inside a command does not change its fingerprint.

The table keeps each receipt, also after `endEventSources`. Delete old receipts
with your own job, by `created_at`. `add` then rejects a late retry of such a
commit, unless the commit is the head of its source. Never delete a row of
`ddd_kit_command_outbox_source_head` whose `ended` is true: the removed aggregate
could then come back under its old id.

## Deadlines

`PgDeadlineStore` runs every statement on its executor. Build one on the
transaction inside the callback of the scope for `schedule` and `cancel`, and one
with `fromPgPool` for the poll loop.

```ts
import { fromPgPool, PgDeadlineStore } from "@shirudo/ddd-kit-pg";

await withCommit({ scope, outbox }, async (tx, registration) => {
  await new PgDeadlineStore<TimeoutPayload>(tx).schedule(deadline);
});

const pollStore = new PgDeadlineStore<TimeoutPayload>(fromPgPool(pool));
```

`due` does not claim its records, so run one poll loop per store. The table keeps
JSON, and `schedule` rejects a payload that JSON does not keep exactly.

## Projections

Run `PgProjectionCheckpointStore` in the database of your read models, so that a
read-model update and its checkpoint commit together. Pass the same
`PgTransactionScope` to the `Projector`. No test can prove this wiring for you.

Run the projector at READ COMMITTED, the default of PostgreSQL. A load after a
lock wait must see the checkpoint of the previous lock holder, and a
transaction-wide snapshot would keep the state from before the wait.

## Snapshots

`PgSnapshotStore` needs no transaction, so give it `fromPgPool(pool)`. The table
keeps JSON, and `save` rejects a state that JSON does not keep exactly. Map such a
value in your `SnapshotModel`.

After a restore of the event table without `ddd_kit_snapshot`, delete the snapshots
before you start the application:

```sql
DELETE FROM ddd_kit_snapshot WHERE NOT ended;
```

Do not use `TRUNCATE`: it also removes the marks of the removed aggregates. A full
backup or a recovery to a point in time restores both tables from one moment and
needs no such step. The section "After a restore of the event store" in the
[event sourcing guide](../../docs/guide/event-sourcing.md) gives the reason.

If you remove an aggregate, call `endSnapshots` and not `delete`. A save runs after its
commit, so it can land after the removal and store the personal data again.
`endSnapshots` removes the snapshot and marks the row as ended. A later save then
stores nothing. Run it in the transaction of the removal:

```ts
flush: async (executor, write) => {
	if (write.intent === "remove") {
		await new PgSnapshotStore(executor).endSnapshots(write.aggregateIdentity);
		return new PgEventStore<OrderEvent>(executor).removeStream(
			write.aggregateIdentity,
			{ expectedVersion: write.expectedVersion ?? 0 },
		);
	}
	// Append write.events here.
},
```

A save that runs during the removal waits for its end. If `ddd_kit_snapshot` is
in another database, call `endSnapshots` before the removal. Never delete a row whose
`ended` is true: a late save could then store the state again. The row keeps the
aggregate id for ever, so keep personal data out of aggregate ids.

## Peer dependencies

The package takes `@shirudo/ddd-kit` as a peer dependency and does not bundle it,
so a process loads one copy of the kit.

Each peer range starts at the version that the CI of this package certifies, for
`@shirudo/ddd-kit` and for `pg`. It ends before the next major version. A new
major version needs a new certification, and then a new peer range.

## Tests

The tests start PostgreSQL in Docker, so Docker must run. The package reads the
kit from its `dist` directory, so build the kit first.

```sh
pnpm build
pnpm test:pg
```
