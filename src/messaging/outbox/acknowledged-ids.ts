/** The ids of the acknowledged records that one dispatch pass remembers. */
export interface AcknowledgedIds {
	readonly add: (dispatchId: string) => void;
	readonly has: (dispatchId: string) => boolean;
}

/**
 * Most defects return a record in the next poll. The other batches cover a
 * claim that hides the record for a short time after an acknowledgement
 * without effect.
 */
const REMEMBERED_BATCHES = 64;

/**
 * Remembers at most `2 * 64 * batchSize` ids, whatever the length of the
 * pass: the newest ids and one older window of them, the landmark.
 *
 * The newest ids alone miss a loop that is longer than their window. An
 * outbox with long claims and an acknowledgement without effect gives such a
 * loop, and the pass would then deliver the same records again without an
 * end. The landmark stays in place while the count of the ids doubles. So it
 * stays longer than each loop at some time, and the loop comes back to it.
 */
export function createAcknowledgedIds(batchSize: number): AcknowledgedIds {
	const windowSize = REMEMBERED_BATCHES * batchSize;
	const newest = new Set<string>();
	let landmark: ReadonlySet<string> = new Set();
	let count = 0;
	let nextLandmarkAt = windowSize;

	return {
		add: (dispatchId) => {
			newest.add(dispatchId);
			if (newest.size > windowSize) {
				const [oldest] = newest;
				if (oldest !== undefined) newest.delete(oldest);
			}
			count += 1;
			if (count === nextLandmarkAt) {
				landmark = new Set(newest);
				nextLandmarkAt *= 2;
			}
		},
		has: (dispatchId) => newest.has(dispatchId) || landmark.has(dispatchId),
	};
}
