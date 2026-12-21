# PostgreSQL reliability roadmap

19 December 2026 · Baseline [`2b0fc39f`](https://github.com/shi-rudo/ddd-kit-ts/commit/2b0fc39f587834a4de2c080c3fdbf6ab519189f9)

The goal is to make a financial command safe to recover after a lost connection,
a crashed worker or a deployment. A caller must be able to tell when to retry,
when to read a stored result and when to reconcile with the receiver.

The phases below order the work by risk. Beads holds the live status, owners
and acceptance criteria. All issue references use the `ddd-kit-ts-` prefix.
The [core stability policy](./STABILITY.md) and the first publication of the
PostgreSQL adapter have separate release criteria.

## What works today

The core already supplies transactions through a scope, retries, an outbox
dispatcher and twelve [contract suites](./src/testing/index.ts). The private
[PostgreSQL package](./packages/ddd-kit-pg/README.md) implements the stores.
A transactional idempotency record can also serve as an inbox when the key
identifies the tenant, consumer and message. A fingerprint detects conflicting
reuse. The [queue guide](./docs/guide/job-queues.md) links to executable
pg-boss examples from the completed `dss0` work.

On the baseline commit, a local run passed 3,468 core tests and 648 adapter
tests on each of Node 24 with PostgreSQL 18 and Bun 1.5 with PostgreSQL 19.
The in-memory scope skips one overlapping-claim test by design. PostgreSQL
exercises it. The runs used pg-boss 12.40.1. The Bun run used JIT.

The baseline includes changes since `3.0.0-rc.17`, including
`IdempotentUnitOfWork`, explicit unknown commit outcomes and `PgCommandOutbox`.
Consumers of the published release candidate cannot assume those changes.

## Now · Make uncertain commits safe to handle

**Start with three independent pieces of work.** Define the portable scope
contract, supply a real PostgreSQL fault fixture and run the database suite
under Bun in CI. The Drizzle comparison needs the first two.

| Outcome | Existing work | New evidence |
| --- | --- | --- |
| A lost COMMIT reply never triggers a blind retry | Scope contract `t57i.1`, connection disposal `e5d6.19`, commit classification `e5d6.35` | Socket cuts at transaction boundaries `gliw.1` |
| The ORM path reports uncertainty and leaves a usable pool | Executor bridges `41gz.11`, repository errors `41gz.9`, unique constraints `e5d6.18` | Drizzle comparison `gliw.2` |
| Lock waits end safely and the next borrower is unaffected | Cancellation `t57i.4`, driver assumptions `cn97.11` | Runtime and database coverage `gliw.3` |

A local probe dropped the server's positive COMMIT reply. The native
`PgTransactionScope` reported `unknown`. A thin Drizzle wrapper around
`withIdempotentCommit` exposed a failed rollback instead. A pool listener
alone also missed a client error. With a client listener and
`IdempotentUnitOfWork`, both paths reported `unknown` and replayed the stored
result. The probe motivates a repeatable test of each entry point.

**Exit condition.** From a second connection, verify one committed effect
and one durable message after replay. No unhandled client error escapes.
A failed transaction leaves no partial write. Every supported combination
states who owns COMMIT and how the caller handles uncertainty.

## Next · Recover durable work across processes

| Outcome | Existing work | New evidence |
| --- | --- | --- |
| A replacement worker can finish a job safely | Concurrent drain test `e5d6.64`, source integrity `e5d6.10`, order guidance `t57i.2` and `t57i.3` | Worker loss and lease overlap `gliw.4`, then remote acceptance before a crash `gliw.11` |
| Database recovery preserves work and restores progress | Delivery classification `e5d6.4`, `e5d6.67`, `e5d6.68` | Abrupt PostgreSQL restart `gliw.5` after the socket fixture |
| Changes to stored data preserve replay guarantees | Erasure guidance `jrg5.4`, independent review `41gz.16` | Schema upgrades `gliw.6` and bounded cleanup `gliw.7` |
| Operators can find stalled work and act on it | OpenTelemetry `41gz.10`, production wiring `jrg5.8` | Use the failure runs to verify the signals and recovery instructions |

Use the kit's transaction for a worker's business writes. The worker may
receive the job again after committing and before acknowledging it. Deduplicate
by message identity. An outer pg-boss transaction can still roll back after
the kit reports success (`dss0.8`). For ordered events, use the outbox drain.
Run a single deadline poller while `PgDeadlineStore.due` has no claim mechanism.

**Exit condition.** Account for each operation after restart. A stale worker
cannot overwrite the outcome of a newer claim. Unrelated sources progress.
The operator can identify the oldest pending work, overdue deadlines,
exhausted retries and uncertain commits, then recover or escalate each case.

## Later · Rehearse upgrades, prolonged outages and restore

| Scenario | Prerequisite | Evidence |
| --- | --- | --- |
| Old and new consumers share a backlog | Schema upgrade procedure | `gliw.8` verifies compatibility, isolation of unreadable records and redrive after repair. Follow `woua` for decoder behavior. |
| A receiver fails for hours | Worker and database recovery | `gliw.9` records queue age, memory, retry budgets and time to drain under a stated load. |
| A backup predates a remote effect | Database recovery and the independent receiver ledger | `gliw.10` demonstrates paused dispatch, reconciliation and safe resume even when a remote key has expired. |

**Exit condition.** A repeatable recovery report names the tested versions,
failure points, durable effects, recovery times and remaining manual cases.
For a comparison with another framework, run the same faults against the
same receiver and workload. Passing local tests alone cannot establish parity.

## Release and package boundaries

The core release follows `e5d6` and `zyqs`. The original PostgreSQL proof of
the core ports (`jrg5.1`) is complete. Adapter publication (`41gz.12`) follows
independent review (`41gz.16`) and needs a compatible peer range (`e5d6.62`).
The recovery experiments do not move the core release date.

Keep the Drizzle bridge and pg-boss wiring as tested integrations under
`41gz` and `dss0`. Revisit an optional package if `gliw.2` or `gliw.4` shows
a safety rule that copied wiring cannot reliably enforce. The application
owns provider credentials, payment and refund decisions, reconciliation
policy and alerts. The kit supplies reusable storage, test fixtures and
observable failure outcomes.

For the live recovery plan, run `bd show ddd-kit-ts-gliw`. To see recovery
work that can start immediately, run `bd ready --label postgres-reliability`.
The label covers the `gliw` tasks and the scope contract `t57i.1`. The other
issues in the "Existing work" columns do not carry it. To read one of them,
run `bd show` with its id.
