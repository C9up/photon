/**
 * Response-level page fields: history control, the flash bag, per-page SSR and
 * scoped validation errors — the AdonisJS Inertia semantics a migrated
 * controller and its page component depend on.
 */
import { describe, expect, it } from "vitest";
import { createPhotonContext } from "../../src/PhotonContext.js";
import {
	getValidationErrors,
	PhotonMiddleware,
	type PhotonMiddlewareContext,
} from "../../src/PhotonMiddleware.js";
import { PhotonRenderer, type SsrConfig } from "../../src/PhotonRenderer.js";

function context(encryptHistory?: boolean) {
	// The renderer is never booted here: these assertions are about the flags
	// the context accumulates, not about rendering.
	const renderer = new PhotonRenderer({
		framework: "react",
		entryClient: "app.tsx",
		encryptHistory,
	});
	return createPhotonContext(renderer, "/");
}

describe("photon > history flags", () => {
	it("says nothing at all when neither was asked for", async () => {
		expect(await context().resolvePageFlags()).toEqual({});
	});

	it("asks the client to drop its cached history", async () => {
		const ctx = context();
		ctx.clearHistory();
		expect(await ctx.resolvePageFlags()).toEqual({ clearHistory: true });
	});

	it("asks the client to encrypt its history", async () => {
		const ctx = context();
		ctx.encryptHistory();
		expect(await ctx.resolvePageFlags()).toEqual({ encryptHistory: true });
	});

	it("lets encryption be turned back off", async () => {
		const ctx = context();
		ctx.encryptHistory(true);
		ctx.encryptHistory(false);
		expect(await ctx.resolvePageFlags()).toEqual({});
	});

	it("encrypts every page when the config says so", async () => {
		expect(await context(true).resolvePageFlags()).toEqual({
			encryptHistory: true,
		});
	});

	it("lets a request turn the config's encryption off for itself", async () => {
		const ctx = context(true);
		ctx.encryptHistory(false);
		expect(await ctx.resolvePageFlags()).toEqual({});
	});
});

describe("photon > flash", () => {
	it("resolves the provider into a field beside the props", async () => {
		const ctx = context();
		ctx.flash(() => ({ notice: "Saved" }));
		expect(await ctx.resolvePageFlags()).toEqual({
			flash: { notice: "Saved" },
		});
	});

	it("awaits an async provider", async () => {
		const ctx = context();
		ctx.flash(async () => ({ notice: "Saved" }));
		expect(await ctx.resolvePageFlags()).toEqual({
			flash: { notice: "Saved" },
		});
	});

	it("keeps the last registration", async () => {
		const ctx = context();
		ctx.flash(() => "first");
		ctx.flash(() => "second");
		expect(await ctx.resolvePageFlags()).toEqual({ flash: "second" });
	});
});

describe("photon > per-page SSR", () => {
	const renderer = (ssr?: SsrConfig): PhotonRenderer =>
		new PhotonRenderer({ framework: "react", entryClient: "app.tsx", ssr });

	it("renders none when nothing is configured: SSR is off by default", async () => {
		expect(await renderer().ssrEnabled("Anything")).toBe(false);
	});

	it("renders none when disabled", async () => {
		expect(await renderer({ enabled: false }).ssrEnabled("Home")).toBe(false);
	});

	it("renders every page once enabled", async () => {
		expect(await renderer({ enabled: true }).ssrEnabled("Anything")).toBe(true);
	});

	it("narrows to a list of pages", async () => {
		const r = renderer({ enabled: true, pages: ["Home"] });
		expect(await r.ssrEnabled("Home")).toBe(true);
		expect(await r.ssrEnabled("Dashboard")).toBe(false);
	});

	it("narrows by predicate", async () => {
		const r = renderer({
			enabled: true,
			// Asked outside a request, the predicate gets no context.
			pages: (ctx, page) => ctx === undefined && page.startsWith("Public/"),
		});
		expect(await r.ssrEnabled("Public/Landing")).toBe(true);
		expect(await r.ssrEnabled("Admin/Users")).toBe(false);
	});
});

