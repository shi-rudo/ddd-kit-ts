import { InfrastructureError } from "@shirudo/ddd-kit";
import { operationOfKey } from "./provider-payment";
import type { ProviderEffect } from "./provider-payments";
import {
	type EffectReconcilerOptions,
	reconcileEffects,
} from "./reconcile-effects";

export interface RestoreReconcilerOptions extends EffectReconcilerOptions {
	/**
	 * A time that is not later than the snapshot of the copy, for example the
	 * start of `pg_dump`. Its end is too late: a request can leave before it.
	 */
	readonly backupTakenAt: number;
	/**
	 * The start time of the last complete `reconcileEffects` in the copy, minus
	 * the overlap. Without such a run, take the time of the first payment.
	 */
	readonly acceptedSince: number;
	/** When the last request of the old application had ended. */
	readonly applicationStoppedAt: number;
	/** The longest time until the provider lists an effect. */
	readonly listingDelayMs: number;
}

export class ProviderListIncompleteError extends InfrastructureError<"PROVIDER_LIST_INCOMPLETE"> {
	constructor(completeAt: number) {
		super({
			code: "PROVIDER_LIST_INCOMPLETE",
			message: `The provider can still miss effects in its list. Reconcile after ${new Date(completeAt).toISOString()}`,
		});
	}
}

// #region reconcile-after-restore
/**
 * Compares a restored database with the provider. Run it while the database
 * refuses the application. You can run it again after a failure: a second
 * command of an operation adds no effect. Returns the effects of other systems.
 */
export async function reconcileAfterRestore({
	backupTakenAt,
	acceptedSince,
	applicationStoppedAt,
	listingDelayMs,
	payments,
	provider,
}: RestoreReconcilerOptions): Promise<readonly ProviderEffect[]> {
	// Nothing in the copy tells of a lost operation, so an effect that the list
	// misses could be issued again.
	const completeAt = applicationStoppedAt + listingDelayMs;
	if (Date.now() < completeAt) {
		throw new ProviderListIncompleteError(completeAt);
	}

	// The next delivery asks the provider first. It needs a new command, because
	// the queue deletes a command that is older than its retention.
	for (const { paymentId, operation } of await payments.openOperations()) {
		await payments.change(paymentId, (payment) =>
			payment.continueAfterRestore(operation, backupTakenAt),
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
