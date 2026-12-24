/**
 * Reads the function `name` of `owner` and binds it to `owner`. Use it where
 * the kit keeps a function of an options object: the object can be a class
 * instance, and its methods need it as `this`. A later reassignment of the
 * member has no effect on the result. A value that is no function comes back
 * unchanged, so the caller can validate it.
 */
export function boundMember<T extends object, K extends keyof T>(
	owner: T,
	name: K,
): T[K] {
	const member = owner[name];
	return typeof member === "function" ? member.bind(owner) : member;
}
