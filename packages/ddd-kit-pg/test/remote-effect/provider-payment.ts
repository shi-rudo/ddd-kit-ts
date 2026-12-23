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
	| {
			readonly step: "accepted";
			readonly receiptId: string;
			/** Receipts of further effects. An operator must reverse these effects. */
			readonly secondReceiptIds?: readonly string[];
	  }
	/** The operation ended, and it had no effect. */
	| { readonly step: "rejected"; readonly reason: string }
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
type SecondReceiptFound = DomainEvent<
	"SecondReceiptFound",
	{ readonly operation: ProviderOperation; readonly receiptId: string }
>;
type OperationRejected = DomainEvent<
	"OperationRejected",
	{ readonly operation: ProviderOperation; readonly reason: string }
>;
type EffectFoundAfterRejection = DomainEvent<
	"EffectFoundAfterRejection",
	{ readonly operation: ProviderOperation; readonly receiptId: string }
>;
type OperationContinuedAfterRestore = DomainEvent<
	"OperationContinuedAfterRestore",
	{
		readonly paymentId: PaymentId;
		readonly operation: ProviderOperation;
		readonly startedAt: number;
	}
>;
type OperationFoundAfterRestore = DomainEvent<
	"OperationFoundAfterRestore",
	{
		readonly operation: ProviderOperation;
		readonly amountMinor: number;
		readonly receiptId: string;
	}
>;
type OperationUnresolved = DomainEvent<
	"OperationUnresolved",
	{ readonly operation: ProviderOperation }
>;
export type ProviderPaymentEvent =
	| OperationIssued
	| OperationStarted
	| OperationAccepted
	| SecondReceiptFound
	| OperationRejected
	| EffectFoundAfterRejection
	| OperationContinuedAfterRestore
	| OperationFoundAfterRestore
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

/**
 * Names this installation in each key. A real application reads it from its
 * configuration. No other user of the same provider account can have this name.
 */
const INSTALLATION = "shop-1";

/**
 * The key by which the provider recognizes a repeated request. It comes from
 * the payment and not from the delivery, so each attempt sends the same key.
 */
export const operationKeyOf = (
	paymentId: PaymentId,
	operation: ProviderOperation,
): string => `${INSTALLATION}:${paymentId}:${operation}`;

