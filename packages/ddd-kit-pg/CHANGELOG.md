# Changelog

This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- The adapters are tested on PostgreSQL 18 and 19. CI runs the test suite on
  Node 24 with PostgreSQL 18, and on Node 26 and Bun 1.5 with PostgreSQL 19. The three runs include the pg-boss tests and the
  tests that kill a worker process.
- `PgQueryExecutor`, the seam that lets an adapter join the transaction of the
  caller, and the `fromPg` bridge for a `pg` client. `fromPg` passes each
  statement to the client at once.
- `PgTransactionScope`, a `TransactionScope` over a `pg` pool. It reports a
  serialization failure or a deadlock as a retryable
  `PgRetryableTransactionFailureError`, a `COMMIT` that rolled back as a
  `PgCommitRolledBackError`, a `COMMIT` without an answer as a
  `PgCommitOutcomeUnknownError`, a deferred constraint of this database that
  fails at the `COMMIT` as a `PgCommitConstraintViolationError` with `sqlState`
  and `constraint`, a failed `COMMIT` of a `postgres_fdw` server as the unchanged
  driver error, which is not retryable, and a failed `ROLLBACK` as a
  `PgRollbackFailedError` that keeps both failures. A connection that PostgreSQL
  refuses because it starts or shuts down, and a connect that fails with a
  connection code such as `ECONNREFUSED`, give a retryable
  `PgConnectionUnavailableError`. A connection that fails before the `COMMIT`
  goes out gives a retryable `PgConnectionLostError`, so
  `RetryingTransactionScope` runs the work again, and the default rule of the
  dispatchers counts no attempt. A failure with a kit wiring
  error in its cause chain leaves the scope unchanged, also when a serialization
  failure or a deadlock is its cause. The errors state the
  `commitOutcome` that `UnitOfWork` reports on its `CommitError`: `"unknown"` for
  a `COMMIT` without an answer, and `"not-committed"` for a `COMMIT` that rolled
  back, a deferred constraint that fails at the `COMMIT`, a serialization failure,
  a deadlock, and a connection that failed before
  the `COMMIT`. In these `"not-committed"` cases it also calls `onNotCommitted`,
  which releases a leased idempotency key. It survives a lost connection, and it closes its
  executor when the transaction ends. Its executor runs statements that start
  together, for example from `Promise.all`, one after another, and `COMMIT` and
  `ROLLBACK` wait for them. The option `isolationLevel` begins each
  transaction at that level. After a `COMMIT` that PostgreSQL answered with the
  severity `ERROR`, the connection returns to the pool. After a `FATAL`, a
  `PANIC`, or a translated severity, the scope destroys the connection. It sends the `BEGIN` when the
  callback runs its first statement. On the JavaScript client of `pg`, a first
  statement with values carries the `BEGIN` in the same round trip. For a
  callback that runs no statement, it sends no statement to PostgreSQL. If the
  client reports no open transaction after such a `BEGIN`, the run fails with
  `PgTransactionNotOpenError`.
- The stores do not depend on the type parsers of the pool. `occurredAt`,
  `snapshotAt`, and `dueAt` are `Date` objects with exact milliseconds, also if
  the pool overrides the parsers of `timestamptz`, `bigint`, or `jsonb`. The
  stores write each `Date` from 24 November 4714 BC, the earliest `timestamptz`
  of PostgreSQL. An earlier time rejects with a `RangeError` that names the
  field. A stored time that a `Date` cannot hold, for example `infinity`, gives a
  deadline the nearest valid `Date` and a snapshot an invalid `Date`. An event
  with such a time gives a `PgEventDecodeError`. `PgOutbox` accepts
  `onUndecodableEvent` without a `codec`: a poll then holds back only the source
  of the event. Without the option, the poll rejects.
- `PgIdempotencyStore`, the transactional `IdempotencyStore`, with its table in
  `sql/idempotency.sql`. A claim of a key that another open transaction holds
  throws `IdempotencyInFlightError` at once and blocks no connection, also for
  roles whose search paths resolve the table through different schemas.
  `complete` rejects an outcome that JSON does not keep exactly.
- `PgEventStore`, with its table in `sql/event-stream.sql`, and `PgEventCodec`
  to map a `Date`, a `Map`, a `Set`, a `bigint`, or `undefined` inside a payload
  to JSON and back. Upcasting runs in the same codec. `append` rejects a value
  that JSON does not keep, and an event whose `eventId` the codec changed. A
  stored event that the codec cannot decode throws `PgEventDecodeError`, which
  names it. At REPEATABLE READ or SERIALIZABLE, an append after a removal that
  committed during its transaction fails with the retryable SQLSTATE 40001. A
  gap in a stream throws `PgEventStreamCorruptError`. `removeStream` deletes a whole stream, for example
  to erase personal data. It runs only at READ COMMITTED and rejects another
  isolation level with `PgUnsupportedIsolationLevelError`.
