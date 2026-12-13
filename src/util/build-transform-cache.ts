import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import type { satteri } from "@astrojs/markdown-satteri";
import type { AstroIntegration } from "astro";
import type { Plugin as VitePlugin } from "vite";

const CACHE_FORMAT_VERSION = 1;
const CACHE_FILENAME = "transform-cache.v8";

interface PersistedCache {
	version: number;
	envHash: string;
	entries: Map<string, unknown>;
}

function hashFileIfExists(
	hash: ReturnType<typeof createHash>,
	filePath: string,
) {
	if (!fs.existsSync(filePath)) return;
	hash.update(filePath);
	hash.update("\0");
	hash.update(fs.readFileSync(filePath));
	hash.update("\0");
}

function hashDirFiles(hash: ReturnType<typeof createHash>, dirPath: string) {
	if (!fs.existsSync(dirPath)) return;
	const entries = fs.readdirSync(dirPath, { withFileTypes: true });
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const full = path.join(dirPath, entry.name);
		if (entry.isDirectory()) {
			hashDirFiles(hash, full);
		} else if (entry.isFile()) {
			hashFileIfExists(hash, full);
		}
	}
}

function computeEnvHash(rootDir: string): string {
	const hash = createHash("sha256");
	hashFileIfExists(hash, path.join(rootDir, "package.json"));
	hashFileIfExists(hash, path.join(rootDir, "pnpm-lock.yaml"));
	hashFileIfExists(hash, path.join(rootDir, "astro.config.ts"));
	hashFileIfExists(
		hash,
		path.join(rootDir, "src/util/build-transform-cache.ts"),
	);
	hashFileIfExists(hash, path.join(rootDir, "src/util/external-link-arrow.ts"));
	hashDirFiles(hash, path.join(rootDir, "src/plugins"));
	hashDirFiles(hash, path.join(rootDir, "src/icons"));
	return hash.digest("hex");
}

function hashKey(parts: readonly string[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		hash.update(part);
		hash.update("\0");
	}
	return hash.digest("base64url");
}

/**
 * Persistent content-addressed cache for pure Markdown/MDX/source transforms,
 * stored in `node_modules/.astro/transform-cache.v8` so it rides along with
 * Astro's incremental build cache across CI runs.
 */
export class BuildTransformCache {
	readonly #cacheFile: string;
	readonly #envHash: string;
	#loaded = false;
	#entries = new Map<string, unknown>();
	readonly #accessed = new Set<string>();
	#dirty = false;
	#hits = 0;
	#misses = 0;

	constructor(rootDir: string) {
		this.#cacheFile = path.join(rootDir, "node_modules/.astro", CACHE_FILENAME);
		this.#envHash = computeEnvHash(rootDir);
	}

