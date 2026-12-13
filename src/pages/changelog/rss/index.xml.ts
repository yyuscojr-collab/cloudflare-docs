/**
 * /changelog/rss/index.xml — RSS feed of all (non-hidden) changelog entries.
 * CF source: cloudflare-docs/src/pages/changelog/rss/index.xml.ts
 */
import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { config } from "virtual:nimbus/config";
import { getChangelogs, getRSSItems } from "~/util/changelog";
import {
	buildRssFeedCacheKey,
	getCachedRssFeedXml,
	setCachedRssFeedXml,
} from "~/util/container";

export const prerender = true;

export const GET: APIRoute = async ({ locals }) => {
	const notes = await getChangelogs({
		filter: (entry) => !entry.data.hidden,
	});

	const feedKey = buildRssFeedCacheKey("index.xml", notes);
	const cachedXml = getCachedRssFeedXml(feedKey);
	if (cachedXml !== undefined) {
		return new Response(cachedXml, {
			headers: { "Content-Type": "application/xml; charset=utf-8" },
		});
	}

	const items = await getRSSItems({ notes, locals });

	const response = await rss({
		title: "Cloudflare changelogs",
		description: "Updates to various Cloudflare products",
		site: new URL("/changelog/", config.site).href,
		items,
	});
	if (feedKey) {
		const xml = await response.text();
		setCachedRssFeedXml(feedKey, xml);
		return new Response(xml, {
			status: response.status,
			headers: response.headers,
		});
	}
	return response;
};
