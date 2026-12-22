# Kinboi API

This NestJS backend runs independently of the storefront. It uses TypeScript, Express, Zod and MongoDB. Use Node.js 22 or 24 and run commands from the backend directory.

## Setup

1. Run `npm ci`.
2. If you need a new configuration, copy `.env.example` to `.env`. Set `MONGODB_URI` to a reachable MongoDB instance and include the database name.
3. Set `ADMIN_PHONE` to an unused 11-digit Bangladesh mobile number and choose a unique `ADMIN_PASSWORD` of 12 to 100 characters for production. Development allows 8 to 100 characters. At startup, the backend creates a manager only when the store has no admin. It preserves existing credentials, customers and catalog data. If the phone is already registered to a customer, startup stops so you can choose another number.
4. Run `npm run dev` for development or `npm run build` followed by `npm start` for the compiled server. Check `GET /api` at `http://127.0.0.1:4100/api`. The server uses `API_PORT`, then `PORT`, then 4100. The default host is `0.0.0.0`.
5. Set the frontend's `API_URL` to the backend origin without a trailing slash. Sign in as the manager, add categories and products, then configure the promotion links, contact number, shipping fees and store policies under Settings.

Production deployments should use HTTPS and `NODE_ENV=production`. Session cookies are HTTP-only and use the Secure flag in production or when `COOKIE_SECURE=true`.

## Tests

Run `npm test` with the MongoDB server executable `mongod` on your PATH. The suite starts a temporary local database, creates products through the admin API, checks the customer and manager workflows, and restarts the app to check persistence. The suite isolates its database from `.env` and removes the test directory on exit.

## Source layout

| Path | Responsibility |
| --- | --- |
| `server/main.ts` | Start NestJS and register shutdown hooks |
| `server/app.module.ts` | Register the controller, providers and rate limiter |
| `server/api/` | Handle requests, dispatch actions, manage cookies and build role-specific responses |
| `server/common/` | Share validation rules across features |
| `server/database/` | Connect to MongoDB, initialize new stores and serialize versioned writes |
| `server/features/auth/` | Register and authenticate users, hash passwords and manage sessions |
| `server/features/catalog/` | Manage products, options, stock, categories and coupons |
| `server/features/orders/` | Calculate quotes, check out, track and update orders, and count delivered sales |
| `server/features/reviews/` | Validate reviews against delivered purchases |
| `server/features/support/` | Accept support tickets |
| `server/features/admin/` | Authorize managers and handle blocking, payments, moderation and ticket resolution |
| `server/features/settings/` | Define and validate storefront settings |
| `shared.ts` | Re-export the existing shared TypeScript API |
| `tests/` | Run HTTP integration checks against an isolated MongoDB instance |

## API

`GET /api` returns the public catalog and any account-specific data visible to the current session. `POST /api` accepts an application/json body containing an `action` field. See [the integration tests](tests/api.test.mjs) for complete request examples.

| Actions | Purpose |
| --- | --- |
| `register`, `login`, `logout` | Manage the current session |
| `quote`, `checkout` | Validate the basket, shipping fee, coupon and total, then reserve stock on checkout |
| `track`, `status` | Find orders, request returns and apply allowed status changes |
| `review`, `support` | Submit a product review or a support ticket |
| `metaAdsSearch` | Search and paginate Meta Ads Archive results for the admin competitor-research modal |
| `competitorWebSearch` | Search competitor product pages and listed prices for the admin modal |
| `signUpload` | Authorize a single product image or video upload as an administrator |
| `save`, `delete`, `toggle` | Manage shop records as an administrator |

Checkout accepts an optional `pin` array in latitude, longitude order. Coordinates are validated and retained with the order and appear in authorized order lookups. Include location data in your retention and deletion procedures.

## Competitor ad and price research

The product comparison modal performs two independent searches:

- Meta Ads Library search uses `META_LIBRARY_TOKEN` and `META_VERSION` on the backend.
- Competitor product search uses `SERPAPI_KEY` for Google Shopping.

Set `SERPAPI_KEY` in the private backend `.env` file and restart the API. Do not put credentials in `.env.example`; it is a blank template. Meta and web search results remain separate so an unavailable Meta API does not disable competitor product listings. The modal can also open the Facebook Ads Library in a new tab with the current product title prefilled.

Google Shopping results return external listing links and may include prices. Prices shown as research data are not guaranteed and should be verified on the listing before saving.

## Product media

Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` in the backend environment for uploads and cleanup. Keep the secret on the server. Manual HTTPS links and local catalog photos work without credentials.

The editor calls `signUpload` with `type` set to `image` or `video`. It sends the returned fields and file directly to Cloudinary. The product retains its required `image` cover and accepts up to 19 extra entries in `media`, for example `[{"type":"video","url":"https://example.com/demo.mp4"}]`. Send an empty array to clear the gallery.

After a product or settings change commits, the server deletes retired uploads it registered for this shop. It checks cover photos, gallery items, options and promotional images for shared references. External links and unregistered assets are left alone. Failed deletions are retried on subsequent product or settings changes. Abandoned drafts become eligible for cleanup after 24 hours. Cleanup processes up to 20 files per change.

## Product combinations

Save a simple product with an empty `options` array and a stock number. Each custom combination has stock, an image (empty for the default), and an ordered attributes array such as `[{"name":"Roast","value":"Dark"},{"name":"Weight","value":"1 kg"}]`. Supply up to 100 combinations with the same one to eight attribute names in each row. Legacy kind, color and size rows remain supported. Send `createCategory: true` alongside `data` to create a missing category when saving. Existing names are reused regardless of case.

All combinations share the product price. The checkout variant joins the selected values with ` / `, for example `Dark / 1 kg`. The API calculates total stock, checks availability and restores matching inventory on cancellation or return. Keep values stable for open orders. Reconcile retired combinations manually.

## Storage and deployment

Run one API instance per store. The API caches the existing versioned document in the `stores` collection with `_id` equal to `kinboi`. Writes update stock and orders together and check the document version to avoid overwriting concurrent changes. A version conflict reloads the latest document and asks the caller to retry. Plan for separate collections and transactional inventory before scaling beyond this model.
