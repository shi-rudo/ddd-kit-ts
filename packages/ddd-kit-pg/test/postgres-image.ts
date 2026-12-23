/** The PostgreSQL of the suite. One run of CI sets the oldest tested version. */
export const POSTGRES_IMAGE =
	process.env.KIT_POSTGRES_IMAGE || "postgres:19-alpine";
