/** Where a worker holds its first delivery of `delivery` until a release. */
export interface HoldPoint {
	readonly delivery: string;
	readonly at: "before the commit" | "after the commit";
}

interface WorkerSettings {
	readonly postgresUri: string;
	readonly schema: string;
	readonly hold?: HoldPoint;
	/** Ends a session that keeps a transaction open and sends nothing. */
	readonly idleInTransactionTimeoutMs?: number;
}

export type WorkerTask = WorkerSettings &
	(
		| {
				/** Handles the jobs of each queue. A queue is one consumer. */
				readonly role: "job consumer";
				readonly bossSchema: string;
				readonly queues: readonly string[];
		  }
		| {
				readonly role: "outbox dispatcher";
				readonly leaseMs: number;
				/** Rejects the held delivery after its release, and ends after one pass. */
				readonly failsHeldDelivery?: boolean;
		  }
		| { readonly role: "deadline poller" }
	);

/** What a worker tells the test. */
export type WorkerReport =
	| { readonly type: "holds"; readonly delivery: string }
	| {
			/** The effect of the delivery is durable. */
			readonly type: "applied";
			readonly delivery: string;
			readonly replayed: boolean;
	  }
	| { readonly type: "delivery failed"; readonly message: string }
	| { readonly type: "pass ended" };
