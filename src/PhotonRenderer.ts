/**
 * Photon Renderer — SSR + client hydration for React/Vue/Svelte.
 *
 * @implements FR89, FR90, FR91, FR93
 */

import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	E_PHOTON_INVALID_CONFIG,
	E_PHOTON_MANIFEST_INVALID,
	E_PHOTON_MANIFEST_MISSING,
	E_PHOTON_SSR_LOAD_FAILED,
	E_PHOTON_SSR_RENDER_FAILED,
} from "./errors.js";
import type { PhotonMiddlewareContext } from "./PhotonMiddleware.js";
import { isPhotonError } from "./photonError.js";
import type { PropsProtocolExtras, PropsRequest } from "./props.js";
import { buildLivePage, buildPageObject } from "./protocol.js";
import { missingSecurityHeaders, resolveNonce } from "./requestSecurity.js";
import { reportRescued } from "./rescue.js";
import { type MetaTags, mergeMeta, serializeMetaTags } from "./seo/Meta.js";

export type Framework = "react" | "vue" | "svelte";

/**
 * Response-level fields a render carries beside its props.
 *
 * Each is omitted from the payload unless set, because the client defaults
 * them to off — an ordinary page stays an ordinary page on the wire.
 */
export interface PageFlags {
	/** Drop the client's cached history state after this response. */
	clearHistory?: boolean;
	/** Encrypt the history state the client stores for this response. */
	encryptHistory?: boolean;
	/** A one-shot bag sent beside the props, not merged into them. */
	flash?: unknown;
}

/**
 * The request a `pages` predicate is asked about.
 *
 * The very context the middleware serves the request on, so a predicate reads
 * `ctx.request.header(...)` with no assertion. Deliberately NOT ream's
 * `HttpContext`: the middleware works on this structural shape, and naming the
 * framework class here would promise members it never passes.
 *
 * It stays a type parameter on {@link SsrConfig} for a host that drives the
 * renderer itself: `SsrConfig<MyContext>`.
 */
export type SsrRequestContext = PhotonMiddlewareContext;

/** Server rendering: off unless enabled, and then for which pages. */
export interface SsrConfig<Ctx = SsrRequestContext> {
	/** Server-render pages. Off by default. */
	enabled?: boolean;
	/**
	 * The entry point that renders a page on the server
	 * (default: 'resources/ssr.tsx').
	 *
	 * Compiled by Vite's own SSR loader in development; in production, the
	 * bundle built from it is loaded from {@link PhotonConfig.ssrBuildDir}.
	 */
	entrypoint?: string;
	/**
	 * Restrict SSR to these components, by list or by predicate.
	 *
	 * The predicate receives the HTTP context, then the component, so a
	 * decision can turn on the request — a header, the authenticated user, a
	 * feature flag. The context is undefined only for a render outside the
	 * HTTP pipeline. The renderer stays a singleton: the context is passed
	 * through per call and never stored on it.
	 */
	pages?:
		| string[]
		| ((ctx: Ctx | undefined, page: string) => boolean | Promise<boolean>);
}

export interface PhotonConfig<Ctx = SsrRequestContext> {
	/** Frontend framework. */
	framework: Framework;
	/** Path to the frontend entry point (e.g., 'resources/app.tsx'). */
	entryClient: string;
	/** Where the client build is written, on disk (default: 'public/build'). */
	buildDir?: string;
	/**
	 * The URL the client build is served from (default: '/build').
	 *
	 * Not derived from {@link buildDir}: that is a path on disk, and the static
	 * server strips its own root from it — `public/build/app.js` is served as
	 * `/build/app.js`. Using the path as the URL sent every page to
	 * `/public/build/…`, which 404'd, so nothing hydrated. Set both when the
	 * build moves, or when the assets come from a CDN.
	 */
	assetsUrl?: string;
	/**
	 * Where the server-rendering bundle is written (default: 'build/ssr').
	 *
	 * Outside anything the static server serves, and refused inside
	 * {@link buildDir} or `public/`: under the client build it was downloadable
	 * as `/build/ssr/ssr.js`, server code and all.
	 */
	ssrBuildDir?: string;
	/** Vite dev server URL (default: 'http://localhost:5173'). */
	viteDevUrl?: string;
	/**
	 * Serve pages through the Vite dev server: its scripts, no manifest, no
	 * asset versioning, a CSP that lets its websocket in, SSR compiled per
	 * render.
	 *
	 * Without it, the environment decides and fails closed: development only
	 * under `ream dev` (`REAM_DEV=true`) or when `NODE_ENV` names development
	 * or test (`dev`, `develop`, `testing`, … as ream reads them). An unset
	 * `NODE_ENV`, `prod` or `staging` is production — a deployment that never
	 * set it must not load its scripts from `localhost`.
	 */
	dev?: boolean;
	/**
	 * Application-wide default `<head>` metadata. Per-route values
	 * (decorator / `ctx.photon.meta()` / explicit `render()` arg) merge
	 * on top — last wins per leaf field.
	 */
	defaultMeta?: MetaTags;
	/** Server rendering. Off unless `ssr.enabled` is true. */
	ssr?: SsrConfig<Ctx>;
	/**
	 * Encrypt the history state of every page (default: false). A request
	 * turns it on or off for itself with `ctx.photon.encryptHistory()`.
	 */
	encryptHistory?: boolean;
	/**
	 * A fixed asset version. Without it, the version is a fingerprint of the
	 * Vite manifest.
	 */
	assetsVersion?: string | number;
	/**
	 * The application root, against which {@link buildDir} is resolved.
	 *
	 * Without it the build was looked up under `process.cwd()`, so an
	 * application started by systemd, from the root of a monorepo, or from
	 * anywhere but its own directory searched the wrong place — and then served
	 * an unhydrated shell rather than saying so. The provider supplies it from
	 * `app.makePath`, the way bay already does.
	 *
	 * Optional, because photon is agnostic: a host with no notion of an
	 * application root falls back to the working directory, as before.
	 */
	appRoot?: string;
	/**
	 * The HTML document a first visit is answered with (upstream `rootView`).
	 *
	 * A template name, rendered by the host's view engine as
	 * `ctx.view.render(name, data)` — or a function of the request returning
	 * one, so the shell can change per request (a locale, a theme). For a host
	 * with no view engine the function may instead return a
	 * {@link RootViewRenderer} that writes the document itself. Either way the
	 * template receives {@link RootViewData}: the page object (with `ssrHead` /
	 * `ssrBody` when server-rendered), photon's ready-made markup, and the view
	 * props passed to `render()`.
	 *
	 * Unset, photon writes its own minimal document.
	 */
	rootView?: string | ((ctx: Ctx | undefined) => string | RootViewRenderer);
}

