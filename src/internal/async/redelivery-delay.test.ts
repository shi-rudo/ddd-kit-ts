import { describe, expect, it } from "vitest";
import { MAX_TIMER_DELAY_MS } from "../validate";
import {
	createRedeliveryDelay,
	createRedeliveryDelayCeiling,
	createTransientRedeliveryDelay,
} from "./redelivery-delay";

describe("createRedeliveryDelay", () => {
	it("starts at 1 second and doubles for each earlier failure by default", () => {
		const redeliveryDelay = createRedeliveryDelay("Loop", {
			random: () => 0.5,
		});

		const delays = [0, 1, 2, 8].map(redeliveryDelay);

		expect(delays).toEqual([1_000, 2_000, 4_000, 256_000]);
	});

	it("stops the growth at 1 hour by default", () => {
		const redeliveryDelay = createRedeliveryDelay("Loop", {
			random: () => 0.5,
		});

		const delays = [11, 12, 40].map(redeliveryDelay);

		expect(delays).toEqual([2_048_000, 3_600_000, 3_600_000]);
	});

	it("grows from redeliveryDelayMs up to maxRedeliveryDelayMs", () => {
		const redeliveryDelay = createRedeliveryDelay("Loop", {
			redeliveryDelayMs: 300,
			maxRedeliveryDelayMs: 1_000,
			random: () => 0.5,
		});

		const delays = [0, 1, 2].map(redeliveryDelay);

		expect(delays).toEqual([300, 600, 1_000]);
	});

	it("gives a delay that does not grow when the two options are equal", () => {
		const redeliveryDelay = createRedeliveryDelay("Loop", {
			redeliveryDelayMs: 500,
			maxRedeliveryDelayMs: 500,
			random: () => 0.5,
		});

		const delays = [0, 5].map(redeliveryDelay);

		expect(delays).toEqual([500, 500]);
	});

	it("applies a jitter of 20 percent in each direction", () => {
		const shortest = createRedeliveryDelay("Loop", { random: () => 0 });
		const longest = createRedeliveryDelay("Loop", { random: () => 0.999 });

		const delays = [shortest(0), longest(0)];

		expect(delays).toEqual([800, 1_200]);
	});

	it("rejects a redeliveryDelayMs above maxRedeliveryDelayMs", () => {
		const create = () =>
			createRedeliveryDelay("Loop", {
				redeliveryDelayMs: 2_000,
				maxRedeliveryDelayMs: 1_000,
			});

		expect(create).toThrow(
			new RangeError(
				"Loop: redeliveryDelayMs (2000) must not be above maxRedeliveryDelayMs (1000)",
			),
		);
	});

	it("names the default redeliveryDelayMs as the default in the error", () => {
		const create = () =>
			createRedeliveryDelay("Loop", { maxRedeliveryDelayMs: 500 });

		expect(create).toThrow(
			new RangeError(
				"Loop: redeliveryDelayMs (1000, the default) must not be above maxRedeliveryDelayMs (500)",
			),
		);
	});

	it("names the default maxRedeliveryDelayMs as the default in the error", () => {
		const create = () =>
			createRedeliveryDelay("Loop", { redeliveryDelayMs: 7_200_000 });

		expect(create).toThrow(
			new RangeError(
				"Loop: redeliveryDelayMs (7200000) must not be above maxRedeliveryDelayMs (3600000, the default)",
			),
		);
	});

	it.each([
		["redeliveryDelayMs", { redeliveryDelayMs: -1 }, -1],
		["redeliveryDelayMs", { redeliveryDelayMs: Number.NaN }, Number.NaN],
		[
			"maxRedeliveryDelayMs",
			{ maxRedeliveryDelayMs: Number.POSITIVE_INFINITY },
			Number.POSITIVE_INFINITY,
		],
	])("rejects a %s that no timer can wait for", (field, options, value) => {
		const create = () => createRedeliveryDelay("Loop", options);

		expect(create).toThrow(
			new RangeError(
				`Loop: ${field} must be a finite number of milliseconds from 0 to ${MAX_TIMER_DELAY_MS}, got ${value}`,
			),
		);
	});
});

