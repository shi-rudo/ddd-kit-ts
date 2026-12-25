# Result Vs Throw

The kit uses both exceptions and `Result`, but not interchangeably. The rule is
about boundaries:

- Domain code throws typed errors when an invariant is violated.
- Command handlers return `Result` because commands are application outcomes.
- Query handlers return data directly; `QueryBus.execute` wraps them in
  `Result`.
- Transaction helpers such as `withCommit` and `UnitOfWork.run` return the
  callback result directly and throw when the transaction fails.
- Validation helpers return `Result` because they parse untrusted input at the
  edge.

## API Map

| API | Success | Failure |
| --- | --- | --- |
| Aggregate method | returns `void` or data | throws `DomainError` subclass |
| `domainErrorToResult` | `Ok<T>` | listed `DomainError` subclass becomes `Err`; everything else throws |
| Value object class constructor | instance | throws `DomainError` subclass |
| `valueObjectOrError` | `Result<ValueObjectOf<T>, string>` | `Err<string>` |
| `valueObjectOrIssues` | `Result<ValueObjectOf<T>, ValidationError>` | `Err<ValidationError>` |
| `CommandHandler<C, R, E>` | `Ok<R>` | `Err<E>` or throw |
| `CommandBus.execute` | `Result<R, E>` | passes through `Err<E>`; selectively maps a recognized throw, otherwise rethrows |
| `QueryHandler<Q, R>` | `R` | throws |
| `QueryBus.execute` | `Result<R, E>` | selectively maps a recognized throw, otherwise rethrows |
| `QueryBus.executeUnsafe` | `R` | throws |
| `withCommit` | `R` | throws |
| `UnitOfWork.run` | `R` | throws |
| `replayHistory` / snapshot replay | `Result<void, DomainError>` | `Err<DomainError>` for domain-nameable corruption; wiring and infrastructure corruption still throws (`ForeignEventError`, `SnapshotSchemaMismatchError`) |

The old mental shortcut "app-service boundary returns Result" is too broad.
Bus results carry explicit expected failures, but unclassified exceptions still
throw. The transaction helper returns whatever you put in its `result` field.

## Domain Code Throws

Aggregate invariants are not field-level validation. If code asks the domain
to do something illegal, the domain should stop the operation loudly with a
typed error.

```ts
import {
  StateStoredAggregate,
  DomainError,
} from "@shirudo/ddd-kit";

class OrderAlreadyConfirmedError
  extends DomainError<"ORDER_ALREADY_CONFIRMED"> {
  constructor(orderId: string) {
    super({
      code: "ORDER_ALREADY_CONFIRMED",
      message: `Order ${orderId} is already confirmed`,
    });
  }
}

class Order extends StateStoredAggregate<OrderState, OrderId, OrderEvent> {
  protected readonly aggregateType = "Order";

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

This gives callers a stack trace and a real type to catch. A `Result` return
from every aggregate method would push invariant handling into every call site
and make illegal state transitions look like normal branching.

## Optional DomainError-to-Result Boundary

When one Application boundary prefers a typed Result, wrap the operation rather
than changing the aggregate API:

```ts
import { domainErrorToResult } from "@shirudo/ddd-kit";

const result = await domainErrorToResult(
  () => order.confirm(),
  [OrderAlreadyConfirmedError],
);
// Result<void, OrderAlreadyConfirmedError>
```

The required class list is a positive decision about the failures this caller
can handle. A listed error becomes `Err` with the exact original instance. An
unlisted `DomainError`, an `InfrastructureError`, cancellation, a programming
error, or any other thrown value propagates unchanged. The helper accepts sync
and async operations and always returns a Promise.

Do not replace the list with a catch-all base class. A newly introduced domain
rejection may require a different caller reaction and must not silently join an
existing public error contract. If the use case exposes smaller transport- or
application-owned error values, map the selected `Err` afterward; the helper
does not decide that public contract for you.

## Command Handlers Return Result

A command handler is an application boundary. It should turn domain and
infrastructure failures into the error channel your transport understands.

```ts
import {
  AggregateNotFoundError,
  ConcurrencyConflictError,
  type Command,
  type CommandHandler,
  withCommit,
  versionAtLoad,
} from "@shirudo/ddd-kit";
import { err, ok } from "@shirudo/result";

type ConfirmOrder = Command & {
  type: "ConfirmOrder";
  orderId: OrderId;
};

type ConfirmOrderError =
  | "ORDER_NOT_FOUND"
  | "ORDER_ALREADY_CONFIRMED"
  | "CONFLICT";

const confirmOrder: CommandHandler<
  ConfirmOrder,
  OrderId,
  ConfirmOrderError