/** Returns no operation for a key that this installation did not make. */
export function operationOfKey(
	key: string,
):
	| { readonly paymentId: PaymentId; readonly operation: ProviderOperation }
	| undefined {
	const start = INSTALLATION.length + 1;
	const end = key.lastIndexOf(":");
	const operation = key.slice(end + 1);
	if (!key.startsWith(`${INSTALLATION}:`) || end <= start) return undefined;
	if (operation !== "RequestPayment" && operation !== "RefundPayment") {
		return undefined;
	}
	return { paymentId: key.slice(start, end) as PaymentId, operation };
}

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
		const refund = this.state.operations.RefundPayment;
		if (refund?.step === "rejected") {
			throw new OperationNotPossibleError(this.id, "refund again", refund.step);
		}
		if (refund === undefined) {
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

	/**
	 * Accepts the same evidence from an answer, a lookup, and a notification. A
	 * different receipt proves that the provider acted twice. It stays in the
	 * state, because an error would leave no trace after the next delivery. A
	 * receipt after a rejection is an event of its own, because others can
	 * already have acted on the rejection.
	 */
	recordAcceptance(operation: ProviderOperation, receiptId: string): void {
		const progress = this.progressAfterStart(operation);
		if (progress.step === "rejected") {
			this.apply(
				this.createEvent("EffectFoundAfterRejection", { operation, receiptId }),
			);
			return;
		}
		if (progress.step !== "accepted") {
			this.apply(
				this.createEvent("OperationAccepted", { operation, receiptId }),
			);
			return;
		}
		const known = [progress.receiptId, ...(progress.secondReceiptIds ?? [])];
		if (known.includes(receiptId)) return;
		this.apply(
			this.createEvent("SecondReceiptFound", { operation, receiptId }),
		);
	}

	/**
	 * Asks for a new delivery of an operation that is still open in a restored
	 * copy. A request can have left since the backup, also if the copy knows no
	 * start.
	 */
	continueAfterRestore(
		operation: ProviderOperation,
		backupTakenAt: number,
	): void {
		const progress = this.progressOf(operation);
		if (progress.step !== "issued" && progress.step !== "started") return;
		this.apply(
			this.createEvent("OperationContinuedAfterRestore", {
				paymentId: this.id,
				operation,
				startedAt:
					progress.step === "started" ? progress.startedAt : backupTakenAt,
			}),
		);
	}

	/**
	 * Records an effect whose operation a restore lost. Without this record, the
	 * same operation could be issued again, and its effect would come twice.
	 */
	recordFoundAfterRestore(
		operation: ProviderOperation,
		effect: { readonly amountMinor: number; readonly receiptId: string },
	): void {
		if (this.state.operations[operation] !== undefined) {
			this.recordAcceptance(operation, effect.receiptId);
			return;
		}
		this.apply(
			this.createEvent("OperationFoundAfterRestore", {
				operation,
				amountMinor: effect.amountMinor,
				receiptId: effect.receiptId,
			}),
		);
	}

	/** Records the answer of the provider. It does not end an unresolved operation. */
	recordRejection(operation: ProviderOperation, reason: string): void {
		if (this.progressAfterStart(operation).step !== "started") return;
		this.apply(this.createEvent("OperationRejected", { operation, reason }));
	}

	/** An operator compared the payments at the provider, and found no effect. */
	confirmNoEffect(operation: ProviderOperation, reason: string): void {
		const { step } = this.progressOf(operation);
		if (step !== "unresolved") {
			throw new OperationNotPossibleError(
				this.id,
				`confirm no effect of ${operation}`,
				step,
			);
		}
		this.apply(this.createEvent("OperationRejected", { operation, reason }));
	}

	/** A receipt that arrived in the meantime wins. */
	giveUpEvidence(operation: ProviderOperation): void {
		if (this.progressAfterStart(operation).step !== "started") return;
		this.apply(this.createEvent("OperationUnresolved", { operation }));
	}

	private progressAfterStart(operation: ProviderOperation) {
		const progress = this.progressOf(operation);
		if (progress.step === "issued") {
			throw new OperationNotPossibleError(
				this.id,
				`end ${operation}`,
				progress.step,
			);
		}
		return progress;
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
		SecondReceiptFound: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<SecondReceiptFound>,
		) => {
			const progress = state.operations[payload.operation];
			if (progress?.step !== "accepted") return state;
			return withProgress(state, payload.operation, {
				...progress,
				secondReceiptIds: [
					...(progress.secondReceiptIds ?? []),
					payload.receiptId,
				],
			});
		},
		OperationRejected: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationRejected>,
		) =>
			withProgress(state, payload.operation, {
				step: "rejected",
				reason: payload.reason,
			}),
		EffectFoundAfterRejection: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<EffectFoundAfterRejection>,
		) =>
			withProgress(state, payload.operation, {
				step: "accepted",
				receiptId: payload.receiptId,
			}),
		OperationContinuedAfterRestore: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationContinuedAfterRestore>,
		) =>
			withProgress(state, payload.operation, {
				step: "started",
				startedAt: payload.startedAt,
			}),
		OperationFoundAfterRestore: (
			state: ProviderPaymentState,
			{ payload }: UnstampedDomainEventOf<OperationFoundAfterRestore>,
		) =>
			withProgress(
				payload.operation === "RequestPayment"
					? { ...state, amountMinor: payload.amountMinor }
					: state,
				payload.operation,
				{ step: "accepted", receiptId: payload.receiptId },
			),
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
