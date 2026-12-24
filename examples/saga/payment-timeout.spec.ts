import { describe, expect, it } from "vite-plus/test";
import { InMemoryDeadlineStore } from "../../src/testing";
import { createPaymentTimeoutProcessor } from "./payment-timeout";

describe("payment timeout of the checkout saga", () => {
	it("delivers a deadline of the saga, and keeps a deadline of another process", async () => {
		const deadlineStore = new InMemoryDeadlineStore<{
			readonly orderId: string;
		}>();
		const dueAt = new Date(Date.now() - 1_000);
		for (const processName of ["checkout-saga", "subscription"]) {
			await deadlineStore.schedule({
				processName,
				key: "order-1",
				dueAt,
				payload: { orderId: "order-1" },
			});
		}
		const reactions: string[] = [];
		const failures: string[] = [];
		const processor = createPaymentTimeoutProcessor({
			deadlineStore,
			reactToPaymentTimeout: async ({ payload }) => {
				reactions.push(payload.orderId);
			},
			observers: {
				onDeliveryError: (_error, { processName }) => {
					failures.push(processName);
				},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await processor.drainOnce();

		expect(reactions).toEqual(["order-1"]);
		expect(failures).toEqual(["subscription"]);
		const afterTheRedeliveryDelay = new Date(Date.now() + 3_600_000);
		const stillPending = await deadlineStore.due(afterTheRedeliveryDelay, 10);
		expect(stillPending.map(({ processName }) => processName)).toEqual([
			"subscription",
		]);
	});
});
