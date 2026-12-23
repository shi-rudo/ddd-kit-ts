import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProviderRequest } from "./provider-payments";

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
	const known = new Map<string, string>();

	const receiptFor = async (request: IncomingMessage) => {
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
		const receiptId = `receipt-${effects.length + 1}`;
		known.set(key, receiptId);
		effects.push({ key, receiptId });
		return receiptId;
	};

	const server = createServer(async (request, response) => {
		try {
			const receiptId = await receiptFor(request);
			await beforeAnswer();
			response.writeHead(receiptId === undefined ? 404 : 200);
			response.end(JSON.stringify({ receiptId }));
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
