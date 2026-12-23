import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type {
	ProviderEffect,
	ProviderOutcome,
	ProviderRequest,
} from "./provider-payments";

export interface FakePaymentProvider {
	readonly url: string;
	/** Money that moved. A second effect of one key stays visible here. */
	readonly effects: readonly ProviderEffect[];
	/** Each request, as `send <key>`, `find <key>`, or `list`. */
	readonly requests: readonly string[];
	/** Rejects the next request with an unknown key, one time. No money moves. */
	reject(key: string, reason: string): void;
	/** Leaves the effects of the key out of each list. */
	hideFromList(key: string): void;
	/** Ends the time in which the provider recognizes the key. */
	forget(key: string): void;
	stop(): Promise<void>;
}

/** A provider with a memory of its own, outside the database of the application. */
export async function startFakePaymentProvider(
	beforeAnswer: () => Promise<void>,
): Promise<FakePaymentProvider> {
	const effects: ProviderEffect[] = [];
	/** The time of each effect, at the same index. */
	const acceptedAt: number[] = [];
	const requests: string[] = [];
	const known = new Map<string, ProviderOutcome>();
	const hidden = new Set<string>();
	const rejections = new Map<string, string>();

	const answerTo = async (
		request: IncomingMessage,
	): Promise<ProviderOutcome | readonly ProviderEffect[] | undefined> => {
		const { pathname, searchParams } = new URL(
			request.url ?? "/",
			"http://fake",
		);
		if (pathname === "/effects") {
			requests.push("list");
			const since = Number(searchParams.get("acceptedSince"));
			return effects.filter(
				({ key }, index) =>
					(acceptedAt[index] ?? 0) >= since && !hidden.has(key),
			);
		}
		if (request.method === "GET") {
			const key = decodeURIComponent(pathname.split("/").at(-1) ?? "");
			requests.push(`find ${key}`);
			return known.get(key);
		}
		const body: Buffer[] = [];
		for await (const chunk of request) body.push(chunk);
		const { key, amountMinor } = JSON.parse(
			String(Buffer.concat(body)),
		) as ProviderRequest;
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
		effects.push({ key, receiptId, amountMinor });
		acceptedAt.push(Date.now());
		return accepted;
	};

	const server = createServer(async (request, response) => {
		try {
			const answer = await answerTo(request);
			await beforeAnswer();
			response.writeHead(answer === undefined ? 404 : 200);
			response.end(JSON.stringify(answer ?? {}));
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
		hideFromList: (key) => {
			hidden.add(key);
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
