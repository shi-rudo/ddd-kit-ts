import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProviderOutcome, ProviderRequest } from "./provider-payments";

export interface ProviderEffect {
	readonly key: string;
	readonly receiptId: string;
}

export interface FakePaymentProvider {
	readonly url: string;
	/** Money that moved. A second effect of one key stays visible here. */
	readonly effects: readonly ProviderEffect[];
	/** Each request, as `send <key>` or `find <key>`. */
	readonly requests: readonly string[];
	/** Rejects the next request with an unknown key, one time. No money moves. */
	reject(key: string, reason: string): void;
	/** Ends the time in which the provider recognizes the key. */
	forget(key: string): void;
	stop(): Promise<void>;
}

/** A provider with a memory of its own, outside the database of the application. */
export async function startFakePaymentProvider(
	beforeAnswer: () => Promise<void>,
): Promise<FakePaymentProvider> {
	const effects: ProviderEffect[] = [];
	const requests: string[] = [];
	const known = new Map<string, ProviderOutcome>();
	const rejections = new Map<string, string>();

	const outcomeOf = async (
		request: IncomingMessage,
	): Promise<ProviderOutcome | undefined> => {
		if (request.method === "GET") {
			const key = decodeURIComponent(request.url?.split("/").at(-1) ?? "");
			requests.push(`find ${key}`);
			return known.get(key);
		}
		const body: Buffer[] = [];
		for await (const chunk of request) body.push(chunk);
		const { key } = JSON.parse(String(Buffer.concat(body))) as ProviderRequest;
		requests.push(`send ${key}`);
		const first = known.get(key);
		if (first !== undefined) return first;
		const reason = rejections.get(key);
		if (reason !== undefined) {
			rejections.delete(key);
			const rejected = { result: "rejected", reason } as const;
			known.set(key, rejected);
			return rejected;
		}
		const receiptId = `receipt-${effects.length + 1}`;
		const accepted = { result: "accepted", receiptId } as const;
		known.set(key, accepted);
		effects.push({ key, receiptId });
		return accepted;
	};

	const server = createServer(async (request, response) => {
		try {
			const outcome = await outcomeOf(request);
			await beforeAnswer();
			response.writeHead(outcome === undefined ? 404 : 200);
			response.end(JSON.stringify(outcome ?? {}));
		} catch (error) {
			response.writeHead(500);
			response.end(String(error));
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		effects,
		requests,
		reject: (key, reason) => {
			rejections.set(key, reason);
		},
		forget: (key) => {
			known.delete(key);
		},
		stop: async () => {
			server.closeAllConnections();
			server.close();
			await once(server, "close");
		},
	};
}
