import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import type { AstroIntegration } from "astro";
import type { Plugin as VitePlugin } from "vite";

const BASE_FORMAT_VERSION = 2;
const BASE_FILENAME = "content-prune-base.v8";
const ASSETS_CACHE_DIR = "astro-assets-cache";
const MANIFEST_BACKUP_FILENAME = "incremental-build.pre-prune.json";
const RSS_CACHE_FILENAME = "rss-html-cache.v8";
const RSS_DELTA_PREFIX = "rss-html-delta-";
const MAX_CHANGED_FILES_FOR_PRUNE = 150;
const MAX_KEEP_MODULES_FOR_PRUNE = 2500;

const REMOTE_COLLECTIONS = [
	"product-availability",
	"granular-control-applications",
	"mcp-servers",
	"skills-manifest",
] as const;

const CONTENT_PRUNABLE_SUBDIRS = new Set(["docs", "changelog", "partials"]);
const NON_IMAGE_ASSET_RE = /\.(?:js|mjs|cjs|css|woff2?|ttf|eot|otf)$/i;

interface ContentFileRecord {
	sha256: string;
	frontmatterSha256: string;
}

interface ImageAssetRecord {
	distName: string;
	srcRelPath: string;
	srcSha256: string;
}

interface ContentPruneBase {
	version: number;
	codeHash: string;
	remoteDataHash: string;
	deploymentEnv: string;
	contentFiles: Map<string, ContentFileRecord>;
	imageAssets: ImageAssetRecord[];
	nonImageAssets: string[];
	/**
	 * Root-relative paths of modules reachable from `.astro/content-modules.mjs`
	 * in the full build that contribute `<script>` or `client:only` entrypoints.
	 * Anchoring these ~30-50 modules in pruned builds preserves Astro's exact
	 * `foldClientDependencies` route `dependencyHash` without bundling all 10k MDX files.
	 */
	clientAnchorModules: string[];
}

interface IncrementalManifest {
	routes?: Record<
		string,
		{
			dependencyHash?: string;
			paths?: Record<
				string,
				{
					cacheKey?: string;
					outputFile?: string;
					contentHashes?: Record<string, string>;
				}
			>;
		}
	>;
}

function sha256Buffer(buf: Buffer | string): string {
	return createHash("sha256").update(buf).digest("hex");
}

function extractFrontmatter(source: string): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
	return match ? match[1] : "";
}

function walkFilesSorted(
	dir: string,
	skipDir?: (absDir: string) => boolean,
): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop()!;
		const entries = fs.readdirSync(current, { withFileTypes: true });
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (skipDir?.(full)) continue;
				stack.push(full);
			} else if (entry.isFile()) {
				out.push(full);
			}
		}
	}
	out.sort();
	return out;
}

/**
 * Hash every code, config, style, script, icon, public asset, and auxiliary
 * data-collection file that can affect build outputs outside
 * `src/content/{docs,changelog,partials}` and `src/assets`.
 */
export function computeCodeAndDataHash(rootDir: string): string {
	const hash = createHash("sha256");
	const rootFiles = [
		"package.json",
		"pnpm-lock.yaml",
		"astro.config.ts",
		"tsconfig.json",
		"openapi.lock.json",
	];
	for (const rel of rootFiles) {
		const full = path.join(rootDir, rel);
		if (!fs.existsSync(full)) continue;
		hash.update(rel);
		hash.update("\0");
		hash.update(fs.readFileSync(full));
		hash.update("\0");
	}

	const srcDir = path.join(rootDir, "src");
	const srcAssetsDir = path.join(srcDir, "assets");
	const srcContentDir = path.join(srcDir, "content");
	const skipDirs = new Set([
		srcAssetsDir,
		path.join(srcContentDir, "docs"),
		path.join(srcContentDir, "changelog"),
		path.join(srcContentDir, "partials"),
	]);

	for (const full of walkFilesSorted(srcDir, (d) => skipDirs.has(d))) {
		const rel = path.relative(rootDir, full).replaceAll("\\", "/");
		hash.update(rel);
		hash.update("\0");
		hash.update(fs.readFileSync(full));
		hash.update("\0");
	}

	for (const extraDir of ["public", "skills"]) {
		const dir = path.join(rootDir, extraDir);
		for (const full of walkFilesSorted(dir)) {
			const rel = path.relative(rootDir, full).replaceAll("\\", "/");
			hash.update(rel);
			hash.update("\0");
			hash.update(fs.readFileSync(full));
			hash.update("\0");
		}
	}

	hash.update(`DEPLOYMENT_ENV=${process.env.DEPLOYMENT_ENV ?? "preview"}\0`);
	hash.update(`OPENAPI_SCHEMA=${process.env.OPENAPI_SCHEMA ?? ""}\0`);
	return hash.digest("hex");
}

/**
 * Compute a deterministic digest over all `src/content/partials/**` files so
 * RSS HTML/feed caches invalidate whenever a shared partial changes.
 */
export function computePartialsHash(rootDir: string): string {
	const hash = createHash("sha256");
	const partialsDir = path.join(rootDir, "src/content/partials");
	for (const full of walkFilesSorted(partialsDir)) {
		const rel = path.relative(rootDir, full).replaceAll("\\", "/");
		hash.update(rel);
		hash.update("\0");
		hash.update(fs.readFileSync(full));
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, 16);
}

