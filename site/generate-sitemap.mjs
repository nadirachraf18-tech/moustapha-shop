import { readFile, writeFile } from "node:fs/promises";

const endpoint = "https://moustapha-shop-api.nadirachraf18.workers.dev/api/products";
const pageSize = 1000;
let products = [];
let fetchedSuccessfully = false;

try {
  const response = await fetch(endpoint, { headers: { Accept: "application/json" }, cache: "no-store" });
  if (!response.ok) throw new Error(`Cloudflare products API failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
  const payload = await response.json();
  if (!Array.isArray(payload.products)) throw new Error("Cloudflare returned an unexpected products response");
  products = payload.products.filter((product) => product && product.is_active !== false);
  if (products.length === 0) throw new Error("Cloudflare returned zero active products; refusing to replace the product sitemap with an incomplete one.");
  fetchedSuccessfully = true;
} catch (error) {
  const existing = await readFile(new URL("./sitemap.xml", import.meta.url), "utf8").catch(() => "");
  if (existing.includes("?product=")) {
    console.warn("Sitemap: Cloudflare is temporarily unavailable; preserving the committed product sitemap snapshot.", error instanceof Error ? error.message : String(error));
    process.exit(0);
  }
  console.warn("Sitemap: Cloudflare is unavailable and no product snapshot exists; writing only the fixed public pages.", error instanceof Error ? error.message : String(error));
}

const baseUrl = "https://www.moustapha.shop";
const today = new Date().toISOString().slice(0, 10);
const urls = [
  { loc: `${baseUrl}/`, lastmod: today, priority: "1.0", changefreq: "daily" },
  { loc: `${baseUrl}/privacy-policy`, lastmod: "2026-12-02", priority: "0.3", changefreq: "yearly" },
  ...(fetchedSuccessfully ? products.map((product) => ({
    loc: `${baseUrl}/?product=${encodeURIComponent(String(product.id))}`,
    lastmod: product.updated_at ? new Date(product.updated_at).toISOString().slice(0, 10) : today,
    priority: "0.8",
    changefreq: "weekly",
  })) : []),
];

const escapeXml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
})[character]);

const xml = `<?xml version="1.0" encoding="UTF-8"?>\\n` +
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\\n` +
  urls.map((entry) => `  <url>\\n    <loc>${escapeXml(entry.loc)}</loc>\\n    <lastmod>${entry.lastmod}</lastmod>\\n    <changefreq>${entry.changefreq}</changefreq>\\n    <priority>${entry.priority}</priority>\\n  </url>`).join("\\n") +
  "\\n</urlset>\\n";

await writeFile(new URL("./sitemap.xml", import.meta.url), xml, "utf8");
console.log(`Generated sitemap.xml with ${urls.length} URLs: 2 fixed pages + ${products.length} active products.`);
