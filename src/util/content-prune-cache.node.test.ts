import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { afterEach, describe, expect, it } from "vitest";
import {
	ContentPruneCoordinator,
	createContentPruneVitePlugin,
} from "./content-prune-cache";

const noopLogger = { info: () => {} };

function makeTempProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-content-prune-test-"));
	fs.mkdirSync(path.join(dir, "src/content/docs/workers"), { recursive: true });
	fs.mkdirSync(path.join(dir, "src/content/docs/pages"), { recursive: true });
	fs.mkdirSync(path.join(dir, "src/content/changelog/workers"), {
		recursive: true,
	});
	fs.mkdirSync(path.join(dir, "src/content/partials/workers"), {
		recursive: true,
	});
	fs.mkdirSync(path.join(dir, "src/assets"), { recursive: true });
	fs.mkdirSync(path.join(dir, "node_modules/.astro"), { recursive: true });
	fs.mkdirSync(path.join(dir, "dist/_astro"), { recursive: true });
	fs.mkdirSync(path.join(dir, ".astro"), { recursive: true });

	fs.writeFileSync(path.join(dir, "package.json"), '{"name":"test"}\n');
	fs.writeFileSync(
		path.join(dir, "src/content/docs/workers/index.mdx"),
		"---\ntitle: Workers\n---\n\nHello workers.\n",
	);
	fs.writeFileSync(
		path.join(dir, "src/content/docs/workers/guide.mdx"),
		'---\ntitle: Guide\n---\n\n<Render file="note" product="workers" />\n',
	);
	fs.writeFileSync(
		path.join(dir, "src/content/docs/pages/index.mdx"),
		"---\ntitle: Pages\n---\n\nHello pages.\n",
	);
	fs.writeFileSync(
		path.join(dir, "src/content/partials/workers/note.mdx"),
		'Shared note content.\n<Render file="leaf-note" product="workers" />\n',
	);
	fs.writeFileSync(
		path.join(dir, "src/content/partials/workers/leaf-note.mdx"),
		"Nested leaf partial.\n",
	);
	fs.writeFileSync(
		path.join(dir, "src/assets/diagram.png"),
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
	);

	// Minimal devalue-encoded data-store.json with the 4 remote collections.
	const store = [
		["Map", 1, 2, 3, 4, 5, 6, 7, 8],
		"product-availability",
		["Map", 9, 10],
		"granular-control-applications",
		["Map"],
		"mcp-servers",
		["Map"],
		"skills-manifest",
		["Map"],
		"workers",
		{ digest: 11 },
		"abc123",
	];
	fs.writeFileSync(
		path.join(dir, "node_modules/.astro/data-store.json"),
		JSON.stringify(store),
	);

	// Simulated full-build outputs in dist/_astro and incremental-build.json.
	fs.writeFileSync(
		path.join(dir, "dist/_astro/app.ABC123.js"),
		"console.log('bundle');",
	);
	fs.copyFileSync(
		path.join(dir, "src/assets/diagram.png"),
		path.join(dir, "dist/_astro/diagram.XYZ789.png"),
	);
	fs.writeFileSync(
		path.join(dir, "node_modules/.astro/incremental-build.json"),
		JSON.stringify({
			routes: {
				"src/pages/[...slug].astro": {
					dependencyHash: "dep-hash-1",
					paths: {
						"/workers": {
							cacheKey: "k-workers",
							outputFile: "workers/index.html",
							contentHashes: {
								"src/content/docs/workers/index.mdx": "h-workers",
							},
						},
						"/pages": {
							cacheKey: "k-pages",
							outputFile: "pages/index.html",
							contentHashes: {
								"src/content/docs/pages/index.mdx": "h-pages",
							},
						},
					},
				},
			},
		}),
	);

	return dir;
}