function scanContentFiles(
	rootDir: string,
	prevFiles?: Map<string, ContentFileRecord>,
): Map<string, ContentFileRecord> {
	const result = new Map<string, ContentFileRecord>();
	for (const sub of CONTENT_PRUNABLE_SUBDIRS) {
		const dir = path.join(rootDir, "src/content", sub);
		for (const full of walkFilesSorted(dir)) {
			if (!full.endsWith(".mdx") && !full.endsWith(".md")) continue;
			const rel = path.relative(rootDir, full).replaceAll("\\", "/");
			const buf = fs.readFileSync(full);
			const sha256 = sha256Buffer(buf);
			const prev = prevFiles?.get(rel);
			if (prev && prev.sha256 === sha256) {
				result.set(rel, prev);
			} else {
				result.set(rel, {
					sha256,
					frontmatterSha256: sha256Buffer(
						extractFrontmatter(buf.toString("utf-8")),
					),
				});
			}
		}
	}
	return result;
}

/**
 * Compute a digest over the 4 remote (middlecache) data collections from
 * Astro's post-sync `node_modules/.astro/data-store.json`.
 */
function computeRemoteDataHash(dotAstroDir: string): string | null {
	const storeFile = path.join(dotAstroDir, "data-store.json");
	if (!fs.existsSync(storeFile)) return null;
	try {
		const raw = fs.readFileSync(storeFile, "utf-8");
		// Devalue-serialized Map: avoid full JSON parse of 60 MB by checking if
		// any remote collection slice exists; fall back to JSON.parse cleanly.
		const parsed = JSON.parse(raw) as unknown[];
		if (!Array.isArray(parsed) || parsed.length === 0) return null;
		// Devalue encodes a Map as ["Map", k0Idx, v0Idx, k1Idx, v1Idx, ...].
		const rootMap = parsed[0];
		if (!Array.isArray(rootMap) || rootMap[0] !== "Map") return null;
		const collectionIdx = new Map<string, number>();
		for (let i = 1; i + 1 < rootMap.length; i += 2) {
			const name = parsed[rootMap[i] as number];
			if (typeof name === "string") {
				collectionIdx.set(name, rootMap[i + 1] as number);
			}
		}
		const hash = createHash("sha256");
		for (const name of REMOTE_COLLECTIONS) {
			hash.update(name);
			hash.update("\0");
			const mapIdx = collectionIdx.get(name);
			if (mapIdx === undefined) continue;
			const mapDef = parsed[mapIdx];
			if (!Array.isArray(mapDef) || mapDef[0] !== "Map") continue;
			const items: string[] = [];
			for (let i = 1; i + 1 < mapDef.length; i += 2) {
				const entryId = parsed[mapDef[i] as number];
				const entryObj = parsed[mapDef[i + 1] as number] as
					Record<string, number> | undefined;
				const digest =
					entryObj && typeof entryObj.digest === "number"
						? parsed[entryObj.digest]
						: "";
				items.push(`${String(entryId)}:${String(digest ?? "")}`);
			}
			items.sort();
			for (const item of items) {
				hash.update(item);
				hash.update("\n");
			}
		}
		return hash.digest("hex");
	} catch {
		return null;
	}
}

function extractRenderPartialRefs(source: string): string[] {
	const refs: string[] = [];
	const re = /<Render\b[^>]*\bfile\s*=\s*["']([^"']+)["']/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(source)) !== null) {
		const raw = match[1].trim();
		if (raw) refs.push(raw);
	}
	return refs;
}

function addReferencedPartialsRecursively(
	rootDir: string,
	allContentFiles: Map<string, ContentFileRecord>,
	keepModules: Set<string>,
) {
	// Index partials by basename (without ext) and relative path under partials/.
	const partialsByKey = new Map<string, string[]>();
	for (const rel of allContentFiles.keys()) {
		if (!rel.startsWith("src/content/partials/")) continue;
		const sub = rel.slice("src/content/partials/".length);
		const withoutExt = sub.replace(/\.(?:mdx|md)$/, "");
		const base = path.basename(withoutExt);
		for (const key of [sub, withoutExt, base]) {
			const list = partialsByKey.get(key) ?? [];
			list.push(rel);
			partialsByKey.set(key, list);
		}
	}

	const queue = [...keepModules];
	const scanned = new Set<string>();
	while (queue.length > 0) {
		const rel = queue.pop()!;
		if (scanned.has(rel)) continue;
		scanned.add(rel);
		const full = path.join(rootDir, rel);
		if (!fs.existsSync(full)) continue;
		const text = fs.readFileSync(full, "utf-8");
		for (const ref of extractRenderPartialRefs(text)) {
			const clean = ref.replace(/\.(?:mdx|md)$/, "");
			const base = path.basename(clean);
			const candidates = [
				...(partialsByKey.get(ref) ?? []),
				...(partialsByKey.get(clean) ?? []),
				...(partialsByKey.get(base) ?? []),
			];
			for (const partialRel of candidates) {
				if (!keepModules.has(partialRel)) {
					keepModules.add(partialRel);
					queue.push(partialRel);
				}
			}
		}
	}
}