> = async (command) => {
  try {
    const orderId = await uow.run(
      async ({ repositories }) => {
        const order = await repositories.orders.getById(command.orderId);

        order.confirm();
        repositories.orders.update(order, { expectedVersion: versionAtLoad });
        return order.id;
      },
    );

    return ok(orderId);
  } catch (error) {
    if (error instanceof AggregateNotFoundError) {
      return err("ORDER_NOT_FOUND");
    }
    if (error instanceof OrderAlreadyConfirmedError) {
      return err("ORDER_ALREADY_CONFIRMED");
    }
    if (error instanceof ConcurrencyConflictError) {
      return err("CONFLICT");
    }

    throw error;
  }
};
```

Notice the shape: `UnitOfWork.run` returns `order.id` directly. The command
handler wraps that value in `ok(...)`.

You can also return a `Result` directly from the unit-of-work callback:

```ts
return uow.run(async ({ repositories }) => {
  const order = await repositories.orders.getById(command.orderId);

  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
  return ok(order.id);
});
```

That is useful when you want the transaction boundary to return the exact
handler result. The unit of work does not add another `Result` layer.

## Buses Map Only Expected Throws

`CommandBus.execute` returns `Result<R, E>` when the handler returns normally.
It does not assume that every thrown value belongs in `E`.

If a command handler returns `err(...)`, that error passes through. With no
error policy, a handler throw propagates unchanged.

The default error-channel type is still `string`, so handlers can return
string errors without configuration:

```ts
const commandBus = new CommandBus<CommandResults>();

const result = await commandBus.execute({
  type: "ConfirmOrder",
  orderId,
});

if (result.isErr()) {
  return Response.json({ error: result.error }, { status: 400 });
}
```

For typed error channels, widen `E`. No mapper is required when handlers
return `err(typedError)` directly:

```ts
const commandBus = new CommandBus<CommandResults, ConfirmOrderError>();
```

When an exception-first dependency exposes a known expected failure, classify
and map only that type:

```ts
const commandBus = new CommandBus<CommandResults, ConfirmOrderError>({
  mapExpectedError: (thrown) =>
    thrown instanceof OrderAlreadyConfirmedError
      ? {
          error: {
            code: "ORDER_ALREADY_CONFIRMED",
            orderId: thrown.orderId,
          },
        }
      : undefined,
});
```

Returning `{ error }` is the positive classification decision. Returning
`undefined` rethrows the exact original value. The wrapper also leaves
`undefined` available as an intentional error-channel value:

```ts
mapExpectedError: (thrown) =>
  thrown instanceof ExpectedEmptyFailure ? { error: undefined } : undefined;
```

An unregistered command or query type always throws
`UNREGISTERED_HANDLER`. A nested bus wiring error and a failure thrown by
`mapExpectedError` also stay crash-loud. Do not use a total conversion such as
`(thrown) => ({ error: toStructuredError(thrown) })`: that would explicitly
classify programming errors, cancellation, and unknown infrastructure failures
as ordinary business outcomes.

## Queries Return Data

Queries are different from commands. A `QueryHandler` returns data directly:

```ts
import type { Query, QueryHandler } from "@shirudo/ddd-kit";

type GetOrder = Query & {
  type: "GetOrder";
  orderId: OrderId;
};

const getOrder: QueryHandler<GetOrder, OrderView | null> = async (query) => {
  return orderViews.findById(query.orderId);
};
```

`QueryBus.execute` wraps that direct value in `Ok`:

```ts
const result = await queryBus.execute({
  type: "GetOrder",
  orderId,
});