describe("photon > validation errors", () => {
	const withFlash = (bag: unknown): unknown => ({
		session: {
			flashMessages: {
				get: (path: string, fallback?: unknown) =>
					path === "inputErrorsBag" ? bag : fallback,
			},
		},
	});

	it("gives an empty bag when there is no session", () => {
		expect(getValidationErrors({})).toEqual({});
	});

	it("collapses each field to its first message", () => {
		expect(
			getValidationErrors(
				withFlash({
					email: ["Required", "Must be an email"],
					name: ["Required"],
				}),
			),
		).toEqual({ email: "Required", name: "Required" });
	});

	it("keeps every message when asked", () => {
		expect(
			getValidationErrors(withFlash({ email: ["Required", "Bad"] }), {
				allMessages: true,
			}),
		).toEqual({ email: ["Required", "Bad"] });
	});

	it("wraps a lone message into a list under allMessages", () => {
		expect(
			getValidationErrors(withFlash({ email: "Required" }), {
				allMessages: true,
			}),
		).toEqual({ email: ["Required"] });
	});

	const withBag = (errorBag: string, bag: unknown): unknown => ({
		request: {
			header: (name: string) =>
				name === "x-photon-error-bag" ? errorBag : undefined,
		},
		session: {
			flashMessages: {
				get: (path: string, fallback?: unknown) =>
					path === "inputErrorsBag" ? bag : fallback,
			},
		},
	});

	it("scopes the errors under the error bag the request names", () => {
		expect(
			getValidationErrors(withBag("login", { email: ["Required"] })),
		).toEqual({ login: { email: "Required" } });
	});

	it("emits no bag at all when there are no errors", () => {
		// Any key in `errors` reads as a failed submission, so an empty bag
		// would report a successful one as failed.
		expect(getValidationErrors(withBag("login", {}))).toEqual({});
	});

	// Field names come from the request: JSON.parse gives `__proto__` as an
	// own key, the way a parsed body hands it to the validator.
	const hostileBag = (): unknown =>
		JSON.parse('{"__proto__":["Bad proto"],"constructor":["Bad ctor"]}');

	it("keeps a field named __proto__ as a field, never as the prototype", () => {
		const first = getValidationErrors(withFlash(hostileBag()));
		expect(Object.hasOwn(first, "__proto__")).toBe(true);
		expect(Reflect.get(first, "__proto__")).toBe("Bad proto");
		expect(Reflect.get(first, "constructor")).toBe("Bad ctor");

		const all = getValidationErrors(withFlash(hostileBag()), {
			allMessages: true,
		});
		expect(Array.isArray(all)).toBe(false);
		expect(Reflect.get(all, "__proto__")).toEqual(["Bad proto"]);
	});

	it("shares a __proto__ field with the page as plain JSON", async () => {
		const mw = new PhotonMiddleware({
			framework: "react",
			entryClient: "resources/app.tsx",
		});
		const ctx: PhotonMiddlewareContext = {
			request: {
				method: () => "GET",
				path: () => "/",
				header: (name) => ({ "x-photon": "true" })[name],
			},
		};
		Reflect.set(ctx, "session", {
			flashMessages: {
				get: (path: string, fallback?: unknown) =>
					path === "inputErrorsBag"
						? JSON.parse('{"__proto__":["Bad proto"],"email":["Required"]}')
						: fallback,
			},
		});
		let html = "";
		await mw.middleware()(ctx, async () => {
			html = (await ctx.photon?.render("Login", {}))?.html ?? "";
		});
		expect(JSON.parse(html).props).toEqual(
			JSON.parse('{"errors":{"__proto__":"Bad proto","email":"Required"}}'),
		);
		expect(html).toContain(
			'"errors":{"__proto__":"Bad proto","email":"Required"}',
		);
	});

	it("shares an empty error set, not an empty bag, through the middleware", async () => {
		const mw = new PhotonMiddleware({
			framework: "react",
			entryClient: "resources/app.tsx",
		});
		const ctx: PhotonMiddlewareContext = {
			request: {
				method: () => "GET",
				path: () => "/",
				header: (name) =>
					({ "x-photon": "true", "x-photon-error-bag": "login" })[name],
			},
		};
		let page: Record<string, unknown> = {};
		await mw.middleware()(ctx, async () => {
			const out = await ctx.photon?.render("Login", {});
			page = JSON.parse(out?.html ?? "{}");
		});
		expect(page.props).toEqual({ errors: {} });
	});
});

describe("photon > page identity", () => {
	it("carries the asset version so a stale client can be caught", async () => {
		const ctx = context();
		const out = await ctx.render("Home", { a: 1 });
		const page = JSON.parse(
			out.html.match(/<script[^>]*>({.*?})<\/script>/s)?.[1] ?? "{}",
		);
		expect(typeof page.version).toBe("string");
		expect(page.version.length).toBeGreaterThan(0);
	});

	it("advertises the shared keys, and nothing when none are shared", async () => {
		const bare = context();
		const plain = await bare.render("Home", {});
		expect(plain.html).not.toContain("sharedProps");

		const ctx = context();
		ctx.share({ user: { id: 1 }, locale: "fr" });
		const out = await ctx.render("Home", {});
		expect(out.html).toContain("sharedProps");
		expect(out.html).toContain("locale");
	});
});
