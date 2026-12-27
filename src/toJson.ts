import { types } from "node:util";

/** Deeper than this, `JSON` takes over: it is what tells a cycle from a deep value. */
const MAX_DEPTH = 64;

/**
 * A value as the client receives it: what `JSON.parse(JSON.stringify(value))`
 * returns, `toJSON()` and all, without writing and reading the text. Always a
 * copy, so a server render that changes its props cannot reach the
 * application's own objects. `undefined` for what JSON has no text for.
 */
export function toJson(value: unknown): unknown {
	return copy(value, "", 0);
}

function copy(value: unknown, key: string, depth: number): unknown {
	if (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		"toJSON" in value &&
		typeof value.toJSON === "function"
	) {
		// JSON asks once: a `toJSON` on the answer is not called.
		return copyValue(value.toJSON(key), depth);
	}
	return copyValue(value, depth);
}

function copyValue(value: unknown, depth: number): unknown {
	switch (typeof value) {
		case "string":
		case "boolean":
			return value;
		case "number":
			// JSON has no NaN, no infinity and no negative zero.
			return Number.isFinite(value) ? value + 0 : null;
		case "object":
			return value === null ? null : copyObject(value, depth);
		case "bigint":
			// Throws, unless the application gave BigInt a `toJSON`.
			return throughJson(value);
		default:
			return undefined;
	}
}

function copyObject(value: object, depth: number): unknown {
	if (depth >= MAX_DEPTH) return throughJson(value);
	if (Array.isArray(value)) {
		const list: unknown[] = [];
		for (let i = 0; i < value.length; i++) {
			const item: unknown = value[i];
			const copied = isText(item) ? item : copy(item, String(i), depth + 1);
			list.push(copied === undefined ? null : copied);
		}
		return list;
	}
	// Asked only of what is not a plain object: the question is a slow one. No
	// prototype: possibly a `JSON.rawJSON()`, which only JSON can read.
	const prototype: unknown = Object.getPrototypeOf(value);
	if (
		prototype !== Object.prototype &&
		(prototype === null || types.isBoxedPrimitive(value))
	)
		return throughJson(value);
	return copyRecord(value, depth);
}

function copyRecord(value: object, depth: number): Record<string, unknown> {
	const source: Record<string, unknown> = Object(value);
	const record: Record<string, unknown> = {};
	for (const name of Object.keys(source)) {
		const item = source[name];
		const copied = isText(item) ? item : copy(item, name, depth + 1);
		if (copied === undefined) continue;
		// Assigning `__proto__` would change the prototype, not add the key.
		if (name === "__proto__")
			Object.defineProperty(record, name, {
				value: copied,
				configurable: true,
				enumerable: true,
				writable: true,
			});
		else record[name] = copied;
	}
	return record;
}

/** The commonest values of a page, copied without a call per value. */
function isText(value: unknown): value is string | boolean {
	return typeof value === "string" || typeof value === "boolean";
}

/** The round trip itself, for a value whose own `toJSON` was already asked. */
function throughJson(value: unknown): unknown {
	const text = JSON.stringify(value);
	return text === undefined ? undefined : JSON.parse(text);
}
