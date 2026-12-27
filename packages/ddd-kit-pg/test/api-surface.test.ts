import { describe, expect, it } from "vite-plus/test";
import * as api from "../src/index";

describe("the public API of the package", () => {
	it("exports exactly the pinned runtime names", () => {
		expect(Object.keys(api).sort()).toEqual([
			"PgCommandOutbox",
			"PgCommitConstraintViolationError",
			"PgCommitOutcomeUnknownError",
			"PgCommitRolledBackError",
			"PgConnectionLostError",
			"PgConnectionUnavailableError",
			"PgDeadlineStore",
			"PgEventDecodeError",
			"PgEventStore",
			"PgEventStreamCorruptError",
			"PgIdempotencyStore",
			"PgOutbox",
			"PgProjectionCheckpointStore",
			"PgRetryableTransactionFailureError",
			"PgRollbackFailedError",
			"PgSchemaMismatchError",
			"PgSnapshotStore",
			"PgTransactionNotOpenError",
			"PgTransactionScope",
			"PgUnsupportedIsolationLevelError",
			"assertPgSchema",
			"fromPg",
			"fromPgPool",
		]);
	});
});
