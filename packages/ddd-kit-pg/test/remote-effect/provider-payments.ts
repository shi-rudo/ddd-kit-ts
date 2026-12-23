import {
	type AggregateIdentity,
	AggregateNotFoundError,
	type AggregatePersistence,
	defineRepository,
	InfrastructureError,
	type PersistenceModel,
	type PublishedCommand,
	RetryingTransactionScope,
	readStreamPages,
	reconstituteAggregateFromStreamPages,
	routeEventsToCommandOutbox,
	UnitOfWork,
	versionAtLoad,
} from "@shirudo/ddd-kit";
import type { Pool } from "pg";
import {
	PgCommandOutbox,
	type PgCommandTransport,
} from "../../src/pg-command-outbox";
import { PgEventStore } from "../../src/pg-event-store";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import {
	operationKeyOf,
	type PaymentId,
	type ProviderOperation,
	ProviderPayment,
	type ProviderPaymentEvent,
} from "./provider-payment";

export const PROVIDER_QUEUE = "payment-provider";

export type ProviderCommand = PublishedCommand<
	ProviderOperation,
	{ readonly paymentId: PaymentId }
>;

export interface ProviderRequest {
	readonly key: string;
	readonly operation: ProviderOperation;
	readonly amountMinor: number;
}

/** The final answer of the provider. An error or a timeout is not one. */
export type ProviderOutcome =
	| { readonly result: "accepted"; readonly receiptId: string }
	| { readonly result: "rejected"; readonly reason: string };

/** Money that moved at the provider. */
export interface ProviderEffect {
	readonly key: string;
	readonly receiptId: string;
	readonly amountMinor: number;
}

/** The provider. It has no part in a transaction of this application. */
export interface PaymentProvider {
	/** Returns the outcome of the first request while the provider knows the key. */
	send(request: ProviderRequest): Promise<ProviderOutcome>;
	/** Returns no outcome for a key that the provider does not know, or forgot. */
	findOutcome(key: string): Promise<ProviderOutcome | undefined>;
	/** Returns each effect since that time, the oldest first, also for a key that it forgot. */
	listEffects(acceptedSince: number): Promise<readonly ProviderEffect[]>;
}

const paymentStream = (id: PaymentId): AggregateIdentity<PaymentId> => ({
	aggregateType: "ProviderPayment",
	aggregateId: id,
});

const persistence: PersistenceModel<
	ProviderPayment,
	number,
	number | undefined
> = {
	capture: (payment) => payment.version,
	changes: (baseline, payment, lifecycle) =>
		lifecycle === "loaded" && baseline === payment.version
			? undefined
			: payment.version,
	isEmpty: (change) => change === undefined,
};

class PaymentStoreError extends InfrastructureError<"PAYMENT_STORE"> {
	constructor(cause: unknown) {
		super({
			code: "PAYMENT_STORE",
			message: "The payment store failed",
			cause,
		});
	}
}

export interface ProviderPaymentsOptions {
	readonly pool: Pool;
	readonly transport: PgCommandTransport<ProviderCommand>;
}

/** The transactions of a payment. None of them calls the provider. */
export class ProviderPayments {
	private readonly unitOfWork;
	private readonly pool: Pool;

	constructor({ pool, transport }: ProviderPaymentsOptions) {
		this.pool = pool;
		this.unitOfWork = new UnitOfWork({
			// A worker and a notification can write one payment at the same time.
			scope: new RetryingTransactionScope(new PgTransactionScope(pool)),
			outbox: routeEventsToCommandOutbox(
				new PgCommandOutbox<ProviderCommand>({ transport }),
				(event: ProviderPaymentEvent) =>
					event.type === "OperationIssued"
						? [
								{
									destination: PROVIDER_QUEUE,
									command: {
										type: event.payload.operation,
										version: 1,
										payload: { paymentId: event.payload.paymentId },
									},
								},
							]
						: [],
			),
			repositories: {
				payments: defineRepository<
					AggregatePersistence<ProviderPayment, PaymentId>
				>()({
					aggregate: ProviderPayment,
					persistence,
					create: (executor: PgQueryExecutor, tracking) => {
						const findById = async (id: PaymentId) => {
							const read = await readStreamPages(
								new PgEventStore<ProviderPaymentEvent>(executor),
								paymentStream(id),
								{ limit: 100 },
							);
							if (!read.reachable) return undefined;
							const loaded = await reconstituteAggregateFromStreamPages(
								() => ProviderPayment.bare(id),
								read,
							);
							if (loaded.isErr()) throw loaded.error;
							return tracking.trackLoaded(loaded.value);
						};
						return {
							findById,
							getById: async (id: PaymentId) => {
								const payment = await findById(id);
								if (payment !== undefined) return payment;
								throw new AggregateNotFoundError({
									identity: paymentStream(id),
								});
							},
						};
					},
					flush: (executor: PgQueryExecutor, write) =>
						new PgEventStore<ProviderPaymentEvent>(executor).append(
							write.aggregateIdentity,
							write.events as ReadonlyArray<ProviderPaymentEvent>,
							{ expectedVersion: write.expectedVersion ?? 0 },
						),
					mapError: (error) =>
						error instanceof InfrastructureError
							? error
							: new PaymentStoreError(error),
				}),
			},
		});
	}

