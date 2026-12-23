/** The PostgreSQL of the suite. CI sets another one for its second run. */
export const POSTGRES_IMAGE =
	process.env.KIT_POSTGRES_IMAGE || "postgres:18-alpine";
