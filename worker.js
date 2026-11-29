const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store"
  }
});

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const fromB64 = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const hex = (bytes) => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
const digest = async (value) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
const passwordHash = async (password, salt) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromB64(salt), iterations: 210000, hash: "SHA-256" }, key, 256);
  return b64(bits);
};
const randomToken = (length = 32) => {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return b64(bytes);
};
const parseJson = (value, fallback) => {
  try { return JSON.parse(value ?? ""); } catch { return fallback; }
};
const publicProduct = (p) => ({
  ...p,
  images: parseJson(p.images, []), colors: parseJson(p.colors, []), sizes: parseJson(p.sizes, []),
  variant_stock: parseJson(p.variant_stock, {}), videos: parseJson(p.videos, []),
  color_images: parseJson(p.color_images, {}),
  is_active: !!p.is_active, is_new: !!p.is_new, is_featured: !!p.is_featured, is_demo: !!p.is_demo
});

async function getAdmin(request, env) {
  const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const tokenHash = await digest(token);
  const row = await env.DB.prepare(
    "SELECT a.id,a.email,a.role,a.is_active,s.expires_at FROM admin_sessions s JOIN admin_accounts a ON a.id=s.admin_id WHERE s.token_hash=?"
  ).bind(tokenHash).first();
  if (!row || !row.is_active || row.expires_at <= new Date().toISOString()) return null;
  return row;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }});
    const path = url.pathname;
    try {
      if (path === "/api/health") return json({ ok: true, service: "moustapha-shop-api" });

      if (path === "/api/categories" && request.method === "GET") {
        const { results = [] } = await env.DB.prepare(
          "SELECT id,name,sort_order,is_active,created_at FROM categories WHERE is_active=1 ORDER BY sort_order,name"
        ).all();
        return json({ categories: results });
      }
      if (path === "/api/products" && request.method === "GET") {
        const { results = [] } = await env.DB.prepare("SELECT * FROM products WHERE is_active=1 ORDER BY created_at DESC").all();
        return json({ products: results.map(publicProduct) });
      }
      if (path === "/api/settings" && request.method === "GET") {
        const { results = [] } = await env.DB.prepare("SELECT key,value FROM site_settings").all();
        return json({ settings: Object.fromEntries(results.map(x => [x.key, x.value])) });
      }

      if (path === "/api/admin/setup" && request.method === "POST") {
        if (!env.ADMIN_BOOTSTRAP_SECRET) return json({ error: "Setup is not configured yet" }, 503);
        const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_accounts").first();
        if (Number(count?.n || 0) > 0) return json({ error: "Initial setup is already completed" }, 409);
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const secretHash = await digest(String(body.setup_secret || ""));
        const expectedHash = await digest(env.ADMIN_BOOTSTRAP_SECRET);
        if (secretHash !== expectedHash) return json({ error: "Invalid setup key" }, 401);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Enter a valid email" }, 400);
        if (password.length < 12) return json({ error: "Password must be at least 12 characters" }, 400);
        const salt = randomToken(16);
        const hash = await passwordHash(password, salt);
        const id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO admin_accounts (id,email,password_hash,password_salt,role) VALUES (?,?,?,?, 'super_admin')")
          .bind(id, email, hash, salt).run();
        return json({ ok: true, message: "Super admin created. You can now sign in." }, 201);
      }

      if (path === "/api/admin/login" && request.method === "POST") {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const admin = await env.DB.prepare("SELECT * FROM admin_accounts WHERE email=? AND is_active=1").bind(email).first();
        if (!admin) return json({ error: "Email or password is incorrect" }, 401);
        const hash = await passwordHash(password, admin.password_salt);
        if (hash !== admin.password_hash) return json({ error: "Email or password is incorrect" }, 401);
        const token = randomToken(32);
        const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        await env.DB.prepare("INSERT INTO admin_sessions (token_hash,admin_id,expires_at) VALUES (?,?,?)")
          .bind(await digest(token), admin.id, expires).run();
        await env.DB.prepare("UPDATE admin_accounts SET last_login_at=CURRENT_TIMESTAMP WHERE id=?").bind(admin.id).run();
        return json({ token, expires_at: expires, admin: { id: admin.id, email: admin.email, role: admin.role } });
      }

      if (path.startsWith("/api/admin/")) {
        const admin = await getAdmin(request, env);
        if (!admin) return json({ error: "Unauthorized" }, 401);

        if (path === "/api/admin/me" && request.method === "GET") {
          return json({ admin: { id: admin.id, email: admin.email, role: admin.role } });
        }
        if (path === "/api/admin/logout" && request.method === "POST") {
          const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
          if (token) await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash=?").bind(await digest(token)).run();
          return json({ ok: true });
        }
        if (path === "/api/admin/products" && request.method === "GET") {
          const { results = [] } = await env.DB.prepare("SELECT * FROM products ORDER BY created_at DESC").all();
          return json({ products: results.map(publicProduct) });
        }
        if (path === "/api/admin/products" && request.method === "POST") {
          const p = await request.json();
          const id = crypto.randomUUID();
          const name = String(p.name || "").trim();
          const price = Number(p.price);
          if (!name || name.length > 160 || !Number.isFinite(price) || price < 0) return json({ error: "Product name and valid price are required" }, 400);
          const arr = (v) => JSON.stringify(Array.isArray(v) ? v : []);
          await env.DB.prepare(`INSERT INTO products
            (id,name,description,price,old_price,category_id,stock,images,video_url,colors,sizes,is_active,is_new,is_featured,is_demo,variant_stock,videos,color_images,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`)
            .bind(id,name,String(p.description || ""),price,p.old_price == null || p.old_price === "" ? null : Number(p.old_price),
              p.category_id || null,Math.max(0,Number(p.stock)||0),arr(p.images),p.video_url || null,arr(p.colors),arr(p.sizes),
              p.is_active === false ? 0 : 1,p.is_new ? 1 : 0,p.is_featured ? 1 : 0,p.is_demo ? 1 : 0,
              JSON.stringify(p.variant_stock || {}),arr(p.videos),JSON.stringify(p.color_images || {})).run();
          return json({ ok: true, id }, 201);
        }
        const productMatch = path.match(/^\/api\/admin\/products\/([^/]+)$/);
        if (productMatch && request.method === "PUT") {
          const p = await request.json();
          const id = productMatch[1];
          const name = String(p.name || "").trim();
          const price = Number(p.price);
          if (!name || name.length > 160 || !Number.isFinite(price) || price < 0) return json({ error: "Product name and valid price are required" }, 400);
          const arr = (v) => JSON.stringify(Array.isArray(v) ? v : []);
          const result = await env.DB.prepare(`UPDATE products SET name=?,description=?,price=?,old_price=?,category_id=?,stock=?,images=?,video_url=?,colors=?,sizes=?,is_active=?,is_new=?,is_featured=?,is_demo=?,variant_stock=?,videos=?,color_images=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .bind(name,String(p.description || ""),price,p.old_price == null || p.old_price === "" ? null : Number(p.old_price),
              p.category_id || null,Math.max(0,Number(p.stock)||0),arr(p.images),p.video_url || null,arr(p.colors),arr(p.sizes),
              p.is_active === false ? 0 : 1,p.is_new ? 1 : 0,p.is_featured ? 1 : 0,p.is_demo ? 1 : 0,
              JSON.stringify(p.variant_stock || {}),arr(p.videos),JSON.stringify(p.color_images || {}),id).run();
          if (!result.meta?.changes) return json({ error: "Product not found" }, 404);
          return json({ ok: true });
        }
        if (productMatch && request.method === "DELETE") {
          const result = await env.DB.prepare("DELETE FROM products WHERE id=?").bind(productMatch[1]).run();
          if (!result.meta?.changes) return json({ error: "Product not found" }, 404);
          return json({ ok: true });
        }
        return json({ error: "Not found" }, 404);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: "Internal server error", detail: String(error?.message || error) }, 500);
    }
  }
};