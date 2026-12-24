import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { InvalidIntegrationMessageError } from "../../errors/kit-errors";
import {
	decodeIntegrationMessage,
	encodeIntegrationMessage,
	type IntegrationMessage,
	integrationMessageToCommittedEvent,
} from "./integration-message";

/** Strings on both sides of the rule for ids and names. */
const nameArb = fc.oneof(
	{ weight: 6, arbitrary: fc.string({ minLength: 1 }) },
	{ weight: 1, arbitrary: fc.constantFrom("", " ", "\t\n", "\u00a0") },
);

/** Numbers on both sides of the rule for versions and positions. */
const integerArb = (min: number) =>
	fc.oneof(
		{ weight: 6, arbitrary: fc.integer({ min, max: 50 }) },
		{
			weight: 1,
			arbitrary: fc.constantFrom(-1, 0, 1.5, 2 ** 53, 1e300),
		},
	);

const timestampArb = fc.oneof(
	fc.date({ noInvalidDate: true }).map((date) => date.toISOString()),
	fc.constantFrom(
		"2026-07-13T09:00:00Z",
		"2026-07-13T11:00:00+02:00",
		"9999-12-31T23:59:59-23:00",
		"2026-02-30T09:00:00Z",
	),
);

const metadataArb = fc.dictionary(fc.string(), fc.jsonValue());

const envelopeArb = fc.record(
	{
		messageId: nameArb,
		type: nameArb,
		version: integerArb(1),
		occurredAt: timestampArb,
		payload: fc.jsonValue(),
		correlationId: nameArb,
		conversationId: nameArb,
		causationId: nameArb,
		metadata: metadataArb,
		source: fc.record({ aggregateType: nameArb, aggregateId: nameArb }),
		position: fc.record({
			aggregateVersion: integerArb(1),
			commitSequence: fc.constantFrom(0, 0, 0, 1),
			commitSize: integerArb(1),
			previousEventfulAggregateVersion: fc.constantFrom(null, null, 0),
		}),
	},
	{
		requiredKeys: [
			"messageId",
			"type",
			"version",
			"occurredAt",
			"payload",
			"source",
			"position",
		],
	},
);

/** The message, or `undefined` when the decoder rejects the body. */
function decodedOrRejected(body: string): IntegrationMessage | undefined {
	try {
		return decodeIntegrationMessage(body);
	} catch (error) {
		expect(error).toBeInstanceOf(InvalidIntegrationMessageError);
		return undefined;
	}
}

describe("integration message properties", () => {
	it("maps and encodes each message that the decoder accepts", () => {
		let accepted = 0;

		fc.assert(
			fc.property(envelopeArb, (envelope) => {
				const message = decodedOrRejected(JSON.stringify(envelope));
				if (message === undefined) return;
				accepted += 1;

				const { event, source, position } =
					integrationMessageToCommittedEvent(message);

				expect(event.eventId).toBe(message.messageId);
				expect(event.schemaVersion).toBe(message.version);
				expect({ source, position }).toEqual({
					source: message.source,
					position: message.position,
				});
				expect(
					decodeIntegrationMessage(encodeIntegrationMessage(message)),
				).toEqual(message);
			}),
			{ numRuns: 1000 },
		);

		// The property says nothing when the decoder rejects every body.
		expect(accepted).toBeGreaterThan(50);
	});
});