	#ensureLoaded() {
		if (this.#loaded) return;
		this.#loaded = true;
		try {
			const buf = fs.readFileSync(this.#cacheFile);
			const parsed = v8.deserialize(buf) as Partial<PersistedCache>;
			if (
				parsed.version === CACHE_FORMAT_VERSION &&
				parsed.envHash === this.#envHash &&
				parsed.entries instanceof Map
			) {
				this.#entries = parsed.entries;
			}
		} catch {
			// Cold cache or unreadable file — start fresh.
		}
	}

	get<T>(parts: readonly string[]): T | undefined {
		this.#ensureLoaded();
		const key = hashKey(parts);
		if (this.#entries.has(key)) {
			this.#accessed.add(key);
			this.#hits++;
			return this.#entries.get(key) as T;
		}
		this.#misses++;
		return undefined;
	}

	set(parts: readonly string[], value: unknown): void {
		this.#ensureLoaded();
		const key = hashKey(parts);
		this.#entries.set(key, value);
		this.#accessed.add(key);
		this.#dirty = true;
	}

	/**
	 * Flush entries to disk. When `prune` is true (default), entries not
	 * referenced during this build are dropped so the cache stays bounded.
	 */
	flush(prune = true): void {
		if (!this.#loaded) return;
		if (this.#accessed.size === 0) return;

		const pruned = prune && this.#accessed.size !== this.#entries.size;
		if (!this.#dirty && !pruned) return;

		let nextEntries: Map<string, unknown>;
		if (prune) {
			nextEntries = new Map<string, unknown>();
			for (const key of this.#accessed) {
				if (this.#entries.has(key)) {
					nextEntries.set(key, this.#entries.get(key));
				}
			}
		} else {
			nextEntries = this.#entries;
		}

		const payload: PersistedCache = {
			version: CACHE_FORMAT_VERSION,
			envHash: this.#envHash,
			entries: nextEntries,
		};

		fs.mkdirSync(path.dirname(this.#cacheFile), { recursive: true });
		const tmpFile = `${this.#cacheFile}.${process.pid}.tmp`;
		fs.writeFileSync(tmpFile, v8.serialize(payload));
		fs.renameSync(tmpFile, this.#cacheFile);
		this.#entries = nextEntries;
		this.#dirty = false;
	}

	stats(): { hits: number; misses: number; size: number } {
		return {
			hits: this.#hits,
			misses: this.#misses,
			size: this.#accessed.size,
		};
	}
}

/**
 * Wrap a Sätteri processor in-place (preserving `name: "satteri"` and mutable
 * `options`) so `createRenderer().render()` (used during content sync for
 * Markdown rendering & heading extraction) reuses cached outputs across builds.
 */
export function wrapSatteriProcessorWithCache(
	processor: ReturnType<typeof satteri>,
	cache: BuildTransformCache,
): ReturnType<typeof satteri> {
	const origCreateRenderer = processor.createRenderer.bind(processor);

	processor.createRenderer = async (shared) => {
		let rendererPromise: ReturnType<typeof origCreateRenderer> | undefined;
		const getRenderer = () => {
			rendererPromise ??= origCreateRenderer(shared);
			return rendererPromise;
		};
		return {
			async render(content, renderOpts) {
				const keyParts = [
					"satteri-md",
					renderOpts?.fileURL ? String(renderOpts.fileURL) : "",
					content,
					renderOpts?.frontmatter
						? v8.serialize(renderOpts.frontmatter).toString("base64")
						: "",
				];
				const cached =
					cache.get<
						Awaited<
							ReturnType<
								Awaited<ReturnType<typeof origCreateRenderer>>["render"]
							>
						>
					>(keyParts);
				if (cached !== undefined) return cached;
				const renderer = await getRenderer();
				const result = await renderer.render(content, renderOpts);
				cache.set(keyParts, result);
				return result;
			},
		};
	};

	return processor;
}

const wrappedPlugins = new WeakSet<object>();

function wrapPluginTransform(
	plugin: VitePlugin,
	wrapper: (
		orig: (
			this: unknown,
			code: string,
			id: string,
			options?: unknown,
		) => unknown,
	) => (this: unknown, code: string, id: string, options?: unknown) => unknown,
) {
	if (!plugin.transform || wrappedPlugins.has(plugin)) return;
	wrappedPlugins.add(plugin);
	if (typeof plugin.transform === "function") {
		plugin.transform = wrapper(
			plugin.transform as (
				this: unknown,
				code: string,
				id: string,
				options?: unknown,
			) => unknown,
		) as VitePlugin["transform"];
	} else if (
		typeof plugin.transform === "object" &&
		typeof plugin.transform.handler === "function"
	) {
		plugin.transform.handler = wrapper(
			plugin.transform.handler as (
				this: unknown,
				code: string,
				id: string,
				options?: unknown,
			) => unknown,
		) as typeof plugin.transform.handler;
	}
}

/**
 * Vite plugin that wraps pure, expensive MDX transforms
 * (`nimbus-docs:markdown-source` and `@mdx-js/rolldown`) with the persistent
 * cache so unchanged `.mdx` files skip authored-link normalization, Sätteri
 * MDX compilation, and Shiki syntax highlighting on incremental builds.
 */
export function createTransformCacheVitePlugin(
	cache: BuildTransformCache,
): VitePlugin {
	return {
		name: "cf:transform-cache",
		configResolved(resolved) {
			const sourcemapFlag = resolved.build.sourcemap ? "1" : "0";

			const nimbusSource = resolved.plugins.find(
				(p) => p.name === "nimbus-docs:markdown-source",
			);
			if (nimbusSource) {
				wrapPluginTransform(nimbusSource, (orig) => {
					return async function (code, id, options) {
						if (!id.endsWith(".mdx") || id.includes("\0") || id.includes("?")) {
							return null;
						}
						const keyParts = ["nimbus-source", id, code];
						const cached = cache.get<
							{ code: string; map: null } | null | undefined
						>(keyParts);
						if (cached !== undefined) return cached;
						const result = await orig.call(this, code, id, options);
						if (result === null || result === undefined) {
							cache.set(keyParts, null);
							return result;
						}
						if (typeof result === "object" && "code" in result) {
							const outCode = (result as { code?: string }).code ?? code;
							if (outCode === code) {
								cache.set(keyParts, null);
								return null;
							}
							const normalized = {
								code: outCode,
								map: null,
							};
							cache.set(keyParts, normalized);
							return normalized;
						}
						return result;
					};
				});
			}

			const mdxPlugin = resolved.plugins.find(
				(p) => p.name === "@mdx-js/rolldown",
			);
			if (mdxPlugin) {
				wrapPluginTransform(mdxPlugin, (orig) => {
					return async function (code, id, options) {
						if (!id.endsWith(".mdx")) {
							return orig.call(this, code, id, options);
						}
						const keyParts = ["mdx-rolldown", sourcemapFlag, id, code];
						const cached = cache.get<
							| {
									code: string;
									map: unknown;
									meta?: { astro?: unknown; vite?: unknown };
							  }
							| undefined
						>(keyParts);
						if (cached !== undefined) {
							return {
								code: cached.code,
								map: cached.map,
								meta: cached.meta ? structuredClone(cached.meta) : undefined,
							};
						}
						const result = (await orig.call(this, code, id, options)) as
							| {
									code: string;
									map?: unknown;
									meta?: { astro?: unknown; vite?: unknown };
							  }
							| null
							| undefined;
						if (result && typeof result === "object" && "code" in result) {
							cache.set(keyParts, {
								code: result.code,
								map: result.map ?? null,
								meta: result.meta ? structuredClone(result.meta) : undefined,
							});
						}
						return result;
					};
				});
			}

			const iconsPlugin = resolved.plugins.find(
				(p) => p.name === "nimbus-docs:virtual-icons",
			);
			if (
				iconsPlugin &&
				typeof iconsPlugin.load === "function" &&
				!wrappedPlugins.has(iconsPlugin)
			) {
				wrappedPlugins.add(iconsPlugin);
				const origLoad = iconsPlugin.load;
				iconsPlugin.load = async function (id, options) {
					if (!id.includes("virtual:nimbus/icons")) {
						return origLoad.call(this, id, options);
					}
					const keyParts = ["nimbus-virtual-icons", id];
					const cached = cache.get<string | undefined>(keyParts);
					if (cached !== undefined) return cached;
					const result = await origLoad.call(this, id, options);
					if (typeof result === "string") {
						cache.set(keyParts, result);
					}
					return result;
				};
			}
		},
	};
}

/** Astro integration that flushes the transform cache once the build completes. */
export function createTransformCacheIntegration(
	cache: BuildTransformCache,
	shouldPrune: () => boolean = () => true,
): AstroIntegration {
	return {
		name: "cf:transform-cache-flush",
		hooks: {
			"astro:build:done": ({ logger }) => {
				cache.flush(shouldPrune());
				const { hits, misses, size } = cache.stats();
				logger.info(
					`transform cache: ${hits} hits, ${misses} misses (${size} entries)`,
				);
			},
		},
	};
}