describe("createRedeliveryDelayCeiling", () => {
	it("gives a delay that is not above maxRedeliveryDelayMs without a change", () => {
		const capped = createRedeliveryDelayCeiling("Loop", {
			maxRedeliveryDelayMs: 60_000,
		});

		expect([0, 1_500.5, 60_000].map(capped)).toEqual([0, 1_500.5, 60_000]);
	});

	it("gives maxRedeliveryDelayMs for a delay above it", () => {
		const capped = createRedeliveryDelayCeiling("Loop", {
			maxRedeliveryDelayMs: 60_000,
		});

		expect(capped(60_001)).toBe(60_000);
	});

	it("stops a delay at 1 hour by default", () => {
		const capped = createRedeliveryDelayCeiling("Loop", {});

		expect([3_600_000, 7_200_000].map(capped)).toEqual([3_600_000, 3_600_000]);
	});

	it("rejects a maxRedeliveryDelayMs that no timer can wait for", () => {
		const create = () =>
			createRedeliveryDelayCeiling("Loop", { maxRedeliveryDelayMs: -1 });

		expect(create).toThrow(
			new RangeError(
				`Loop: maxRedeliveryDelayMs must be a finite number of milliseconds from 0 to ${MAX_TIMER_DELAY_MS}, got -1`,
			),
		);
	});
});

describe("createTransientRedeliveryDelay", () => {
	it("starts at 1 second and doubles for each earlier failure by default", () => {
		const redeliveryDelay = createTransientRedeliveryDelay("Loop", {
			random: () => 0.5,
		});

		const delays = [0, 1, 2, 4].map(redeliveryDelay);

		expect(delays).toEqual([1_000, 2_000, 4_000, 16_000]);
	});

	it("stops the growth at 30 seconds by default", () => {
		const redeliveryDelay = createTransientRedeliveryDelay("Loop", {
			random: () => 0.5,
		});

		const delays = [5, 6, 40].map(redeliveryDelay);

		expect(delays).toEqual([30_000, 30_000, 30_000]);
	});

	it("grows from redeliveryDelayMs up to maxTransientRedeliveryDelayMs", () => {
		const redeliveryDelay = createTransientRedeliveryDelay("Loop", {
			redeliveryDelayMs: 300,
			maxTransientRedeliveryDelayMs: 1_000,
			random: () => 0.5,
		});

		const delays = [0, 1, 2].map(redeliveryDelay);

		expect(delays).toEqual([300, 600, 1_000]);
	});

	it("applies a jitter of 20 percent in each direction", () => {
		const shortest = createTransientRedeliveryDelay("Loop", {
			random: () => 0,
		});
		const longest = createTransientRedeliveryDelay("Loop", {
			random: () => 0.999,
		});

		const delays = [shortest(0), longest(0)];

		expect(delays).toEqual([800, 1_200]);
	});

	it("rejects a redeliveryDelayMs above maxTransientRedeliveryDelayMs", () => {
		const create = () =>
			createTransientRedeliveryDelay("Loop", {
				redeliveryDelayMs: 2_000,
				maxTransientRedeliveryDelayMs: 1_000,
			});

		expect(create).toThrow(
			new RangeError(
				"Loop: redeliveryDelayMs (2000) must not be above maxTransientRedeliveryDelayMs (1000)",
			),
		);
	});

	it("names the default redeliveryDelayMs as the default in the error", () => {
		const create = () =>
			createTransientRedeliveryDelay("Loop", {
				maxTransientRedeliveryDelayMs: 500,
			});

		expect(create).toThrow(
			new RangeError(
				"Loop: redeliveryDelayMs (1000, the default) must not be above maxTransientRedeliveryDelayMs (500)",
			),
		);
	});

	it("names the default maxTransientRedeliveryDelayMs as the default in the error", () => {
		const create = () =>
			createTransientRedeliveryDelay("Loop", { redeliveryDelayMs: 60_000 });

		expect(create).toThrow(
			new RangeError(
				"Loop: redeliveryDelayMs (60000) must not be above maxTransientRedeliveryDelayMs (30000, the default)",
			),
		);
	});

	it.each([
		["redeliveryDelayMs", { redeliveryDelayMs: -1 }, -1],
		[
			"maxTransientRedeliveryDelayMs",
			{ maxTransientRedeliveryDelayMs: Number.NaN },
			Number.NaN,
		],
		[
			"maxTransientRedeliveryDelayMs",
			{ maxTransientRedeliveryDelayMs: Number.POSITIVE_INFINITY },
			Number.POSITIVE_INFINITY,
		],
	])("rejects a %s that no timer can wait for", (field, options, value) => {
		const create = () => createTransientRedeliveryDelay("Loop", options);

		expect(create).toThrow(
			new RangeError(
				`Loop: ${field} must be a finite number of milliseconds from 0 to ${MAX_TIMER_DELAY_MS}, got ${value}`,
			),
		);
	});
});
