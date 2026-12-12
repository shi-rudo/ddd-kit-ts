import { describe, expect, it } from "vite-plus/test";
import { computeBackoffDelay } from "./backoff";

describe("computeBackoffDelay", () => {
	it("keeps a base delay of 0 at 0 when the exponential factor overflows", () => {
		const delay = computeBackoffDelay(1_100, {
			baseDelayMs: 0,
			maxDelayMs: 5_000,
			random: () => 0.5,
		});

		expect(delay).toBe(0);
	});

	it("returns the ceiling when the exponential factor overflows", () => {
		const delay = computeBackoffDelay(1_100, {
			baseDelayMs: 50,
			maxDelayMs: 5_000,
			random: () => 0.5,
		});

		expect(delay).toBe(5_000);
	});
});
