/**
 * entryToString — render a content-collection entry to an HTML string.
 *
 * CF source: cloudflare-docs/src/util/container.ts
 *
 * Used only by the `individual_page` changelog path (ProductReleaseNotes +
 * the RSS route), where a release-notes entry points at a full docs page and
 * that page's rendered body is inlined. None of the YAML in this app uses
 * `individual_page` today, so this is contract-fidelity plumbing: it keeps
 * the upstream behaviour available the moment such an entry is added.
 *
 * If a renderer is already attached (`entry.rendered.html`) it's returned
 * directly; otherwise the entry is rendered through an experimental Astro
 * container with the MDX + React server renderers (the two this app ships).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { threadId } from "node:worker_threads";
import { experimental_AstroContainer } from "astro/container";
import reactRenderer from "@astrojs/react/server.js";
import mdxRenderer from "@astrojs/mdx/server.js";
import { render, type CollectionEntry } from "astro:content";
import { components } from "~/mdx-components";

const RSS_CACHE_VERSION = 1;
const RSS_CACHE_FILE = path.resolve(
	process.cwd(),
	"node_modules/.astro/rss-html-cache.v8",
);

let rssCacheLoaded = false;
let rssCacheEntries = new Map<string, string>();
const rssDeltaEntries = new Map<string, string>();
let rssFlushRegistered = false;

function getRssCacheKey(
	entry: CollectionEntry<"docs" | "changelog">,
): string | null {
	if (process.env.INCREMENTAL_BUILD !== "true") return null;
	if (!process.env.CF_DOCS_CODE_HASH) return null;
	if (!entry.digest) return null;
	// Entries rendering shared `<Render>` partials depend on `src/content/partials/`
	// in addition to their own source digest.
	if (entry.body?.includes("<Render")) {
		const partialsHash = process.env.CF_DOCS_PARTIALS_HASH;
		if (!partialsHash) return null;
		return `${entry.collection}:${entry.id}:${entry.digest}:p=${partialsHash}`;
	}
	return `${entry.collection}:${entry.id}:${entry.digest}`;
}

function ensureRssCacheLoaded(): void {
	if (rssCacheLoaded) return;
	rssCacheLoaded = true;
	const expectedCodeHash = process.env.CF_DOCS_CODE_HASH;
	if (!expectedCodeHash) return;
	try {
		const parsed = v8.deserialize(fs.readFileSync(RSS_CACHE_FILE)) as {
			version?: number;
			codeHash?: string;
			entries?: Map<string, string>;
		};
		if (
			parsed.version === RSS_CACHE_VERSION &&
			parsed.codeHash === expectedCodeHash &&
			parsed.entries instanceof Map
		) {
			rssCacheEntries = parsed.entries;
		}
	} catch {
		// Cold cache or missing file — start empty.
	}
}

export function flushRssHtmlCache(): void {
	if (rssDeltaEntries.size === 0) return;
	try {
		const dir = path.dirname(RSS_CACHE_FILE);
		fs.mkdirSync(dir, { recursive: true });
		const deltaFile = path.join(
			dir,
			`rss-html-delta-${process.pid}-${threadId}.v8`,
		);
		const tmp = `${deltaFile}.tmp`;
		fs.writeFileSync(tmp, v8.serialize(rssDeltaEntries));
		fs.renameSync(tmp, deltaFile);
	} catch {
		// Non-fatal: cache write failure only skips caching for next build.
	}
}

function recordRssHtml(key: string, html: string): void {
	rssCacheEntries.set(key, html);
	rssDeltaEntries.set(key, html);
	if (!rssFlushRegistered) {
		rssFlushRegistered = true;
		process.once("beforeExit", flushRssHtmlCache);
		process.once("exit", flushRssHtmlCache);
	}
}

/**
 * Cache key for a whole static RSS feed (e.g. `/changelog/rss/index.xml`).
 * Static API routes have no `getStaticPaths()` `cacheKey`, so Astro always
 * invokes them on incremental builds; caching the serialized XML in
 * `rss-html-cache.v8` avoids re-running `absolutizeUrls` + `@astrojs/rss`
 * across all ~1,540 entries when no changelog entry changed.
 */
export function buildRssFeedCacheKey(
	feedId: string,
	notes: readonly CollectionEntry<"changelog">[],
): string | null {
	if (process.env.INCREMENTAL_BUILD !== "true") return null;
	if (!process.env.CF_DOCS_CODE_HASH) return null;
	const partialsHash = process.env.CF_DOCS_PARTIALS_HASH;
	if (!partialsHash) return null;
	// Production builds resolve `liveUpdates` from full git history; skip feed
	// caching on production if any note has `updates`, and include UTC day so
	// future-dated entries/updates roll over on the right day.
	const env = process.env.DEPLOYMENT_ENV ?? "preview";
	const todayUtc = new Date().toISOString().slice(0, 10);
	const hash = createHash("sha256");
	hash.update(feedId);
	hash.update("\0");
	hash.update(env);
	hash.update("\0");
	hash.update(todayUtc);
	hash.update("\0");
	hash.update(partialsHash);
	hash.update("\0");
	for (const note of notes) {
		if (env === "production" && note.data.updates.length > 0) return null;
		hash.update(note.id);
		hash.update(":");
		hash.update(String(note.digest ?? ""));
		hash.update("\n");
	}
	return `feed:${feedId}:${hash.digest("hex").slice(0, 24)}`;
}

export function getCachedRssFeedXml(key: string | null): string | undefined {
	if (!key) return undefined;
	ensureRssCacheLoaded();
	return rssCacheEntries.get(key);
}

export function setCachedRssFeedXml(key: string | null, xml: string): void {
	if (!key) return;
	ensureRssCacheLoaded();
	recordRssHtml(key, xml);
	flushRssHtmlCache();
}

let containerPromise: Promise<experimental_AstroContainer> | undefined;

function getContainer(): Promise<experimental_AstroContainer> {
	if (!containerPromise) {
		containerPromise = experimental_AstroContainer.create({}).then((c) => {
			c.addServerRenderer({ name: "astro:jsx", renderer: mdxRenderer });
			c.addServerRenderer({
				name: "@astrojs/react",
				renderer: reactRenderer,
			});
			return c;
		});
	}
	return containerPromise;
}

export async function entryToString(
	entry: CollectionEntry<"docs" | "changelog">,
	locals: App.Locals,
) {
	if (entry.rendered?.html) {
		return entry.rendered.html;
	}

	const cacheKey = getRssCacheKey(entry);
	if (cacheKey) {
		ensureRssCacheLoaded();
		const cached = rssCacheEntries.get(cacheKey);
		if (cached !== undefined) return cached;
	}

	const container = await getContainer();

	const { Content } = await render(entry);

	// Pass the global MDX component registry so entries that use components
	// without an explicit import (e.g. <Aside>) resolve, matching how the
	// docs pipeline renders `<Content components={components} />`.
	const html = await container.renderToString(Content, {
		props: { components },
		params: { slug: entry.id },
		locals: cacheKey ? ({} as App.Locals) : locals,
	});

	if (cacheKey) {
		recordRssHtml(cacheKey, html);
	}

	return html;
}
