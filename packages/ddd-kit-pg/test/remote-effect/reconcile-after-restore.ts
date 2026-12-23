import { operationOfKey } from "./provider-payment";
import type { ProviderEffect } from "./provider-payments";
import {
	type EffectReconcilerOptions,
	reconcileEffects,
} from "./reconcile-effects";

export interface RestoreReconcilerOptions extends EffectReconcilerOptions {
	/** The time of the restored copy. The copy knows nothing after it. */
	readonly backupTakenAt: number;
	/** The start time of the last complete `reconcileEffects` in the copy. */
	readonly acceptedSince: number;
}

// #region reconcile-after-restore
/**
 * Compares a restored database with the provider. Run it while the database
 * refuses the application, and after the last request of the old workers ended.
 * You can run it again after a failure. Returns the effects of other systems.
 */
export async function reconcileAfterRestore({
	backupTakenAt,
	acceptedSince,
	payments,
	provider,
}: RestoreReconcilerOptions): Promise<readonly ProviderEffect[]> {
	// The copy can have lost the start of these operations. The next delivery
	// then asks the provider first, and does not send without evidence.
	for (const {
		paymentId,
		operation,
	} of await payments.operationsNotStarted()) {
		await payments.change(paymentId, (payment) =>
			payment.start(operation, backupTakenAt),
		);
	}

	const foreign: ProviderEffect[] = [];
	for (const effect of await reconcileEffects(acceptedSince, {
		payments,
		provider,
	})) {
		const lost = operationOfKey(effect.key);
		if (lost === undefined) {
			foreign.push(effect);
			continue;
		}
		await payments.recordFoundAfterRestore(
			lost.paymentId,
			lost.operation,
			effect,
		);
	}
	return foreign;
}
// #endregion reconcile-after-restore
