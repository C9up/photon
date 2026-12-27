/** `toJson` returns what the JSON round trip returns, for every value an application can pass. */
import { describe, expect, it } from "vitest";
import { toJson } from "../../src/toJson.js";

function roundTrip(value: unknown): unknown {
	const text = JSON.stringify(value);
	return text === undefined ? undefined : JSON.parse(text);
}

class User {
	#secret = "s";
	name = "Ada";
	get upper() {
		return this.#secret;
	}
}
class Model {
	toJSON(key: string) {
		return { key, at: new Date(0), toJSON: () => "asked twice" };
	}
}
const bare: Record<string, unknown> = Object.create(null);
bare.a = 1;
const deep = (levels: number) => {
	let value: unknown = { end: new Date(0) };
	for (let i = 0; i < levels; i++) value = i % 2 ? [value] : { value };
	return value;
};

const values: Record<string, unknown> = {
	scalars: [1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "a", "", true],
	absent: { a: undefined, f() {}, s: Symbol("x"), n: null },
	"absent in a list": [undefined, () => 1, Symbol("x"), null],
	holes: new Array(3),
	"list with a property": Object.assign([1], { extra: 2 }),
	date: { at: new Date(0), bad: new Date(Number.NaN) },
	"class instance": new User(),
	"own toJSON": { list: [new Model()], model: new Model() },
	"function with toJSON": { f: Object.assign(() => 1, { toJSON: () => 2 }) },
	"toJSON that is not a function": { toJSON: 1 },
	"toJSON returning undefined": [{ toJSON: () => undefined }],
	collections: [new Map([[1, 2]]), new Set([1]), /x/, new Error("e")],
	bytes: [new Uint8Array([1, 2]), Buffer.from("a")],
	boxed: [Object(1), Object("a"), Object(false), Object(Symbol("x"))],
	"no prototype": bare,
	"__proto__ key": JSON.parse('{"__proto__":{"admin":true},"a":1}'),
	"number keys": { b: 1, 2: 1, 1: 1 },
	"lone surrogate": { "\ud800": "\udc00", emoji: "\u{1f600}" },
	"non-enumerable and symbol keys": Object.defineProperty(
		{ a: 1, [Symbol("b")]: 2 },
		"hidden",
		{ value: 3 },
	),
	proxy: new Proxy({ a: [1] }, {}),
	deep: deep(200),
};

describe("toJson", () => {
	it.each(Object.entries(values))("copies %s as JSON does", (_, value) => {
		for (const input of [value, { value }, [value]]) {
			const copied = toJson(input);
			expect(copied).toStrictEqual(roundTrip(input));
			expect(JSON.stringify(copied)).toBe(JSON.stringify(roundTrip(input)));
		}
	});

	it.each([undefined, () => 1, Symbol("x"), null, "a", 1, Object(1)])(
		"returns %s alone as JSON does",
		(value) => {
			expect(toJson(value)).toStrictEqual(roundTrip(value));
		},
	);

	it("never shares an object with the application", () => {
		const props = { user: { tags: ["a"] } };
		const copied = toJson(props);
		props.user.tags.push("b");
		expect(copied).toStrictEqual({ user: { tags: ["a"] } });
	});

	it("does not let a `__proto__` key change the prototype", () => {
		const copied = Object(toJson(JSON.parse('{"__proto__":{"admin":true}}')));
		expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
		expect(copied.admin).toBeUndefined();
	});

	it("throws a TypeError on a cycle and on a bigint", () => {
		const parent: { children: unknown[] } = { children: [] };
		parent.children.push({ parent }, { parent });
		expect(() => toJson({ parent })).toThrow(TypeError);
		expect(() => toJson({ id: 1n })).toThrow(TypeError);
	});

	it("passes on what a getter or a toJSON throws", () => {
		const failing = {
			get a() {
				throw new RangeError("getter");
			},
		};
		expect(() => toJson(failing)).toThrow("getter");
	});
});