	async request(id: PaymentId, amountMinor: number): Promise<void> {
		await this.unitOfWork.run(async ({ repositories }) => {
			repositories.payments.add(ProviderPayment.request(id, amountMinor));
		});
	}

	/** Loads a payment, and stores what `work` changed. */
	change<T>(id: PaymentId, work: (payment: ProviderPayment) => T): Promise<T> {
		return this.unitOfWork.run(async ({ repositories }) => {
			const payment = await repositories.payments.getById(id);
			const result = work(payment);
			repositories.payments.update(payment, { expectedVersion: versionAtLoad });
			return result;
		});
	}

	/** Records an operation that a restore lost, also if its payment is lost too. */
	async recordFoundAfterRestore(
		id: PaymentId,
		operation: ProviderOperation,
		effect: Pick<ProviderEffect, "amountMinor" | "receiptId">,
	): Promise<void> {
		await this.unitOfWork.run(async ({ repositories }) => {
			const known = await repositories.payments.findById(id);
			const payment = known ?? ProviderPayment.bare(id);
			payment.recordFoundAfterRestore(operation, effect);
			if (known === undefined) repositories.payments.add(payment);
			else
				repositories.payments.update(payment, {
					expectedVersion: versionAtLoad,
				});
		});
	}

	/** The operations that this database knows as issued, and as nothing more. */
	async operationsNotStarted(): Promise<
		readonly {
			readonly paymentId: PaymentId;
			readonly operation: ProviderOperation;
		}[]
	> {
		const { rows } = await this.pool.query(
			`SELECT issued.aggregate_id AS "paymentId",
				issued.payload->>'operation' AS operation
			FROM ddd_kit_event_stream issued
			WHERE issued.aggregate_type = 'ProviderPayment'
				AND issued.event_type = 'OperationIssued'
				AND NOT EXISTS (
					SELECT FROM ddd_kit_event_stream later
					WHERE later.aggregate_type = issued.aggregate_type
						AND later.aggregate_id = issued.aggregate_id
						AND later.position > issued.position
						AND later.payload->>'operation' = issued.payload->>'operation'
				)`,
		);
		return rows;
	}
}

// #region perform-operation
export interface OperationPerformerOptions {
	readonly payments: ProviderPayments;
	readonly provider: PaymentProvider;
	/**
	 * How long the provider surely knows a key after the first request. Take the
	 * time that the provider promises, minus the timeout of one request and the
	 * largest difference between the clocks.
	 */
	readonly evidenceMs: number;
}

/**
 * Handles one delivery of a provider command. A second delivery can come at any
 * time, also while the first one still runs.
 */
export async function performOperation(
	paymentId: PaymentId,
	operation: ProviderOperation,
	{ payments, provider, evidenceMs }: OperationPerformerOptions,
): Promise<void> {
	const key = operationKeyOf(paymentId, operation);
	const now = Date.now();

	// This commit comes before the request. Without it, a later delivery could
	// not know that a request already left.
	const { before, amountMinor } = await payments.change(
		paymentId,
		(payment) => {
			const before = payment.progressOf(operation);
			if (before.step === "issued") payment.start(operation, now);
			return { before, amountMinor: payment.amountMinor };
		},
	);
	if (before.step !== "issued" && before.step !== "started") return;

	const startedAt = before.step === "started" ? before.startedAt : now;
	const canHaveForgotten = () => Date.now() >= startedAt + evidenceMs;
	const giveUpEvidence = () =>
		payments.change(paymentId, (payment) => payment.giveUpEvidence(operation));
	const record = (outcome: ProviderOutcome) => {
		const late = canHaveForgotten();
		return payments.change(paymentId, (payment) => {
			// A late answer proves nothing about an earlier request, which the
			// provider can have accepted and forgotten.
			if (late) payment.giveUpEvidence(operation);
			if (outcome.result === "accepted") {
				payment.recordAcceptance(operation, outcome.receiptId);
			} else {
				payment.recordRejection(operation, outcome.reason);
			}
		});
	};

	if (before.step === "started") {
		const outcome = await provider.findOutcome(key);
		if (outcome !== undefined) return record(outcome);
	}

	// Directly before the request, also before the first one: this worker can
	// have stopped since the commit, and another one can have sent the request.
	if (canHaveForgotten()) return giveUpEvidence();
	await record(await provider.send({ key, operation, amountMinor }));
}
// #endregion perform-operation
