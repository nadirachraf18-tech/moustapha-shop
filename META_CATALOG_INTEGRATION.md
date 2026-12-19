# Meta Catalog integration (Cloudflare Worker)

This integration pushes product changes to Meta Catalog using the Graph API Catalog Items Batch API. It is intentionally isolated to the `meta-catalog-integration` branch; it does not change storefront UI, authentication, order creation, or the D1 schema.

## Cloudflare Worker configuration

Add these Worker settings to the same environment that serves the production API:

| Name | Type | Value |
| --- | --- | --- |
| `META_CATALOG_ID` | Variable | Your numeric Commerce Manager catalog ID |
| `META_ACCESS_TOKEN` | Secret | A long-lived System User access token; never commit it |
| `META_GRAPH_API_VERSION` | Variable | `v27.0` (optional; default is `v27.0`) |
| `META_SITE_URL` | Variable | `https://www.moustapha.shop` |


The token needs the Meta permissions required to manage the business-owned catalog, including `catalog_management` and `business_management`, and the System User must have the catalog's MANAGE task. Confirm that the app/business has the required Marketing API access level.

## What is synchronized

- Product create and edit: an upsert is sent to Meta.
- Product delete: a DELETE request is sent to Meta.
- Order submission: affected products are re-read from D1 after the order transaction, then their latest availability/inventory is sent to Meta.
- Existing inventory: run the initial sync endpoint after setting the Worker variables.

Product retailer IDs remain the D1 product IDs. The current static storefront Pixel snippet sends PageView; ViewContent/AddToCart content-ID event tracking is not changed by this integration and should be verified or implemented as a separate step. Product images should be public HTTPS URLs. Active products without a public image URL are skipped and counted by the initial sync response; already-unavailable products can still be marked out of stock.

The current implementation sends one catalog item per product. Colors and sizes are sent as product attributes; it does not split each size/color combination into a separate catalog item. This keeps the current Pixel content IDs stable.

## Initial full sync

1. Deploy this branch to a Cloudflare preview first.
2. Configure the Worker variables and secret above in that preview environment.
3. Sign in to the site's admin panel.
4. Call `GET /api/admin/meta-catalog/status` with the admin Bearer token to verify that the catalog ID and token are configured.
5. Call `POST /api/admin/meta-catalog/sync` with the admin Bearer token to submit the current D1 products in batches.
6. Inspect each returned `handles` and `validation_status`. Meta processes batch submissions asynchronously; use `GET /{catalog_id}/check_batch_request_status?handle={handle}` to verify completion and errors.

Both admin endpoints require the existing admin session. The Meta token is read only from Cloudflare Worker secrets and is never returned by the status endpoint.

## Deployment safety

Do not merge or deploy this branch to production until:
- the preview Worker is connected to the intended D1 database and R2 bucket;
- the product URL pattern and public image URLs are verified against the live storefront;
- a test product create, update, delete, and order-stock update are confirmed in Commerce Manager;
- the initial full sync has no unresolved validation errors.

The integration fails closed when `META_CATALOG_ID` or `META_ACCESS_TOKEN` is absent: the store's existing product/order operations continue, while Meta synchronization is skipped. Meta API failures are logged and do not roll back successful store changes.
