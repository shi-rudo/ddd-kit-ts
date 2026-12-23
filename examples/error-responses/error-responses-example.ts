import {
	LocalizedMessageSet,
	toProblem,
} from "@shirudo/base-error/public-error";
import { DomainError } from "../../src/errors/kit-errors";
import {
	createKitPublicErrors,
	toPublicErrorView,
} from "../../src/presentation/errors";

export class OrderAlreadyShippedError extends DomainError<"ORDER_ALREADY_SHIPPED"> {
	constructor(orderId: string) {
		super({
			code: "ORDER_ALREADY_SHIPPED",
			message: `Order ${orderId} has already been shipped`,
		});
	}
}

// #region error-responses
// Build the catalog one time, at the composition root.
const publicErrors = createKitPublicErrors().registerByCode(
	"ORDER_ALREADY_SHIPPED",
	{
		publicCode: "ORDER_ALREADY_SHIPPED",
		status: 409,
		userMessages: new LocalizedMessageSet({
			baseLocale: "en",
			messages: { en: "This order has already been shipped." },
		}),
	},
);

export function errorResponse(error: unknown): Response {
	const view = toPublicErrorView(error, { catalog: publicErrors });
	const problem = toProblem(publicErrors, view);

	return Response.json(problem.body, {
		status: problem.status,
		headers: problem.headers,
	});
}
// #endregion error-responses