- `PgOutbox`, a `DispatchTrackingOutbox` with its tables in `sql/outbox.sql`. It
  writes on the transaction that `add` receives, links each commit to its
  predecessor, and rejects a new event of an ended source. When a source ends, it
  deletes the delivered records of the removed aggregate, and each later record
  at its delivery, so that it keeps no copy of the aggregate. With `claim`, several
  dispatchers can run at once, and they keep the order per aggregate. A record
  of a crashed dispatcher returns when its lease ends. `markFailed` holds back
  a failed record for the redelivery delay of its failure report, and the
  later events of the aggregate too. The column `deliverable_at` keeps the end
  of the delay, by the clock of the database. A record that a poll holds back
  does not count against the limit of the poll. With `claim`, the report ends
  the claim of the record, so the delay and not the lease decides when the
  record returns. A report without a valid `redeliveryDelayMs` throws a
  `RangeError` and counts no attempt. `postpone` holds back a record in the
  same way. It adds 1 to the column `postponements` and counts no attempt. A
  requeue ends the delay and sets the two counts to `0`. The tenth
  failure report moves a record to the dead letters, unless
  `maxDeliveryAttempts` sets another ceiling. The
  claim and every poll statement with a deadline run at READ COMMITTED, whatever
  the default of the database. A failure message with a NUL byte still counts as
  an attempt. `PgOutbox` and `PgDeadlineStore` keep the name and the message of
  the last error, and a report without an error keeps the earlier text. A partial index supports the order check of the claim. A second
  partial index supports the check for a redelivery delay, so a poll without
  `claim` does not read the backlog of a source. A
  dispatcher deadline cancels a poll in the database, and a claim that its
  caller aborted before the `COMMIT` rolls back. A poll whose codec cannot
  decode a record holds back that record and the later records of its aggregate,
  and returns the records of the other aggregates. It reports the record to
  `onUndecodableEvent`, which the option `codec` needs. It does not claim a held
  record, so a dispatcher with a newer codec can claim it at once. Each claim gives its record a new `claimToken`, which
  the column `claim_count` keeps. `markFailed` ignores the failure report of a
  claim that a later claim replaced. So a dispatcher whose delivery outlasted
  its lease cannot dead-letter a record that another dispatcher holds. A
  requeue ends the claim of a record, so a late failure report does not count
  against the fresh attempts. With `claim`, a failure report without a token
  throws a `TypeError`. A failure report without a string `dispatchId` throws
  a `TypeError` too. `moveToDeadLetters` moves a pending record to the dead
  letters, whatever its attempt count, and counts one attempt. The rules of a
  failure report for the claim token and for the `dispatchId` apply to the
  call. `releaseClaims` ends the claims of records that a dispatcher did not
  deliver, so that they return before the end of their lease. It counts nothing,
  and the same rules for the claim token and for the `dispatchId` apply.
  `claimLeaseMs` tells the dispatcher the lease, so that it ends a batch before
  the claims end. The lease must be greater than `deliveryTimeoutMs` +
  2 * `storageTimeoutMs` of the dispatcher, 90 seconds with the defaults.
- `PgOutbox.addForDeliveryByCaller`, for a writer that delivers the events
  itself in the transaction of the commit. It applies the rules of `add` and
  returns each record that it stored, with the predecessor link of its commit.
  A retry of a stored event returns no record. No dispatcher reads these
  records, and the end of their source deletes them.
- `PgCommandOutbox`, a `CommandOutboxWriter` with its tables in
  `sql/command-outbox.sql`. It keeps a receipt for each commit: the origin and a
  fingerprint of the command messages, and no command. It gives the commands of
  a new commit to a `PgCommandTransport`, on the transaction of the commit. A
  retry of a stored commit sends nothing. A stored origin that comes with other
  command messages, another source, or another position is rejected. The source
  heads of the receipts apply the rules that `PgOutbox` applies to its events.
- `PgDeadlineStore`, `PgProjectionCheckpointStore`, and `PgSnapshotStore`, with
  their tables in `sql/`, and `fromPgPool` for the statements that need no
  transaction. `PgSnapshotStore.endSnapshots` marks the row of a removed aggregate as
  ended, and a save that lands later stores nothing. The checkpoint locks name their table, like the other locks. One
  statement takes the checkpoint locks of a batch, in an order that cannot
  deadlock. `PgDeadlineStore` rejects a `dueAt`, an `until`, or a `now`, and
  `PgSnapshotStore` a `snapshotAt`, that is not a valid `Date` with a `TypeError`
  that names the field. A deadline failure whose message holds a NUL byte still
  counts as
  an attempt. A postponed deadline rejoins the poll order at the end of its
  postponement. One partial index serves the poll, also when many deadlines are
  postponed. The column `postponements` counts the postponements of a
  deadline, and the count stops at the largest value of the column. The tenth
  failure report moves a deadline to the dead letters, unless
  `maxDeliveryAttempts` sets another ceiling. `moveToDeadLetters` moves a
  pending deadline to the dead letters, whatever its attempt count, and counts
  one attempt.
  `PgSnapshotStore.load` returns a corrupt stored version, for example `-1`, as it
  is, so that the snapshot recipe of the kit can discard the snapshot. The column
  `last_event_id` keeps the `lastEventId` of a snapshot, so that a load detects a
  snapshot whose events the stream does not have.
- `assertPgSchema`, a check for the start of an application. It rejects with a
  `PgSchemaMismatchError` that names each missing table and column. The README
  describes how a change of a released table ships in `sql/upgrades/`, and how
  your migration tool runs it.
