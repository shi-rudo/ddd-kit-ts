import { describe, expect, it } from "vite-plus/test";
import {
	operationKeyOf,
	operationOfKey,
	type PaymentId,
	type ProviderOperation,
	ProviderPayment,
} from "./provider-payment";

const PAYMENT = "payment-1" as PaymentId;
const REFUSED = "refused";

type Operate = (payment: ProviderPayment, operation: ProviderOperation) => void;

const start: Operate = (payment, operation) => payment.start(operation, 1);
const accept: Operate = (payment, operation) =>
	payment.recordAcceptance(operation, "receipt-1");
const acceptOther: Operate = (payment, operation) =>
	payment.recordAcceptance(operation, "receipt-2");
const reject: Operate = (payment, operation) =>
	payment.recordRejection(operation, "declined");
const giveUp: Operate = (payment, operation) =>
	payment.giveUpEvidence(operation);
const confirmNoEffect: Operate = (payment, operation) =>
	payment.confirmNoEffect(operation, "not found");

const STEPS = {
	issued: [],
	started: [start],
	accepted: [start, accept],
	"accepted twice": [start, accept, acceptOther],
	rejected: [start, reject],
	unresolved: [start, giveUp],
} satisfies Record<string, Operate[]>;
type Step = keyof typeof STEPS;

const continueAfterRestore: Operate = (payment, operation) =>
	payment.continueAfterRestore(operation, 2);

const INPUTS = {
	start,
	"receipt-1": accept,
	"receipt-2": acceptOther,
	rejection: reject,
	"evidence ran out": giveUp,
	"no effect confirmed": confirmNoEffect,
	"continued after a restore": continueAfterRestore,
} satisfies Record<string, Operate>;
type Input = keyof typeof INPUTS;

/** The event of each input in each step, `refused`, or `undefined` for no change. */
const EXPECTED: Record<Step, Record<Input, string | undefined>> = {
	issued: {
		start: "OperationStarted",
		"receipt-1": REFUSED,
		"receipt-2": REFUSED,
		rejection: REFUSED,
		"evidence ran out": REFUSED,
		"no effect confirmed": REFUSED,
		"continued after a restore": "OperationContinuedAfterRestore",
	},
	started: {
		start: REFUSED,
		"receipt-1": "OperationAccepted",
		"receipt-2": "OperationAccepted",
		rejection: "OperationRejected",
		"evidence ran out": "OperationUnresolved",
		"no effect confirmed": REFUSED,
		"continued after a restore": "OperationContinuedAfterRestore",
	},
	accepted: {
		start: REFUSED,
		"receipt-1": undefined,
		"receipt-2": "SecondReceiptFound",
		rejection: undefined,
		"evidence ran out": undefined,
		"no effect confirmed": REFUSED,
		"continued after a restore": undefined,
	},
	"accepted twice": {
		start: REFUSED,
		"receipt-1": undefined,
		"receipt-2": undefined,
		rejection: undefined,
		"evidence ran out": undefined,
		"no effect confirmed": REFUSED,
		"continued after a restore": undefined,
	},
	rejected: {
		start: REFUSED,
		"receipt-1": "EffectFoundAfterRejection",
		"receipt-2": "EffectFoundAfterRejection",
		rejection: undefined,
		"evidence ran out": undefined,
		"no effect confirmed": REFUSED,
		"continued after a restore": undefined,
	},
	unresolved: {
		start: REFUSED,
		"receipt-1": "OperationAccepted",
		"receipt-2": "OperationAccepted",
		rejection: undefined,
		"evidence ran out": undefined,
		"no effect confirmed": "OperationRejected",
		"continued after a restore": undefined,
	},
};

/** The event of a new refund for each step of the payment. */
const EXPECTED_REFUND: Record<Step, string> = {
	issued: REFUSED,
	started: REFUSED,
	accepted: "OperationIssued",
	"accepted twice": "OperationIssued",
	rejected: REFUSED,
	unresolved: REFUSED,
};

/** The event of a repeated refund for each step of the first refund. */
const EXPECTED_REPEATED_REFUND: Record<Step, string | undefined> = {
	issued: undefined,
	started: undefined,
	accepted: undefined,
	"accepted twice": undefined,
	rejected: REFUSED,
	unresolved: undefined,
};

const keysOf = <K extends string>(record: Record<K, unknown>) =>
	Object.keys(record) as K[];

function paymentIn(step: Step): ProviderPayment {
	const payment = ProviderPayment.request(PAYMENT, 4_200);
	for (const operate of STEPS[step]) operate(payment, "RequestPayment");
	return payment;
}

function refundIn(step: Step): ProviderPayment {
	const payment = paymentIn("accepted");
	payment.refund();
	for (const operate of STEPS[step]) operate(payment, "RefundPayment");
	return payment;
}

