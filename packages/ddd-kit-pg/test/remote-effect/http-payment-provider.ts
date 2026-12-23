import type { PaymentProvider } from "./provider-payments";

const REQUEST_TIMEOUT_MS = 5_000;

export function httpPaymentProvider(baseUrl: string): PaymentProvider {
	const answerIn = async (response: Response) => {
		if (!response.ok) {
			throw new Error(`The provider answered with ${response.status}`);
		}
		return response.json();
	};
	const timeLimit = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return {
		send: async (request) =>
			answerIn(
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
			return answerIn(response);
		},
		listEffects: async (acceptedSince) =>
			answerIn(
				await fetch(`${baseUrl}/effects?acceptedSince=${acceptedSince}`, {
					signal: timeLimit(),
				}),
			),
	};
}