/**
 * Coordinates fast-path content-module pruning on content-only incremental
 * builds:
 *
 * - On a full incremental build (e.g. `warm-astro-cache.yml` on `production`,
 *   or any PR that edits code/config/auxiliary data), records a baseline
 *   snapshot of content hashes, non-image `dist/_astro/` bundles (~5 MB), and
 *   an image map from `dist/_astro/` filenames back to `src/assets/`.
 * - On a subsequent content-only PR build where `codeHash` and `remoteDataHash`
 *   match the warmed baseline, prunes `.astro/content-modules.mjs` down to
 *   only the changed/affected `.mdx` modules so Rolldown skips bundling the
 *   ~10,000 unchanged `.mdx` modules and ~2,000 images, then restores the
 *   cached non-image assets and hardlinks unchanged images into `dist/_astro/`
 *   in `astro:build:done`.
 */
export class ContentPruneCoordinator {
	readonly #rootDir: string;
	readonly #dotAstroDir: string;
	readonly #distDir: string;
	readonly #baseFile: string;
	readonly #assetsCacheDir: string;
	readonly #rssCacheFile: string;
	readonly #codeHash: string;
	readonly #deploymentEnv: string;

	#prunedMode = false;
	#keepModules = new Set<string>();
	#clientAnchorModules: string[] = [];
	#recordedClientAnchorModules: string[] = [];
	#base: ContentPruneBase | null = null;
	#currentContentFiles: Map<string, ContentFileRecord> | null = null;
	#remoteDataHash: string | null = null;
	#strippedContentHashes = new Map<string, Record<string, string>>();
	#fallbackReason = "not evaluated";

	constructor(rootDir: string) {
		this.#rootDir = rootDir;
		this.#dotAstroDir = path.join(rootDir, "node_modules/.astro");
		this.#distDir = path.join(rootDir, "dist");
		this.#baseFile = path.join(this.#dotAstroDir, BASE_FILENAME);
		this.#assetsCacheDir = path.join(this.#dotAstroDir, ASSETS_CACHE_DIR);
		this.#rssCacheFile = path.join(this.#dotAstroDir, RSS_CACHE_FILENAME);
		this.#deploymentEnv = process.env.DEPLOYMENT_ENV ?? "preview";
		this.#codeHash = computeCodeAndDataHash(rootDir);
		// Expose hashes to parallelPrerender worker threads for rss-html-cache.
		process.env.CF_DOCS_CODE_HASH = this.#codeHash;
		process.env.CF_DOCS_PARTIALS_HASH = computePartialsHash(rootDir);
	}

	get isPrunedMode(): boolean {
		return this.#prunedMode;
	}

	get keepModules(): ReadonlySet<string> {
		return this.#keepModules;
	}

	get clientAnchorModules(): readonly string[] {
		return this.#clientAnchorModules;
	}

	get codeHash(): string {
		return this.#codeHash;
	}

	recordClientAnchorModules(relPaths: string[]): void {
		this.#recordedClientAnchorModules = relPaths;
	}