/** What a root view is rendered with. */
export interface RootViewData {
	/** The view props passed to `ctx.photon.render()`. */
	[viewProp: string]: unknown;
	/** The page object, plus the server render's output when there is one. */
	page: PageProps & { ssrHead?: string[]; ssrBody?: string };
	/**
	 * Photon's markup, ready to place unescaped: `head` holds the meta tags,
	 * the SSR head and the stylesheets; `body` the `<div id="app">` mount, the
	 * page-data script and the entry scripts, each carrying the request's CSP
	 * nonce. A template that writes `head` in `<head>` and `body` in `<body>`
	 * needs nothing else.
	 */
	photon: { head: string; body: string; nonce?: string };
}

/** Writes a root view without a view engine. */
export type RootViewRenderer = (data: RootViewData) => string | Promise<string>;

/** What a request says of the page being built for it. */
interface BuildPageOptions {
	flags?: PageFlags | (() => Promise<PageFlags>);
	sharedKeys?: readonly string[];
	partial?: PropsRequest;
	requestContext?: SsrRequestContext;
}

/**
 * The page object the client hydrates from.
 *
 * It extends the resolver's protocol extras, so every instruction the resolver
 * can emit — deferred groups, merge labels, match keys — is part of the page
 * shape without being restated here.
 */
export interface PageProps extends PropsProtocolExtras, PageFlags {
	component: string;
	props: Record<string, unknown>;
	url: string;
	/**
	 * The asset fingerprint this page was built against.
	 *
	 * The client echoes it on its next request; when it no longer matches, the
	 * server answers 409 and the browser does a hard load. Without it in the
	 * page itself, a client that has only ever seen HTML has nothing to echo,
	 * and a deploy mid-session goes unnoticed until something breaks.
	 */
	version: string;
	/**
	 * The keys `share()` contributed, so the client can carry them across an
	 * instant visit instead of waiting for them again. Omitted when nothing is
	 * shared, which keeps an ordinary page's payload unchanged.
	 */
	sharedProps?: string[];
	/**
	 * The adapter that hydrates this page on the client. photon's own renderer
	 * writes `PhotonConfig.framework`; another renderer speaking the protocol
	 * names its own (aurora's is `aurora`), which its client mounts through
	 * `bootPage()`.
	 */
	framework: string;
}

export interface RenderResult {
	/** The full HTML string to send as response. */
	html: string;
	/** HTTP status code (default: 200). */
	status: number;
	/** HTTP headers to set. */
	headers: Record<string, string>;
}

interface ViteManifestEntry {
	file?: string;
	css?: string[];
	imports?: string[];
}

/** `NODE_ENV` spellings for development and test, as ream normalises them. */
const DEV_NODE_ENVS = new Set(["dev", "develop", "development"]);
const TEST_NODE_ENVS = new Set(["test", "testing"]);

/**
 * Whether the environment explicitly asks for the dev server: `ream dev`
 * says so with `REAM_DEV`, and a test run uses it as upstream's does. Anything
 * else — `NODE_ENV` unset included — is production.
 */
function runsInDevelopment(): boolean {
	if (process.env.REAM_DEV === "true") return true;
	const env = (process.env.NODE_ENV ?? "").toLowerCase();
	return DEV_NODE_ENVS.has(env) || TEST_NODE_ENVS.has(env);
}

/**
 * Photon Renderer — handles SSR and page data serialization.
 */
/**
 * What a server render gives back: the page's markup, alone or with tags for
 * `<head>`. Photon writes the `<div id="app">` around the body itself.
 */
export type SsrOutput = string | { head?: string[]; body: string };

/** What a server-rendering entry point has to provide. */
export interface SsrModule {
	render(page: PageProps): Promise<SsrOutput> | SsrOutput;
}

export class PhotonRenderer {
	#config: PhotonConfig;
	#ssrModule?: SsrModule;
	#manifest?: Record<string, unknown>;
	/** The entry's files, read from the manifest once: a page names the same ones. */
	#builtAssets?: { css: string[]; js: string[] };
	/** Memoised asset fingerprint — the manifest does not change at runtime. */
	#cachedVersion?: string;
	#isDev: boolean;
	#viteOrigin?: string;
	#devServer?: ViteDevServerLike;

	/**
	 * Install a server-rendering module directly, instead of loading one from
	 * the build output.
	 *
	 * `boot()` normally reads it from `ssr.entrypoint`, which needs a real build on
	 * disk. A host that already holds the module — and a test exercising the
	 * render path — hands it over here rather than reaching into the instance:
	 * the field is genuinely private, so there is nothing to reach into.
	 */
	useSsrModule(ssrModule: SsrModule): this {
		this.#ssrModule = ssrModule;
		return this;
	}

