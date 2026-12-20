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
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromB64(salt), iterations: 100000, hash: "SHA-256" }, key, 256);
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

function metaCatalogConfigured(env) {
  return Boolean(env.META_CATALOG_ID && env.META_ACCESS_TOKEN);
}
function metaProductPayload(product, env) {
  const images = parseJson(product.images, []);
  const firstImage = images[0];
  let imageUrl = typeof firstImage === "string" ? firstImage : (firstImage?.url || firstImage?.src || "");
  const siteUrl = String(env.META_SITE_URL || "https://www.moustapha.shop").replace(/\/+$/, "");
  if (imageUrl && !/^https?:\/\//i.test(imageUrl)) imageUrl = new URL(imageUrl, siteUrl).toString();
  const variants = parseJson(product.variant_stock, {});
  const variantValues = Object.values(variants || {}).map(Number).filter(Number.isFinite);
  const inventory = variantValues.length ? variantValues.reduce((total, value) => total + Math.max(0, value), 0) : Math.max(0, Number(product.stock) || 0);
  const active = Boolean(product.is_active) && !Boolean(product.is_demo);
  const available = active && inventory > 0;
  const currentPrice = Math.max(0, Number(product.price) || 0);
  const oldPrice = Math.max(0, Number(product.old_price) || 0);
  const hasSalePrice = oldPrice > currentPrice;
  const productUrl = new URL(siteUrl);
  productUrl.searchParams.set("product", String(product.id));
  const data = {
    name: String(product.name || "").slice(0, 200),
    description: String(product.description || "").slice(0, 9999),
    url: productUrl,
    price: (hasSalePrice ? oldPrice : currentPrice).toFixed(2) + " MAD",
    currency: "MAD",
    availability: available ? "in stock" : "out of stock",
    condition: "new",
    brand: "Moustapha Shop",
    inventory,
    product_type: String(product.category_name || "Vêtements femme"),
    item_sub_type: "CLOTHING"
  };
  if (imageUrl) data.image_url = imageUrl;
  if (hasSalePrice) data.sale_price = currentPrice.toFixed(2) + " MAD";
  const colors = parseJson(product.colors, []);
  const sizes = parseJson(product.sizes, []);
  if (Array.isArray(colors) && colors.length) data.color = colors.join(", ").slice(0, 200);
  if (Array.isArray(sizes) && sizes.length) data.size = sizes.join(", ").slice(0, 200);
  return { method: "UPDATE", retailer_id: String(product.id), data };
}
async function sendMetaCatalogBatch(env, requests) {
  if (!metaCatalogConfigured(env)) return { configured: false, skipped: true, reason: "META_CATALOG_ID or META_ACCESS_TOKEN is missing" };
  if (!requests.length) return { configured: true, handles: [], validation_status: [] };
  const version = String(env.META_GRAPH_API_VERSION || "v27.0").replace(/^\/?/, "");
  const endpoint = `https://graph.facebook.com/${version}/${encodeURIComponent(env.META_CATALOG_ID)}/items_batch`;
  const body = new URLSearchParams();
  body.set("access_token", env.META_ACCESS_TOKEN);
  body.set("item_type", "PRODUCT_ITEM");
  body.set("allow_upsert", "true");
  body.set("requests", JSON.stringify(requests));
  const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.error) throw new Error(result.error?.message || `Meta Catalog API returned HTTP ${response.status}`);
  return { configured: true, ...result };
}
async function syncMetaProductIds(env, ids) {
  if (!metaCatalogConfigured(env) || !ids.length) return { skipped: true };
  const uniqueIds = [...new Set(ids.map(String))];
  const marks = uniqueIds.map(() => "?").join(",");
  const { results = [] } = await env.DB.prepare("SELECT p.*,c.name AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.id IN (" + marks + ")").bind(...uniqueIds).all();
  const byId = new Map(results.map(product => [String(product.id), product]));
  const requests = [];
  for (const id of uniqueIds) {
    const product = byId.get(id);
    if (!product) requests.push({ method: "DELETE", retailer_id: id });
    else {
      const request = metaProductPayload(product, env);
      if (request.data.image_url || request.data.availability === "out of stock") requests.push(request);
      else console.warn("Meta Catalog sync skipped active product without a public image URL:", id);
    }
  }
  if (!requests.length) return { skipped: true, reason: "No products with valid image URLs" };
  return sendMetaCatalogBatch(env, requests);
}
function scheduleMetaSync(ctx, promise) {
  const task = Promise.resolve(promise).catch(error => console.error("Meta Catalog sync failed:", String(error?.message || error)));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
  else void task;
}
async function syncAllMetaProducts(env) {
  if (!metaCatalogConfigured(env)) return { configured: false, error: "Set META_CATALOG_ID and META_ACCESS_TOKEN in Cloudflare Worker settings first." };
  const { results = [] } = await env.DB.prepare("SELECT p.*,c.name AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.created_at DESC").all();
  let skipped = 0;
  const requests = results.map(product => {
    const request = metaProductPayload(product, env);
    if (!request.data.image_url && request.data.availability !== "out of stock") { skipped++; return null; }
    return request;
  }).filter(Boolean);
  const batches = [];
  for (let i = 0; i < requests.length; i += 200) {
    const result = await sendMetaCatalogBatch(env, requests.slice(i, i + 200));
    batches.push({ handles: result.handles || [], validation_status: result.validation_status || [] });
  }
  return { configured: true, total: results.length, submitted: requests.length, skipped_missing_image: skipped, batches };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }});
    const path = url.pathname;
    if (path === "/" && request.method === "GET") return json({ ok: true, service: "moustapha-shop-api", health: "/api/health", admin: "/admin" });
    try {
      if (path === "/admin/reset-password" && request.method === "GET") return new Response(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Réinitialiser — Moustapha Shop</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090c;color:#fff;font:15px system-ui;padding:20px}.card{width:min(430px,100%);box-sizing:border-box;background:#17171c;border:1px solid #39343a;border-radius:20px;padding:28px}h1{font-size:24px;margin:0 0 8px}p{color:#aaa;line-height:1.5}label{display:block;margin:18px 0 7px;color:#bbb;font-size:13px}input{box-sizing:border-box;width:100%;padding:14px;border-radius:10px;border:1px solid #393943;background:#101014;color:white;font:inherit}button{width:100%;margin-top:20px;padding:14px;border:0;border-radius:10px;background:linear-gradient(110deg,#e7a1b5,#d7b56d);font-weight:800;font-size:15px;cursor:pointer}.msg{margin-top:14px;color:#fca5a5}.ok{color:#86efac}</style><main class="card"><h1>Réinitialiser le mot de passe</h1><p>Créez un nouveau mot de passe pour votre compte Super Admin.</p><form id="f"><label>Nouveau mot de passe (12 caractères minimum)</label><input id="p" type="password" minlength="12" autocomplete="new-password" required><label>Confirmer le mot de passe</label><input id="p2" type="password" minlength="12" autocomplete="new-password" required><button>Enregistrer le nouveau mot de passe</button></form><div id="m" class="msg"></div></main><script>document.getElementById("f").addEventListener("submit",async e=>{e.preventDefault();const p=document.getElementById("p").value,p2=document.getElementById("p2").value,m=document.getElementById("m");if(p!==p2){m.textContent="Les mots de passe ne correspondent pas.";return}if(p.length<12){m.textContent="12 caractères minimum.";return}const token=new URLSearchParams(location.search).get("token");if(!token){m.textContent="Lien invalide ou incomplet.";return}m.textContent="Enregistrement…";try{const r=await fetch("/api/admin/reset-password",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token,password:p})});const d=await r.json();if(!r.ok)throw new Error(d.error||"Erreur");m.className="msg ok";m.textContent="Mot de passe modifié. Vous pouvez maintenant vous connecter.";document.getElementById("f").remove()}catch(err){m.textContent=err.message}});</script></html>`, {headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
      if (path === "/admin" || path === "/admin/") return new Response(""<!doctype html>\n<html lang=\"fr\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<meta name=\"robots\" content=\"noindex,nofollow\">\n<title>Moustapha Shop — Admin</title>\n<style>\n:root{color-scheme:dark;--bg:#09090b;--panel:#151518;--panel2:#1d1d21;--line:#303036;--text:#f7f7f8;--muted:#a1a1aa;--pink:#e7a1b5;--gold:#d7b56d;--danger:#f87171}\n*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top left,#2b1821 0,transparent 38%),var(--bg);color:var(--text);font:14px Inter,system-ui,Arial,sans-serif;min-height:100vh}\nbutton,input,textarea,select{font:inherit}button{cursor:pointer;border:0;border-radius:10px;padding:11px 16px;background:linear-gradient(120deg,var(--pink),var(--gold));color:#171216;font-weight:750}button.secondary{background:var(--panel2);color:var(--text);border:1px solid var(--line)}button.danger{background:#3a1d22;color:#fecaca;border:1px solid #71333d}\ninput,textarea,select{width:100%;padding:12px 13px;border:1px solid var(--line);border-radius:10px;background:#101014;color:var(--text);outline:none}input:focus,textarea:focus,select:focus{border-color:var(--pink)}label{display:block;color:var(--muted);font-size:12px;margin:0 0 7px}.field{margin:14px 0}\n.shell{max-width:1180px;margin:auto;padding:26px}.top{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:24px}.brand{display:flex;align-items:center;gap:12px}.mark{width:42px;height:42px;border-radius:13px;background:linear-gradient(140deg,var(--pink),var(--gold));display:grid;place-items:center;color:#151015;font-weight:900;font-size:19px}.brand strong{font-size:17px;letter-spacing:.4px}.brand small{display:block;color:var(--muted);margin-top:3px}.panel{background:linear-gradient(145deg,#19191e,#111114);border:1px solid var(--line);border-radius:18px;padding:24px;box-shadow:0 18px 60px #0005}.auth{max-width:460px;margin:7vh auto}.auth h1{margin:0 0 6px;font-size:26px}.muted{color:var(--muted)}.notice{padding:12px;border-radius:10px;background:#241d22;border:1px solid #5b3b49;color:#f4cbd8;margin:14px 0;line-height:1.5}.hidden{display:none!important}.layout{display:grid;grid-template-columns:220px 1fr;gap:20px}.side{align-self:start}.nav{display:grid;gap:8px;margin-top:18px}.nav button{text-align:left;background:transparent;color:var(--muted);border:1px solid transparent}.nav button.active,.nav button:hover{background:#292128;color:var(--text);border-color:#57404a}.content h1{font-size:25px;margin:0 0 6px}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:22px 0}.stat{padding:17px;background:var(--panel2);border:1px solid var(--line);border-radius:13px}.stat small{color:var(--muted)}.stat strong{display:block;font-size:25px;margin-top:7px}.toolbar{display:flex;justify-content:space-between;gap:12px;align-items:center;margin:20px 0}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:12px}table{width:100%;border-collapse:collapse;min-width:620px}th,td{text-align:left;padding:13px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:600;background:#111114}td small{color:var(--muted)}.actions{display:flex;gap:7px}.actions button{padding:7px 10px}.formgrid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}.wide{grid-column:1/-1}.modal{position:fixed;inset:0;background:#000a;display:grid;place-items:center;padding:18px;z-index:5}.modal .panel{width:min(680px,100%);max-height:90vh;overflow:auto}.modalhead{display:flex;justify-content:space-between;align-items:center}.modalhead h2{margin:0}.error{color:#fca5a5;margin-top:10px}.success{color:#86efac;margin-top:10px}.right{display:flex;gap:9px;align-items:center}.apirow{display:grid;grid-template-columns:1fr auto;gap:8px;margin-top:16px}@media(max-width:760px){.shell{padding:16px}.layout{grid-template-columns:1fr}.side{display:flex;align-items:center;justify-content:space-between}.nav{display:flex;margin:0}.nav button{padding:8px}.stats{grid-template-columns:1fr}.top{align-items:flex-start}.formgrid{grid-template-columns:1fr}.wide{grid-column:auto}}\n\nbody{background:radial-gradient(ellipse at 8% 0%,#38202b 0,transparent 32%),radial-gradient(ellipse at 100% 12%,#292116 0,transparent 25%),#09090c}\n.shell{max-width:1480px;padding:30px 34px}.top{padding:8px 2px 20px;border-bottom:1px solid #ffffff12;margin-bottom:26px}\n.mark{width:50px;height:50px;border-radius:16px;box-shadow:0 8px 30px #e7a1b533}.brand strong{font-size:19px;letter-spacing:.7px}\n.panel{background:linear-gradient(145deg,#18181df2,#101014f5);border:1px solid #ffffff18;border-radius:22px;box-shadow:0 22px 70px #0006}\n.layout{grid-template-columns:248px minmax(0,1fr);gap:22px}.side{position:sticky;top:20px;padding:22px 16px;min-height:calc(100vh - 150px)}\n.side-title{padding:4px 12px 14px;color:#f7dce5;font-size:12px;text-transform:uppercase;letter-spacing:1.4px}\n.nav{gap:7px;margin-top:0}.nav button{display:flex;align-items:center;gap:12px;width:100%;padding:13px 14px;border-radius:12px;font-size:14px;font-weight:650}\n.nav button .nav-icon{width:25px;height:25px;display:grid;place-items:center;border-radius:8px;background:#ffffff0b}\n.nav button.active,.nav button:hover{background:linear-gradient(110deg,#e7a1b522,#d7b56d12);border-color:#e7a1b54a;color:#fff}\n.content{min-height:540px;padding:30px}.content h1{font-size:29px;letter-spacing:-.7px}\n.page-subtitle{margin:8px 0 0;color:#a1a1aa}.page-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}\n.eyebrow{color:#e7a1b5;font-size:11px;text-transform:uppercase;letter-spacing:1.6px;font-weight:800;margin-bottom:8px}\n.stats{grid-template-columns:repeat(3,minmax(0,1fr));gap:15px;margin:28px 0}\n.stat{position:relative;overflow:hidden;padding:20px;border-radius:17px;background:linear-gradient(145deg,#222127,#17171c);border:1px solid #ffffff12}\n.stat:after{content:\"\";position:absolute;width:90px;height:90px;right:-35px;top:-40px;border-radius:50%;background:#e7a1b516}\n.stat small{font-size:12px}.stat strong{font-size:30px;letter-spacing:-.6px}.stat .stat-note{display:block;margin-top:8px;color:#85858f;font-size:11px}\n.quick-panel{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:22px;border-radius:17px;border:1px solid #e7a1b52a;background:linear-gradient(110deg,#e7a1b510,#d7b56d0a)}\n.quick-panel h3{margin:0 0 6px;font-size:16px}.quick-panel p{margin:0;color:#a1a1aa;font-size:12px}\n.toolbar{margin:24px 0 16px;align-items:center}.toolbar-controls{display:flex;gap:10px;align-items:center;flex:1;max-width:620px}\n.toolbar-controls input{max-width:390px}.toolbar-controls select{max-width:170px}\n.table-wrap{border-color:#ffffff14;border-radius:15px;background:#101014}\ntable{min-width:720px}th{font-size:11px;text-transform:uppercase;letter-spacing:.8px;background:#17171c}\ntd{font-size:13px}tr:last-child td{border-bottom:0}tbody tr:hover{background:#ffffff05}\n.product-cell{display:flex;align-items:center;gap:11px;min-width:210px}.product-thumb{width:44px;height:52px;object-fit:cover;border-radius:9px;background:#28282e;border:1px solid #ffffff14}\n.product-placeholder{width:44px;height:52px;border-radius:9px;display:grid;place-items:center;background:#29232a;color:#e7a1b5;font-size:18px}\n.status-pill{display:inline-flex;padding:5px 9px;border-radius:999px;font-size:11px;font-weight:700;background:#163528;color:#9be2b9}.status-pill.off{background:#34272a;color:#f0b6bd}\n.stock-low{color:#f0b6bd;font-weight:700}.actions button{font-size:11px}\n#productSearch{padding-left:38px;background:#101014}.search-wrap{position:relative;flex:1}.search-wrap:before{content:\"⌕\";position:absolute;left:14px;top:7px;font-size:22px;color:#92929b}\n.empty-state{padding:38px;text-align:center;color:#92929b}.modal .panel{border-radius:20px}\n@media(max-width:850px){.shell{padding:18px}.layout{grid-template-columns:1fr}.side{position:static;min-height:0;padding:14px}.side-title{display:none}.nav{display:flex;overflow:auto}.nav button{white-space:nowrap;width:auto}.content{padding:20px}.stats{grid-template-columns:1fr}.toolbar{align-items:stretch;flex-direction:column}.toolbar-controls{max-width:none}.toolbar-controls input{max-width:none}.toolbar-controls select{max-width:150px}}\n@media(max-width:540px){.top{align-items:flex-start}.brand strong{font-size:15px}.top .right{flex-direction:column;align-items:flex-end}.content h1{font-size:24px}.quick-panel{align-items:flex-start;flex-direction:column}.toolbar-controls{flex-direction:column}.toolbar-controls select{max-width:none}}\n\n:root{--bg:#09090d;--line:#302936;--pink:#f05a9d}body{background:radial-gradient(ellipse at 0 0,#351b2a 0,transparent 30%),#09090d;color:#fff}.shell{max-width:1600px;padding:22px 26px}.top{background:#111017;border:1px solid #302936;border-radius:17px;padding:15px 20px;margin-bottom:20px}.mark{background:linear-gradient(145deg,#f05a9d,#c83d7d)}.layout{grid-template-columns:250px minmax(0,1fr);gap:18px}.side{position:sticky;top:18px;min-height:calc(100vh - 130px);display:flex;flex-direction:column;justify-content:space-between;background:linear-gradient(180deg,#17121b,#100f15);border-color:#302936;padding:18px 13px}.nav{display:grid;gap:6px}.nav button{display:flex;align-items:center;gap:12px;width:100%;padding:13px;border-radius:12px;color:#e4e1e7;font-weight:600}.nav button.active{background:linear-gradient(105deg,#f05a9d44,#c83d7d22);border:1px solid #f05a9d70;color:#fff}.nav-icon{width:29px;height:29px;border-radius:9px;display:grid;place-items:center;background:#ffffff0c;color:#f4a1c5}.side-status{display:flex;align-items:center;gap:9px;padding:14px 10px;color:#bdb7c2;font-size:12px;border-top:1px solid #ffffff12}.side-status i{width:8px;height:8px;border-radius:50%;background:#22c55e}.content{padding:26px;background:transparent;border:0;box-shadow:none}.stats.premium-stats{grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin:25px 0}.premium-stats .stat{min-height:125px;padding:18px 16px 14px 64px;border-radius:15px;background:linear-gradient(145deg,#201b25,#15131a);border:1px solid #ffffff16}.premium-stats .stat-icon{position:absolute;left:16px;top:18px;width:38px;height:38px;border-radius:12px;display:grid;place-items:center;font-size:20px;color:#fff;background:#f05a9d48}.premium-stats .stat strong{font-size:27px;margin-top:7px;overflow-wrap:anywhere}.dashboard-grid{display:grid;grid-template-columns:minmax(0,2fr) minmax(280px,1fr);gap:14px}.dash-panel{min-width:0;background:linear-gradient(145deg,#1b1821,#131118);border:1px solid #302936;border-radius:16px;padding:18px}.dash-panel-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:16px}.dash-panel-head h2{font-size:16px;margin:0 0 5px}.dash-panel-head p{font-size:11px;color:#a1a1aa;margin:0}.live-label,.count-pill{font-size:10px;color:#f3a5c6;border:1px solid #f05a9d55;background:#f05a9d13;border-radius:20px;padding:5px 9px}.revenue-panel{grid-column:1}.distribution-panel{grid-column:2}.recent-panel{grid-column:1/-1}.chart-bars{display:flex;gap:12px;height:175px;padding:8px 4px 0}.chart-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:7px;min-width:0}.chart-value{font-size:10px;color:#cfc6d0;white-space:nowrap}.chart-track{height:125px;width:100%;display:flex;align-items:flex-end;background:repeating-linear-gradient(to top,#ffffff0c 0 1px,transparent 1px 31px);border-bottom:1px solid #ffffff22}.chart-bar{width:min(32px,65%);margin:auto 0 0;border-radius:7px 7px 2px 2px;background:linear-gradient(180deg,#f47ab0,#c83d7d)}.chart-col small{font-size:10px;color:#aaa2ae}.chart-caption{border-top:1px solid #ffffff12;padding-top:10px;margin-top:8px;color:#a1a1aa;font-size:11px}.donut-wrap{display:flex;align-items:center;gap:18px;min-height:180px;justify-content:center;flex-wrap:wrap}.donut{width:142px;height:142px;border-radius:50%;display:grid;place-items:center;position:relative;flex:none}.donut:before{content:\"\";position:absolute;inset:17px;background:#17151d;border-radius:50%}.donut-center{position:relative;text-align:center}.donut-center strong{font-size:25px}.donut-center small{display:block;font-size:10px;color:#aaa}.legend{display:grid;gap:9px;min-width:125px;flex:1}.legend div{display:grid;grid-template-columns:9px 1fr auto;gap:7px;align-items:center;font-size:11px}.legend i{width:8px;height:8px;border-radius:50%}.table-wrap{border-color:#ffffff12;border-radius:12px}table{min-width:640px}th{background:#211c26;color:#bdb4c1;font-size:10px}td{font-size:11px}.status-pending{background:#4a3518;color:#fcd34d}.status-confirmed{background:#17334a;color:#93c5fd}.status-preparing{background:#34234c;color:#d8b4fe}.status-shipped{background:#1d3651;color:#93c5fd}.status-delivered{background:#163b2b;color:#86efac}.status-cancelled{background:#4a2028;color:#fda4af}.dash-list{display:grid;gap:12px}.dash-item{display:grid;gap:6px;padding-bottom:10px;border-bottom:1px solid #ffffff12}.dash-item-main{display:flex;justify-content:space-between;gap:12px}.dash-item b{font-size:12px}.dash-item small{font-size:10px;color:#aaa2ae}.mini-progress{height:6px;border-radius:9px;background:#ffffff12;overflow:hidden}.mini-progress i{display:block;height:100%;background:linear-gradient(90deg,#c83d7d,#f47ab0)}.stock-item{grid-template-columns:38px 1fr;align-items:center}.stock-item img,.stock-placeholder{width:38px;height:44px;object-fit:cover;border-radius:8px;background:#2a202a}.stock-placeholder{display:grid;place-items:center;color:#f3a5c6}.empty-state{padding:25px 12px;text-align:center;color:#9992a0;font-size:12px}.dashboard-foot{font-size:11px;margin-top:18px}@media(max-width:1050px){.stats.premium-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.dashboard-grid{grid-template-columns:1fr 1fr}.revenue-panel,.distribution-panel,.recent-panel{grid-column:1/-1}}@media(max-width:760px){.shell{padding:12px}.layout{grid-template-columns:1fr}.side{position:static;min-height:0}.nav{display:flex;overflow:auto}.nav button{width:auto;white-space:nowrap}.content{padding:10px}.stats.premium-stats{grid-template-columns:1fr 1fr}.dashboard-grid{grid-template-columns:1fr}.dash-panel{grid-column:1!important}}@media(max-width:480px){.stats.premium-stats{grid-template-columns:1fr}}\n/* Phase 2 — premium administration shell */\n:root{--pink:#F05A9D;--gold:#D8B16D;--bg:#09090D;--panel:#17151D;--line:#302936;--text:#FFFFFF;--muted:#A1A1AA}\nbody{background:radial-gradient(ellipse at 0 0,#3a1a2b 0,transparent 32%),radial-gradient(ellipse at 100% 0,#332617 0,transparent 23%),#09090d}\n.shell{max-width:1760px;padding:18px 22px}.top{background:linear-gradient(120deg,#17121b,#111017);border:1px solid #302936;border-radius:18px;padding:14px 20px;box-shadow:0 12px 45px #0004}.brand strong{letter-spacing:1px}\n.layout{grid-template-columns:276px minmax(0,1fr);gap:18px;align-items:start}.side{position:sticky;top:14px;height:calc(100vh - 112px);min-height:520px;overflow:hidden;display:flex;flex-direction:column;justify-content:space-between;background:linear-gradient(180deg,#19141e,#100f15);border-color:#302936;padding:15px 12px}.side>div:first-child{min-height:0;display:flex;flex-direction:column}\n.side-title{padding:6px 12px 16px;color:#f4c5d9;font-size:11px;letter-spacing:1.7px}.nav{display:flex;flex-direction:column;gap:14px;margin:0;overflow-y:auto;overflow-x:hidden;padding:0 2px 10px;scrollbar-width:thin;scrollbar-color:#493342 transparent}.nav-group{display:grid;gap:5px}.nav-group-title{padding:5px 11px;color:#8f8795;font-size:10px;text-transform:uppercase;letter-spacing:1.35px;font-weight:800}\n.nav button{min-height:42px;padding:8px 10px;gap:10px;border:1px solid transparent;border-radius:11px;text-align:left;background:transparent;color:#ddd6e1;font-size:12px;font-weight:650;white-space:nowrap}.nav button:hover{background:#ffffff08;border-color:#ffffff12}.nav button.active{background:linear-gradient(105deg,#f05a9d35,#d8b16d12);border-color:#f05a9d65;color:#fff;box-shadow:inset 3px 0 0 #f05a9d}\n.nav-icon{flex:0 0 28px;width:28px;height:28px;border-radius:9px;display:grid;place-items:center;background:#ffffff0b;color:#f4a1c5;font-size:15px}.nav-label{overflow:hidden;text-overflow:ellipsis;flex:1}.nav-soon{font-size:9px;letter-spacing:.3px;color:#d8b16d;background:#d8b16d13;border:1px solid #d8b16d30;padding:3px 5px;border-radius:5px}\n.side-status{flex:0 0 auto;margin-top:8px}.content{padding:26px 28px}.module-preview{display:flex;align-items:center;gap:18px;margin-top:26px;min-height:180px}.module-preview-icon{width:56px;height:56px;flex:0 0 56px;display:grid;place-items:center;border-radius:17px;background:#f05a9d20;color:#f4a1c5;font-size:26px}.module-preview h2{font-size:18px;margin:10px 0 6px}.module-preview p{max-width:650px;color:#a1a1aa;line-height:1.7;margin:0;font-size:13px}\n@media(max-width:1050px){.layout{grid-template-columns:230px minmax(0,1fr)}.content{padding:22px}}\n@media(max-width:760px){.shell{padding:12px}.layout{grid-template-columns:minmax(0,1fr)}.side{position:static;height:auto;min-height:0;max-height:44vh}.nav{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));overflow:auto}.nav-group{gap:3px}.nav-group-title{grid-column:1/-1}.nav button{white-space:normal;min-width:0;font-size:11px}.nav-label{white-space:normal}.side-status{display:none}.content{padding:18px 14px}.module-preview{align-items:flex-start;flex-direction:column;padding:18px}}\n@media(max-width:440px){.nav{grid-template-columns:1fr 1fr}.nav button{padding:7px}.nav-icon{flex-basis:24px;width:24px;height:24px}.nav-soon{font-size:8px}}\n@media(max-width:850px){.side{display:block}.nav{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));max-height:280px;overflow-y:auto;overflow-x:hidden}.nav button{white-space:normal;width:100%;justify-content:flex-start}}\\n</style>\n</head>\n<body>\n<div class=\"shell\">\n  <header class=\"top\"><div class=\"brand\"><div class=\"mark\">M</div><div><strong>MOUSTAPHA SHOP</strong><small>Administration indépendante</small></div></div><div class=\"right\"><span id=\"adminLabel\" class=\"muted\"></span><button id=\"logoutBtn\" class=\"secondary hidden\">Déconnexion</button></div></header>\n  <section id=\"authView\" class=\"panel auth\">\n    <h1>Admin sécurisé</h1><p class=\"muted\">Accès privé à la gestion de votre boutique.</p>\n    <div class=\"field\"><label>Adresse API Cloudflare Worker</label><input id=\"apiInput\" placeholder=\"https://votre-worker.workers.dev\" autocomplete=\"url\"><div class=\"apirow\"><span class=\"muted\" style=\"font-size:12px;align-self:center\">À configurer une seule fois.</span><button id=\"saveApi\" class=\"secondary\">Enregistrer</button></div></div>\n    <div id=\"loginForm\">\n      <div class=\"field\"><label>Email Admin</label><input id=\"loginEmail\" type=\"email\" autocomplete=\"username\"></div>\n      <div class=\"field\"><label>Mot de passe</label><input id=\"loginPassword\" type=\"password\" autocomplete=\"current-password\"></div>\n      <button id=\"loginBtn\" style=\"width:100%\">Se connecter</button>\n    </div>\n    <button id=\"showSetup\" type=\"button\" class=\"secondary\" style=\"width:100%;margin-top:10px\">Première configuration / Créer le Super Admin</button>\n    <button id=\"showRecovery\" type=\"button\" class=\"secondary\" style=\"width:100%;margin-top:10px\">Mot de passe oublié ? Réinitialiser</button>\n    <div id=\"recoveryForm\" class=\"hidden\">\n      <div class=\"notice\">Récupération sécurisée avec la clé ADMIN_BOOTSTRAP_SECRET de votre compte Cloudflare. Cette opération révoque les anciennes sessions.</div>\n      <div class=\"field\"><label>Clé de configuration Cloudflare</label><input id=\"recoverySecret\" type=\"password\" autocomplete=\"off\"></div>\n      <div class=\"field\"><label>Email Admin</label><input id=\"recoveryEmail\" type=\"email\"></div>\n      <div class=\"field\"><label>Nouveau mot de passe (12 caractères minimum)</label><input id=\"recoveryPassword\" type=\"password\" autocomplete=\"new-password\"></div>\n      <button id=\"recoverBtn\" style=\"width:100%\">Réinitialiser le mot de passe</button>\n    </div>\n    <div id=\"setupForm\" class=\"hidden\">\n      <div class=\"notice\">Première configuration : créez le compte Super Admin. La clé de configuration doit être ajoutée comme secret Cloudflare <b>ADMIN_BOOTSTRAP_SECRET</b>.</div>\n      <div class=\"field\"><label>Clé de configuration</label><input id=\"setupSecret\" type=\"password\"></div>\n      <div class=\"field\"><label>Email Super Admin</label><input id=\"setupEmail\" type=\"email\"></div>\n      <div class=\"field\"><label>Mot de passe (12 caractères minimum)</label><input id=\"setupPassword\" type=\"password\"></div>\n      <button id=\"setupBtn\" style=\"width:100%\">Créer le Super Admin</button>\n    </div>\n    <p id=\"authMessage\" class=\"muted\"></p>\n  </section>\n  <section id=\"appView\" class=\"layout hidden\">\n    <aside class=\"panel side\"><div><div class=\"side-title\">Menu principal</div><div class=\"nav\" aria-label=\"Navigation principale\">\n<div class=\"nav-group\"><div class=\"nav-group-title\">Vue générale</div><button class=\"active\" data-page=\"dashboard\"><span class=\"nav-icon\">▦</span><span class=\"nav-label\">Dashboard</span></button></div>\n<div class=\"nav-group\"><div class=\"nav-group-title\">Catalogue</div>\n<button data-page=\"products\"><span class=\"nav-icon\">◇</span><span class=\"nav-label\">Produits</span></button>\n<button data-page=\"categories\"><span class=\"nav-icon\">▤</span><span class=\"nav-label\">Catégories</span><span class=\"nav-soon\">PH 3</span></button>\n<button data-page=\"variants\"><span class=\"nav-icon\">◈</span><span class=\"nav-label\">Tailles &amp; Couleurs</span><span class=\"nav-soon\">PH 5</span></button>\n<button data-page=\"stock\"><span class=\"nav-icon\">▣</span><span class=\"nav-label\">Stock</span><span class=\"nav-soon\">PH 5</span></button></div>\n<div class=\"nav-group\"><div class=\"nav-group-title\">Ventes &amp; clients</div>\n<button data-page=\"orders\"><span class=\"nav-icon\">▧</span><span class=\"nav-label\">Commandes</span><span class=\"nav-soon\">PH 4</span></button>\n<button data-page=\"customers\"><span class=\"nav-icon\">♙</span><span class=\"nav-label\">Clients</span><span class=\"nav-soon\">PH 6</span></button>\n<button data-page=\"promotions\"><span class=\"nav-icon\">％</span><span class=\"nav-label\">Promotions &amp; Coupons</span><span class=\"nav-soon\">PH 6</span></button>\n<button data-page=\"delivery\"><span class=\"nav-icon\">⌁</span><span class=\"nav-label\">Livraison</span><span class=\"nav-soon\">PH 7</span></button>\n<button data-page=\"payments\"><span class=\"nav-icon\">◉</span><span class=\"nav-label\">Paiements</span><span class=\"nav-soon\">PH 7</span></button></div>\n<div class=\"nav-group\"><div class=\"nav-group-title\">Expérience boutique</div>\n<button data-page=\"banners\"><span class=\"nav-icon\">▱</span><span class=\"nav-label\">Bannières &amp; Slider</span><span class=\"nav-soon\">PH 6</span></button>\n<button data-page=\"reviews\"><span class=\"nav-icon\">☆</span><span class=\"nav-label\">Avis Clients</span><span class=\"nav-soon\">PH 6</span></button>\n<button data-page=\"content\"><span class=\"nav-icon\">▧</span><span class=\"nav-label\">Pages &amp; Contenu</span><span class=\"nav-soon\">PH 6</span></button></div>\n<div class=\"nav-group\"><div class=\"nav-group-title\">Pilotage</div>\n<button data-page=\"reports\"><span class=\"nav-icon\">▥</span><span class=\"nav-label\">Rapports &amp; Statistiques</span><span class=\"nav-soon\">PH 9</span></button>\n<button data-page=\"notifications\"><span class=\"nav-icon\">♢</span><span class=\"nav-label\">Notifications</span><span class=\"nav-soon\">PH 9</span></button>\n<button data-page=\"activity\"><span class=\"nav-icon\">◷</span><span class=\"nav-label\">Historique des activités</span><span class=\"nav-soon\">PH 9</span></button></div>\n<div class=\"nav-group\"><div class=\"nav-group-title\">Administration</div>\n<button data-page=\"users\"><span class=\"nav-icon\">♧</span><span class=\"nav-label\">Utilisateurs &amp; Administrateurs</span><span class=\"nav-soon\">PH 8</span></button>\n<button data-page=\"settings\"><span class=\"nav-icon\">⚙</span><span class=\"nav-label\">Paramètres</span><span class=\"nav-soon\">PH 8</span></button>\n<button data-page=\"security\"><span class=\"nav-icon\">⌑</span><span class=\"nav-label\">Sécurité</span></button></div>\n</div><div class=\"side-status\"><i></i><span>Cloudflare D1 connecté</span></div></div></aside>\n    <main class=\"panel content\">\n      <div id=\"dashboardPage\">\n        <div class=\"page-head\"><div><div class=\"eyebrow\">Vue d'ensemble</div><h1>Bonjour, bienvenue 👋</h1><p class=\"page-subtitle\">Voici l'état actuel de votre boutique Moustapha Shop.</p></div><button id=\"goProducts\">+ Nouveau produit</button></div>\n        <div class=\"stats premium-stats\">\n<div class=\"stat stat-orders\"><span class=\"stat-icon\">▣</span><small>Commandes</small><strong id=\"dashOrders\">—</strong><span class=\"stat-note\" id=\"dashOpenOrders\">Chargement…</span></div>\n<div class=\"stat stat-revenue\"><span class=\"stat-icon\">◉</span><small>Chiffre d'affaires livré</small><strong id=\"dashRevenue\">—</strong><span class=\"stat-note\">Commandes livrées uniquement</span></div>\n<div class=\"stat stat-products\"><span class=\"stat-icon\">◇</span><small>Produits</small><strong id=\"dashProducts\">—</strong><span class=\"stat-note\" id=\"dashProductsNote\">Données D1</span></div>\n<div class=\"stat stat-customers\"><span class=\"stat-icon\">♙</span><small>Clients</small><strong id=\"dashCustomers\">—</strong><span class=\"stat-note\">Téléphones uniques</span></div></div>\n<div class=\"dashboard-grid\">\n<section class=\"dash-panel revenue-panel\"><div class=\"dash-panel-head\"><div><h2>Évolution du chiffre d'affaires</h2><p>Commandes livrées · 7 derniers jours</p></div><span class=\"live-label\">Données D1</span></div><div id=\"revenueChart\"></div></section>\n<section class=\"dash-panel distribution-panel\"><div class=\"dash-panel-head\"><div><h2>Répartition des commandes</h2><p>Statuts enregistrés</p></div></div><div id=\"ordersDistribution\"></div></section>\n<section class=\"dash-panel recent-panel\"><div class=\"dash-panel-head\"><div><h2>Commandes récentes</h2><span class=\"live-label\">6 dernières</span></div></div><div id=\"recentOrders\" class=\"table-wrap\"></div></section>\n<section class=\"dash-panel top-panel\"><div class=\"dash-panel-head\"><div><h2>Produits les plus vendus</h2><p>Commandes livrées uniquement</p></div></div><div id=\"topProducts\" class=\"dash-list\"></div></section>\n<section class=\"dash-panel stock-panel\"><div class=\"dash-panel-head\"><div><h2>Alertes stock</h2><p>5 unités ou moins</p></div><span id=\"stockAlertCount\" class=\"count-pill\">—</span></div><div id=\"stockAlerts\" class=\"dash-list\"></div></section>\n</div><p class=\"muted dashboard-foot\">Compte : <b id=\"accountRole\">Super Admin</b> · Source : Cloudflare D1 · Chiffres issus des données enregistrées.</p>\n      </div>\n      \n      <div id=\"productsPage\" class=\"hidden\"><div class=\"eyebrow\">Catalogue</div><div class=\"page-head\"><div><h1>Gestion des produits</h1><p class=\"page-subtitle\">Ajoutez, modifiez et organisez votre catalogue.</p></div><button id=\"addProduct\">+ Ajouter produit</button></div><div class=\"toolbar\"><span id=\"productsHint\" class=\"muted\"></span><div class=\"toolbar-controls\"><div class=\"search-wrap\"><input id=\"productSearch\" placeholder=\"Rechercher un produit…\" autocomplete=\"off\"></div><select id=\"productFilter\"><option value=\"all\">Tous les statuts</option><option value=\"active\">Actifs</option><option value=\"inactive\">Masqués</option><option value=\"low\">Stock faible</option></select></div></div><div class=\"table-wrap\"><table><thead><tr><th>Produit</th><th>Prix</th><th>Stock</th><th>Statut</th><th>Actions</th></tr></thead><tbody id=\"productRows\"><tr><td colspan=\"5\">Chargement…</td></tr></tbody></table></div></div>\n      \n      <div id=\"ordersPage\" class=\"hidden\">\n        <div class=\"eyebrow\">Ventes & clients</div>\n        <div class=\"page-head\"><div><h1>Gestion des commandes</h1><p class=\"page-subtitle\">Consultez les commandes, leurs articles et mettez à jour leur statut.</p></div><button class=\"secondary\" id=\"refreshOrders\">↻ Actualiser</button></div>\n        <div class=\"stats premium-stats\">\n          <div class=\"stat\"><small>Total commandes</small><strong id=\"ordersTotal\">—</strong></div>\n          <div class=\"stat\"><small>À traiter</small><strong id=\"ordersPending\">—</strong></div>\n          <div class=\"stat\"><small>Expédiées</small><strong id=\"ordersShipped\">—</strong></div>\n          <div class=\"stat\"><small>Livrées</small><strong id=\"ordersDelivered\">—</strong></div>\n        </div>\n        <div class=\"toolbar\"><span class=\"muted\" id=\"ordersHint\">Chargement…</span><div class=\"toolbar-controls\" style=\"display:flex;gap:8px;min-width:min(100%,430px)\"><input id=\"orderSearch\" placeholder=\"N° commande, client ou téléphone\"><select id=\"orderStatusFilter\" style=\"max-width:180px\"><option value=\"all\">Tous les statuts</option><option value=\"pending\">En attente</option><option value=\"confirmed\">Confirmée</option><option value=\"preparing\">Préparation</option><option value=\"shipped\">Expédiée</option><option value=\"delivered\">Livrée</option><option value=\"cancelled\">Annulée</option></select></div></div>\n        <div class=\"table-wrap\"><table><thead><tr><th>Commande</th><th>Client</th><th>Ville</th><th>Total</th><th>Date</th><th>Statut</th></tr></thead><tbody id=\"orderRows\"><tr><td colspan=\"6\">Chargement…</td></tr></tbody></table></div>\n        <div id=\"orderDetail\" class=\"dash-panel hidden\" style=\"margin-top:16px\"></div>\n      </div>\n      <div id=\"categoriesPage\" class=\"hidden\">\n        <div class=\"eyebrow\">Catalogue</div>\n        <div class=\"page-head\"><div><h1>Gestion des catégories</h1><p class=\"page-subtitle\">Ajoutez, renommez et organisez les catégories de la boutique.</p></div></div>\n        <form id=\"categoryForm\" class=\"toolbar\" style=\"justify-content:flex-start;flex-wrap:wrap\">\n          <div style=\"flex:1;min-width:220px\"><label for=\"categoryName\">Nom de la catégorie</label><input id=\"categoryName\" maxlength=\"100\" required placeholder=\"Ex. Robes, Ensembles, Accessoires\"></div>\n          <div style=\"width:130px\"><label for=\"categorySort\">Ordre</label><input id=\"categorySort\" type=\"number\" value=\"0\"></div>\n          <button type=\"submit\" id=\"saveCategory\">+ Ajouter catégorie</button>\n        </form>\n        <p id=\"categoryMessage\" class=\"muted\" role=\"status\"></p>\n        <div class=\"table-wrap\"><table><thead><tr><th>Catégorie</th><th>Ordre</th><th>Statut</th><th>Actions</th></tr></thead><tbody id=\"categoryRows\"><tr><td colspan=\"4\">Chargement…</td></tr></tbody></table></div>\n      </div>\n      \n      <div id=\"securityPage\" class=\"hidden\"><h1>Sécurité</h1><p class=\"muted\">Authentification indépendante par email et mot de passe. Les sessions expirent après 7 jours.</p><div class=\"notice\">Ne partagez jamais la clé <b>ADMIN_BOOTSTRAP_SECRET</b>. Après la création du premier Super Admin, la route de configuration initiale se ferme automatiquement.</div></div>\n\n      <div id=\"stockPage\" class=\"hidden\">\n        <div class=\"eyebrow\">Inventaire</div>\n        <div class=\"page-head\"><div><h1>Gestion du stock</h1><p class=\"page-subtitle\">Stock réel depuis Cloudflare D1 · ajustements tracés dans l'historique.</p></div><button class=\"secondary\" id=\"refreshStock\">↻ Actualiser</button></div>\n        <div class=\"stats premium-stats\"><div class=\"stat\"><small>Produits</small><strong id=\"stockProductsCount\">—</strong></div><div class=\"stat\"><small>Unités en stock</small><strong id=\"stockUnitsCount\">—</strong></div><div class=\"stat\"><small>Stock faible (≤5)</small><strong id=\"stockLowCount\">—</strong></div><div class=\"stat\"><small>Variantes suivies</small><strong id=\"stockVariantsCount\">—</strong></div></div>\n        <section class=\"dash-panel\" style=\"margin:16px 0\"><div class=\"dash-panel-head\"><div><h2>Ajuster le stock</h2><p>Chaque correction est enregistrée dans l'historique.</p></div></div>\n          <div class=\"formgrid\">\n            <div class=\"field\"><label>Produit</label><select id=\"stockProductSelect\"></select></div>\n            <div class=\"field\"><label>Variante (facultatif)</label><select id=\"stockVariantSelect\"><option value=\"\">Stock général</option></select></div>\n            <div class=\"field\"><label>Variation (+ réception / − sortie)</label><input id=\"stockDelta\" type=\"number\" step=\"1\" placeholder=\"Ex. 5 ou -2\"></div>\n            <div class=\"field\"><label>Motif</label><input id=\"stockReason\" maxlength=\"160\" placeholder=\"Réception, inventaire, retour…\"></div>\n          </div><div class=\"right\"><button id=\"saveStockAdjustment\">Enregistrer le mouvement</button></div><p id=\"stockMessage\" class=\"muted\"></p>\n        </section>\n        <section class=\"dash-panel\" style=\"margin:16px 0\"><div class=\"dash-panel-head\"><div><h2>État du stock</h2><p>Stock général et déclinaisons configurées.</p></div></div><div class=\"table-wrap\"><table><thead><tr><th>Produit</th><th>Stock général</th><th>Variantes</th><th>Statut</th></tr></thead><tbody id=\"stockProductRows\"><tr><td colspan=\"4\">Chargement…</td></tr></tbody></table></div></section>\n        <section class=\"dash-panel\"><div class=\"dash-panel-head\"><div><h2>Historique des mouvements</h2><p>Les 100 derniers mouvements enregistrés.</p></div></div><div class=\"table-wrap\"><table><thead><tr><th>Date</th><th>Produit</th><th>Variante</th><th>Variation</th><th>Avant → Après</th><th>Motif</th></tr></thead><tbody id=\"stockMovementRows\"><tr><td colspan=\"6\">Chargement…</td></tr></tbody></table></div></section>\n      </div>\n      <div id=\"modulePlaceholderPage\" class=\"hidden\">\n<div class=\"eyebrow\">Espace de gestion</div><div class=\"page-head\"><div><h1 id=\"moduleTitle\">Module</h1><p class=\"page-subtitle\" id=\"moduleDescription\">Gestion du magasin.</p></div></div>\n<section class=\"module-preview dash-panel\"><div class=\"module-preview-icon\">✦</div><div><span class=\"live-label\" id=\"modulePhase\">À venir</span><h2>Ce module sera activé dans sa phase dédiée</h2><p>La navigation et le design sont prêts. Les opérations ne seront disponibles qu'après connexion aux données D1, contrôle des permissions et tests.</p></div></section></div>\n    </main>\n  </section>\n</div>\n<div id=\"productModal\" class=\"modal hidden\"><div class=\"panel\"><div class=\"modalhead\"><h2 id=\"modalTitle\">Ajouter produit</h2><button id=\"closeModal\" class=\"secondary\">Fermer</button></div><form id=\"productForm\"><input type=\"hidden\" id=\"productId\"><div class=\"formgrid\">\n<div class=\"field wide\"><label>Nom du produit</label><input id=\"pName\" required maxlength=\"160\"></div>\n<div class=\"field\"><label>Prix (DH)</label><input id=\"pPrice\" type=\"number\" min=\"0\" step=\".01\" required></div>\n<div class=\"field\"><label>Ancien prix (DH)</label><input id=\"pOldPrice\" type=\"number\" min=\"0\" step=\".01\"></div>\n<div class=\"field\"><label>Stock</label><input id=\"pStock\" type=\"number\" min=\"0\" value=\"0\"></div>\n<div class=\"field\"><label>Catégorie</label><select id=\"pCategory\"><option value=\"\">Sans catégorie</option></select></div>\n<div class=\"field wide\"><label>Description</label><textarea id=\"pDescription\" rows=\"3\"></textarea></div>\n<div class=\"field wide\"><label>Image principale (Cloudflare R2)</label><input id=\"pImageFile\" type=\"file\" accept=\"image/jpeg,image/png,image/webp,image/avif,image/gif\"><small class=\"muted\">JPG, PNG, WEBP, AVIF ou GIF · 8 Mo maximum.</small><input id=\"pImage\" type=\"url\" placeholder=\"URL image existante\" style=\"margin-top:8px\"></div>\n<div class=\"field\"><label>Tailles (séparées par virgules)</label><input id=\"pSizes\" placeholder=\"S, M, L, XL\"></div>\n<div class=\"field\"><label>Couleurs (séparées par virgules)</label><input id=\"pColors\" placeholder=\"Noir, Beige\"></div>\n<div class=\"field\"><label><input id=\"pActive\" type=\"checkbox\" checked style=\"width:auto;margin-right:8px\">Produit actif</label></div>\n<div class=\"field\"><label><input id=\"pFeatured\" type=\"checkbox\" style=\"width:auto;margin-right:8px\">Produit vedette</label></div>\n</div><div class=\"right\"><button type=\"button\" id=\"cancelProduct\" class=\"secondary\">Annuler</button><button type=\"submit\">Enregistrer</button></div><p id=\"productMessage\"></p></form></div></div>\n<script>\n(() => {\n const $ = id => document.getElementById(id);\n let api = (localStorage.getItem(\"ms_admin_api\") || \"https://moustapha-shop-api.nadirachraf18.workers.dev\").replace(/\\/$/,\"\");\n let token = sessionStorage.getItem(\"ms_admin_token\") || \"\";\n let products = [];\n let categories = [];\n $(\"apiInput\").value = api;\n const endpoint = path => api + \"/api\" + path;\n async function call(path, options={}) {\n   if (!api) throw new Error(\"Veuillez configurer l'URL du Worker Cloudflare.\");\n   const headers = {\"Content-Type\":\"application/json\",...(token?{Authorization:\"Bearer \"+token}:{})};\n   const response = await fetch(endpoint(path),{...options,headers:{...headers,...options.headers}});\n   const data = await response.json().catch(()=>({error:\"Réponse serveur invalide\"}));\n   if(!response.ok) throw new Error((data.error || \"Erreur API (\"+response.status+\")\") + (data.detail ? \" — \" + data.detail : \"\"));\n   return data;\n }\n function message(text, kind=\"muted\"){ $(\"authMessage\").className=kind; $(\"authMessage\").textContent=text; }\n $(\"saveApi\").onclick=()=>{api=$(\"apiInput\").value.trim().replace(/\\/$/,\"\");localStorage.setItem(\"ms_admin_api\",api);message(\"URL enregistrée. Vérification du serveur…\");checkSetup();};\n async function checkSetup(){\n   if(!api){$(\"loginForm\").classList.remove(\"hidden\");return;}\n   try{const r=await fetch(endpoint(\"/health\"));if(!r.ok)throw new Error();const j=await r.json();if(!j.ok)throw new Error();$(\"loginForm\").classList.remove(\"hidden\");}\n   catch(e){message(\"Impossible de joindre le Worker. Vérifiez son URL et son déploiement.\",\"error\");}\n }\n $(\"loginBtn\").onclick=async()=>{try{message(\"Connexion…\");const d=await call(\"/admin/login\",{method:\"POST\",body:JSON.stringify({email:$(\"loginEmail\").value,password:$(\"loginPassword\").value})});token=d.token;sessionStorage.setItem(\"ms_admin_token\",token);showApp(d.admin);}catch(e){message(e.message,\"error\");}};\n $(\"showSetup\").onclick=()=>{$(\"setupForm\").classList.toggle(\"hidden\");$(\"loginForm\").classList.toggle(\"hidden\");message(\"Utilisez cette option uniquement si aucun Super Admin n’a encore été créé.\");};\n $(\"showRecovery\").onclick=()=>{$(\"recoveryForm\").classList.toggle(\"hidden\");$(\"loginForm\").classList.toggle(\"hidden\");$(\"setupForm\").classList.add(\"hidden\");message(\"Entrez la clé secrète Cloudflare pour réinitialiser votre mot de passe.\");};\n $(\"recoverBtn\").onclick=async()=>{try{message(\"Réinitialisation en cours…\");const d=await call(\"/admin/recover\",{method:\"POST\",body:JSON.stringify({setup_secret:$(\"recoverySecret\").value,email:$(\"recoveryEmail\").value,password:$(\"recoveryPassword\").value})});$(\"recoverySecret\").value=\"\";$(\"recoveryPassword\").value=\"\";message(d.message,\"success\");$(\"recoveryForm\").classList.add(\"hidden\");$(\"loginForm\").classList.remove(\"hidden\");}catch(e){message(e.message,\"error\");}};\n $(\"setupBtn\").onclick=async()=>{try{message(\"Création du compte…\");const d=await call(\"/admin/setup\",{method:\"POST\",body:JSON.stringify({setup_secret:$(\"setupSecret\").value,email:$(\"setupEmail\").value,password:$(\"setupPassword\").value})});$(\"setupSecret\").value=\"\";$(\"setupPassword\").value=\"\";message(d.message,\"success\");}catch(e){message(e.message,\"error\");}};\n async function showApp(admin){$(\"authView\").classList.add(\"hidden\");$(\"appView\").classList.remove(\"hidden\");$(\"logoutBtn\").classList.remove(\"hidden\");$(\"adminLabel\").textContent=admin.email;$(\"accountRole\").textContent=admin.role;await Promise.all([loadProducts(),loadCategories(),loadDashboard()]);}\n async function renderProducts(){\n   const term=($(\"productSearch\")?.value||\"\").trim().toLowerCase();\n   const filter=$(\"productFilter\")?.value||\"all\";\n   const filtered=products.filter(p=>{\n     const matches=String(p.name||\"\").toLowerCase().includes(term)||String(p.id||\"\").toLowerCase().includes(term);\n     const status=filter===\"active\"?!!p.is_active:filter===\"inactive\"?!p.is_active:filter===\"low\"?Number(p.stock||0)<=5:true;\n     return matches&&status;\n   });\n   $(\"productsHint\").textContent=filtered.length+\" / \"+products.length+\" produit(s)\";\n   $(\"productRows\").innerHTML=filtered.map(p=>{\n     const img=(p.images||[]).find(x=>typeof x===\"string\"&&(x.startsWith(\"https://\")||x.startsWith(\"http://\")));\n     const thumb=img?'<img class=\"product-thumb\" src=\"'+esc(img)+'\" alt=\"\" loading=\"lazy\">':'<span class=\"product-placeholder\">◇</span>';\n     return '<tr><td><div class=\"product-cell\">'+thumb+'<div><b>'+esc(p.name)+'</b><br><small>'+esc(String(p.id).slice(0,8))+'</small></div></div></td><td>'+Number(p.price).toLocaleString(\"fr-FR\")+' DH</td><td class=\"'+(Number(p.stock||0)<=5?'stock-low':'')+'\">'+Number(p.stock||0)+'</td><td><span class=\"status-pill '+(p.is_active?'':'off')+'\">'+(p.is_active?'Actif':'Masqué')+'</span></td><td><div class=\"actions\"><button class=\"secondary\" data-edit=\"'+esc(p.id)+'\">Modifier</button><button class=\"danger\" data-delete=\"'+esc(p.id)+'\">Supprimer</button></div></td></tr>';\n   }).join(\"\")||'<tr><td colspan=\"5\"><div class=\"empty-state\">Aucun produit ne correspond à cette recherche.</div></td></tr>';\n }\n async function loadDashboard(){try{const x=(await call(\"/admin/dashboard\")).dashboard||{};$(\"dashOrders\").textContent=Number(x.orders||0).toLocaleString(\"fr-FR\");$(\"dashRevenue\").textContent=Number(x.revenue||0).toLocaleString(\"fr-FR\")+\" DH\";$(\"dashProducts\").textContent=Number(x.products||0).toLocaleString(\"fr-FR\");$(\"dashCustomers\").textContent=Number(x.customers||0).toLocaleString(\"fr-FR\");$(\"dashOpenOrders\").textContent=Number(x.openOrders||0)+\" commande(s) non clôturée(s)\";$(\"dashProductsNote\").textContent=Number(x.activeProducts||0)+\" produit(s) actif(s) · \"+Number(x.lowStock||0)+\" stock faible\";$(\"stockAlertCount\").textContent=Number(x.lowStock||0);renderRevenue(x.revenueByDay||[]);renderDistribution(x.statuses||[]);renderRecentOrders(x.recent||[]);renderTopProducts(x.topProducts||[]);renderStockAlerts(x.lowStockProducts||[]);}catch(e){[\"dashOrders\",\"dashRevenue\",\"dashProducts\",\"dashCustomers\"].forEach(id=>$(id).textContent=\"—\");[\"revenueChart\",\"ordersDistribution\",\"recentOrders\",\"topProducts\",\"stockAlerts\"].forEach(id=>$(id).innerHTML='<div class=\"empty-state\">Erreur : '+esc(e.message)+'</div>');}}\nconst statusLabels={pending:\"En attente\",confirmed:\"Confirmée\",preparing:\"Préparation\",shipped:\"Expédiée\",delivered:\"Livrée\",cancelled:\"Annulée\"};\nfunction renderRevenue(rows){if(!rows.length){$(\"revenueChart\").innerHTML='<div class=\"empty-state\">Aucune vente livrée sur les 7 derniers jours.</div>';return;}const a=rows.map(r=>({day:r.day,value:Number(r.revenue||0)})),max=Math.max(1,...a.map(r=>r.value)),fmt=v=>Number(v||0).toLocaleString(\"fr-FR\")+\" DH\";$(\"revenueChart\").innerHTML='<div class=\"chart-bars\">'+a.map(r=>'<div class=\"chart-col\"><div class=\"chart-value\">'+(r.value?esc(fmt(r.value)):\"—\")+'</div><div class=\"chart-track\"><div class=\"chart-bar\" style=\"height:'+Math.max(r.value?4:0,r.value/max*100)+'%\"></div></div><small>'+esc(new Date(r.day+\"T12:00:00\").toLocaleDateString(\"fr-FR\",{weekday:\"short\"}))+'</small></div>').join(\"\")+'</div><div class=\"chart-caption\">Total livré : '+esc(fmt(a.reduce((n,r)=>n+r.value,0)))+'</div>';}\nfunction renderDistribution(rows){const total=rows.reduce((n,r)=>n+Number(r.count||0),0);if(!total){$(\"ordersDistribution\").innerHTML='<div class=\"empty-state\">Aucune commande.</div>';return;}const colors={delivered:\"#22c55e\",pending:\"#f59e0b\",confirmed:\"#38bdf8\",preparing:\"#a78bfa\",shipped:\"#60a5fa\",cancelled:\"#ef4444\"};let p=0;const stops=rows.map(r=>{const e=p+Number(r.count||0)/total*100,s=(colors[r.status]||\"#aaa\")+\" \"+p+\"% \"+e+\"%\";p=e;return s;}).join(\",\");$(\"ordersDistribution\").innerHTML='<div class=\"donut-wrap\"><div class=\"donut\" style=\"background:conic-gradient('+stops+')\"><div class=\"donut-center\"><strong>'+total+'</strong><small>Commandes</small></div></div><div class=\"legend\">'+rows.map(r=>'<div><i style=\"background:'+(colors[r.status]||\"#aaa\")+'\"></i><span>'+esc(statusLabels[r.status]||r.status)+'</span><b>'+Number(r.count||0)+'</b></div>').join(\"\")+'</div></div>';}\nfunction renderRecentOrders(rows){if(!rows.length){$(\"recentOrders\").innerHTML='<div class=\"empty-state\">Aucune commande.</div>';return;}$(\"recentOrders\").innerHTML='<table><thead><tr><th>Commande</th><th>Client</th><th>Total</th><th>Statut</th><th>Date</th></tr></thead><tbody>'+rows.map(o=>'<tr><td><b>#'+esc(o.order_number)+'</b></td><td>'+esc(o.customer_name)+'</td><td><b>'+Number(o.total||0).toLocaleString(\"fr-FR\")+' DH</b></td><td><span class=\"status-pill status-'+esc(o.status)+'\">'+esc(statusLabels[o.status]||o.status)+'</span></td><td>'+esc(o.created_at||\"—\")+'</td></tr>').join(\"\")+'</tbody></table>';}\nfunction renderTopProducts(rows){if(!rows.length){$(\"topProducts\").innerHTML='<div class=\"empty-state\">Pas encore de ventes livrées enregistrées.</div>';return;}const max=Math.max(1,...rows.map(r=>Number(r.units||0)));$(\"topProducts\").innerHTML=rows.map(r=>'<div class=\"dash-item\"><div class=\"dash-item-main\"><b>'+esc(r.product_name)+'</b><small>'+Number(r.units||0)+' unité(s) livrée(s)</small></div><div class=\"mini-progress\"><i style=\"width:'+(Number(r.units||0)/max*100)+'%\"></i></div></div>').join(\"\");}\nfunction renderStockAlerts(rows){if(!rows.length){$(\"stockAlerts\").innerHTML='<div class=\"empty-state\">Aucun produit actif avec stock faible.</div>';return;}$(\"stockAlerts\").innerHTML=rows.map(p=>{const img=p.images?.[0];return '<div class=\"dash-item stock-item\">'+(img?'<img src=\"'+esc(img)+'\" alt=\"\" loading=\"lazy\">':'<span class=\"stock-placeholder\">◇</span>')+'<div class=\"dash-item-main\"><b>'+esc(p.name)+'</b><small>Stock : <strong>'+Number(p.stock||0)+'</strong></small></div></div>';}).join(\"\");}\nasync function loadProducts(){try{const d=await call(\"/admin/products\");products=d.products||[];$(\"productCount\").textContent=products.length;$(\"activeCount\").textContent=products.filter(p=>p.is_active).length;$(\"lowStockCount\").textContent=products.filter(p=>Number(p.stock||0)<=5).length;renderProducts();}catch(e){$(\"productRows\").innerHTML='<tr><td colspan=\"5\">'+esc(e.message)+'</td></tr>';}}\n \n let ordersCache=[];\n const orderStatusLabels={pending:\"En attente\",confirmed:\"Confirmée\",preparing:\"Préparation\",shipped:\"Expédiée\",delivered:\"Livrée\",cancelled:\"Annulée\"};\n async function loadOrders(){\n   $(\"orderRows\").innerHTML='<tr><td colspan=\"6\">Chargement des commandes…</td></tr>';\n   try{\n     const d=await call(\"/admin/orders\");ordersCache=d.orders||[];\n     const count=k=>ordersCache.filter(o=>o.status===k).length;\n     $(\"ordersTotal\").textContent=ordersCache.length.toLocaleString(\"fr-FR\");\n     $(\"ordersPending\").textContent=(count(\"pending\")+count(\"confirmed\")+count(\"preparing\")).toLocaleString(\"fr-FR\");\n     $(\"ordersShipped\").textContent=count(\"shipped\").toLocaleString(\"fr-FR\");\n     $(\"ordersDelivered\").textContent=count(\"delivered\").toLocaleString(\"fr-FR\");\n     renderOrders();\n   }catch(e){$(\"orderRows\").innerHTML='<tr><td colspan=\"6\" class=\"error\">'+esc(e.message)+'</td></tr>';$(\"ordersHint\").textContent=\"Erreur de chargement\";}\n }\n function renderOrders(){\n   const term=($(\"orderSearch\").value||\"\").trim().toLowerCase(),filter=$(\"orderStatusFilter\").value;\n   const rows=ordersCache.filter(o=>(filter===\"all\"||o.status===filter)&&[o.order_number,o.customer_name,o.phone,o.city].some(v=>String(v||\"\").toLowerCase().includes(term)));\n   $(\"ordersHint\").textContent=rows.length+\" / \"+ordersCache.length+\" commande(s)\";\n   $(\"orderRows\").innerHTML=rows.length?rows.map(o=>'<tr data-order=\"'+esc(o.id)+'\"><td><b>#'+esc(o.order_number)+'</b><br><small>'+((o.items||[]).length)+' article(s)</small></td><td>'+esc(o.customer_name)+'<br><small>'+esc(o.phone)+'</small></td><td>'+esc(o.city)+'</td><td><b>'+Number(o.total||0).toLocaleString(\"fr-FR\")+' DH</b></td><td>'+esc(o.created_at||\"—\")+'</td><td><select class=\"order-status-select\" data-order-status=\"'+esc(o.id)+'\" style=\"min-width:132px;padding:7px;font-size:11px\">'+Object.entries(orderStatusLabels).map(([k,v])=>'<option value=\"'+k+'\" '+(o.status===k?'selected':'')+'>'+v+'</option>').join(\"\")+'</select></td></tr>').join(\"\"):'<tr><td colspan=\"6\" class=\"empty-state\">Aucune commande correspondante.</td></tr>';\n }\n function showOrderDetail(o){\n   const items=o.items||[];\n   $(\"orderDetail\").classList.remove(\"hidden\");\n   $(\"orderDetail\").innerHTML='<div class=\"page-head\"><div><div class=\"eyebrow\">Détail commande</div><h2 style=\"margin:4px 0\">#'+esc(o.order_number)+'</h2><p class=\"page-subtitle\">'+esc(o.customer_name)+' · '+esc(o.phone)+'</p></div><button id=\"closeOrderDetail\" class=\"secondary\">Fermer</button></div><div class=\"formgrid\"><div class=\"field\"><label>Adresse</label><b>'+esc(o.address)+'</b></div><div class=\"field\"><label>Ville</label><b>'+esc(o.city)+'</b></div><div class=\"field\"><label>Sous-total</label><b>'+Number(o.subtotal||0).toLocaleString(\"fr-FR\")+' DH</b></div><div class=\"field\"><label>Livraison</label><b>'+Number(o.shipping||0).toLocaleString(\"fr-FR\")+' DH</b></div><div class=\"field wide\"><label>Notes</label><span>'+esc(o.notes||\"Aucune note\")+'</span></div></div><div class=\"table-wrap\"><table><thead><tr><th>Article</th><th>Taille</th><th>Couleur</th><th>Qté</th><th>Prix unitaire</th></tr></thead><tbody>'+ (items.length?items.map(i=>'<tr><td>'+esc(i.product_name)+'</td><td>'+esc(i.size||\"—\")+'</td><td>'+esc(i.color||\"—\")+'</td><td>'+Number(i.quantity||0)+'</td><td>'+Number(i.unit_price||0).toLocaleString(\"fr-FR\")+' DH</td></tr>').join(\"\"):'<tr><td colspan=\"5\">Aucun article détaillé.</td></tr>')+'</tbody></table></div><p style=\"text-align:right;font-size:17px\"><b>Total : '+Number(o.total||0).toLocaleString(\"fr-FR\")+' DH</b></p>';\n   $(\"closeOrderDetail\").onclick=()=>$(\"orderDetail\").classList.add(\"hidden\");\n }\n $(\"orderSearch\").addEventListener(\"input\",renderOrders);\n $(\"orderStatusFilter\").addEventListener(\"change\",renderOrders);\n $(\"refreshOrders\").onclick=loadOrders;\n $(\"orderRows\").addEventListener(\"click\",e=>{const tr=e.target.closest(\"tr[data-order]\");if(!tr||e.target.matches(\"select\"))return;const o=ordersCache.find(x=>x.id===tr.dataset.order);if(o)showOrderDetail(o);});\n $(\"orderRows\").addEventListener(\"change\",async e=>{\n   const sel=e.target.closest(\"[data-order-status]\");if(!sel)return;\n   const id=sel.dataset.orderStatus,next=sel.value,o=ordersCache.find(x=>x.id===id);if(!o)return;\n   const previous=o.status;sel.disabled=true;\n   try{await call(\"/admin/orders/\"+encodeURIComponent(id)+\"/status\",{method:\"PATCH\",body:JSON.stringify({status:next})});o.status=next;await loadOrders();if(!$(\"orderDetail\").classList.contains(\"hidden\"))showOrderDetail(o);}\n   catch(err){sel.value=previous;alert(\"Impossible de modifier le statut : \"+err.message);}\n   finally{sel.disabled=false;}\n });\n async function renderCategories(){\n   const rows=[...categories].sort((a,b)=>Number(a.sort_order||0)-Number(b.sort_order||0)||String(a.name).localeCompare(String(b.name)));\n   $(\"categoryRows\").innerHTML=rows.map(c=>'<tr><td><b>'+esc(c.name)+'</b></td><td>'+Number(c.sort_order||0)+'</td><td><span class=\"status-pill '+(c.is_active?'':'off')+'\">'+(c.is_active?'Active':'Désactivée')+'</span></td><td><div class=\"actions\"><button class=\"secondary\" data-category-edit=\"'+esc(c.id)+'\">Modifier</button><button class=\"danger\" data-category-delete=\"'+esc(c.id)+'\">Supprimer</button></div></td></tr>').join(\"\")||'<tr><td colspan=\"4\"><div class=\"empty-state\">Aucune catégorie. Ajoutez votre première catégorie.</div></td></tr>';\n }\n async function loadCategories(){\n   try{\n     const d=await call(\"/admin/categories\");categories=d.categories||[];\n     const select=$(\"pCategory\"),current=select.value;\n     select.innerHTML='<option value=\"\">Sans catégorie</option>'+categories.filter(c=>c.is_active).map(c=>'<option value=\"'+esc(c.id)+'\">'+esc(c.name)+'</option>').join(\"\");\n     if(current)select.value=current;\n     renderCategories();\n   }catch(e){$(\"categoryRows\").innerHTML='<tr><td colspan=\"4\">'+esc(e.message)+'</td></tr>';$(\"categoryMessage\").textContent=e.message;}\n }\n $(\"categoryForm\").onsubmit=async e=>{\n   e.preventDefault();const name=$(\"categoryName\").value.trim(),sort_order=Number($(\"categorySort\").value)||0;\n   if(!name)return;const b=$(\"saveCategory\");b.disabled=true;\n   try{await call(\"/admin/categories\",{method:\"POST\",body:JSON.stringify({name,sort_order,is_active:true})});$(\"categoryName\").value=\"\";$(\"categorySort\").value=\"0\";$(\"categoryMessage\").textContent=\"Catégorie ajoutée avec succès.\";await loadCategories();}\n   catch(err){$(\"categoryMessage\").textContent=err.message;}\n   finally{b.disabled=false;}\n };\n $(\"categoryRows\").onclick=async e=>{\n   const edit=e.target.closest(\"[data-category-edit]\")?.dataset.categoryEdit;\n   const del=e.target.closest(\"[data-category-delete]\")?.dataset.categoryDelete;\n   if(edit){const c=categories.find(x=>String(x.id)===String(edit));if(!c)return;const name=prompt(\"Nouveau nom de la catégorie :\",c.name);if(name===null)return;const clean=name.trim();if(!clean)return alert(\"Le nom est obligatoire.\");const order=prompt(\"Ordre d'affichage :\",String(c.sort_order||0));if(order===null)return;try{await call(\"/admin/categories/\"+encodeURIComponent(c.id),{method:\"PUT\",body:JSON.stringify({name:clean,sort_order:Number(order)||0,is_active:!!c.is_active})});$(\"categoryMessage\").textContent=\"Catégorie modifiée.\";await loadCategories();}catch(err){alert(err.message);}}\n   if(del){const c=categories.find(x=>String(x.id)===String(del));if(!c||!confirm(\"Supprimer la catégorie « \"+c.name+\" » ? Les catégories liées à des produits ne peuvent pas être supprimées.\"))return;try{await call(\"/admin/categories/\"+encodeURIComponent(c.id),{method:\"DELETE\"});$(\"categoryMessage\").textContent=\"Catégorie supprimée.\";await loadCategories();}catch(err){$(\"categoryMessage\").textContent=err.message;alert(err.message);}}\n };\n async function uploadProductImage(){const file=$(\"pImageFile\").files[0];if(!file)return $(\"pImage\").value.trim();const form=new FormData();form.append(\"file\",file);const response=await fetch(endpoint(\"/admin/media\"),{method:\"POST\",headers:token?{Authorization:\"Bearer \"+token}:{},body:form});const data=await response.json().catch(()=>({error:\"Réponse serveur invalide\"}));if(!response.ok)throw new Error(data.error||\"Échec de l’envoi de l’image\");return data.url;}\n function esc(v){return String(v??\"\").replace(/[&<>\"']/g,c=>({\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]));}\n\n let stockCache=[];\n function renderStock(){\n   const rows=stockCache, units=rows.reduce((n,p)=>n+Number(p.stock||0),0), low=rows.filter(p=>Number(p.stock||0)<=5).length;\n   $(\"stockProductsCount\").textContent=rows.length;$(\"stockUnitsCount\").textContent=units;$(\"stockLowCount\").textContent=low;\n   $(\"stockVariantsCount\").textContent=rows.reduce((n,p)=>n+Object.keys(p.variant_stock||{}).length,0);\n   $(\"stockProductRows\").innerHTML=rows.map(p=>{const vs=p.variant_stock||{}, keys=Object.keys(vs);return '<tr><td><b>'+esc(p.name)+'</b></td><td>'+Number(p.stock||0)+'</td><td>'+ (keys.length?keys.map(k=>'<small>'+esc(k.replace(\"|\",\" / \"))+' : <b>'+Number(vs[k])+'</b></small>').join('<br>'):'<span class=\"muted\">Stock général uniquement</span>')+'</td><td><span class=\"status-pill '+(Number(p.stock||0)<=5?'stock-low':'')+'\">'+(Number(p.stock||0)<=5?'Faible':'Disponible')+'</span></td></tr>';}).join('')||'<tr><td colspan=\"4\">Aucun produit.</td></tr>';\n   const sel=$(\"stockProductSelect\"), current=sel.value;sel.innerHTML=rows.map(p=>'<option value=\"'+esc(p.id)+'\">'+esc(p.name)+'</option>').join('');if(rows.some(p=>p.id===current))sel.value=current;renderStockVariants();\n }\n function renderStockVariants(){const p=stockCache.find(x=>x.id===$(\"stockProductSelect\").value),sel=$(\"stockVariantSelect\");sel.innerHTML='<option value=\"\">Stock général</option>';if(p)Object.entries(p.variant_stock||{}).forEach(([k,v])=>{const o=document.createElement(\"option\");o.value=k;o.textContent=k.replace(\"|\",\" / \")+\" · \"+v+\" unité(s)\";sel.appendChild(o);});}\n async function loadStock(){try{const d=await call(\"/admin/stock\");stockCache=d.products||[];renderStock();const mv=d.movements||[];$(\"stockMovementRows\").innerHTML=mv.map(m=>'<tr><td>'+esc(m.created_at||\"—\")+'</td><td>'+esc(m.product_name||\"Produit supprimé\")+'</td><td>'+esc(m.variant_key?m.variant_key.replace(\"|\",\" / \"):\"Général\")+'</td><td style=\"color:'+(Number(m.delta)<0?'#f87171':'#86efac')+'\">'+(Number(m.delta)>0?'+':'')+Number(m.delta)+'</td><td>'+Number(m.previous_stock)+' → '+Number(m.new_stock)+'</td><td>'+esc(m.reason)+'</td></tr>').join('')||'<tr><td colspan=\"6\">Aucun mouvement enregistré.</td></tr>';}catch(e){$(\"stockProductRows\").innerHTML='<tr><td colspan=\"4\">'+esc(e.message)+'</td></tr>';}}\n $(\"refreshStock\").onclick=loadStock;$(\"stockProductSelect\").addEventListener(\"change\",renderStockVariants);\n $(\"saveStockAdjustment\").onclick=async()=>{const p=$(\"stockProductSelect\").value,delta=Number($(\"stockDelta\").value),reason=$(\"stockReason\").value.trim(),variant_key=$(\"stockVariantSelect\").value||null;if(!p||!Number.isInteger(delta)||!delta||!reason){$(\"stockMessage\").textContent=\"Choisissez un produit, une variation entière et un motif.\";return;}const b=$(\"saveStockAdjustment\");b.disabled=true;try{await call(\"/admin/stock/adjust\",{method:\"POST\",body:JSON.stringify({product_id:p,delta,reason,variant_key})});$(\"stockMessage\").textContent=\"Mouvement enregistré.\"; $(\"stockDelta\").value=\"\";$(\"stockReason\").value=\"\";await loadStock();await loadProducts();}catch(e){$(\"stockMessage\").textContent=e.message;}finally{b.disabled=false;}};\n\n const workingPages=[\"dashboard\",\"products\",\"categories\",\"orders\",\"stock\",\"security\"];\n const pageInfo={\n dashboard:[\"Dashboard\",\"Vue générale de votre boutique · données réelles Cloudflare D1\",\"ACTIF\"],products:[\"Produits\",\"Catalogue, prix, images, tailles et couleurs\",\"ACTIF\"],categories:[\"Catégories\",\"Organisez les collections et catégories de la boutique\",\"PHASE 3\"],variants:[\"Tailles & Couleurs\",\"Gérez les déclinaisons et les stocks par variante\",\"PHASE 5\"],stock:[\"Stock\",\"Mouvements, inventaires et alertes de stock\",\"ACTIF\"],orders:[\"Commandes\",\"Suivi et gestion du cycle complet des commandes\",\"PHASE 4\"],customers:[\"Clients\",\"Fichier clients et historique d'achat\",\"PHASE 6\"],promotions:[\"Promotions & Coupons\",\"Codes promo et règles de réduction\",\"PHASE 6\"],delivery:[\"Livraison\",\"Transporteurs, tarifs par ville et suivi colis\",\"PHASE 7\"],payments:[\"Paiements\",\"Moyens de paiement et rapprochement\",\"PHASE 7\"],banners:[\"Bannières & Slider\",\"Visuels et mises en avant de la boutique\",\"PHASE 6\"],reviews:[\"Avis Clients\",\"Modération des avis et notes produits\",\"PHASE 6\"],content:[\"Pages & Contenu\",\"Pages éditoriales et contenu du site\",\"PHASE 6\"],reports:[\"Rapports & Statistiques\",\"Ventes, tendances et exports\",\"PHASE 9\"],notifications:[\"Notifications\",\"Alertes opérationnelles et centre de notifications\",\"PHASE 9\"],activity:[\"Historique des activités\",\"Journal des actions administrateurs\",\"PHASE 9\"],users:[\"Utilisateurs & Administrateurs\",\"Comptes, rôles et autorisations\",\"PHASE 8\"],settings:[\"Paramètres\",\"Configuration générale de la boutique\",\"PHASE 8\"],security:[\"Sécurité\",\"Authentification et protection du compte\",\"ACTIF\"]};\n function openPage(key){document.querySelectorAll(\"[data-page]\").forEach(x=>x.classList.toggle(\"active\",x.dataset.page===key));workingPages.forEach(p=>$(p+\"Page\").classList.toggle(\"hidden\",p!==key));const placeholder=$(\"modulePlaceholderPage\"),isPlaceholder=!workingPages.includes(key);placeholder.classList.toggle(\"hidden\",!isPlaceholder);if(isPlaceholder){const info=pageInfo[key]||[\"Module\",\"Espace de gestion\",\"À VENIR\"];$(\"moduleTitle\").textContent=info[0];$(\"moduleDescription\").textContent=info[1];$(\"modulePhase\").textContent=info[2];}if(key===\"products\")loadProducts();if(key===\"dashboard\")loadDashboard();if(key===\"orders\")loadOrders();if(key===\"stock\")loadStock();if(key===\"categories\")loadCategories();}\n document.querySelectorAll(\"[data-page]\").forEach(b=>b.onclick=()=>openPage(b.dataset.page));\n [\"goProducts\",\"viewProducts\"].forEach(id=>$(id).onclick=()=>openPage(\"products\"));\n $(\"productSearch\").addEventListener(\"input\",renderProducts);\n $(\"productFilter\").addEventListener(\"change\",renderProducts);\n function openModal(p){$(\"productForm\").reset();$(\"productId\").value=p?.id||\"\";$(\"modalTitle\").textContent=p?\"Modifier produit\":\"Ajouter produit\";$(\"pName\").value=p?.name||\"\";$(\"pPrice\").value=p?.price??\"\";$(\"pOldPrice\").value=p?.old_price??\"\";$(\"pStock\").value=p?.stock??0;$(\"pCategory\").value=p?.category_id||\"\";$(\"pDescription\").value=p?.description||\"\";$(\"pImage\").value=p?.images?.[0]||\"\";$(\"pImageFile\").value=\"\";$(\"pSizes\").value=(p?.sizes||[]).join(\", \");$(\"pColors\").value=(p?.colors||[]).join(\", \");$(\"pActive\").checked=p?p.is_active:true;$(\"pFeatured\").checked=!!p?.is_featured;$(\"productMessage\").textContent=\"\";$(\"productModal\").classList.remove(\"hidden\");}\n function closeModal(){$(\"productModal\").classList.add(\"hidden\");}\n $(\"addProduct\").onclick=()=>openModal(null);$(\"closeModal\").onclick=closeModal;$(\"cancelProduct\").onclick=closeModal;\n $(\"productRows\").onclick=async e=>{const edit=e.target.dataset.edit,del=e.target.dataset.delete;if(edit){openModal(products.find(p=>p.id===edit));}if(del&&confirm(\"Supprimer définitivement ce produit ?\")){try{await call(\"/admin/products/\"+encodeURIComponent(del),{method:\"DELETE\"});await loadProducts();}catch(err){alert(err.message);}}};\n $(\"productForm\").onsubmit=async e=>{e.preventDefault();const id=$(\"productId\").value;try{const imageUrl=await uploadProductImage();const payload={name:$(\"pName\").value,price:$(\"pPrice\").value,old_price:$(\"pOldPrice\").value||null,stock:$(\"pStock\").value,category_id:$(\"pCategory\").value||null,description:$(\"pDescription\").value,images:imageUrl?[imageUrl]:[],sizes:$(\"pSizes\").value.split(\",\").map(x=>x.trim()).filter(Boolean),colors:$(\"pColors\").value.split(\",\").map(x=>x.trim()).filter(Boolean),is_active:$(\"pActive\").checked,is_featured:$(\"pFeatured\").checked};await call(id?\"/admin/products/\"+encodeURIComponent(id):\"/admin/products\",{method:id?\"PUT\":\"POST\",body:JSON.stringify(payload)});closeModal();await loadProducts();}catch(err){$(\"productMessage\").className=\"error\";$(\"productMessage\").textContent=err.message;}};\n $(\"logoutBtn\").onclick=async()=>{try{await call(\"/admin/logout\",{method:\"POST\",body:\"{}\"});}catch(e){}token=\"\";sessionStorage.removeItem(\"ms_admin_token\");$(\"appView\").classList.add(\"hidden\");$(\"authView\").classList.remove(\"hidden\");$(\"logoutBtn\").classList.add(\"hidden\");$(\"adminLabel\").textContent=\"\";};\n async function restore(){if(!api)return;try{const d=await call(\"/admin/me\");await showApp(d.admin);}catch(e){token=\"\";sessionStorage.removeItem(\"ms_admin_token\");}}\n checkSetup();restore();\n})();\n</script>\n</body>\n</html>"", { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
      if (path.startsWith("/media/") && request.method === "GET") {
        const key = decodeURIComponent(path.slice("/media/".length));
        if (!key || key.includes("..") || key.includes("\\")) return json({ error: "Invalid media key" }, 400);
        const object = await env.MEDIA.get(key);
        if (!object) return json({ error: "Image introuvable" }, 404);
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set("etag", object.httpEtag);
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(object.body, { headers });
      }

      if (path === "/api/health") return json({ ok: true, service: "moustapha-shop-api" });

      if (path === "/api/orders" && request.method === "POST") {
        const body = await request.json();
        const name = String(body.name || "").trim();
        const phone = String(body.phone || "").trim();
        const phoneDigits = phone.replace(/\D/g, "");
        const city = String(body.city || "").trim();
        const address = String(body.address || "").trim();
        const notes = String(body.notes || "").trim();
        const rawItems = Array.isArray(body.items) ? body.items : [];
        if (!name || name.length > 120 || phone.length > 30 || phoneDigits.length < 9 || phoneDigits.length > 13 ||
            !city || city.length > 80 || !address || address.length > 300 || notes.length > 300 ||
            rawItems.length < 1 || rawItems.length > 50) {
          return json({ error: "Informations de commande invalides" }, 400);
        }

        const grouped = new Map();
        for (const item of rawItems) {
          const productId = String(item.product_id || "").trim();
          const quantity = Number(item.quantity);
          const color = item.color == null || item.color === "" ? null : String(item.color);
          const size = item.size == null || item.size === "" ? null : String(item.size);
          if (!productId || productId.length > 80 || !Number.isInteger(quantity) || quantity < 1 || quantity > 50 ||
              (color && color.length > 80) || (size && size.length > 80)) {
            return json({ error: "Article de commande invalide" }, 400);
          }
          const key = JSON.stringify([productId, color, size]);
          const prev = grouped.get(key);
          grouped.set(key, { product_id: productId, quantity: (prev?.quantity || 0) + quantity, color, size });
        }
        const items = [...grouped.values()];
        if (items.some(x => x.quantity > 50)) return json({ error: "Quantité maximale dépassée" }, 400);

        const productIds = [...new Set(items.map(x => x.product_id))];
        const marks = productIds.map(() => "?").join(",");
        const { results: productRows = [] } = await env.DB.prepare(
          "SELECT id,name,price,stock,images,colors,sizes,variant_stock,is_active,is_demo FROM products WHERE id IN (" + marks + ")"
        ).bind(...productIds).all();
        const byId = new Map(productRows.map(p => [p.id, p]));
        let subtotal = 0;
        const preparedItems = [];
        for (const item of items) {
          const p = byId.get(item.product_id);
          if (!p || !p.is_active || p.is_demo) return json({ error: "Un produit n'est plus disponible" }, 409);
          const colors = parseJson(p.colors, []), sizes = parseJson(p.sizes, []);
          if ((colors.length && (!item.color || !colors.includes(item.color))) ||
              (sizes.length && (!item.size || !sizes.includes(item.size)))) {
            return json({ error: "Veuillez choisir une couleur et une taille valides" }, 400);
          }
          const variantStock = parseJson(p.variant_stock, {});
          if (variantStock && Object.keys(variantStock).length) {
            const variantKey = (item.color || "") + "|" + (item.size || "");
            if (!Object.prototype.hasOwnProperty.call(variantStock, variantKey) ||
                Number(variantStock[variantKey]) < item.quantity) {
              return json({ error: "Stock insuffisant pour une variante sélectionnée" }, 409);
            }
          } else if (Number(p.stock) < item.quantity) {
            return json({ error: "Stock insuffisant" }, 409);
          }
          const price = Number(p.price);
          subtotal += price * item.quantity;
          const images = parseJson(p.images, []);
          preparedItems.push({
            ...item, product_name: p.name, unit_price: price,
            image: images[0] || null
          });
        }

        const settingsRows = await env.DB.prepare(
          "SELECT key,value FROM site_settings WHERE key IN ('shipping_casablanca','shipping_other')"
        ).all();
        const shippingSettings = Object.fromEntries((settingsRows.results || []).map(x => [x.key, x.value]));
        const isCasa = city.toLocaleLowerCase("fr").includes("casablanca");
        const shipping = Number(isCasa ? shippingSettings.shipping_casablanca : shippingSettings.shipping_other);
        const safeShipping = Number.isFinite(shipping) && shipping >= 0 ? shipping : (isCasa ? 20 : 35);
        const total = subtotal + safeShipping;
        const orderId = crypto.randomUUID();
        const orderNumber = "MS-" + Date.now().toString(36).toUpperCase() + "-" +
          hex(crypto.getRandomValues(new Uint8Array(3))).slice(0, 6).toUpperCase();
        const statements = [
          env.DB.prepare("INSERT INTO orders (id,order_number,customer_name,phone,city,address,notes,subtotal,shipping,total,status) VALUES (?,?,?,?,?,?,?,?,?,?, 'pending')")
            .bind(orderId, orderNumber, name, phone, city, address, notes || null, subtotal, safeShipping, total),
          ...preparedItems.map(item => env.DB.prepare(
            "INSERT INTO order_items (id,order_id,product_id,product_name,image,color,size,quantity,unit_price) VALUES (?,?,?,?,?,?,?,?,?)"
          ).bind(crypto.randomUUID(), orderId, item.product_id, item.product_name, item.image, item.color, item.size,
            item.quantity, item.unit_price))
        ];
        try {
          await env.DB.batch(statements);
        } catch (error) {
          const message = String(error?.message || "");
          if (message.includes("STOCK_OR_VARIANT_UNAVAILABLE") || message.includes("CHECK constraint failed")) {
            return json({ error: "المخزون تبدل أو سالا. عافاك حدّث الصفحة وجرب من جديد." }, 409);
          }
          throw error;
        }
        scheduleMetaSync(ctx, syncMetaProductIds(env, preparedItems.map(item => item.product_id)));
        return json({ order_number: orderNumber, subtotal, shipping: safeShipping, total }, 201);
      }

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

      if (path === "/api/admin/recover" && request.method === "POST") {
        if (!env.ADMIN_BOOTSTRAP_SECRET) return json({ error: "Recovery is not configured" }, 503);
        const body = await request.json();
        const supplied = await digest(String(body.setup_secret || ""));
        const expected = await digest(env.ADMIN_BOOTSTRAP_SECRET);
        if (supplied !== expected) return json({ error: "Clé de configuration incorrecte" }, 401);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Email invalide" }, 400);
        if (password.length < 12) return json({ error: "Le mot de passe doit contenir au moins 12 caractères" }, 400);
        const admin = await env.DB.prepare("SELECT id FROM admin_accounts WHERE lower(trim(email))=lower(trim(?)) AND COALESCE(is_active,1)=1").bind(email).first();
        if (!admin) return json({ error: "Compte Admin introuvable" }, 404);
        const salt = randomToken(16);
        const hash = await passwordHash(password, salt);
        await env.DB.batch([
          env.DB.prepare("UPDATE admin_accounts SET password_hash=?,password_salt=? WHERE id=?").bind(hash,salt,admin.id),
          env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=?").bind(admin.id)
        ]);
        return json({ ok: true, message: "Mot de passe réinitialisé. Connectez-vous avec le nouveau mot de passe." });
      }

      if (path === "/api/admin/reset-password" && request.method === "POST") {
        const body = await request.json();
        const resetToken = String(body.token || "");
        const password = String(body.password || "");
        if (resetToken.length < 30) return json({ error: "Lien invalide ou expiré" }, 400);
        if (password.length < 12) return json({ error: "Le mot de passe doit contenir au moins 12 caractères" }, 400);
        const tokenHash = await digest(resetToken);
        const reset = await env.DB.prepare("SELECT admin_id FROM admin_password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP").bind(tokenHash).first();
        if (!reset) return json({ error: "Lien invalide ou expiré. Demandez un nouveau lien." }, 400);
        const salt = randomToken(16);
        const hash = await passwordHash(password, salt);
        const consume = await env.DB.prepare("UPDATE admin_password_resets SET used_at=CURRENT_TIMESTAMP WHERE token_hash=? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP").bind(tokenHash).run();
        if (!consume.meta?.changes) return json({ error: "Lien déjà utilisé ou expiré" }, 400);
        await env.DB.batch([
          env.DB.prepare("UPDATE admin_accounts SET password_hash=?,password_salt=? WHERE id=?").bind(hash,salt,reset.admin_id),
          env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=?").bind(reset.admin_id)
        ]);
        return json({ ok: true, message: "Mot de passe modifié. Vous pouvez maintenant vous connecter." });
      }

      if (path === "/api/admin/login" && request.method === "POST") {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const admin = await env.DB.prepare("SELECT * FROM admin_accounts WHERE lower(trim(email))=lower(trim(?)) AND COALESCE(is_active,1)=1").bind(email).first();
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

      if (path === "/api/orders/track" && request.method === "GET") {
        const orderNumber = String(url.searchParams.get("order_number") || "").trim().toUpperCase();
        const phone = String(url.searchParams.get("phone") || "").replace(/\D/g, "");
        if (!orderNumber || !phone || orderNumber.length > 40 || phone.length < 9 || phone.length > 13) return json({ error: "Numéro de commande ou téléphone invalide" }, 400);
        const order = await env.DB.prepare("SELECT order_number,status,created_at,customer_name,city,phone FROM orders WHERE upper(trim(order_number))=? LIMIT 1").bind(orderNumber).first();
        if (!order || String(order.phone || "").replace(/\D/g, "") !== phone) return json({ order: null });
        const { phone: _privatePhone, ...safeOrder } = order;
        return json({ order: safeOrder });
      }

      if (path.startsWith("/api/admin/")) {
        const admin = await getAdmin(request, env);
        if (!admin) return json({ error: "Unauthorized" }, 401);

        if (path === "/api/admin/meta-catalog/status" && request.method === "GET") {
          return json({
            configured: metaCatalogConfigured(env),
            catalog_id_configured: Boolean(env.META_CATALOG_ID),
            access_token_configured: Boolean(env.META_ACCESS_TOKEN),
            graph_api_version: env.META_GRAPH_API_VERSION || "v27.0",
            site_url_configured: Boolean(env.META_SITE_URL),
            product_url_format: "site root with ?product={id}"
          });
        }
        if (path === "/api/admin/meta-catalog/sync" && request.method === "POST") {
          const result = await syncAllMetaProducts(env);
          return json(result, result.error ? 503 : 200);
        }

        if (path === "/api/admin/media" && request.method === "POST") {
          if (!env.MEDIA) return json({ error: "Stockage R2 non configuré" }, 503);
          const form = await request.formData();
          const file = form.get("file");
          if (!(file instanceof File)) return json({ error: "Choisissez une image à envoyer" }, 400);
          const allowed = new Map([["image/jpeg","jpg"],["image/png","png"],["image/webp","webp"],["image/avif","avif"],["image/gif","gif"]]);
          const ext = allowed.get(file.type);
          if (!ext) return json({ error: "Format accepté : JPG, PNG, WEBP, AVIF ou GIF" }, 415);
          if (!file.size || file.size > 8 * 1024 * 1024) return json({ error: "La taille maximale est de 8 Mo" }, 413);
          const key = "products/" + crypto.randomUUID() + "." + ext;
          await env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: file.type, cacheControl: "public, max-age=31536000, immutable" }, customMetadata: { uploadedBy: admin.id } });
          return json({ ok: true, key, url: url.origin + "/media/" + key }, 201);
        }

        if (path === "/api/admin/dashboard" && request.method === "GET") {
 const [summary,ps,statuses,recent,top,low,revenue,customers]=await Promise.all([
 env.DB.prepare("SELECT COUNT(*) AS n,COALESCE(SUM(CASE WHEN status='delivered' THEN total ELSE 0 END),0) AS revenue,SUM(CASE WHEN status IN ('pending','confirmed','preparing','shipped') THEN 1 ELSE 0 END) AS open FROM orders").first(),
 env.DB.prepare("SELECT COUNT(*) AS n,SUM(CASE WHEN is_active=1 THEN 1 ELSE 0 END) AS active,SUM(CASE WHEN is_active=1 AND stock<=5 THEN 1 ELSE 0 END) AS low FROM products").first(),
 env.DB.prepare("SELECT status,COUNT(*) AS count FROM orders GROUP BY status").all(),
 env.DB.prepare("SELECT order_number,customer_name,total,status,created_at FROM orders ORDER BY created_at DESC LIMIT 6").all(),
 env.DB.prepare("SELECT oi.product_name,SUM(oi.quantity) AS units FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.status='delivered' GROUP BY oi.product_name ORDER BY units DESC LIMIT 3").all(),
 env.DB.prepare("SELECT id,name,stock,images FROM products WHERE is_active=1 AND stock<=5 ORDER BY stock,name LIMIT 6").all(),
 env.DB.prepare("SELECT date(created_at) AS day,COALESCE(SUM(CASE WHEN status='delivered' THEN total ELSE 0 END),0) AS revenue FROM orders WHERE created_at>=date('now','-6 days') GROUP BY date(created_at) ORDER BY day").all(),
 env.DB.prepare("SELECT COUNT(DISTINCT phone) AS n FROM orders WHERE phone IS NOT NULL AND phone<>''").first()
 ]);
 return json({dashboard:{orders:Number(summary?.n||0),revenue:Number(summary?.revenue||0),openOrders:Number(summary?.open||0),products:Number(ps?.n||0),activeProducts:Number(ps?.active||0),lowStock:Number(ps?.low||0),customers:Number(customers?.n||0),statuses:statuses.results||[],recent:recent.results||[],topProducts:top.results||[],lowStockProducts:(low.results||[]).map(p=>({...p,images:JSON.parse(p.images||"[]")})),revenueByDay:revenue.results||[]}});
}
        if (path === "/api/admin/orders" && request.method === "GET") {
          const { results: orders = [] } = await env.DB.prepare("SELECT id,order_number,customer_name,phone,city,address,notes,subtotal,shipping,total,status,created_at FROM orders ORDER BY created_at DESC LIMIT 100").all();
          if (!orders.length) return json({ orders: [] });
          const ids = orders.map(o => o.id), marks = ids.map(() => "?").join(",");
          const { results: items = [] } = await env.DB.prepare("SELECT id,order_id,product_id,product_name,image,color,size,quantity,unit_price,created_at FROM order_items WHERE order_id IN (" + marks + ") ORDER BY created_at").bind(...ids).all();
          const grouped = new Map();
          for (const item of items) { if (!grouped.has(item.order_id)) grouped.set(item.order_id, []); grouped.get(item.order_id).push(item); }
          return json({ orders: orders.map(o => ({ ...o, items: grouped.get(o.id) || [] })) });
        }
        const statusMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/status$/);
        if (statusMatch && request.method === "PATCH") {
          const orderId = decodeURIComponent(statusMatch[1]), body = await request.json(), status = String(body.status || "");
          if (!["pending","confirmed","preparing","shipped","delivered","cancelled"].includes(status)) return json({ error: "Statut invalide" }, 400);
          const result = await env.DB.prepare("UPDATE orders SET status=? WHERE id=?").bind(status, orderId).run();
          if (!result.meta?.changes) return json({ error: "Commande introuvable" }, 404);
          return json({ ok: true, id: orderId, status });
        }
        if (path === "/api/admin/stock" && request.method === "GET") {
          const [ps,mv] = await Promise.all([
            env.DB.prepare("SELECT id,name,stock,colors,sizes,variant_stock,is_active FROM products ORDER BY name").all(),
            env.DB.prepare("SELECT m.id,m.product_id,p.name AS product_name,m.variant_key,m.delta,m.previous_stock,m.new_stock,m.reason,m.created_at,a.email AS admin_email FROM stock_movements m LEFT JOIN products p ON p.id=m.product_id LEFT JOIN admin_accounts a ON a.id=m.created_by ORDER BY m.created_at DESC LIMIT 100").all()
          ]);
          return json({ products:(ps.results||[]).map(p=>({...p,colors:parseJson(p.colors,[]),sizes:parseJson(p.sizes,[]),variant_stock:parseJson(p.variant_stock,{})})), movements:mv.results||[] });
        }
        if (path === "/api/admin/stock/adjust" && request.method === "POST") {
          const body = await request.json();
          const productId = String(body.product_id||"");
          const delta = Number(body.delta);
          const reason = String(body.reason||"").trim().slice(0,160);
          const variantKey = body.variant_key == null || body.variant_key === "" ? null : String(body.variant_key);
          if (!productId || !Number.isInteger(delta) || delta === 0 || Math.abs(delta)>10000 || !reason) return json({error:"Données de mouvement invalides"},400);
          const product = await env.DB.prepare("SELECT id,stock,colors,sizes,variant_stock FROM products WHERE id=?").bind(productId).first();
          if (!product) return json({error:"Produit introuvable"},404);
          let previous = Number(product.stock||0), next = previous, update;
          if (variantKey) {
            const colors = parseJson(product.colors,[]), sizes = parseJson(product.sizes,[]);
            const [color,size] = variantKey.split("|");
            const variants = parseJson(product.variant_stock,{});
            if (!variants || !Object.prototype.hasOwnProperty.call(variants,variantKey) || !colors.includes(color) || !sizes.includes(size)) return json({error:"Cette variante n'a pas de stock configuré. لم نبدلوش المخزون العام."},409);
            previous = Number(variants[variantKey]);
            next = previous + delta;
            if (next < 0) return json({error:"Stock insuffisant pour cette variante"},409);
            const pathKey = '$."' + variantKey.replace(/\\/g,"\\\\").replace(/"/g,'\\"') + '"';
            update = env.DB.prepare("UPDATE products SET variant_stock=json_set(variant_stock,?,?),stock=stock+?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND COALESCE(json_extract(variant_stock,?),0)+?>=0")
              .bind(pathKey,next,delta,productId,pathKey,delta);
          } else {
            next = previous + delta;
            if (next < 0) return json({error:"Stock insuffisant"},409);
            update = env.DB.prepare("UPDATE products SET stock=stock+?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND stock+?>=0")
              .bind(delta,productId,delta);
          }
          const movementId = crypto.randomUUID();
          const movementInsert = variantKey
            ? env.DB.prepare("INSERT INTO stock_movements (id,product_id,variant_key,delta,previous_stock,new_stock,reason,created_by) SELECT ?,p.id,?,?,CAST(json_extract(p.variant_stock,?) AS INTEGER)-?,CAST(json_extract(p.variant_stock,?) AS INTEGER),?,?,? FROM products p WHERE p.id=? AND changes()=1")
                .bind(movementId,productId,variantKey,delta,'$."' + variantKey.replace(/\\/g,"\\\\").replace(/"/g,'\\"') + '"',delta,'$."' + variantKey.replace(/\\/g,"\\\\").replace(/"/g,'\\"') + '"',reason,admin.id,productId)
            : env.DB.prepare("INSERT INTO stock_movements (id,product_id,variant_key,delta,previous_stock,new_stock,reason,created_by) SELECT ?,p.id,NULL,?,p.stock-?,p.stock,?,?,? FROM products p WHERE p.id=? AND changes()=1")
                .bind(movementId,delta,delta,reason,admin.id,productId);
          const results = await env.DB.batch([update,movementInsert]);
          if (!Number(results?.[0]?.meta?.changes||0)) return json({error:"تبدل المخزون بالتزامن أو الكمية غير كافية. عاود حدّث الصفحة."},409);
          return json({ok:true,movement_id:movementId,previous_stock:previous,new_stock:next});
        }
        if (path === "/api/admin/categories" && request.method === "GET") {
          const { results = [] } = await env.DB.prepare("SELECT id,name,sort_order,is_active,created_at FROM categories ORDER BY sort_order,name").all();
          return json({ categories: results });
        }
        if (path === "/api/admin/categories" && request.method === "POST") {
          const body = await request.json();
          const name = String(body.name || "").trim();
          if (!name || name.length > 100) return json({ error: "Nom de catégorie invalide" }, 400);
          const id = crypto.randomUUID();
          await env.DB.prepare("INSERT INTO categories (id,name,sort_order,is_active) VALUES (?,?,?,?)")
            .bind(id,name,Number(body.sort_order)||0,body.is_active === false ? 0 : 1).run();
          return json({ ok: true, id }, 201);
        }
        const categoryMatch = path.match(/^\/api\/admin\/categories\/([^/]+)$/);
        if (categoryMatch && request.method === "PUT") {
          const body = await request.json(), name = String(body.name || "").trim();
          if (!name || name.length > 100) return json({ error: "Nom de catégorie invalide" }, 400);
          const result = await env.DB.prepare("UPDATE categories SET name=?,sort_order=?,is_active=? WHERE id=?")
            .bind(name,Number(body.sort_order)||0,body.is_active === false ? 0 : 1,decodeURIComponent(categoryMatch[1])).run();
          if (!result.meta?.changes) return json({ error: "Catégorie introuvable" }, 404);
          return json({ ok: true });
        }
        if (categoryMatch && request.method === "DELETE") {
          const id = decodeURIComponent(categoryMatch[1]);
          const used = await env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE category_id=?").bind(id).first();
          if (Number(used?.n || 0) > 0) return json({ error: "Cette catégorie contient des produits. Désactivez-la ou changez leur catégorie." }, 409);
          const result = await env.DB.prepare("DELETE FROM categories WHERE id=?").bind(id).run();
          if (!result.meta?.changes) return json({ error: "Catégorie introuvable" }, 404);
          return json({ ok: true });
        }
        if (path === "/api/admin/settings" && request.method === "PUT") {
          const body = await request.json();
          if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Paramètres invalides" }, 400);
          const entries = Object.entries(body).filter(([key,value]) => /^[a-zA-Z0-9_]{1,80}$/.test(key) && value !== undefined && value !== null);
          if (entries.length > 100) return json({ error: "Nombre de paramètres trop élevé" }, 400);
          const statements = entries.map(([key,value]) => env.DB.prepare("INSERT INTO site_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
            .bind(key,String(value)));
          if (statements.length) await env.DB.batch(statements);
          return json({ ok: true, saved: entries.length });
        }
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
          if (p.category_id && !(await env.DB.prepare("SELECT id FROM categories WHERE id=?").bind(p.category_id).first())) return json({ error: "La catégorie sélectionnée n’existe pas. Choisissez une catégorie valide." }, 400);
          await env.DB.prepare(`INSERT INTO products
            (id,name,description,price,old_price,category_id,stock,images,video_url,colors,sizes,is_active,is_new,is_featured,is_demo,variant_stock,videos,color_images,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`)
            .bind(id,name,String(p.description || ""),price,p.old_price == null || p.old_price === "" ? null : Number(p.old_price),
              p.category_id || null,Math.max(0,Number(p.stock)||0),arr(p.images),p.video_url || null,arr(p.colors),arr(p.sizes),
              p.is_active === false ? 0 : 1,p.is_new ? 1 : 0,p.is_featured ? 1 : 0,p.is_demo ? 1 : 0,
              JSON.stringify(p.variant_stock || {}),arr(p.videos),JSON.stringify(p.color_images || {})).run();
          scheduleMetaSync(ctx, syncMetaProductIds(env, [id]));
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
          if (p.category_id && !(await env.DB.prepare("SELECT id FROM categories WHERE id=?").bind(p.category_id).first())) return json({ error: "La catégorie sélectionnée n’existe pas. Choisissez une catégorie valide." }, 400);
          const result = await env.DB.prepare(`UPDATE products SET name=?,description=?,price=?,old_price=?,category_id=?,stock=?,images=?,video_url=?,colors=?,sizes=?,is_active=?,is_new=?,is_featured=?,is_demo=?,variant_stock=?,videos=?,color_images=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .bind(name,String(p.description || ""),price,p.old_price == null || p.old_price === "" ? null : Number(p.old_price),
              p.category_id || null,Math.max(0,Number(p.stock)||0),arr(p.images),p.video_url || null,arr(p.colors),arr(p.sizes),
              p.is_active === false ? 0 : 1,p.is_new ? 1 : 0,p.is_featured ? 1 : 0,p.is_demo ? 1 : 0,
              JSON.stringify(p.variant_stock || {}),arr(p.videos),JSON.stringify(p.color_images || {}),id).run();
          if (!result.meta?.changes) return json({ error: "Product not found" }, 404);
          scheduleMetaSync(ctx, syncMetaProductIds(env, [id]));
          return json({ ok: true });
        }
        if (productMatch && request.method === "DELETE") {
          const result = await env.DB.prepare("DELETE FROM products WHERE id=?").bind(productMatch[1]).run();
          if (!result.meta?.changes) return json({ error: "Product not found" }, 404);
          scheduleMetaSync(ctx, sendMetaCatalogBatch(env, [{ method: "DELETE", retailer_id: String(productMatch[1]) }]));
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