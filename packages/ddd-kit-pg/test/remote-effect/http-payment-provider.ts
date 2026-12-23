import type { PaymentProvider } from "./provider-payments";

const REQUEST_TIMEOUT_MS = 5_000;

export function httpPaymentProvider(baseUrl: string): PaymentProvider {
	const receiptIn = async (response: Response): Promise<string> => {
		if (!response.ok) {
			throw new Error(`The provider answered with ${response.status}`);
		}
		return ((await response.json()) as { receiptId: string }).receiptId;
	};
	const timeLimit = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return {
		send: async (request) =>
			receiptIn(
				await fetch(`${baseUrl}/operations`, {
					method: "POST",
					body: JSON.stringify(request),
					signal: timeLimit(),
				}),
			),
		findReceipt: async (key) => {
			const response = await fetch(
				`${baseUrl}/operations/${encodeURIComponent(key)}`,
				{ signal: timeLimit() },
			);
			if (response.status === 404) {
				await response.body?.cancel();
				return undefined;
			}
			return receiptIn(response);
		},
	};
}
