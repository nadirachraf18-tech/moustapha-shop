# Cloudflare migration checkpoint

- Work is isolated on the `cloudflare-migration` branch.
- Production remains on the existing Supabase-backed deployment.
- Supabase Storage source objects must remain intact until each corresponding R2 object is verified.
- Do not switch storefront media URLs or production traffic until preview validation and explicit owner approval.
- Current stable migration baseline: `345b7ea436443770229525f5cce545d6f4a05e8a`.
