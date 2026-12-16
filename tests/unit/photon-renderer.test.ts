import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ExceptionHandler, HttpContext, type RawRequest } from "@c9up/ream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errors } from "../../src/index.js";
import {
	type PageProps,
	type PhotonConfig,
	PhotonRenderer,
	type SsrOutput,
} from "../../src/PhotonRenderer.js";

const baseConfig: PhotonConfig = {
	framework: "react",
	entryClient: "resources/app.tsx",
	ssr: { enabled: true, entrypoint: "resources/ssr.tsx" },
};

describe("photon > PhotonRenderer > render() in dev mode (no SSR module)", () => {
	const orig = process.env.NODE_ENV;
	beforeEach(() => {
		process.env.NODE_ENV = "development";
	});
	afterEach(() => {
		if (orig === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = orig;
	});

	it("returns 200 + text/html with the page-data JSON embedded as a script tag", async () => {
		const r = new PhotonRenderer(baseConfig);
		const result = await r.render("Home", { x: 1 }, "/");

		expect(result.status).toBe(200);
		expect(result.headers["content-type"]).toMatch(/text\/html/);
		expect(result.html).toContain('id="photon-data"');
		expect(result.html).toContain('"component":"Home"');
		expect(result.html).toContain('"framework":"react"');
		// Empty SSR HTML when no ssrModule.
		expect(result.html).toContain('<div id="app"></div>');
	});

	it("includes the vite dev client script in the asset list", async () => {
		const r = new PhotonRenderer({
			...baseConfig,
			viteDevUrl: "http://localhost:5173",
		});
		const result = await r.render("Home", {}, "/");
		expect(result.html).toContain("http://localhost:5173/@vite/client");
		expect(result.html).toContain("http://localhost:5173/resources/app.tsx");
	});

	it("escapes <, >, &, U+2028, U+2029 inside the page-data JSON", async () => {
		const r = new PhotonRenderer(baseConfig);
		const result = await r.render(
			"Home",
			{ html: "<script>x</script>", uni: "  " },
			"/",
		);
		// The escaped JSON must NOT contain a literal '</script>' that
		// could close the surrounding <script> block.
		const dataMatch = result.html.match(
			/id="photon-data">([\s\S]+?)<\/script>/,
		);
		const dataBlock = dataMatch?.[1] ?? "";
		expect(dataBlock).not.toContain("<script");
		expect(dataBlock).toContain("\\u003c");
		expect(dataBlock).toContain("\\u2028");
	});

	it("CSP header in dev mode includes the vite origin in script-src/connect-src", async () => {
		const r = new PhotonRenderer({
			...baseConfig,
			viteDevUrl: "http://localhost:5173",
		});
		const result = await r.render("Home", {}, "/");
		const csp = result.headers["content-security-policy"] ?? "";
		expect(csp).toContain("http://localhost:5173");
		expect(csp).toContain("ws:");
	});

	it("falls back to default vite URL when viteDevUrl is unparseable", async () => {
		const r = new PhotonRenderer({
			...baseConfig,
			// Malformed URL → getSafeOrigin returns undefined → renderer reverts to localhost.
			viteDevUrl: "not a url at all",
		});
		const result = await r.render("Home", {}, "/");
		expect(result.html).toContain("http://localhost:5173/@vite/client");
	});

	it("emits security headers x-frame-options and x-content-type-options", async () => {
		const r = new PhotonRenderer(baseConfig);
		const result = await r.render("Home", {}, "/");
		expect(result.headers["x-frame-options"]).toBe("SAMEORIGIN");
		expect(result.headers["x-content-type-options"]).toBe("nosniff");
	});
});

describe("photon > PhotonRenderer > render() in prod mode (without manifest)", () => {
	const orig = process.env.NODE_ENV;
	beforeEach(() => {
		process.env.NODE_ENV = "production";
	});
	afterEach(() => {
		if (orig === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = orig;
	});

	it("CSP header in prod mode does NOT reference any vite origin or ws:", async () => {
		const r = new PhotonRenderer(baseConfig);
		const result = await r.render("Home", {}, "/");
		const csp = result.headers["content-security-policy"] ?? "";
		expect(csp).not.toContain("localhost:5173");
		expect(csp).not.toContain("ws:");
	});

	it("falls back to <assetsUrl>/client.js when no manifest is loaded", async () => {
		const r = new PhotonRenderer(baseConfig);
		expect((await r.render("Home", {}, "/")).html).toContain(
			'src="/build/client.js"',
		);
		const moved = new PhotonRenderer({ ...baseConfig, assetsUrl: "/dist/" });
		expect((await moved.render("Home", {}, "/")).html).toContain(
			'src="/dist/client.js"',
		);
	});
});

describe("photon > PhotonRenderer > render() with an SSR module", () => {
	const orig = process.env.NODE_ENV;
	beforeEach(() => {
		process.env.NODE_ENV = "development";
	});
	afterEach(() => {
		if (orig === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = orig;
	});

	function attachSsrModule(
		r: PhotonRenderer,
		render: (page: PageProps) => SsrOutput | Promise<SsrOutput>,
	) {
		// Through the public seam, not a cast: the field is a real private now,
		// so the previous `as unknown as { ssrModule }` override could not reach
		// it — and never should have. `useSsrModule` is what `boot()` does after
		// loading the module from the build output.
		// biome-ignore lint/correctness/useHookAtTopLevel: a renderer method, not a React hook
		r.useSsrModule({ render });
	}

	it("calls ssrModule.render() and embeds the returned HTML inside #app", async () => {
		const r = new PhotonRenderer(baseConfig);
		attachSsrModule(r, () => "<h1>hello</h1>");
		const result = await r.render("Home", {}, "/");
		// Marked, so the client hydrates this markup instead of mounting anew.
		expect(result.html).toContain(
			'<div id="app" data-server-rendered="true"><h1>hello</h1></div>',
		);
	});

	it("hands the SSR render the serialised props the client hydrates from", async () => {
		class User {
			name = "Ada";
			password = "secret-hash";
			createdAt = new Date("2026-01-02T03:04:05.000Z");
			toJSON() {
				return { name: this.name, createdAt: this.createdAt };
			}
		}
		const r = new PhotonRenderer(baseConfig);
		let seen: PageProps | undefined;
		attachSsrModule(r, (page) => {
			seen = page;
			return "<h1>ok</h1>";
		});
		const { html } = await r.render(
			"Profile",
			{ user: new User(), at: new Date("2026-03-04T00:00:00.000Z") },
			"/",
			undefined,
			{ flash: { when: new Date("2026-05-06T00:00:00.000Z") } },
		);
		const user = seen?.props.user;
		// The model's hidden column never reaches the server component, and a
		// Date is the ISO string the client will see too.
		expect(user).toEqual({
			name: "Ada",
			createdAt: "2026-01-02T03:04:05.000Z",
		});
		expect(user).not.toBeInstanceOf(User);
		expect(seen?.props.at).toBe("2026-03-04T00:00:00.000Z");
		expect(seen?.flash).toEqual({ when: "2026-05-06T00:00:00.000Z" });
		const embedded = /<script[^>]*id="photon-data">([^<]*)<\/script>/.exec(
			html,
		);
		expect(JSON.parse(embedded?.[1] ?? "{}")).toEqual(seen);
	});

	it("puts the head tags of a { head, body } render into <head>", async () => {
		const r = new PhotonRenderer(baseConfig);
		attachSsrModule(r, () => ({
			head: ['<meta name="x-rendered" content="1">'],
			body: "<h1>hello</h1>",
		}));
		const { html } = await r.render("Home", {}, "/");
		const head = html.slice(0, html.indexOf("</head>"));
		expect(head).toContain('<meta name="x-rendered" content="1">');
		expect(html).toContain(
			'<div id="app" data-server-rendered="true"><h1>hello</h1></div>',
		);
	});

	it("wraps a thrown render() error into a generic E_PHOTON_SSR_RENDER_FAILED", async () => {
		const r = new PhotonRenderer(baseConfig);
		attachSsrModule(r, () => {
			throw new Error("boom");
		});
		await expect(r.render("Home", {}, "/")).rejects.toBeInstanceOf(
			errors.E_PHOTON_SSR_RENDER_FAILED,
		);
	});

	it("keeps the SSR error's text out of a production JSON error body", async () => {
		const secret = "connect ECONNREFUSED 10.0.3.7:5432 user=billing_admin";
		const original = new Error(secret);
		const r = new PhotonRenderer(baseConfig);
		attachSsrModule(r, () => {
			throw original;
		});
		const thrown = await r.render("Home", {}, "/").then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(thrown).toBeInstanceOf(errors.E_PHOTON_SSR_RENDER_FAILED);
		// The original is still there for logs and report().
		expect(thrown instanceof Error ? thrown.cause : undefined).toBe(original);

		// A first visit negotiated as JSON, through ream's production handler.
		const raw: RawRequest = {
			method: "GET",
			path: "/",
			query: "",
			headers: { accept: "application/json" },
			body: "",
		};
		const ctx = new HttpContext(
			"req-1",
			raw,
			{},
			{ pattern: "/", middleware: [] },
		);
		await new ExceptionHandler(false).handle(thrown, ctx);
		expect(ctx.response.getStatus()).toBe(500);
		const body = ctx.response.getBody();
		expect(body).toContain("E_PHOTON_SSR_RENDER_FAILED");
		expect(body).not.toContain("10.0.3.7");
		expect(body).not.toContain("billing_admin");
	});
});

describe("photon > PhotonRenderer > renderProps()", () => {
	it("returns JSON with x-photon header and framework field", () => {
		const r = new PhotonRenderer(baseConfig);
		const result = r.renderProps("Home", { user: 1 }, "/profile");
		expect(result.headers["content-type"]).toBe("application/json");
		expect(result.headers["x-photon"]).toBe("true");
		const parsed = JSON.parse(result.html);
		expect(parsed).toMatchObject({
			component: "Home",
			props: { user: 1 },
			url: "/profile",
			framework: "react",
		});
	});

	it("sends a fixed assetsVersion instead of the manifest fingerprint", async () => {
		const r = new PhotonRenderer({ ...baseConfig, assetsVersion: 42 });
		expect(r.getVersion()).toBe("42");
		const page = await r.render("Home", {}, "/");
		expect(page.html).toContain('"version":"42"');
	});

	it("getFramework returns the configured framework", () => {
		expect(new PhotonRenderer(baseConfig).getFramework()).toBe("react");
		expect(
			new PhotonRenderer({ ...baseConfig, framework: "vue" }).getFramework(),
		).toBe("vue");
	});
});

describe("photon > PhotonRenderer > boot() validation", () => {
	const orig = process.env.NODE_ENV;
	let cwd: string;
	let prevCwd: string;

	beforeEach(async () => {
		process.env.NODE_ENV = "production";
		cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "photon-boot-"));
		prevCwd = process.cwd();
		process.chdir(cwd);
	});

	afterEach(async () => {
		process.chdir(prevCwd);
		await fsp.rm(cwd, { recursive: true, force: true });
		if (orig === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = orig;
	});

	it("rejects buildDir that escapes the project root via E_INVALID_CONFIG", async () => {
		const r = new PhotonRenderer({
			...baseConfig,
			buildDir: "../escape",
		});
		await expect(r.boot()).rejects.toBeInstanceOf(
			errors.E_PHOTON_INVALID_CONFIG,
		);
	});

	it("rejects an ssr.entrypoint with path traversal", async () => {
		const r = new PhotonRenderer({
			...baseConfig,
			ssr: { enabled: true, entrypoint: "../etc/passwd" },
		});
		await expect(r.boot()).rejects.toBeInstanceOf(
			errors.E_PHOTON_INVALID_CONFIG,
		);
	});

	it("rejects entryClient with disallowed characters via E_INVALID_CONFIG", async () => {
		const r = new PhotonRenderer({
			...baseConfig,
			entryClient: "evil!@#$.tsx",
		});
		await expect(r.boot()).rejects.toBeInstanceOf(
			errors.E_PHOTON_INVALID_CONFIG,
		);
	});

	it("throws E_PHOTON_MANIFEST_MISSING when the build is absent at the expected paths", async () => {
		await fsp.mkdir(path.join(cwd, "public/build"), { recursive: true });
		const r = new PhotonRenderer(baseConfig);
		await expect(r.boot()).rejects.toBeInstanceOf(
			errors.E_PHOTON_MANIFEST_MISSING,
		);
	});

	it("boots without an SSR bundle when SSR is off", async () => {
		await fsp.mkdir(path.join(cwd, "public/build/.vite"), { recursive: true });
		await fsp.writeFile(
			path.join(cwd, "public/build/.vite/manifest.json"),
			JSON.stringify({
				"resources/app.tsx": { file: "assets/app.js", isEntry: true },
			}),
		);
		const r = new PhotonRenderer({ ...baseConfig, ssr: undefined });
		await r.boot();
		const page = await r.render("Home", {}, "/");
		expect(page.html).toContain('<div id="app"></div>');
		expect(page.html).toContain("/build/assets/app.js");
	});

	it("boot() in dev mode returns immediately without filesystem checks", async () => {
		process.env.NODE_ENV = "development";
		const r = new PhotonRenderer({ ...baseConfig, ssr: undefined });
		await expect(r.boot()).resolves.toBeUndefined();
	});
});
