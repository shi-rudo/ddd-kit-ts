import {
	DomainError,
	type DomainEvent,
	EventSourcedAggregate,
	type Id,
	type UnstampedDomainEventOf,
} from "@shirudo/ddd-kit";

export type PaymentId = Id<"PaymentId">;

/** What the payment asks of the provider. The refund compensates the payment. */
export type ProviderOperation = "RequestPayment" | "RefundPayment";

export type OperationProgress =
	| { readonly step: "issued" }
	/** A request can be on its way, or the provider can have accepted it. */
	| { readonly step: "started"; readonly startedAt: number }
	| { readonly step: "accepted"; readonly receiptId: string }
	/** Nothing proves or excludes an effect. Only new evidence ends this step. */
	| { readonly step: "unresolved" };

export type OperationIssued = DomainEvent<
	"OperationIssued",
	{
		readonly paymentId: PaymentId;
		readonly operation: ProviderOperation;
		readonly amountMinor: number;
	}
>;
type OperationStarted = DomainEvent<
	"OperationStarted",
	{ readonly operation: ProviderOperation; readonly startedAt: number }
>;
type OperationAccepted = DomainEvent<
	"OperationAccepted",
	{ readonly operation: ProviderOperation; readonly receiptId: string }
>;
type OperationUnresolved = DomainEvent<
	"OperationUnresolved",
	{ readonly operation: ProviderOperation }
>;
export type ProviderPaymentEvent =
	| OperationIssued
	| OperationStarted
	| OperationAccepted
	| OperationUnresolved;

type ProviderPaymentState = {
	readonly amountMinor: number;
	readonly operations: Partial<Record<ProviderOperation, OperationProgress>>;
};

export class OperationNotPossibleError extends DomainError<"OPERATION_NOT_POSSIBLE"> {
	constructor(paymentId: PaymentId, attempted: string, current: string) {
		super({
			code: "OPERATION_NOT_POSSIBLE",
			message: `Payment ${paymentId}: cannot ${attempted}, because the operation is ${current}`,
		});
	}
}

/** One effect of the provider has two receipts, so the provider acted twice. */
export class SecondReceiptError extends DomainError<"SECOND_RECEIPT"> {
	constructor(
		paymentId: PaymentId,
		operation: ProviderOperation,
		first: string,
		second: string,
	) {
		super({
			code: "SECOND_RECEIPT",
			message: `Payment ${paymentId}: ${operation} has the receipt ${first} and got a second receipt ${second}`,
		});
	}
}

/**
 * The key by which the provider recognizes a repeated request. It comes from
 * the payment and not from the delivery, so each attempt sends the same key.
 */
export const operationKeyOf = (
	paymentId: PaymentId,
	operation: ProviderOperation,
): string => `${paymentId}:${operation}`;

// #region provider-payment
export class ProviderPayment extends EventSourcedAggregate<
	ProviderPaymentState,
	PaymentId,
	ProviderPaymentEvent
> {
	protected readonly aggregateType = "ProviderPayment";

	static bare(id: PaymentId): ProviderPayment {
		return new ProviderPayment(id, { amountMinor: 0, operations: {} });
	}

	static request(id: PaymentId, amountMinor: number): ProviderPayment {
		const payment = ProviderPayment.bare(id);
		payment.issue("RequestPayment", amountMinor);
		return payment;
	}

	get amountMinor(): number {
		return this.state.amountMinor;
	}

	progressOf(operation: ProviderOperation): OperationProgress {
		const progress = this.state.operations[operation];
		if (progress === undefined) {
			throw new OperationNotPossibleError(
				this.id,
				`continue ${operation}`,
				"not issued",
			);
		}
		return progress;
	}

	/** Compensates a payment that the provider accepted, and no other payment. */
	refund(): void {
		const { step } = this.progressOf("RequestPayment");
		if (step !== "accepted") {
			throw new OperationNotPossibleError(this.id, "refund", step);
		}
		if (this.state.operations.RefundPayment === undefined) {
			this.issue("RefundPayment", this.state.amountMinor);
		}
	}

	/** Records that a request can leave from now on. */
	start(operation: ProviderOperation, startedAt: number): void {
		const { step } = this.progressOf(operation);
		if (step !== "issued") {
			throw new OperationNotPossibleError(this.id, `start ${operation}`, step);
		}
		this.apply(this.createEvent("OperationStarted", { operation, startedAt }));
	}

	/** Accepts the same evidence from an answer, a lookup, and a notification. */
	recordAcceptance(operation: ProviderOperation, receiptId: string): void {
		const progress = this.progressOf(operation);
		if (progress.step === "issued") {
			throw new OperationNotPossibleError(
				this.id,
				`accept ${operation}`,
				progress.step,
			);
		}
		if (progress.step === "accepted") {
			if (progress.receiptId === receiptId) return;
			throw new SecondReceiptError(
				this.id,
				operation,
				progress.receiptId,
				receiptId,
			);
		}
		this.apply(this.createEvent("OperationAccepted", { operation, receiptId }));
	}

	/** A receipt that arrived in the meantime wins. */
	giveUpEvidence(operation: ProviderOperation): void {
		if (this.progressOf(operation).step !== "started") return;
		this.apply(this.createEvent("OperationUnresolved", { operation }));
	}

	private issue(operation: ProviderOperation, amountMinor: number): void {
		this.apply(
			this.createEvent("OperationIssued", {
				paymentId: this.id,
				operation,
				amountMinor,
			}),
		);
	}

	protected readonly folds = {
		OperationIssued: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationIssued>,
		) => ({
			amountMinor: payload.amountMinor,
			operations: {
				...state.operations,
				[payload.operation]: { step: "issued" as const },
			},
		}),
		OperationStarted: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationStarted>,
		) =>
			withProgress(state, payload.operation, {
				step: "started",
				startedAt: payload.startedAt,
			}),
		OperationAccepted: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationAccepted>,
		) =>
			withProgress(state, payload.operation, {
				step: "accepted",
				receiptId: payload.receiptId,
			}),
		OperationUnresolved: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationUnresolved>,
		) => withProgress(state, payload.operation, { step: "unresolved" }),
	};
}
// #endregion provider-payment

const withProgress = (
	state: ProviderPaymentState,
	operation: ProviderOperation,
	progress: OperationProgress,
): ProviderPaymentState => ({
	...state,
	operations: { ...state.operations, [operation]: progress },
});
