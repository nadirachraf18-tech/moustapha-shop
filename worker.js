export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const send = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: cors });

    try {
      if (url.pathname === "/api/health") {
        return send({ ok: true, service: "moustapha-shop-api" });
      }

      if (request.method !== "GET") {
        return send({ error: "Method not allowed" }, 405);
      }

      if (url.pathname === "/api/categories") {
        const { results = [] } = await env.DB
          .prepare("SELECT id,name,sort_order,is_active,created_at FROM categories WHERE is_active=1 ORDER BY sort_order,name")
          .all();
        return send({ categories: results });
      }

      if (url.pathname === "/api/products") {
        const { results = [] } = await env.DB
          .prepare("SELECT * FROM products WHERE is_active=1 ORDER BY created_at DESC")
          .all();

        const parse = (value, fallback) => {
          try { return JSON.parse(value ?? ""); } catch { return fallback; }
        };

        return send({
          products: results.map((product) => ({
            ...product,
            images: parse(product.images, []),
            colors: parse(product.colors, []),
            sizes: parse(product.sizes, []),
            variant_stock: parse(product.variant_stock, {}),
            videos: parse(product.videos, []),
            color_images: parse(product.color_images, {}),
            is_active: !!product.is_active,
            is_new: !!product.is_new,
            is_featured: !!product.is_featured,
            is_demo: !!product.is_demo
          }))
        });
      }

      if (url.pathname === "/api/settings") {
        const { results = [] } = await env.DB
          .prepare("SELECT key,value FROM site_settings")
          .all();
        return send({ settings: Object.fromEntries(results.map((item) => [item.key, item.value])) });
      }

      return send({ error: "Not found" }, 404);
    } catch (error) {
      return send({ error: "Internal server error", detail: String(error?.message || error) }, 500);
    }
  }
};