/** Returns the types of the new events, or the refusal. */
function resultOf(payment: ProviderPayment, act: () => void) {
	const before = payment.pendingEvents.length;
	try {
		act();
	} catch (error) {
		expect(error).toMatchObject({ code: "OPERATION_NOT_POSSIBLE" });
		expect(payment.pendingEvents).toHaveLength(before);
		return [REFUSED];
	}
	return payment.pendingEvents.slice(before).map(({ type }) => type);
}

const asList = (expected: string | undefined) =>
	expected === undefined ? [] : [expected];

describe.each([
	["RequestPayment", paymentIn],
	["RefundPayment", refundIn],
] as const)("the steps of %s", (operation, operationIn) => {
	it.each(
		keysOf(EXPECTED).flatMap((step) =>
			keysOf(INPUTS).map((input) => ({
				step,
				input,
				expected: EXPECTED[step][input],
			})),
		),
	)("$step, then $input: $expected", ({ step, input, expected }) => {
		const payment = operationIn(step);

		const result = resultOf(payment, () => INPUTS[input](payment, operation));

		expect(result).toEqual(asList(expected));
	});
});

describe("an operation that continues after a restore", () => {
	it.each([
		["issued", "of the backup", 2],
		["started", "of its known start", 1],
	] as const)("takes the time, when it is %s, %s", (step, _, startedAt) => {
		const payment = paymentIn(step);

		continueAfterRestore(payment, "RequestPayment");

		expect(payment.progressOf("RequestPayment")).toEqual({
			step: "started",
			startedAt,
		});
	});
});

describe("an operation that a restore lost", () => {
	const found: Operate = (payment, operation) =>
		payment.recordFoundAfterRestore(operation, {
			amountMinor: 4_200,
			receiptId: "receipt-2",
		});

	it("is accepted with the amount and the receipt of the effect", () => {
		const payment = ProviderPayment.bare(PAYMENT);

		const result = resultOf(payment, () => found(payment, "RequestPayment"));

		expect(result).toEqual(["OperationFoundAfterRestore"]);
		expect(payment.amountMinor).toBe(4_200);
		expect(payment.progressOf("RequestPayment")).toEqual({
			step: "accepted",
			receiptId: "receipt-2",
		});
	});

	it("keeps the amount of the payment when the refund was lost", () => {
		const payment = paymentIn("accepted");

		payment.recordFoundAfterRestore("RefundPayment", {
			amountMinor: 1,
			receiptId: "receipt-2",
		});

		expect(payment.amountMinor).toBe(4_200);
		expect(payment.progressOf("RefundPayment").step).toBe("accepted");
	});

	it.each(keysOf(STEPS))(
		"is an ordinary receipt when the operation is known as %s",
		(step) => {
			const payment = paymentIn(step);

			const result = resultOf(payment, () => found(payment, "RequestPayment"));

			expect(result).toEqual(asList(EXPECTED[step]["receipt-2"]));
		},
	);
});

describe("the key of an operation", () => {
	it.each(["payment-1", "payment:with:colons"])(
		"leads back to the operation of %s",
		(id) => {
			const paymentId = id as PaymentId;

			expect(
				operationOfKey(operationKeyOf(paymentId, "RefundPayment")),
			).toEqual({ paymentId, operation: "RefundPayment" });
		},
	);

	it.each([
		["another installation", "shop-2:payment-1:RequestPayment"],
		["an installation with a longer name", "shop-10:payment-1:RequestPayment"],
		["no installation", "payment-1:RequestPayment"],
		["no payment", "shop-1:RequestPayment"],
		["an unknown operation", "shop-1:payment-1:Chargeback"],
	])("leads to no operation with %s", (_, key) => {
		expect(operationOfKey(key)).toBeUndefined();
	});
});

describe("a refund", () => {
	it.each(keysOf(EXPECTED_REFUND))("of a payment that is %s", (step) => {
		const payment = paymentIn(step);

		const result = resultOf(payment, () => payment.refund());

		expect(result).toEqual([EXPECTED_REFUND[step]]);
	});

	it.each(keysOf(EXPECTED_REPEATED_REFUND))(
		"again, after a refund that is %s",
		(step) => {
			const payment = refundIn(step);

			const result = resultOf(payment, () => payment.refund());

			expect(result).toEqual(asList(EXPECTED_REPEATED_REFUND[step]));
		},
	);

	it.each(keysOf(INPUTS))("that nobody issued refuses: %s", (input) => {
		const payment = paymentIn("accepted");

		const result = resultOf(payment, () =>
			INPUTS[input](payment, "RefundPayment"),
		);

		expect(result).toEqual([REFUSED]);
	});
});
