import {
	DeadlineProcessor,
	type DeadlineProcessorObservers,
	type DeadlineStore,
	type DueDeadline,
} from "../../src";

export interface PaymentTimeoutDeps {
	readonly deadlineStore: DeadlineStore<{ readonly orderId: string }>;
	/** Runs the inbox pattern of a reaction, with the `deliveryId` as the key. */
	readonly reactToPaymentTimeout: (
		deadline: DueDeadline<{ readonly orderId: string }>,
	) => Promise<void>;
	readonly observers: DeadlineProcessorObservers<{ readonly orderId: string }>;
}

export function createPaymentTimeoutProcessor({
	deadlineStore,
	reactToPaymentTimeout,
	observers,
}: PaymentTimeoutDeps): DeadlineProcessor<{ readonly orderId: string }> {
	// #region payment-timeout
	const processor = new DeadlineProcessor({
		store: deadlineStore,
		handler: async (deadline) => {
			if (deadline.processName !== "checkout-saga") {
				// An error keeps the deadline. A return would acknowledge it.
				throw new Error(`No handler for process ${deadline.processName}`);
			}
			await reactToPaymentTimeout(deadline);
		},
		observers,
	});
	// #endregion payment-timeout
	return processor;
}