	#loadBase(): ContentPruneBase | null {
		if (!fs.existsSync(this.#baseFile)) return null;
		try {
			const parsed = v8.deserialize(
				fs.readFileSync(this.#baseFile),
			) as Partial<ContentPruneBase>;
			if (
				parsed.version === BASE_FORMAT_VERSION &&
				parsed.codeHash === this.#codeHash &&
				parsed.deploymentEnv === this.#deploymentEnv &&
				parsed.contentFiles instanceof Map &&
				Array.isArray(parsed.imageAssets) &&
				Array.isArray(parsed.nonImageAssets) &&
				Array.isArray(parsed.clientAnchorModules)
			) {
				return parsed as ContentPruneBase;
			}
		} catch {
			// Corrupt or incompatible base — fall back to full build.
		}
		return null;
	}

	#hasValidRssCache(): boolean {
		if (!fs.existsSync(this.#rssCacheFile)) return false;
		try {
			const parsed = v8.deserialize(fs.readFileSync(this.#rssCacheFile)) as {
				version?: number;
				codeHash?: string;
				entries?: Map<string, string>;
			};
			return (
				parsed.version === 1 &&
				parsed.codeHash === this.#codeHash &&
				parsed.entries instanceof Map &&
				parsed.entries.size > 0
			);
		} catch {
			return false;
		}
	}

	/**
	 * Called from `astro:build:start` (after content sync has updated
	 * `data-store.json`, before Vite/Rolldown starts bundling).
	 */
	prepareBuild(logger: { info: (msg: string) => void }): void {
		// Clean any leftover worker delta files from an aborted run, and recover
		// incremental-build.json if a previous pruned build crashed mid-way.
		this.#cleanRssDeltas();
		const manifestPath = path.join(this.#dotAstroDir, "incremental-build.json");
		const backupPath = path.join(this.#dotAstroDir, MANIFEST_BACKUP_FILENAME);
		if (fs.existsSync(backupPath)) {
			fs.renameSync(backupPath, manifestPath);
		}

		const base = this.#loadBase();
		this.#remoteDataHash = computeRemoteDataHash(this.#dotAstroDir);
		this.#currentContentFiles = scanContentFiles(
			this.#rootDir,
			base?.contentFiles,
		);

		if (process.env.DISABLE_CONTENT_PRUNE === "true") {
			this.#fallbackReason = "disabled via DISABLE_CONTENT_PRUNE";
			return;
		}

		if (!base) {
			this.#fallbackReason = "no matching code/env baseline";
			return;
		}
		if (!this.#remoteDataHash || base.remoteDataHash !== this.#remoteDataHash) {
			this.#fallbackReason = "remote middlecache collections changed";
			return;
		}
		if (!fs.existsSync(manifestPath) || !fs.existsSync(this.#assetsCacheDir)) {
			this.#fallbackReason = "missing incremental-build.json or assets cache";
			return;
		}

		// Verify all cached non-image assets still exist in astro-assets-cache.
		for (const file of base.nonImageAssets) {
			if (!fs.existsSync(path.join(this.#assetsCacheDir, file))) {
				this.#fallbackReason = "incomplete astro-assets-cache";
				return;
			}
		}

		// Verify every mapped image asset in src/assets is still unchanged.
		for (const img of base.imageAssets) {
			const full = path.join(this.#rootDir, img.srcRelPath);
			if (!fs.existsSync(full)) {
				this.#fallbackReason = `image deleted: ${img.srcRelPath}`;
				return;
			}
			if (sha256Buffer(fs.readFileSync(full)) !== img.srcSha256) {
				this.#fallbackReason = `image modified: ${img.srcRelPath}`;
				return;
			}
		}

		// Diff src/content/{docs,changelog,partials}.
		const changedDocs: Array<{ rel: string; frontmatterChanged: boolean }> = [];
		const changedChangelogs: Array<{
			rel: string;
			frontmatterChanged: boolean;
		}> = [];
		const changedPartials: string[] = [];
		const deletedDocs: string[] = [];
		const deletedChangelogs: string[] = [];
		const deletedPartials: string[] = [];

		for (const [rel, cur] of this.#currentContentFiles) {
			const prev = base.contentFiles.get(rel);
			if (prev && prev.sha256 === cur.sha256) continue;
			if (rel.startsWith("src/content/docs/")) {
				changedDocs.push({
					rel,
					frontmatterChanged:
						!prev || prev.frontmatterSha256 !== cur.frontmatterSha256,
				});
			} else if (rel.startsWith("src/content/changelog/")) {
				changedChangelogs.push({
					rel,
					frontmatterChanged:
						!prev || prev.frontmatterSha256 !== cur.frontmatterSha256,
				});
			} else if (rel.startsWith("src/content/partials/")) {
				changedPartials.push(rel);
			}
		}
		for (const rel of base.contentFiles.keys()) {
			if (this.#currentContentFiles.has(rel)) continue;
			if (rel.startsWith("src/content/docs/")) deletedDocs.push(rel);
			else if (rel.startsWith("src/content/changelog/"))
				deletedChangelogs.push(rel);
			else if (rel.startsWith("src/content/partials/"))
				deletedPartials.push(rel);
		}

		const totalChanged =
			changedDocs.length +
			changedChangelogs.length +
			changedPartials.length +
			deletedDocs.length +
			deletedChangelogs.length +
			deletedPartials.length;
		if (totalChanged > MAX_CHANGED_FILES_FOR_PRUNE) {
			this.#fallbackReason = `${totalChanged} content files changed`;
			return;
		}

		const keep = new Set<string>();
		// Exact set of content files whose rendered output may differ from the
		// baseline (used when stripping guaranteed-unchanged `contentHashes` below).
		const invalidatedContent = new Set<string>([
			...changedDocs.map((d) => d.rel),
			...changedChangelogs.map((c) => c.rel),
			...changedPartials,
			...deletedDocs,
			...deletedChangelogs,
			...deletedPartials,
		]);

		// 1. Docs edits.
		const sectionsToExpand = new Set<string>();
		for (const doc of changedDocs) {
			keep.add(doc.rel);
			if (doc.frontmatterChanged) {
				const section = doc.rel.split("/")[3];
				if (section) sectionsToExpand.add(section);
			}
		}
		for (const rel of deletedDocs) {
			const section = rel.split("/")[3];
			if (section) sectionsToExpand.add(section);
		}
		if (sectionsToExpand.size > 0) {
			for (const rel of this.#currentContentFiles.keys()) {
				if (!rel.startsWith("src/content/docs/")) continue;
				const section = rel.split("/")[3];
				if (section && sectionsToExpand.has(section)) keep.add(rel);
			}
		}

		// 2. Partial edits: transitively find every partial, docs page, and
		//    changelog entry referencing a changed partial (including nested
		//    partial -> partial -> page chains).
		const changedPartialNames = new Set<string>();
		for (const rel of [...changedPartials, ...deletedPartials]) {
			if (this.#currentContentFiles.has(rel)) keep.add(rel);
			const baseName = path.basename(rel).replace(/\.(?:mdx|md)$/, "");
			if (baseName) changedPartialNames.add(baseName);
		}
		let partialTouchedChangelog = false;
		if (changedPartialNames.size > 0) {
			// Changing any partial changes `CF_DOCS_PARTIALS_HASH`, which invalidates
			// static RSS feed XML and any changelog entry using `<Render>`.
			if (!this.#hasValidRssCache()) {
				this.#fallbackReason = "missing rss-html-cache for partial edit";
				return;
			}
			const renderFiles: Array<{ rel: string; text: string }> = [];
			for (const rel of this.#currentContentFiles.keys()) {
				const text = fs.readFileSync(path.join(this.#rootDir, rel), "utf-8");
				if (!text.includes("<Render")) continue;
				if (rel.startsWith("src/content/changelog/")) {
					keep.add(rel);
				}
				renderFiles.push({ rel, text });
			}
			let expanded = true;
			while (expanded) {
				expanded = false;
				for (const { rel, text } of renderFiles) {
					if (invalidatedContent.has(rel)) continue;
					for (const name of changedPartialNames) {
						if (text.includes(name)) {
							keep.add(rel);
							invalidatedContent.add(rel);
							if (rel.startsWith("src/content/changelog/")) {
								partialTouchedChangelog = true;
							}
							if (rel.startsWith("src/content/partials/")) {
								const baseName = path
									.basename(rel)
									.replace(/\.(?:mdx|md)$/, "");
								if (baseName && !changedPartialNames.has(baseName)) {
									changedPartialNames.add(baseName);
									expanded = true;
								}
							}
							break;
						}
					}
				}
			}
		}

		// 3. Changelog edits: require valid rss-html-cache so RSS routes skip
		//    rendering unchanged changelog entries, and keep all changelog modules
		//    (~1,550) plus <ProductChangelog> docs pages (~39) while still pruning
		//    all ~8,650 unchanged docs and unrelated partials.
		if (
			changedChangelogs.length > 0 ||
			deletedChangelogs.length > 0 ||
			partialTouchedChangelog
		) {
			if (!this.#hasValidRssCache()) {
				this.#fallbackReason = "missing rss-html-cache for changelog edit";
				return;
			}
			for (const rel of this.#currentContentFiles.keys()) {
				if (rel.startsWith("src/content/changelog/")) keep.add(rel);
			}
			for (const rel of this.#currentContentFiles.keys()) {
				if (!rel.startsWith("src/content/docs/")) continue;
				const text = fs.readFileSync(path.join(this.#rootDir, rel), "utf-8");
				if (text.includes("ProductChangelog")) {
					keep.add(rel);
					if (partialTouchedChangelog) invalidatedContent.add(rel);
				}
			}
		}

		// 4. Recursively add any partials referenced by kept modules, plus any
		//    content-file client anchors recorded in the baseline.
		const nonContentAnchors: string[] = [];
		for (const rel of base.clientAnchorModules) {
			if (this.#currentContentFiles.has(rel)) {
				keep.add(rel);
			} else if (fs.existsSync(path.join(this.#rootDir, rel))) {
				nonContentAnchors.push(rel);
			}
		}
		addReferencedPartialsRecursively(
			this.#rootDir,
			this.#currentContentFiles,
			keep,
		);

		if (keep.size > MAX_KEEP_MODULES_FOR_PRUNE) {
			this.#fallbackReason = `keep set too large (${keep.size} modules)`;
			return;
		}

		// 5. Strip guaranteed-unchanged entries from incremental-build.json
		//    contentHashes so Astro skips rendering unchanged pages (both pruned
		//    modules and unchanged pagination neighbors whose asset emit handles
		//    may differ in a smaller bundle).
		try {
			fs.copyFileSync(manifestPath, backupPath);
			const manifest = JSON.parse(
				fs.readFileSync(manifestPath, "utf-8"),
			) as IncrementalManifest;
			const stripped = new Map<string, Record<string, string>>();
			for (const [routeComp, routeEntry] of Object.entries(
				manifest.routes ?? {},
			)) {
				for (const [pathname, pathEntry] of Object.entries(
					routeEntry.paths ?? {},
				)) {
					if (!pathEntry.contentHashes) continue;
					const removed: Record<string, string> = {};
					const remaining: Record<string, string> = {};
					for (const [entryRel, entryHash] of Object.entries(
						pathEntry.contentHashes,
					)) {
						if (invalidatedContent.has(entryRel)) {
							remaining[entryRel] = entryHash;
						} else {
							removed[entryRel] = entryHash;
						}
					}
					if (Object.keys(removed).length > 0) {
						stripped.set(`${routeComp}\0${pathname}`, removed);
						if (Object.keys(remaining).length > 0) {
							pathEntry.contentHashes = remaining;
						} else {
							delete pathEntry.contentHashes;
						}
					}
				}
			}
			const tmp = `${manifestPath}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(manifest));
			fs.renameSync(tmp, manifestPath);
			this.#strippedContentHashes = stripped;
		} catch {
			if (fs.existsSync(backupPath)) {
				fs.renameSync(backupPath, manifestPath);
			}
			this.#fallbackReason = "failed to prepare incremental-build.json";
			return;
		}

		this.#base = base;
		this.#keepModules = keep;
		this.#clientAnchorModules = nonContentAnchors;
		this.#prunedMode = true;
		logger.info(
			`content prune active: bundling ${keep.size}/${this.#currentContentFiles.size} content modules + ${nonContentAnchors.length} client anchors (${totalChanged} changed)`,
		);
	}

	/**
	 * Called from `astro:build:done`.
	 * - Always merges worker RSS HTML cache deltas.
	 * - In pruned mode, restores cached non-image `_astro/` bundles, hardlinks
	 *   unchanged images from `src/assets/` into `dist/_astro/`, and restores
	 *   stripped `contentHashes` in `incremental-build.json`.
	 * - In full mode, saves the updated baseline snapshot for future PR builds.
	 */
	finishBuild(logger: { info: (msg: string) => void }): void {
		const mergedRss = this.#mergeRssDeltas();

		if (this.#prunedMode && this.#base) {
			const { copiedNonImages, linkedImages, addedAssets } =
				this.#restoreAndCaptureDistAssets(this.#base);
			this.#restoreManifestContentHashes();
			// Keep `base` synchronized with `incremental-build.json` and any newly
			// emitted `_astro/` assets (e.g. a newly added image on a content PR).
			if (this.#currentContentFiles) {
				const updatedBase: ContentPruneBase = {
					...this.#base,
					contentFiles: this.#currentContentFiles,
					imageAssets: [...this.#base.imageAssets, ...addedAssets.imageAssets],
					nonImageAssets: [
						...this.#base.nonImageAssets,
						...addedAssets.nonImageAssets,
					],
				};
				const tmp = `${this.#baseFile}.${process.pid}.tmp`;
				fs.writeFileSync(tmp, v8.serialize(updatedBase));
				fs.renameSync(tmp, this.#baseFile);
			}
			logger.info(
				`content prune finish: restored ${copiedNonImages} bundle assets, linked ${linkedImages} images (rss cache: ${mergedRss} entries)`,
			);
			return;
		}

		// Full incremental build: capture baseline for future pruned PR builds.
		if (!this.#remoteDataHash || !this.#currentContentFiles) {
			logger.info(`content prune skipped (${this.#fallbackReason})`);
			return;
		}
		const { imageAssets, nonImageAssets } = this.#snapshotDistAssets();
		const base: ContentPruneBase = {
			version: BASE_FORMAT_VERSION,
			codeHash: this.#codeHash,
			remoteDataHash: this.#remoteDataHash,
			deploymentEnv: this.#deploymentEnv,
			contentFiles: this.#currentContentFiles,
			imageAssets,
			nonImageAssets,
			clientAnchorModules: this.#recordedClientAnchorModules,
		};
		fs.mkdirSync(this.#dotAstroDir, { recursive: true });
		const tmp = `${this.#baseFile}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, v8.serialize(base));
		fs.renameSync(tmp, this.#baseFile);
		logger.info(
			`content prune baseline saved (${this.#currentContentFiles.size} content files, ${nonImageAssets.length} bundle assets, ${imageAssets.length} images, ${this.#recordedClientAnchorModules.length} client anchors, rss cache: ${mergedRss} entries; full build reason: ${this.#fallbackReason})`,
		);
	}

	#cleanRssDeltas(): void {
		if (!fs.existsSync(this.#dotAstroDir)) return;
		for (const name of fs.readdirSync(this.#dotAstroDir)) {
			if (name.startsWith(RSS_DELTA_PREFIX)) {
				fs.rmSync(path.join(this.#dotAstroDir, name), { force: true });
			}
		}
	}

	#mergeRssDeltas(): number {
		let entries = new Map<string, string>();
		if (fs.existsSync(this.#rssCacheFile)) {
			try {
				const parsed = v8.deserialize(fs.readFileSync(this.#rssCacheFile)) as {
					version?: number;
					codeHash?: string;
					entries?: Map<string, string>;
				};
				if (
					parsed.version === 1 &&
					parsed.codeHash === this.#codeHash &&
					parsed.entries instanceof Map
				) {
					entries = parsed.entries;
				}
			} catch {
				// Start fresh on corrupt cache.
			}
		}

		let dirty = false;
		if (fs.existsSync(this.#dotAstroDir)) {
			for (const name of fs.readdirSync(this.#dotAstroDir)) {
				if (!name.startsWith(RSS_DELTA_PREFIX)) continue;
				const full = path.join(this.#dotAstroDir, name);
				try {
					const delta = v8.deserialize(fs.readFileSync(full)) as Map<
						string,
						string
					>;
					if (delta instanceof Map) {
						for (const [k, v] of delta) {
							if (k.startsWith("feed:")) {
								const secondColon = k.indexOf(":", 5);
								if (secondColon !== -1) {
									const prefix = k.slice(0, secondColon + 1);
									for (const existingKey of entries.keys()) {
										if (existingKey !== k && existingKey.startsWith(prefix)) {
											entries.delete(existingKey);
										}
									}
								}
							}
							entries.set(k, v);
							dirty = true;
						}
					}
				} catch {
					// Ignore partial/corrupt delta.
				}
				fs.rmSync(full, { force: true });
			}
		}

		if (dirty && entries.size > 0) {
			fs.mkdirSync(this.#dotAstroDir, { recursive: true });
			const tmp = `${this.#rssCacheFile}.${process.pid}.tmp`;
			fs.writeFileSync(
				tmp,
				v8.serialize({ version: 1, codeHash: this.#codeHash, entries }),
			);
			fs.renameSync(tmp, this.#rssCacheFile);
		}
		return entries.size;
	}

	#snapshotDistAssets(): {
		imageAssets: ImageAssetRecord[];
		nonImageAssets: string[];
	} {
		const distAstroDir = path.join(this.#distDir, "_astro");
		const imageAssets: ImageAssetRecord[] = [];
		const nonImageAssets: string[] = [];
		if (!fs.existsSync(distAstroDir)) {
			return { imageAssets, nonImageAssets };
		}

		// Index src/assets by sha256 so every dist/_astro image maps back to its
		// unmodified git-tracked source file (0 bytes stored in cache).
		const srcByHash = new Map<string, string>();
		const srcAssetsDir = path.join(this.#rootDir, "src/assets");
		for (const full of walkFilesSorted(srcAssetsDir)) {
			const h = sha256Buffer(fs.readFileSync(full));
			if (!srcByHash.has(h)) {
				srcByHash.set(
					h,
					path.relative(this.#rootDir, full).replaceAll("\\", "/"),
				);
			}
		}

		fs.rmSync(this.#assetsCacheDir, { recursive: true, force: true });
		fs.mkdirSync(this.#assetsCacheDir, { recursive: true });

		for (const name of fs.readdirSync(distAstroDir).sort()) {
			const full = path.join(distAstroDir, name);
			const stat = fs.statSync(full);
			if (!stat.isFile()) continue;
			if (NON_IMAGE_ASSET_RE.test(name)) {
				fs.copyFileSync(full, path.join(this.#assetsCacheDir, name));
				nonImageAssets.push(name);
			} else {
				const h = sha256Buffer(fs.readFileSync(full));
				const srcRelPath = srcByHash.get(h);
				if (srcRelPath) {
					imageAssets.push({ distName: name, srcRelPath, srcSha256: h });
				} else {
					// Fallback: cache any generated non-src/assets file directly.
					fs.copyFileSync(full, path.join(this.#assetsCacheDir, name));
					nonImageAssets.push(name);
				}
			}
		}

		return { imageAssets, nonImageAssets };
	}

	#restoreAndCaptureDistAssets(base: ContentPruneBase): {
		copiedNonImages: number;
		linkedImages: number;
		addedAssets: {
			imageAssets: ImageAssetRecord[];
			nonImageAssets: string[];
		};
	} {
		const distAstroDir = path.join(this.#distDir, "_astro");
		fs.mkdirSync(distAstroDir, { recursive: true });

		const knownNonImages = new Set(base.nonImageAssets);
		const knownImages = new Set(base.imageAssets.map((i) => i.distName));

		// Capture any brand-new `_astro/` assets emitted by newly added/edited
		// content files before we link the baseline assets back into `dist/_astro/`.
		const addedImages: ImageAssetRecord[] = [];
		const addedNonImages: string[] = [];
		const newFiles: string[] = [];
		for (const name of fs.readdirSync(distAstroDir).sort()) {
			if (knownNonImages.has(name) || knownImages.has(name)) continue;
			const full = path.join(distAstroDir, name);
			if (!fs.statSync(full).isFile()) continue;
			newFiles.push(name);
		}
		if (newFiles.length > 0) {
			let srcByHash: Map<string, string> | null = null;
			for (const name of newFiles) {
				const full = path.join(distAstroDir, name);
				if (NON_IMAGE_ASSET_RE.test(name)) {
					fs.mkdirSync(this.#assetsCacheDir, { recursive: true });
					fs.copyFileSync(full, path.join(this.#assetsCacheDir, name));
					addedNonImages.push(name);
				} else {
					if (!srcByHash) {
						srcByHash = new Map<string, string>();
						for (const srcFull of walkFilesSorted(
							path.join(this.#rootDir, "src/assets"),
						)) {
							const sh = sha256Buffer(fs.readFileSync(srcFull));
							if (!srcByHash.has(sh)) {
								srcByHash.set(
									sh,
									path.relative(this.#rootDir, srcFull).replaceAll("\\", "/"),
								);
							}
						}
					}
					const h = sha256Buffer(fs.readFileSync(full));
					const srcRelPath = srcByHash.get(h);
					if (srcRelPath) {
						addedImages.push({ distName: name, srcRelPath, srcSha256: h });
					} else {
						fs.mkdirSync(this.#assetsCacheDir, { recursive: true });
						fs.copyFileSync(full, path.join(this.#assetsCacheDir, name));
						addedNonImages.push(name);
					}
				}
			}
		}

		let copiedNonImages = 0;
		let linkedImages = 0;

		for (const name of base.nonImageAssets) {
			const dest = path.join(distAstroDir, name);
			if (fs.existsSync(dest)) continue;
			const src = path.join(this.#assetsCacheDir, name);
			try {
				fs.linkSync(src, dest);
			} catch {
				fs.copyFileSync(src, dest);
			}
			copiedNonImages++;
		}

		for (const img of base.imageAssets) {
			const dest = path.join(distAstroDir, img.distName);
			if (fs.existsSync(dest)) continue;
			const src = path.join(this.#rootDir, img.srcRelPath);
			try {
				fs.linkSync(src, dest);
			} catch {
				fs.copyFileSync(src, dest);
			}
			linkedImages++;
		}

		return {
			copiedNonImages,
			linkedImages,
			addedAssets: {
				imageAssets: addedImages,
				nonImageAssets: addedNonImages,
			},
		};
	}

	#restoreManifestContentHashes(): void {
		const manifestPath = path.join(this.#dotAstroDir, "incremental-build.json");
		const backupPath = path.join(this.#dotAstroDir, MANIFEST_BACKUP_FILENAME);
		try {
			if (this.#strippedContentHashes.size > 0 && fs.existsSync(manifestPath)) {
				const manifest = JSON.parse(
					fs.readFileSync(manifestPath, "utf-8"),
				) as IncrementalManifest;
				for (const [key, removed] of this.#strippedContentHashes) {
					const [routeComp, pathname] = key.split("\0");
					const pathEntry = manifest.routes?.[routeComp]?.paths?.[pathname];
					if (!pathEntry) continue;
					pathEntry.contentHashes = {
						...removed,
						...(pathEntry.contentHashes ?? {}),
					};
				}
				const tmp = `${manifestPath}.${process.pid}.tmp`;
				fs.writeFileSync(tmp, JSON.stringify(manifest));
				fs.renameSync(tmp, manifestPath);
			}
		} catch {
			// Non-fatal: worst case next build re-renders.
		} finally {
			fs.rmSync(backupPath, { force: true });
		}
	}
}

function toJsStringLiteral(value: string): string {
	return JSON.stringify(value)
		.replaceAll("<", "\\u003c")
		.replaceAll(String.fromCharCode(0x2028), "\\u2028")
		.replaceAll(String.fromCharCode(0x2029), "\\u2029");
}

/**
 * Vite plugin that filters `.astro/content-modules.mjs` during pruned
 * incremental builds so Rolldown only bundles changed/affected `.mdx` modules.
 */
export function createContentPruneVitePlugin(
	rootDir: string,
	coordinator: ContentPruneCoordinator,
): VitePlugin {
	const targetFile = path
		.join(rootDir, ".astro/content-modules.mjs")
		.split(path.sep)
		.join("/");

	return {
		name: "cf:content-prune",
		enforce: "pre",
		load(id) {
			if (!coordinator.isPrunedMode) return null;
			const normalized = id.split(path.sep).join("/").replace(/\?.*$/, "");
			if (normalized !== targetFile) return null;

			const raw = fs.readFileSync(targetFile, "utf-8");
			const keep = coordinator.keepModules;
			const keptLines: string[] = ["export default new Map(["];
			const lineRe = /^\["([^"]+)",\s*(\(\)\s*=>\s*import\([^)]+\))\],?$/;

			for (const line of raw.split("\n")) {
				const trimmed = line.trim();
				const match = lineRe.exec(trimmed);
				if (!match) continue;
				const relPath = match[1];
				if (keep.has(relPath)) {
					keptLines.push(trimmed.endsWith(",") ? trimmed : `${trimmed},`);
				} else {
					keptLines.push(
						`[${toJsStringLiteral(relPath)}, () => { throw new Error(${toJsStringLiteral(`cf:pruned-content-miss:${relPath}`)}); }],`,
					);
				}
			}

			// Anchor non-content modules reachable from `.astro/content-modules.mjs`
			// that contribute `<script>` or `client:only` entrypoints, so Astro's
			// client build discovers the exact same client entrypoints and computes
			// identical route `dependencyHash` values.
			const anchors = coordinator.clientAnchorModules;
			if (anchors.length > 0) {
				const imports = anchors
					.map((rel) => {
						const abs = path.resolve(rootDir, rel).split(path.sep).join("/");
						return `import(${toJsStringLiteral(abs)})`;
					})
					.join(", ");
				keptLines.push(
					`["__cf_prune_client_anchor__", () => Promise.all([${imports}])],`,
				);
			}

			keptLines.push("]);");
			return {
				code: keptLines.join("\n"),
				map: null,
				meta: { astroIncremental: { kind: "content-data" } },
			};
		},
		generateBundle() {
			if (this.environment?.name !== "prerender" || coordinator.isPrunedMode) {
				return;
			}
			// Mirror Astro's `getTopLevelPageModuleInfos` upward walk (stopping at
			// `\0virtual:astro:page:`) to find the exact set of script / client:only
			// modules whose importer chain reaches `.astro/content-modules.mjs`.
			const VIRTUAL_PAGE_PREFIX = "\0virtual:astro:page:";
			const reachesCache = new Map<string, boolean>();
			const reachesContentModules = (startId: string): boolean => {
				const cached = reachesCache.get(startId);
				if (cached !== undefined) return cached;
				const visited = new Set<string>([startId]);
				const q = [startId];
				let found = false;
				while (q.length > 0) {
					const cur = q.pop()!;
					if (cur === targetFile) {
						found = true;
						break;
					}
					if (cur.startsWith(VIRTUAL_PAGE_PREFIX)) continue;
					const curInfo = this.getModuleInfo(cur);
					if (!curInfo) continue;
					for (const imp of [
						...curInfo.importers,
						...curInfo.dynamicImporters,
					]) {
						if (!visited.has(imp)) {
							visited.add(imp);
							q.push(imp);
						}
					}
				}
				reachesCache.set(startId, found);
				return found;
			};

			const anchorIds: string[] = [];
			for (const id of this.getModuleIds()) {
				if (id === targetFile || id.startsWith("\0") || id.includes("?")) {
					continue;
				}
				const info = this.getModuleInfo(id);
				const astroMeta = (
					info?.meta as
						| {
								astro?: {
									scripts?: unknown[];
									clientOnlyComponents?: unknown[];
								};
						  }
						| undefined
				)?.astro;
				if (
					(astroMeta?.scripts?.length ?? 0) === 0 &&
					(astroMeta?.clientOnlyComponents?.length ?? 0) === 0
				) {
					continue;
				}
				if (!reachesContentModules(id)) continue;
				const rel = path.relative(rootDir, id).replaceAll("\\", "/");
				if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
					anchorIds.push(rel);
				}
			}
			anchorIds.sort();
			coordinator.recordClientAnchorModules(anchorIds);
		},
	};
}

/** Astro integration that coordinates content pruning around `astro build`. */
export function createContentPruneIntegration(
	coordinator: ContentPruneCoordinator,
): AstroIntegration {
	return {
		name: "cf:content-prune",
		hooks: {
			"astro:build:start": ({ logger }) => {
				coordinator.prepareBuild(logger);
			},
			"astro:build:done": ({ logger }) => {
				coordinator.finishBuild(logger);
			},
		},
	};
}
