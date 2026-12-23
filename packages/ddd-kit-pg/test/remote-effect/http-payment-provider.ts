import type { PaymentProvider, ProviderOutcome } from "./provider-payments";

const REQUEST_TIMEOUT_MS = 5_000;

export function httpPaymentProvider(baseUrl: string): PaymentProvider {
	const outcomeIn = async (response: Response): Promise<ProviderOutcome> => {
		if (!response.ok) {
			throw new Error(`The provider answered with ${response.status}`);
		}
		return (await response.json()) as ProviderOutcome;
	};
	const timeLimit = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return {
		send: async (request) =>
			outcomeIn(
				await fetch(`${baseUrl}/operations`, {
					method: "POST",
					body: JSON.stringify(request),
					signal: timeLimit(),
				}),
			),
		findOutcome: async (key) => {
			const response = await fetch(
				`${baseUrl}/operations/${encodeURIComponent(key)}`,
				{ signal: timeLimit() },
			);
			if (response.status === 404) {
				await response.body?.cancel();
				return undefined;
			}
			return outcomeIn(response);
		},
	};
}
