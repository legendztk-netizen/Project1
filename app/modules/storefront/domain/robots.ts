const productionStorefrontOrigin = "https://customhoseco.com";

/**
 * SEO-tool link crawlers. They send no visitors, yet re-crawl every catalog page and
 * each uncached catalog page costs thousands of D1 rows on the Free plan (SERanking alone
 * made about 550 requests a day in December 2026). Search engines stay allowed.
 */
export const blockedSeoCrawlers = [
  "SERankingBacklinksBot",
  "AhrefsBot",
  "SemrushBot",
  "MJ12bot",
  "DotBot",
  "BLEXBot",
  "DataForSeoBot",
  "barkrowler",
] as const;

const blockedSeoCrawlerTokens = blockedSeoCrawlers.map((agent) =>
  agent.toLowerCase(),
);

/**
 * Matches the same SEO-tool link crawlers `robots.txt` disallows so the Worker can
 * turn them away before touching D1 while their cached `robots.txt` catches up or
 * when a crawler ignores `robots.txt`. Search-engine crawlers never match.
 */
export function isBlockedSeoCrawler(userAgent: string | null | undefined) {
  if (!userAgent) return false;
  const normalized = userAgent.toLowerCase();
  return blockedSeoCrawlerTokens.some((token) => normalized.includes(token));
}

/**
 * The storefront robots.txt: let search engines crawl everything and point at the sitemap;
 * SEO-tool link crawlers are turned away. Private pages stay out of the index through
 * noindex, not Disallow, because a crawler must fetch a page to see its noindex. A missing
 * or blank origin falls back to production rather than writing `undefined/sitemap.xml`.
 */
export function robotsTxt(origin: string | undefined) {
  const base = (origin?.trim() || productionStorefrontOrigin).replace(
    /\/+$/,
    "",
  );
  return [
    ...blockedSeoCrawlers.map((agent) => `User-agent: ${agent}`),
    "Disallow: /",
    "",
    "User-agent: *",
    "Allow: /",
    "",
    `Sitemap: ${base}/sitemap.xml`,
    "",
  ].join("\n");
}

/** The admin host serves the same Worker, storefront included; nothing there is for crawlers. */
export const adminRobotsTxt = ["User-agent: *", "Disallow: /", ""].join("\n");

/** Whether a request reached the admin host. Scheme and port are ignored, so `http://` requests count too. */
export function isAdminHost(url: URL, adminOrigin: string) {
  return url.hostname === new URL(adminOrigin).hostname;
}

// Crawlable but kept out of search results on every host.
const privatePaths = new Set([
  "/sign-in",
  "/register",
  "/quote-list",
  "/forgot-password",
]);
// Storefront pages the admin host duplicates; the private pages above are covered already.
const adminHostDuplicatePaths = new Set([
  "/",
  "/catalog",
  "/build-a-hose",
  "/assembly-measurement-guide",
]);
const adminHostDuplicatePrefixes = ["/catalog/", "/policies/"];

/**
 * Whether an HTML page is sent with `X-Robots-Tag: noindex`. Admin pages never are: they
 * answer 401 or a sign-in form, which keeps them out of search results by itself.
 */
export function storefrontNoindex(url: URL, adminOrigin: string) {
  const path = url.pathname.toLowerCase().replace(/(.)\/+$/, "$1");
  if (privatePaths.has(path)) return true;
  return (
    isAdminHost(url, adminOrigin) &&
    (adminHostDuplicatePaths.has(path) ||
      adminHostDuplicatePrefixes.some((prefix) => path.startsWith(prefix)))
  );
}
