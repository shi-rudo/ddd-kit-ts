import { randomUUID } from "node:crypto";
import {
	outboxWriterAcceptingEventLoss,
	RetryingTransactionScope,
	type TransactionScope,
	UnitOfWork,
} from "@shirudo/ddd-kit";
import { Pool } from "pg";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	inject,
	it,
	vi,
} from "vite-plus/test";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";

const SERVERS = ["first", "second"] as const;
type Server = (typeof SERVERS)[number];

/**
 * One database that reaches two others through `postgres_fdw`. PostgreSQL
 * commits the foreign transactions one after another, in an order of its own.
 */
describe("a COMMIT over two foreign servers", () => {
	const suffix = randomUUID().replaceAll("-", "");
	const databaseOf = (name: Server | "local") => `test_${name}_${suffix}`;
	const uriOf = (name: Server | "local") => {
		const uri = new URL(inject("postgresUri"));
		uri.pathname = `/${databaseOf(name)}`;
		return uri.href;
	};
	let local: Pool;

	beforeAll(async () => {
		const admin = new Pool({ connectionString: inject("postgresUri"), max: 1 });
		for (const name of ["local", ...SERVERS] as const) {
			await admin.query(`CREATE DATABASE ${databaseOf(name)}`);
		}
		await admin.end();
		local = new Pool({ connectionString: uriOf("local") });
		await local.query("CREATE EXTENSION postgres_fdw");
		for (const server of SERVERS) {
			const foreign = new Pool({ connectionString: uriOf(server), max: 1 });
			await foreign.query(`
				CREATE TABLE payment (id text);
				CREATE TABLE ticket (id text);
				CREATE FUNCTION lose_race() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					RAISE EXCEPTION 'could not serialize access' USING ERRCODE = '40001';
				END $$;
				CREATE CONSTRAINT TRIGGER lose_race AFTER INSERT ON ticket
					DEFERRABLE INITIALLY DEFERRED
					FOR EACH ROW EXECUTE FUNCTION lose_race();
			`);
			await foreign.end();
			await local.query(`
				CREATE SERVER ${server} FOREIGN DATA WRAPPER postgres_fdw
					OPTIONS (host '127.0.0.1', port '5432', dbname '${databaseOf(server)}', parallel_commit 'false');
				CREATE USER MAPPING FOR CURRENT_USER SERVER ${server}
					OPTIONS (user '${new URL(uriOf(server)).username}', password_required 'false');
				CREATE FOREIGN TABLE payment_on_${server} (id text) SERVER ${server}
					OPTIONS (table_name 'payment');
				CREATE FOREIGN TABLE ticket_on_${server} (id text) SERVER ${server}
					OPTIONS (table_name 'ticket');
			`);
		}
	});

	// The databases end with the container of the test run.
	afterAll(async () => {
		await local.end();
	});

	const workOn =
		(payment: Server, ticket: Server, id: string) =>
		async (executor: PgQueryExecutor) => {
			await executor.query(`INSERT INTO payment_on_${payment} VALUES ($1)`, [
				id,
			]);
			await executor.query(`INSERT INTO ticket_on_${ticket} VALUES ($1)`, [id]);
		};

	it.each(["false", "true"])(
		"does not pay a second time when one server commits and the other one loses a race, with parallel_commit %s",
		async (parallelCommit) => {
			for (const server of SERVERS) {
				await local.query(
					`ALTER SERVER ${server} OPTIONS (SET parallel_commit '${parallelCommit}')`,
				);
			}
			const onNotCommitted = vi.fn();
			const retrying = new RetryingTransactionScope(
				new PgTransactionScope(local),
				{ sleep: async () => {} },
			);
			const payment = `parallel-${parallelCommit}`;

			// At least one of the two directions commits the payment first.
			const failures = [
				await retrying
					.transactional(workOn("first", "second", payment), { onNotCommitted })
					.catch((error: unknown) => error),
				await retrying
					.transactional(workOn("second", "first", payment), { onNotCommitted })
					.catch((error: unknown) => error),
			];

			const { rows } = await local.query(
				`SELECT server, count(*)::int AS payments FROM (
					SELECT 'first' AS server, id FROM payment_on_first
					UNION ALL SELECT 'second', id FROM payment_on_second
				) AS payment WHERE id = $1 GROUP BY server`,
				[payment],
			);
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.map((row) => row.payments)).toEqual(rows.map(() => 1));
			expect(failures).toMatchObject([{ code: "40001" }, { code: "40001" }]);
			expect(onNotCommitted).not.toHaveBeenCalled();
		},
	);

	it("reaches UnitOfWork with an unknown commit outcome", async () => {
		const scope = new PgTransactionScope(local);
		const unitOfWork = new UnitOfWork({
			scope: {
				transactional: (work) =>
					scope.transactional(async (executor) => {
						await workOn("first", "second", "unit-of-work")(executor);
						return work(executor);
					}),
			} satisfies TransactionScope<PgQueryExecutor>,
			outbox: outboxWriterAcceptingEventLoss(),
			repositories: {},
		});

		await expect(unitOfWork.run(async () => {})).rejects.toMatchObject({
			code: "COMMIT_FAILED",
			commitOutcome: "unknown",
			cause: { code: "40001" },
		});
	});
});
