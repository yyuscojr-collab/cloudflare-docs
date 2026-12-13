import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { getChangelogs, getRSSItems } from "~/util/changelog";
import {
	buildRssFeedCacheKey,
	getCachedRssFeedXml,
	setCachedRssFeedXml,
} from "~/util/container";

export const GET: APIRoute = async ({ locals }) => {
	const notes = await getChangelogs({
		filter: (entry) => !entry.data.hidden,
	});

	const feedKey = buildRssFeedCacheKey("index.md.xml", notes);
	const cachedXml = getCachedRssFeedXml(feedKey);
	if (cachedXml !== undefined) {
		return new Response(cachedXml, {
			headers: { "Content-Type": "application/xml; charset=utf-8" },
		});
	}

	const items = await getRSSItems({
		notes,
		locals,
	});

	const response = await rss({
		title: "Cloudflare changelogs",
		description: `Variant of the Cloudflare changelog with Markdown content rather than HTML`,
		site: "https://developers.cloudflare.com/changelog/",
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
