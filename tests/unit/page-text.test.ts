/**
 * A page sent as text holds what the copied page object holds, although the
 * props are no longer copied on the way; whoever reads the page gets the copy.
 */
import { describe, expect, it } from "vitest";
import { createPhotonContext } from "../../src/PhotonContext.js";
import { PhotonRenderer } from "../../src/PhotonRenderer.js";
import { always, defer, optional } from "../../src/props.js";

const config = { framework: "react", entryClient: "a.tsx" } as const;

function contextOf(
	headers: Record<string, string>,
	renderer = new PhotonRenderer(config),
) {
	return createPhotonContext(renderer, "/users", {
		request: {
			method: () => "GET",
			path: () => "/users",
			header: (name: string) => headers[name],
		},
	});
}

function pageIn(html: string): unknown {
	const text = /id="photon-data">([\s\S]*?)<\/script>/.exec(html)?.[1];
	return JSON.parse(text ?? "null");
}

class Model {
	calls = 0;
	secret = "hash";
	toJSON() {
		this.calls++;
		return { id: 1 };
	}
}

const props = () => ({
	at: new Date(0),
	absent: undefined,
	infinite: Number.POSITIVE_INFINITY,
	list: [undefined, new Model()],
	lazy: () => Promise.resolve(new Model()),
	promise: Promise.resolve({ tags: ["a"] }),
	kept: always(new Model()),
	later: defer(() => 1),
	asked: optional(() => 2),
	"2": "number key",
});

describe("photon > the page as text", () => {
	it("answers a visit with the text of the copied page", async () => {
		const visit = { "x-photon": "true" };
		const page = await contextOf(visit).page("Users", props());
		const { html } = await contextOf(visit).render("Users", props());
		expect(JSON.parse(html)).toEqual(page);
		expect(html).not.toContain("hash");
	});

	it("writes the same page in the document", async () => {
		const page = await contextOf({}).page("Users", props());
		const { html } = await contextOf({}).render("Users", props());
		expect(pageIn(html)).toEqual(page);
	});

	it("applies a partial reload to plain values", async () => {
		const { html } = await contextOf({
			"x-photon": "true",
			"x-photon-partial-component": "Users",
			"x-photon-partial-data": "a",
		}).render("Users", { a: 1, b: 2, c: always(3), d: () => 4 });
		expect(JSON.parse(html).props).toEqual({ a: 1, c: 3 });
	});

	it("asks a toJSON once", async () => {
		const user = new Model();
		await contextOf({ "x-photon": "true" }).render("Users", { user });
		await contextOf({}).render("Users", { user });
		expect(user.calls).toBe(2);
	});

	it("hands the root view a copy, never the application's objects", async () => {
		const user = new Model();
		let seen: unknown;
		const renderer = new PhotonRenderer({
			...config,
			rootView: () => (data) => {
				seen = data.page.props;
				return data.photon.body;
			},
		});
		await contextOf({}, renderer).render("Users", { user });
		expect(seen).toStrictEqual({ user: { id: 1 } });
	});

	it("escapes every character that could end the script", async () => {
		const text = "</script><!-- & \u2028\u2029 $& <<";
		const { html } = await contextOf({}).render("Users", { text });
		const written = /id="photon-data">([\s\S]*?)<\/script>/.exec(html)?.[1];
		expect(written).not.toMatch(/[<>&\u2028\u2029]/);
		expect(pageIn(html)).toMatchObject({ props: { text } });
	});

	it("does not let a `__proto__` or `toJSON` prop through", async () => {
		const visit = { "x-photon": "true" };
		const named = JSON.parse('{"__proto__":{"admin":true},"a":1}');
		const plain = await contextOf(visit).render("Users", named);
		expect(JSON.parse(plain.html).props).toEqual({ a: 1 });
		const rewriting = { a: 1, toJSON: () => () => ({ b: 2 }) };
		const { html } = await contextOf(visit).render("Users", rewriting);
		expect(JSON.parse(html).props).toEqual({ b: 2 });
	});

	it("still refuses what JSON refuses", async () => {
		await expect(
			contextOf({ "x-photon": "true" }).render("Users", { id: 1n }),
		).rejects.toThrow(TypeError);
	});
});