describe("ContentPruneCoordinator", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const d of dirs.splice(0)) {
			fs.rmSync(d, { recursive: true, force: true });
		}
	});

	it("captures baseline on full build and activates pruned mode for a 1-file docs body edit", () => {
		const root = makeTempProject();
		dirs.push(root);

		// 1. Cold build runs in full mode and saves baseline + assets cache.
		const full = new ContentPruneCoordinator(root);
		full.prepareBuild(noopLogger);
		expect(full.isPrunedMode).toBe(false);
		full.recordClientAnchorModules(["src/components/Tabs.astro"]);
		full.finishBuild(noopLogger);

		expect(
			fs.existsSync(
				path.join(root, "node_modules/.astro/content-prune-base.v8"),
			),
		).toBe(true);
		expect(
			fs.existsSync(
				path.join(root, "node_modules/.astro/astro-assets-cache/app.ABC123.js"),
			),
		).toBe(true);

		// 2. Edit body of one docs file and wipe dist/_astro to simulate a new build.
		fs.writeFileSync(
			path.join(root, "src/content/docs/workers/index.mdx"),
			"---\ntitle: Workers\n---\n\nUpdated body.\n",
		);
		fs.rmSync(path.join(root, "dist/_astro"), { recursive: true, force: true });
		fs.mkdirSync(path.join(root, "dist/_astro"), { recursive: true });

		const pruned = new ContentPruneCoordinator(root);
		pruned.prepareBuild(noopLogger);
		expect(pruned.isPrunedMode).toBe(true);
		expect([...pruned.keepModules]).toEqual([
			"src/content/docs/workers/index.mdx",
		]);

		// Unchanged /pages contentHash was stripped before Astro loads the manifest;
		// changed /workers contentHash stays intact.
		const midManifest = JSON.parse(
			fs.readFileSync(
				path.join(root, "node_modules/.astro/incremental-build.json"),
				"utf-8",
			),
		);
		expect(
			midManifest.routes["src/pages/[...slug].astro"].paths["/pages"]
				.contentHashes,
		).toBeUndefined();
		expect(
			midManifest.routes["src/pages/[...slug].astro"].paths["/workers"]
				.contentHashes,
		).toEqual({ "src/content/docs/workers/index.mdx": "h-workers" });

		// Verify Vite plugin keeps only workers/index.mdx and stubs pruned entries.
		const contentModulesPath = path.join(root, ".astro/content-modules.mjs");
		fs.writeFileSync(
			contentModulesPath,
			[
				"export default new Map([",
				'["src/content/docs/workers/index.mdx", () => import("workers-mod")],',
				'["src/content/docs/pages/index.mdx", () => import("pages-mod")],',
				"]);",
			].join("\n"),
		);
		const plugin = createContentPruneVitePlugin(root, pruned);
		const loadHook = plugin.load as (id: string) => {
			code: string;
			meta?: { astroIncremental?: { kind?: string } };
		} | null;
		const loaded = loadHook(contentModulesPath);
		expect(loaded?.code).toContain('import("workers-mod")');
		expect(loaded?.code).toContain(
			"cf:pruned-content-miss:src/content/docs/pages/index.mdx",
		);
		expect(loaded?.meta?.astroIncremental?.kind).toBe("content-data");

		// Finish restores bundle assets, hardlinks images, and restores contentHashes.
		pruned.finishBuild(noopLogger);
		expect(fs.existsSync(path.join(root, "dist/_astro/app.ABC123.js"))).toBe(
			true,
		);
		expect(
			fs.existsSync(path.join(root, "dist/_astro/diagram.XYZ789.png")),
		).toBe(true);
		const finalManifest = JSON.parse(
			fs.readFileSync(
				path.join(root, "node_modules/.astro/incremental-build.json"),
				"utf-8",
			),
		);
		expect(
			finalManifest.routes["src/pages/[...slug].astro"].paths["/pages"]
				.contentHashes,
		).toEqual({ "src/content/docs/pages/index.mdx": "h-pages" });
	});

	it("expands the product section on frontmatter edits and expands referencing pages on partial edits", () => {
		const root = makeTempProject();
		dirs.push(root);

		const full = new ContentPruneCoordinator(root);
		full.prepareBuild(noopLogger);
		full.finishBuild(noopLogger);
		const initialPartialsHash = process.env.CF_DOCS_PARTIALS_HASH;

		// Seed a valid rss-html-cache (required for partial edits since RSS feeds
		// invalidate when `CF_DOCS_PARTIALS_HASH` changes).
		fs.writeFileSync(
			path.join(root, "node_modules/.astro/rss-html-cache.v8"),
			v8.serialize({
				version: 1,
				codeHash: full.codeHash,
				entries: new Map([["changelog:workers/a:1", "<p>a</p>"]]),
			}),
		);

		// Editing a nested leaf partial (guide -> note -> leaf-note) must
		// transitively keep and invalidate both `note` and `guide`, and rotate
		// `CF_DOCS_PARTIALS_HASH`.
		fs.writeFileSync(
			path.join(root, "src/content/partials/workers/leaf-note.mdx"),
			"Updated nested leaf partial.\n",
		);
		const partialRun = new ContentPruneCoordinator(root);
		expect(process.env.CF_DOCS_PARTIALS_HASH).not.toBe(initialPartialsHash);
		partialRun.prepareBuild(noopLogger);
		expect(partialRun.isPrunedMode).toBe(true);
		expect(
			partialRun.keepModules.has("src/content/partials/workers/leaf-note.mdx"),
		).toBe(true);
		expect(
			partialRun.keepModules.has("src/content/partials/workers/note.mdx"),
		).toBe(true);
		expect(
			partialRun.keepModules.has("src/content/docs/workers/guide.mdx"),
		).toBe(true);
		expect(partialRun.keepModules.has("src/content/docs/pages/index.mdx")).toBe(
			false,
		);
		partialRun.finishBuild(noopLogger);

		// Frontmatter edit in workers/ should keep all workers/ docs + their partials,
		// without keeping pages/.
		fs.writeFileSync(
			path.join(root, "src/content/docs/workers/index.mdx"),
			"---\ntitle: Renamed Workers\n---\n\nHello workers.\n",
		);
		const fmRun = new ContentPruneCoordinator(root);
		fmRun.prepareBuild(noopLogger);
		expect(fmRun.isPrunedMode).toBe(true);
		expect(fmRun.keepModules.has("src/content/docs/workers/index.mdx")).toBe(
			true,
		);
		expect(fmRun.keepModules.has("src/content/docs/workers/guide.mdx")).toBe(
			true,
		);
		expect(fmRun.keepModules.has("src/content/partials/workers/note.mdx")).toBe(
			true,
		);
		expect(fmRun.keepModules.has("src/content/docs/pages/index.mdx")).toBe(
			false,
		);
		fmRun.finishBuild(noopLogger);
	});

	it("falls back to full build on code, image, or remote data changes and recovers from aborted pruned runs", () => {
		const root = makeTempProject();
		dirs.push(root);

		const full = new ContentPruneCoordinator(root);
		full.prepareBuild(noopLogger);
		full.finishBuild(noopLogger);

		// Start a pruned run without calling finishBuild (simulating a crash).
		fs.writeFileSync(
			path.join(root, "src/content/docs/workers/index.mdx"),
			"---\ntitle: Workers\n---\n\nEdited.\n",
		);
		const crashed = new ContentPruneCoordinator(root);
		crashed.prepareBuild(noopLogger);
		expect(crashed.isPrunedMode).toBe(true);
		expect(
			fs.existsSync(
				path.join(root, "node_modules/.astro/incremental-build.pre-prune.json"),
			),
		).toBe(true);

		// Next run recovers the backed-up manifest automatically.
		// Modify an image in src/assets -> must fall back to full build.
		fs.writeFileSync(
			path.join(root, "src/assets/diagram.png"),
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]),
		);
		const recovered = new ContentPruneCoordinator(root);
		recovered.prepareBuild(noopLogger);
		expect(recovered.isPrunedMode).toBe(false);
		expect(
			fs.existsSync(
				path.join(root, "node_modules/.astro/incremental-build.pre-prune.json"),
			),
		).toBe(false);
		const restoredManifest = JSON.parse(
			fs.readFileSync(
				path.join(root, "node_modules/.astro/incremental-build.json"),
				"utf-8",
			),
		);
		expect(
			restoredManifest.routes["src/pages/[...slug].astro"].paths["/pages"]
				.contentHashes,
		).toEqual({ "src/content/docs/pages/index.mdx": "h-pages" });

		// Also verify rss-html-cache feed dedup when merging deltas.
		const dotAstro = path.join(root, "node_modules/.astro");
		fs.writeFileSync(
			path.join(dotAstro, "rss-html-cache.v8"),
			v8.serialize({
				version: 1,
				codeHash: recovered.codeHash,
				entries: new Map([["feed:index.xml:oldkey", "<old/>"]]),
			}),
		);
		fs.writeFileSync(
			path.join(dotAstro, "rss-html-delta-1-1.v8"),
			v8.serialize(new Map([["feed:index.xml:newkey", "<new/>"]])),
		);
		recovered.finishBuild(noopLogger);
		const merged = v8.deserialize(
			fs.readFileSync(path.join(dotAstro, "rss-html-cache.v8")),
		) as { entries: Map<string, string> };
		expect(merged.entries.has("feed:index.xml:oldkey")).toBe(false);
		expect(merged.entries.get("feed:index.xml:newkey")).toBe("<new/>");

		// Modifying openapi.lock.json must change codeHash and force a full build.
		fs.writeFileSync(path.join(root, "openapi.lock.json"), '{"sha":"abc"}\n');
		const afterOpenApi = new ContentPruneCoordinator(root);
		expect(afterOpenApi.codeHash).not.toBe(recovered.codeHash);
		afterOpenApi.prepareBuild(noopLogger);
		expect(afterOpenApi.isPrunedMode).toBe(false);
	});
});