	/**
	 * Install the dev SSR compiler directly, instead of starting Vite.
	 *
	 * The same seam as {@link useSsrModule}, one layer down: a test wants the
	 * reload-per-render behaviour without a real Vite instance and a real
	 * project on disk, and a host that already runs Vite hands over the one it
	 * has rather than paying for a second module graph.
	 */
	useDevServer(server: ViteDevServerLike): this {
		this.#devServer = server;
		return this;
	}

	constructor(config: PhotonConfig) {
		this.#config = config;
		this.#isDev = config.dev ?? runsInDevelopment();
		if (this.#isDev) {
			this.#viteOrigin = getSafeOrigin(
				this.#config.viteDevUrl ?? "http://localhost:5173",
			);
		}
	}

	/**
	 * Wire server rendering in development.
	 *
	 * Production loads a BUILT bundle once; there is none in dev, and loading
	 * the source through Node would skip every transform the framework plugins
	 * apply (JSX, `.vue`, `.svelte`). Vite's own SSR loader is what applies
	 * them, so this starts one in middleware mode — it serves nothing itself,
	 * it only compiles.
	 *
	 * The module is fetched on EVERY render rather than cached: an edit to a
	 * page component has to show up without restarting the process, which is
	 * the whole reason dev differs from production here.
	 *
	 * Vite is an optional peer. Without it installed this returns quietly and
	 * `render()` emits the client-only shell, which is what dev did before —
	 * an app that never wanted server rendering in dev keeps working, and one
	 * that does installs the dependency it was always going to need.
	 */
	async #bootDev(): Promise<void> {
		// SSR off means no compiler: it would cost a module graph and a watcher
		// to produce nothing.
		if (this.#config.ssr?.enabled !== true) return;
		if (this.#devServer === undefined) {
			// Turned on with no entry on disk: every server render fails and
			// says why, rather than falling back to a shell nobody notices is
			// not server-rendered. No compiler is started for it.
			if (!(await this.#hasSsrEntry())) {
				const entrypoint = this.#ssrEntrypoint();
				this.#ssrModule = {
					render: () => {
						throw new E_PHOTON_SSR_LOAD_FAILED(
							`SSR is enabled but ${entrypoint} does not exist`,
							{
								help: "Create the SSR entry point, point ssr.entrypoint at it, or turn ssr.enabled off.",
							},
						);
					},
				};
				return;
			}
			const vite = await loadVite();
			if (vite === undefined) return;
			try {
				this.#devServer = await vite.createServer({
					root: path.resolve(this.#config.appRoot ?? process.cwd()),
					// `custom` keeps Vite from installing its own SPA fallback: the
					// application owns routing, Vite is here to compile.
					appType: "custom",
					server: { middlewareMode: true },
				});
			} catch (err) {
				// A broken vite.config is the app's problem to fix, but it must not
				// take the dev server down with it — say so and fall back to the
				// client-only shell.
				console.warn(
					`[photon] could not start the dev SSR compiler — rendering client-only. ${err instanceof Error ? err.message : String(err)}`,
				);
				return;
			}
		}
		const server = this.#devServer;
		this.#ssrModule = {
			render: async (page: PageProps): Promise<SsrOutput> => {
				const loaded = await server.ssrLoadModule(
					`/${this.#ssrEntrypoint().replace(/^\/+/, "")}`,
				);
				const render = pickRender(loaded);
				if (render === undefined) {
					throw new E_PHOTON_SSR_LOAD_FAILED(
						`${this.#ssrEntrypoint()} does not export a render() function`,
						{
							help: "Export `render(page)` from the SSR entry point, as its default export.",
						},
					);
				}
				return render(page);
			},
		};
	}

	/** Whether the configured SSR entry point exists under the project root. */
	async #hasSsrEntry(): Promise<boolean> {
		const root = path.resolve(this.#config.appRoot ?? process.cwd());
		try {
			await access(path.join(root, this.#ssrEntrypoint()));
			return true;
		} catch {
			return false;
		}
	}

	#ssrEntrypoint(): string {
		return this.#config.ssr?.entrypoint ?? "resources/ssr.tsx";
	}

	/**
	 * Release the dev SSR compiler.
	 *
	 * It holds a watcher and a module graph; leaving it running keeps the
	 * process alive after a shutdown signal, and leaks one per instance in a
	 * test file.
	 */
	async close(): Promise<void> {
		const server = this.#devServer;
		this.#devServer = undefined;
		if (server !== undefined) await server.close();
	}

	/**
	 * Initialize the renderer — load SSR module and manifest.
	 */
	async boot(): Promise<void> {
		if (this.#isDev) {
			await this.#bootDev();
			return;
		}

		// Production: load the built SSR module and manifest
		try {
			// The application's own root, not the directory the process happens
			// to have started in.
			const projectRoot = path.resolve(this.#config.appRoot ?? process.cwd());
			const absBuildDir = resolveSubdirectory(
				projectRoot,
				this.#config.buildDir ?? "public/build",
				"buildDir",
			);
			const absSsrBuildDir = resolveSubdirectory(
				projectRoot,
				this.#config.ssrBuildDir ?? "build/ssr",
				"ssrBuildDir",
			);
			for (const served of [absBuildDir, path.join(projectRoot, "public")]) {
				if (isWithin(served, absSsrBuildDir)) {
					throw new E_PHOTON_INVALID_CONFIG(
						`ssrBuildDir must not be inside ${path.relative(projectRoot, served)} — the static server would hand the server bundle to anyone who asks`,
						{
							help: "Build the SSR entry to a directory nothing serves, such as build/ssr.",
						},
					);
				}
			}
			if (!isAssetsUrl(this.#assetsUrl())) {
				throw new E_PHOTON_INVALID_CONFIG(
					"assetsUrl must be a root-relative path or an http(s) URL",
				);
			}
			const entryPattern = /^[\w./\-@#]+\.(tsx?|jsx?|vue|svelte)$/;
			const ssrEnabled = this.#config.ssr?.enabled === true;
			if (
				ssrEnabled &&
				(!entryPattern.test(this.#ssrEntrypoint()) ||
					this.#ssrEntrypoint().split("/").includes(".."))
			) {
				throw new E_PHOTON_INVALID_CONFIG(
					"ssr.entrypoint path is invalid or contains path traversal",
				);
			}
			if (
				!entryPattern.test(this.#config.entryClient) ||
				this.#config.entryClient.split("/").includes("..")
			) {
				throw new E_PHOTON_INVALID_CONFIG(
					"entryClient path is invalid or contains path traversal",
				);
			}
			// Manifest precheck — distinguishes "build never ran / not deployed"
			// from "build ran but SSR entry is broken" (the post-loadSsrModule
			// failure mode below). Distinct codes give operators distinct
			// recovery instructions in the docs catalog.
			// Vite 5+ writes the manifest to `<outDir>/.vite/manifest.json`;
			// older Vite (and `build.manifest: '<custom>'`) used the flat
			// `<outDir>/manifest.json`. Probe the modern location first, then
			// fall back, so the same Photon build works across Vite versions.
			const manifestCandidates = [
				path.join(absBuildDir, ".vite", "manifest.json"),
				path.join(absBuildDir, "manifest.json"),
			];
			let manifestPath: string | undefined;
			let lastAccessErr: unknown;
			for (const candidate of manifestCandidates) {
				try {
					await access(candidate);
					manifestPath = candidate;
					break;
				} catch (accessErr) {
					lastAccessErr = accessErr;
				}
			}
			if (manifestPath === undefined) {
				throw new E_PHOTON_MANIFEST_MISSING(
					`Vite manifest not accessible at ${manifestCandidates.join(" or ")}.`,
					{
						help: "Run `pnpm build` (or your project's build script) and verify your deployment ships the build output. If the file exists but the process can't read it, check filesystem permissions on the build directory.",
						context: { manifestCandidates, buildDir: absBuildDir },
						cause: lastAccessErr,
					},
				);
			}
			if (ssrEnabled) {
				this.#ssrModule = await loadSsrModule(
					absSsrBuildDir,
					this.#ssrEntrypoint(),
				);
			}
			// A manifest that is there but unreadable fails the boot. It used to
			// be skipped with a warning, and every page then pointed at a
			// `client.js` the build never wrote: a server that looked healthy and
			// served pages that never hydrated.
			let manifest: unknown;
			try {
				manifest = JSON.parse(await readFile(manifestPath, "utf8"));
			} catch (manifestErr) {
				throw new E_PHOTON_MANIFEST_INVALID(
					`Vite manifest at ${manifestPath} could not be read or parsed`,
					{
						help: "Rebuild the client and redeploy the whole build directory.",
						context: { manifestPath },
						cause: manifestErr,
					},
				);
			}
			if (!isManifest(manifest)) {
				throw new E_PHOTON_MANIFEST_INVALID(
					`Vite manifest at ${manifestPath} is not a manifest object`,
					{
						help: "Rebuild the client and redeploy the whole build directory.",
						context: { manifestPath },
					},
				);
			}
			this.#manifest = manifest;
			this.#builtAssets = undefined;
		} catch (err) {
			// Re-throw structured Photon errors unchanged so callers
			// see the precise code (E_PHOTON_INVALID_CONFIG /
			// E_PHOTON_MANIFEST_MISSING) instead of every prod-boot failure
			// collapsing into E_PHOTON_SSR_LOAD_FAILED.
			// Cross-realm fallback: if a duplicated `@c9up/photon` copy in the
			// SSR bundle (workspace dep duplication, worker thread, vm context)
			// throws its own Photon error, the `instanceof` check fails despite
			// the same shape — duck-type on the prefixed `code` field as a
			// belt-and-suspenders second guard.
			if (isPhotonError(err) || isPhotonErrorShaped(err)) throw err;
			throw new E_PHOTON_SSR_LOAD_FAILED(
				`Failed to load SSR module: ${err instanceof Error ? err.message : String(err)}`,
				{
					help: "Run `ream build` first to generate the SSR bundle.",
					cause: err,
				},
			);
		}
	}

	/**
	 * Render a page with SSR.
	 *
	 * First request: returns full HTML (SSR + hydration script).
	 * Subsequent navigation (X-Photon header): returns JSON props only.
	 */
	/**
	 * The asset version — a fingerprint of the built manifest.
	 *
	 * The client sends the version it was served with; when it no longer
	 * matches, the server answers 409 and the client does a hard reload so it
	 * picks up the new bundles. Without it, a deploy leaves open tabs fetching
	 * props for JavaScript they no longer have.
	 *
	 * `"1"` in development, where there is no manifest and the dev server
	 * already handles reloading. A fixed `assetsVersion` in the config wins
	 * over both.
	 */
	getVersion(): string {
		if (this.#config.assetsVersion !== undefined) {
			return String(this.#config.assetsVersion);
		}
		if (this.#cachedVersion !== undefined) return this.#cachedVersion;
		this.#cachedVersion =
			this.#manifest === undefined
				? "1"
				: createHash("md5")
						.update(JSON.stringify(this.#manifest))
						.digest("hex");
		return this.#cachedVersion;
	}

	/**
	 * Whether `component` is server-rendered.
	 *
	 * Off unless `ssr.enabled` is true; then narrowed by `ssr.pages`, by list
	 * or by predicate, and every page when there is no `pages`.
	 */
	async ssrEnabled(
		component: string,
		ctx?: SsrRequestContext,
	): Promise<boolean> {
		const ssr = this.#config.ssr;
		if (ssr?.enabled !== true) return false;
		if (typeof ssr.pages === "function") return ssr.pages(ctx, component);
		if (ssr.pages) return ssr.pages.includes(component);
		return true;
	}

	/**
	 * Build the page object the client receives (upstream `page()`): the props
	 * resolved against the partial request, when there is one, then serialized
	 * — the server component renders from what the client will hydrate from,
	 * `toJSON()` applied, never from live values that would hand it a model's
	 * hidden columns and a Date the client then sees as a string. Rescued
	 * deferred-prop errors are reported here, once per build.
	 */
	async buildPage(
		component: string,
		props: Record<string, unknown>,
		url: string,
		options: BuildPageOptions = {},
	): Promise<PageProps> {
		return this.#build(buildPageObject, component, props, url, options);
	}

	/**
	 * Answer a request with a page: the page object as JSON for a props request,
	 * the HTML document otherwise.
	 *
	 * @internal `ctx.photon.render()` is the way in.
	 */
	async answer(
		component: string,
		props: Record<string, unknown>,
		url: string,
		options: BuildPageOptions & {
			asJson: boolean;
			meta?: MetaTags;
			viewProps?: Record<string, unknown>;
		},
	): Promise<RenderResult> {
		if (options.asJson) {
			const page = await this.#build(
				buildLivePage,
				component,
				props,
				url,
				options,
			);
			return this.renderPageObject(page, options.meta);
		}
		// The server component and the root view are handed the page: they get
		// the copy. Without them the document only holds its text.
		const pageIsRead =
			this.#config.ssr?.enabled === true || this.#config.rootView !== undefined;
		const page = await this.#build(
			pageIsRead ? buildPageObject : buildLivePage,
			component,
			props,
			url,
			options,
		);
		return this.renderDocument(
			page,
			options.meta,
			options.requestContext,
			options.viewProps,
		);
	}

	async #build(
		build: typeof buildPageObject,
		component: string,
		props: Record<string, unknown>,
		url: string,
		options: BuildPageOptions,
	): Promise<PageProps> {
		// Unwrap the prop helpers on a first load too: it must see the same
		// values a partial reload would, and an `optional()` resolver must stay
		// uncalled here as well.
		const flags =
			typeof options.flags === "function"
				? await options.flags()
				: (options.flags ?? {});
		const built = await build(component, props, {
			url,
			version: this.getVersion(),
			framework: this.#config.framework,
			...(options.partial === undefined ? {} : { partial: options.partial }),
			...(options.sharedKeys === undefined
				? {}
				: { sharedKeys: options.sharedKeys }),
			flags,
		});
		reportRescued(built.rescuedErrors, options.requestContext);
		return built.page;
	}

	async render(
		component: string,
		props: Record<string, unknown> = {},
		url: string,
		meta?: MetaTags,
		flags: PageFlags = {},
		sharedKeys: readonly string[] = [],
		requestContext?: SsrRequestContext,
		viewProps?: Record<string, unknown>,
	): Promise<RenderResult> {
		return this.answer(component, props, url, {
			asJson: false,
			flags,
			sharedKeys,
			requestContext,
			meta,
			viewProps,
		});
	}

	/**
	 * Answer a first visit: server-render the page when SSR applies, then write
	 * the HTML document — through the configured root view, or photon's own.
	 */
	async renderDocument(
		page: PageProps,
		meta?: MetaTags,
		requestContext?: SsrRequestContext,
		viewProps: Record<string, unknown> = {},
	): Promise<RenderResult> {
		let ssr: { head: string[]; body: string } | undefined;
		if (
			this.#ssrModule &&
			(await this.ssrEnabled(page.component, requestContext))
		) {
			let output: unknown;
			try {
				output = await this.#ssrModule.render(page);
			} catch (err) {
				// Photon's own failure (the entry cannot be loaded) keeps its code.
				if (isPhotonError(err)) throw err;
				// The original stays on `cause`, for logs and `report()` only. `help`
				// is a fixed hint: ream's ExceptionHandler copies `help` into every
				// JSON error body, debug or not, so the SSR error's own text (hosts,
				// users, file paths) must never be put there.
				throw new E_PHOTON_SSR_RENDER_FAILED("Server-side rendering failed", {
					help: "Check the server logs: the error the SSR render threw is this error's cause.",
					cause: err,
				});
			}
			ssr = readSsrOutput(output);
			if (ssr === undefined) {
				throw new E_PHOTON_SSR_RENDER_FAILED(
					"SSR module returned neither a string nor { head, body }",
				);
			}
		}

		const pageDataJson = JSON.stringify(page);
		const assets = this.#getAssets();
		// A policy that names a nonce blocks every script without it — with
		// 'strict-dynamic', even the same-origin entry. Stamped on each tag.
		const nonce = resolveNonce(requestContext);
		const nonceAttr =
			nonce === undefined ? "" : ` nonce="${escapeAttr(nonce)}"`;
		const headTags = serializeMetaTags(
			mergeMeta(this.#config.defaultMeta, meta),
			nonce === undefined ? {} : { nonce },
		);

		const head = `${headTags ? `${headTags}\n  ` : ""}${ssr && ssr.head.length > 0 ? `${ssr.head.join("\n  ")}\n  ` : ""}${assets.css.map((href) => `<link rel="stylesheet" href="${escapeAttr(href)}">`).join("\n  ")}`;
		// The page object comes BEFORE the mount element, as upstream writes it:
		// nothing the application renders can precede it in the document.
		const body = `<script${nonceAttr} type="application/json" id="photon-data">${escapeScriptJson(pageDataJson)}</script>
  <div id="app"${ssr ? ' data-server-rendered="true"' : ""}>${ssr?.body ?? ""}</div>
  ${assets.js.map((src) => `<script${nonceAttr} type="module" src="${escapeAttr(src)}"></script>`).join("\n  ")}`;

		const html = await this.#renderRootView(
			{
				...viewProps,
				// After the view props, so a view prop named `page` or `photon`
				// cannot replace the page object or photon's markup. Upstream
				// spreads the view props last; letting a caller's value silently
				// replace the page the template mounts is not worth matching.
				page: ssr ? { ...page, ssrHead: ssr.head, ssrBody: ssr.body } : page,
				photon: { head, body, ...(nonce === undefined ? {} : { nonce }) },
			},
			requestContext,
		);

		return {
			html,
			status: 200,
			headers: {
				"content-type": "text/html; charset=utf-8",
				// The protective headers belong to the security layer (blackhole):
				// a copy of Photon's would replace its policy, its nonce, its
				// report-only mode and its DENY. Photon's own only fill what is
				// missing, for an app with no such layer.
				...missingSecurityHeaders(requestContext, {
					"content-security-policy": this.#buildCspHeader(),
					"x-content-type-options": "nosniff",
					"x-frame-options": "SAMEORIGIN",
				}),
			},
		};
	}

	/** The document, through the configured root view or photon's own. */
	async #renderRootView(
		data: RootViewData,
		requestContext: SsrRequestContext | undefined,
	): Promise<string> {
		const rootView = this.#config.rootView;
		if (rootView === undefined) return defaultRootView(data);
		const chosen =
			typeof rootView === "function" ? rootView(requestContext) : rootView;
		if (typeof chosen === "function") return chosen(data);
		const view = Reflect.get(Object(requestContext), "view");
		const render =
			typeof view === "object" && view !== null
				? Reflect.get(view, "render")
				: undefined;
		if (typeof render !== "function") {
			throw new E_PHOTON_INVALID_CONFIG(
				`rootView names the template "${chosen}", but the request has no view engine to render it`,
				{
					help: "Install a view engine that sets ctx.view (@c9up/inker does), or make rootView return a function that writes the document.",
				},
			);
		}
		const html: unknown = await Reflect.apply(render, view, [chosen, data]);
		return String(html);
	}

	/**
	 * Answer a props request (`X-Photon`) with the page object as JSON, the
	 * request's `<head>` data beside it.
	 */
	renderPageObject(page: PageProps, meta?: MetaTags): RenderResult {
		const { component, props, url, ...rest } = page;
		return this.renderProps(component, props, url, meta, rest);
	}

	/**
	 * Render props-only response for SPA navigation.
	 *
	 * The `meta` payload is the same `MetaTags` shape used for SSR head
	 * serialization, merged with `defaultMeta` so the client can apply it
	 * to `document.title` / `<meta>` tags without needing config access.
	 * Without this, `@Meta`, `ctx.photon.meta()` and `defaultMeta` would
	 * only land on the first page load; SPA navigations would leave the
	 * head stale.
	 */
	renderProps(
		component: string,
		props: Record<string, unknown>,
		url: string,
		meta?: MetaTags,
		/** Protocol extras from the resolver — what the client must come back
		 * for, and what it should combine rather than replace. */
		extras?: PropsProtocolExtras & PageFlags & { sharedProps?: string[] },
	): RenderResult {
		const finalMeta = mergeMeta(this.#config.defaultMeta, meta);
		const hasMeta =
			finalMeta &&
			(finalMeta.title !== undefined ||
				finalMeta.description !== undefined ||
				finalMeta.canonical !== undefined ||
				finalMeta.robots !== undefined ||
				(finalMeta.keywords?.length ?? 0) > 0 ||
				finalMeta.og !== undefined ||
				finalMeta.twitter !== undefined ||
				(finalMeta.custom?.length ?? 0) > 0 ||
				finalMeta.jsonLd !== undefined);
		return {
			html: JSON.stringify({
				component,
				props,
				url,
				framework: this.#config.framework,
				version: this.getVersion(),
				...(hasMeta ? { meta: finalMeta } : {}),
				...extras,
			}),
			status: 200,
			headers: {
				"content-type": "application/json",
				"x-photon": "true",
			},
		};
	}

	/** Whether every page's history state is encrypted unless a request says otherwise. */
	encryptsHistory(): boolean {
		return this.#config.encryptHistory ?? false;
	}

	/**
	 * Get the framework adapter name.
	 */
	getFramework(): Framework {
		return this.#config.framework;
	}

	#getAssets(): { css: string[]; js: string[] } {
		if (this.#isDev) {
			const viteUrl = this.#viteOrigin ?? "http://localhost:5173";
			return {
				css: [],
				js: [
					`${viteUrl}/@vite/client`,
					`${viteUrl}/${this.#config.entryClient}`,
				],
			};
		}

		if (!this.#manifest) {
			return { css: [], js: [`${this.#assetsUrl()}/client.js`] };
		}
		this.#builtAssets ??= this.#readBuiltAssets(this.#manifest);
		return this.#builtAssets;
	}

	/** What the production build wrote for the entry, and for what it imports. */
	#readBuiltAssets(manifest: Record<string, unknown>): {
		css: string[];
		js: string[];
	} {
		const base = this.#assetsUrl();
		const entry = resolveManifestEntry(manifest, this.#config.entryClient);
		if (entry) {
			const js = collectManifestAssets(manifest, this.#config.entryClient, "js")
				.map((f) => `${base}/${f}`)
				.filter((u) => isSafeUrl(u) && !u.includes(".."));
			const css = collectManifestAssets(
				manifest,
				this.#config.entryClient,
				"css",
			)
				.map((f) => `${base}/${f}`)
				.filter((u) => isSafeUrl(u) && !u.includes(".."));
			return { css, js };
		}

		// Backward-compatible fallback for older manifest shapes.
		const css = Object.entries(manifest)
			.filter(([key]) => key.endsWith(".css"))
			.flatMap(([, files]) => (Array.isArray(files) ? stringsOf(files) : []))
			.map((f) => `${base}/${f}`)
			.filter((u) => isSafeUrl(u) && !u.includes(".."));

		const js = Object.entries(manifest)
			.filter(
				([key]) =>
					key.endsWith(".js") || key.endsWith(".tsx") || key.endsWith(".vue"),
			)
			.flatMap(([, files]) => (Array.isArray(files) ? stringsOf(files) : []))
			.map((f) => `${base}/${f}`)
			.filter((u) => isSafeUrl(u) && !u.includes(".."));

		return { css, js };
	}

	/** The URL prefix of the client build, without a trailing slash. */
	#assetsUrl(): string {
		return (this.#config.assetsUrl ?? "/build").replace(/\/+$/, "");
	}

	#buildCspHeader(): string {
		if (this.#isDev && this.#viteOrigin) {
			return [
				"default-src 'self'",
				`script-src 'self' ${this.#viteOrigin}`,
				`connect-src 'self' ${this.#viteOrigin} ws: wss:`,
				`style-src 'self' ${this.#viteOrigin} 'unsafe-inline'`,
				"object-src 'none'",
			].join("; ");
		}
		return "default-src 'self'; script-src 'self'; object-src 'none'";
	}
}

/**
 * Escape JSON for safe embedding in a <script type="application/json"> block.
 * Uses Unicode escapes so JSON.parse() on the client still works.
 */
function escapeScriptJson(json: string): string {
	let escaped = json;
	// Looking for one character is far quicker than matching a set of them, and
	// most pages hold few of these or none.
	for (const [character, replacement] of SCRIPT_JSON_ESCAPES) {
		if (escaped.includes(character))
			escaped = escaped.replaceAll(character, replacement);
	}
	return escaped;
}

const SCRIPT_JSON_ESCAPES = [
	["<", "\\u003c"],
	[">", "\\u003e"],
	["&", "\\u0026"],
	["\u2028", "\\u2028"],
	["\u2029", "\\u2029"],
] as const;

/** Escape a string for safe use in an HTML attribute. */
function escapeAttr(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/**
 * Duck-type guard for cross-realm Photon errors. When the SSR
 * bundle dynamic-imports a duplicated `@c9up/photon` (workspace dep dup,
 * worker thread, vm context), `instanceof` returns false despite
 * matching shape. The prefixed `PHOTON_*` `code` field is the durable marker.
 */
function isPhotonErrorShaped(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	if (!("code" in err)) return false;
	const { code } = err;
	// `E_PHOTON_` is the code prefix; the bare `PHOTON_` form is what earlier
	// releases emitted. Both are recognised, so an error crossing a realm
	// boundary — a duplicated SSR bundle, a worker, a VM context — keeps its
	// own code, context and cause instead of being rewrapped as a generic one.
	return (
		typeof code === "string" &&
		(code.startsWith("E_PHOTON_") || code.startsWith("PHOTON_"))
	);
}

/** Return true if the URL is safe for use in src/href attributes. */
function isSafeUrl(url: string): boolean {
	return (
		url.startsWith("/") ||
		url.startsWith("http://") ||
		url.startsWith("https://")
	);
}

/**
 * `dir` resolved against `projectRoot`, refused unless it is strictly inside it.
 *
 * `path.resolve` already normalises `..` segments, but a directory that EQUALS
 * the root (`""`, `"."`, `"public/.."`) yields an empty relative path and would
 * sneak past a naive `startsWith("..")` check — refused alongside escapes and
 * absolute paths.
 */
function resolveSubdirectory(
	projectRoot: string,
	dir: string,
	option: string,
): string {
	const abs = path.resolve(projectRoot, dir);
	if (!isWithin(projectRoot, abs)) {
		throw new E_PHOTON_INVALID_CONFIG(
			`${option} must be a subdirectory of the project root`,
		);
	}
	return abs;
}

/** Whether `child` is strictly inside `parent`. */
function isWithin(parent: string, child: string): boolean {
	const rel = path.normalize(path.relative(parent, child));
	return (
		rel !== "" && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel)
	);
}

/** A root-relative path (not `//host`) or an absolute http(s) URL. */
/**
 * A root-relative path or an http(s) URL, judged as a browser parses it: a
 * path that a browser reads as another host (`//host`, `/\host`, a tab or
 * newline inside the slashes) is refused like the protocol-relative URL it
 * becomes.
 */
function isAssetsUrl(url: string): boolean {
	if (url === "") return true;
	if (url.startsWith("/")) {
		return parsesTo(url, ASSETS_URL_PROBE)?.host === ASSETS_URL_PROBE_HOST;
	}
	const parsed = parsesTo(url);
	return (
		parsed !== undefined &&
		(parsed.protocol === "http:" || parsed.protocol === "https:") &&
		parsed.host !== ""
	);
}

const ASSETS_URL_PROBE_HOST = "origin.invalid";
const ASSETS_URL_PROBE = `http://${ASSETS_URL_PROBE_HOST}`;

function parsesTo(url: string, base?: string): URL | undefined {
	try {
		return new URL(url, base);
	} catch {
		return undefined;
	}
}

/**
 * A manifest object. Its values are read field by field where they are used
 * (`readManifestEntry`, `stringsOf`): a hand-edited or truncated manifest
 * must not put `[object Object]` into a script URL.
 */
function isManifest(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function loadSsrModule(
	absSsrBuildDir: string,
	entrypoint: string,
): Promise<SsrModule> {
	const parsed = path.parse(entrypoint);
	const candidates = [
		path.join(absSsrBuildDir, "ssr.js"),
		path.join(absSsrBuildDir, `${parsed.name}.js`),
	];
	const seen = new Set<string>();
	let lastImportError: unknown;

	for (const candidate of candidates) {
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		try {
			const mod: Record<string, unknown> = await import(
				pathToFileURL(candidate).href
			);
			const render = pickRender(mod);
			if (render !== undefined) return { render };
		} catch (err) {
			// A genuine "file not found" just means try the next candidate. Any
			// other failure means the bundle exists but threw at import time
			// (syntax error, a throwing transitive dependency, a side-effect that
			// throws) — keep it so we don't misreport it as "not found" and lose
			// the stack, matching the cause-preserving handling used in boot().
			if (!isModuleNotFound(err)) lastImportError = err;
		}
	}

	if (lastImportError !== undefined) {
		throw new E_PHOTON_SSR_LOAD_FAILED(
			"SSR module exists but threw while importing",
			{
				help:
					lastImportError instanceof Error
						? lastImportError.message
						: String(lastImportError),
				cause: lastImportError,
				context: { candidates },
			},
		);
	}

	throw new E_PHOTON_SSR_LOAD_FAILED(
		"SSR module not found or missing render() export",
		{ context: { candidates } },
	);
}

/** True for an ESM "module/file not found" import failure (vs a module that threw). */
function isModuleNotFound(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const code: unknown = Reflect.get(err, "code");
	return code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT";
}

function getSafeOrigin(url: string): string | undefined {
	try {
		return new URL(url).origin;
	} catch {
		return undefined;
	}
}

function normalizeManifestKey(key: string): string {
	return key.replace(/^[./]+/, "");
}

function resolveManifestEntry(
	manifest: Record<string, unknown>,
	entryClient: string,
): ViteManifestEntry | undefined {
	const normalized = normalizeManifestKey(entryClient);
	for (const [key, value] of Object.entries(manifest)) {
		if (normalizeManifestKey(key) !== normalized) continue;
		const entry = readManifestEntry(value);
		if (entry !== undefined) return entry;
	}
	return undefined;
}

/** A manifest entry, each field kept only when it holds what Vite writes. */
function readManifestEntry(value: unknown): ViteManifestEntry | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const file: unknown = Reflect.get(value, "file");
	const css: unknown = Reflect.get(value, "css");
	const imports: unknown = Reflect.get(value, "imports");
	return {
		...(typeof file === "string" ? { file } : {}),
		css: Array.isArray(css) ? stringsOf(css) : [],
		imports: Array.isArray(imports) ? stringsOf(imports) : [],
	};
}

/** The strings of a list, anything else in it dropped. */
function stringsOf(list: readonly unknown[]): string[] {
	return list.filter((item): item is string => typeof item === "string");
}

function collectManifestAssets(
	manifest: Record<string, unknown>,
	entryClient: string,
	type: "js" | "css",
): string[] {
	const out: string[] = [];
	const visited = new Set<string>();

	const visit = (key: string): void => {
		const match = Object.entries(manifest).find(
			([k]) => normalizeManifestKey(k) === normalizeManifestKey(key),
		);
		if (!match) return;
		const [actualKey, raw] = match;
		const value = readManifestEntry(raw);
		if (visited.has(actualKey) || value === undefined) return;
		visited.add(actualKey);

		if (type === "js") {
			if (value.file) out.push(value.file);
		} else {
			out.push(...(value.css ?? []));
		}
		for (const imp of value.imports ?? []) visit(imp);
	};

	visit(entryClient);
	return [...new Set(out)];
}

/** The slice of Vite's dev server this needs, so a fake can stand in for it. */
export interface ViteDevServerLike {
	ssrLoadModule(url: string): Promise<Record<string, unknown>>;
	close(): Promise<void>;
}

/** The slice of Vite's module entry point this needs. */
interface ViteLike {
	createServer(options: {
		root: string;
		appType: "custom";
		server: { middlewareMode: true };
	}): Promise<ViteDevServerLike>;
}

/**
 * Import Vite, or answer `undefined` when it is not installed.
 *
 * The specifier is built rather than written literally so a bundler treats it
 * as external instead of trying to follow an optional peer into the graph.
 */
async function loadVite(): Promise<ViteLike | undefined> {
	try {
		const mod: unknown = await import(/* @vite-ignore */ "vite");
		return isViteLike(mod) ? mod : undefined;
	} catch {
		return undefined;
	}
}

function isViteLike(value: unknown): value is ViteLike {
	return (
		typeof value === "object" &&
		value !== null &&
		"createServer" in value &&
		typeof value.createServer === "function"
	);
}

/** The server render and the head tags it gave, or undefined for anything else. */
function readSsrOutput(
	output: unknown,
): { head: string[]; body: string } | undefined {
	if (typeof output === "string") return { head: [], body: output };
	if (typeof output !== "object" || output === null) return undefined;
	const body: unknown = Reflect.get(output, "body");
	const head: unknown = Reflect.get(output, "head");
	if (typeof body !== "string") return undefined;
	if (head === undefined) return { head: [], body };
	if (Array.isArray(head) && head.every((tag) => typeof tag === "string")) {
		return { head, body };
	}
	return undefined;
}

/**
 * The render function, wherever the entry point put it: the default export,
 * a named `render`, or a `render` on a default object.
 */
function pickRender(
	loaded: Record<string, unknown>,
): ((page: PageProps) => Promise<SsrOutput> | SsrOutput) | undefined {
	if (typeof loaded.default === "function") {
		const render = loaded.default;
		return (page) => render(page);
	}
	if (typeof loaded.render === "function") {
		const render = loaded.render;
		return (page) => render(page);
	}
	const fallback = loaded.default;
	if (
		typeof fallback === "object" &&
		fallback !== null &&
		"render" in fallback &&
		typeof fallback.render === "function"
	) {
		const render = fallback.render;
		return (page) => render(page);
	}
	return undefined;
}

/**
 * Photon's own document, when the application configures no root view: the
 * minimum a page needs, the markup {@link RootViewData.photon} carries.
 */
function defaultRootView(data: RootViewData): string {
	return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${data.photon.head}
</head>
<body>
  ${data.photon.body}
</body>
</html>`;
}
