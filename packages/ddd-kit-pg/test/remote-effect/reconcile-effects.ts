import { AggregateNotFoundError } from "@shirudo/ddd-kit";
import { OperationNotPossibleError, operationOfKey } from "./provider-payment";
import type {
	PaymentProvider,
	ProviderEffect,
	ProviderPayments,
} from "./provider-payments";

export interface EffectReconcilerOptions {
	readonly payments: ProviderPayments;
	readonly provider: Pick<PaymentProvider, "listEffects">;
}

// #region reconcile-effects
/**
 * Records each effect that the provider lists. It finds an effect that no worker
 * recorded, also when the operation already ended. A known receipt changes
 * nothing, so runs can overlap. Returns the effects that match no operation.
 */
export async function reconcileEffects(
	acceptedSince: number,
	{ payments, provider }: EffectReconcilerOptions,
): Promise<readonly ProviderEffect[]> {
	const unmatched: ProviderEffect[] = [];
	for (const effect of await provider.listEffects(acceptedSince)) {
		const source = operationOfKey(effect.key);
		if (source === undefined) {
			unmatched.push(effect);
			continue;
		}
		try {
			await payments.change(source.paymentId, (payment) =>
				payment.recordAcceptance(source.operation, effect.receiptId),
			);
		} catch (error) {
			if (!provesNoOperation(error)) throw error;
			unmatched.push(effect);
		}
	}
	return unmatched;
}
// #endregion reconcile-effects

const provesNoOperation = (error: unknown): boolean =>
	error instanceof AggregateNotFoundError ||
	error instanceof OperationNotPossibleError;