if (result.isOk()) {
  return Response.json(result.value);
}
```

If the handler throws, `execute` uses the same selective `mapExpectedError`
policy as the command bus. With no policy, or when the policy returns
`undefined`, the exact thrown value propagates.

`executeUnsafe` skips the `Result` wrapper:

```ts
const view = await queryBus.executeUnsafe({
  type: "GetOrder",
  orderId,
});
```

Use it when the caller already wants try/catch semantics.

## Transaction Helpers Return Directly

`UnitOfWork` is not a command bus. It is repository and transaction
orchestration.

```ts
const orderId = await uow.run(async ({ repositories }) => {
  const order = await repositories.orders.getById(id);

  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
  return order.id;
});
```

The resolved value is `OrderId`, not `Result<OrderId, E>`.

If your command handler returns `Result`, wrap it there. If your HTTP handler
calls `UnitOfWork.run` directly, catch and map errors there.

`UnitOfWork.run` follows the same direct-return rule:

```ts
const orderId = await uow.run(async ({ repositories }) => {
  const order = await repositories.orders.getById(id);
  order.confirm();
  repositories.orders.update(order, { expectedVersion: versionAtLoad });
  return order.id;
});
```

## Error Classes

Kit errors are structured errors from `@shirudo/base-error`. Each has one
stable identifier: `error.code`, and `error.name === error.code`.

The important classes are:

```ts
abstract class DomainError<Code>
abstract class InfrastructureError<Code>
class KitWiringError<Code extends KitWiringErrorCode>
```

The family tells who found the failure:

| Family | Meaning | Examples |
| --- | --- | --- |
| `DomainError` | A business rule refused the action | your own errors, `INVALID_DOMAIN_TRANSITION` |
| `InfrastructureError` | The storage or the delivery failed, or found a conflict | `AGGREGATE_NOT_FOUND`, `CONCURRENCY_CONFLICT`, `SNAPSHOT_CORRUPTED`, `COMMIT_FAILED` |
| `KitWiringError` | The program or its configuration has a defect | `MISSING_HANDLER`, `TRANSACTION_CLOSED` |

**Map an error to a response by its code, never by its family.** The
infrastructure family holds a missing aggregate (404), but also a damaged
snapshot and a failed commit. These two are server faults, and a 4xx hides them
from your alerts. [Public Error Views](#public-error-views) gives the status of
each code.

A wiring error is a programming or configuration bug, so the kit does not
model each case as a class. One class, `KitWiringError`, carries every wiring
code, for example `AGGREGATE_TRACKING` or `TRANSACTION_CLOSED`. Match on the
code, never on the message:

```ts
import { KitWiringError } from "@shirudo/ddd-kit";

if (error instanceof KitWiringError && error.code === "TRANSACTION_CLOSED") {
  logger.error(error.toLogObject());
}
```

`error.details` holds diagnostic data for the log, for example the aggregate
identity, the operation, or a reason code, and the log object carries it. A
code that rejects a value, for example `INVALID_VERSION`, carries that value,
so never send `details` to a client. If a
second failure occurred while the kit handled the first one, for example a
mapper that threw while it classified a handler error, the second failure is
`error.secondaryCause`. The first one stays `error.cause`.

Common repository errors:

- `AggregateNotFoundError`: `getById` could not find the aggregate.
- `ConcurrencyConflictError`: optimistic concurrency failed; retry in a fresh
  unit of work or return conflict.
- `DuplicateAggregateError`: insert collided with an existing id; do not retry
  the same insert. A taken business key, for example an email address, is not
  this error. Map it in `mapError` to an error of the application.

### Retry classification

The kit has one rule: the nearest `retryable` marker in the cause chain
decides. `nearestRetryableMarker` applies it:

```ts
import { nearestRetryableMarker } from "@shirudo/ddd-kit";

if (nearestRetryableMarker(error) === true) {
  return retryInFreshUnitOfWork();
}
```

The function walks from the error to its causes. It returns the marker of
the first error that states one, and `undefined` when no error states one.
A `ConcurrencyConflictError` sets `retryable: true` for each reason except
`version_unchanged`, which names a defect of the adapter. So read the marker,
and not the class. An error without a marker that wraps a retryable conflict is
retryable too. An error that states `retryable: false`
overrules a retryable cause, because the wrapper knows more than its cause.
A kit wiring error states `retryable: false`, so a wiring error with a
retryable cause is not retried.

`RetryingTransactionScope`, `OutboxDispatcher`, and `DeadlineProcessor` use
this rule by default. The two delivery workers also treat a native
`TimeoutError` as transient. `RetryingTransactionScope` does not: a timeout
at the commit leaves the commit outcome unknown.

For the two delivery workers, `retryable: false` is not a permanent failure.
The failure counts an attempt, and the worker delivers again below the
attempt ceiling. Only a custom classifier answers permanent. See
[Dispatch Tracking And Dead Letters](./outbox.md#dispatch-tracking-and-dead-letters).

`CommitError` and `RollbackError` take their marker from their cause; see
[The commit outcome](./unit-of-work.md#the-commit-outcome). If a
`RollbackError`, or a `CommitError` with the outcome `"not-committed"`,
states `retryable: false`, the default rule of the two delivery workers
reads its cause.

For logging, use `toJSON()` or `toLogObject()` on structured errors. Do not
return technical messages or stack traces to clients.

## Public Error Views

Client-safe messages are a presentation concern. Use the opt-in presentation
entry point:

```ts
import {
  createKitPublicErrors,
  toPublicErrorView,
} from "@shirudo/ddd-kit/public-errors";
import {
  LocalizedMessageSet,
  toProblem,
} from "@shirudo/base-error/public-error";
```

<<< ../../examples/error-responses/error-responses-example.ts#error-responses{ts}

Pass the same catalog to both functions. `toPublicErrorView` takes the code and
the message from it, and `toProblem` takes the status. If you want one status for
every error, give `toProblem` a fixed one: `toProblem({ status: 500 }, view)`.

`toPublicErrorView` maps known kit errors to stable public codes and safe
messages. Extend the catalog with your own domain error codes when you need
localized client text. If your catalog or its messages fail, the view falls
back to `INTERNAL_ERROR`. Pass `onCatalogError` to see that failure in your
logs.

The catalog of `createKitPublicErrors()` gives a status to each kit code that
the client can act on:

| Code | Status | `retryable` | Reason |
| --- | --- | --- | --- |
| `AGGREGATE_NOT_FOUND` | 404 | | The resource does not exist |
| `CONCURRENCY_CONFLICT` | 409 | `true`, except for the reason `version_unchanged` | Another request changed the resource |
| `EXPECTED_VERSION_MISMATCH` | 409 | | The client read an older version |
| `DUPLICATE_AGGREGATE` | 409 | | The resource already exists |
| `INVALID_DOMAIN_TRANSITION` | 409 | | The state has no transition for this action |
| `DOMAIN_TRANSITION_GUARD_REJECTED` | 409 | | A guard rejected the action in this state |
| `IDEMPOTENCY_IN_FLIGHT` | 409 | `true` | The first request with this key still runs |
| `IDEMPOTENCY_KEY_REUSE` | 422 | | The key belongs to a different request |
| `INVALID_MONEY`, `MONEY_CURRENCY_MISMATCH`, `MONEY_SCALE_MISMATCH`, `MONEY_PRECISION_LOSS`, `UNKNOWN_CURRENCY` | 422 | | The amount is not valid |
| `VALIDATION_FAILED` | 422 | | The submitted data is not valid |
| `IDEMPOTENCY_CLAIM_LOST` | 503 | `true` | A second worker took the key over |
| `IDEMPOTENCY_RECONCILIATION_REQUIRED` | 503 | | Nobody knows if the earlier request took effect |

The two codes with status 503 are server faults, so your alerts must see them.
They have a public code because the client must keep its key: a new key can run
the command a second time.

Each other kit code gives `INTERNAL_ERROR` with status 500: a wiring error,
damaged data, or a failed commit. The client cannot act on it. This includes a
`CommitError`, also if its cause has a public code. An `IdempotentUnitOfWork`
that loses its lease before the commit rejects with such an error.

For validation errors specifically, use the HTTP shortcut:

```ts
import { toProblemDetails } from "@shirudo/ddd-kit/http";

if (result.isErr()) {
  const problem = toProblemDetails(result.error);
  return Response.json(problem.body, {
    status: problem.status,
    headers: problem.headers,
  });
}
```

Each issue carries its `path`, `pointer`, and `code`. Pass
`issueMessages: true` to add the message, but only for messages that you
wrote: the default message of a validator can embed the rejected value.

## Result Is A Peer Dependency

The kit uses `@shirudo/result` but does not re-export it:

```ts
import { err, ok, type Result } from "@shirudo/result";
```

This keeps the kit from becoming a full application framework. If your
application uses another result type at its outer boundary, adapt there.

## Validation Helpers

Use validation helpers for untrusted input at the application edge.

`valueObjectOrError` is fail-fast and returns a string error:

```ts
import { valueObjectOrError } from "@shirudo/ddd-kit";

const parsed = valueObjectOrError(
  body,
  (value) => isEmail(value.email),
  "Email is invalid",
);

if (parsed.isErr()) {
  return Response.json({ error: parsed.error }, { status: 400 });
}
```

`valueObjectOrIssues` collects all field issues into a `ValidationError`:

```ts
import { valueObjectOrIssues } from "@shirudo/ddd-kit";

const parsed = valueObjectOrIssues(
  { email, age },
  (issues, value) => {
    if (!isEmail(value.email)) {
      issues.addIssue({
        path: ["email"],
        message: "must be a valid email",
      });
    }

    if (value.age < 0) {
      issues.addIssue({
        path: ["age"],
        message: "must not be negative",
      });
    }
  },
  "Registration is invalid",
);
```

`ValidationError` is returned as a value. You do not throw it and you do not
catch it with `DomainError`. That separation is intentional: field validation
is a Result flow; domain invariants are a throw/catch flow.

Inside the domain, prefer value-object constructors or aggregate methods that
throw typed domain errors. At the application edge, parse and collect input
problems with `Result`.
