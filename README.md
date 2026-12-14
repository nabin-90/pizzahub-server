# PizzaHub Server — Pizza Ordering & Delivery Platform API

Express API for PizzaHub: public menu browsing, JWT-protected ordering, vendor menu and
order management, admin review/user/transaction administration, and Stripe webhooks that
activate Vendor Premium subscriptions. Customer pizza orders are **not** charged through
Stripe — Stripe handles Vendor Premium subscriptions only.

- **Live website (client):** https://pizzahub-client-neon-six.vercel.app/
- **Live API (this server):** https://pizzahub-server-gray.vercel.app/
- **Client repository:** https://github.com/nabin-90/pizzahub-client
- **Server repository:** https://github.com/nabin-90/pizzahub-server

## Features by Role

### Public
- `GET /menu/featured` — up to 6 featured approved & active items, Premium vendors first.
- `GET /menu` — searchable/filterable/sortable/paginated approved & active items
  (query params below).

### Customer
- Place orders (`POST /orders`) with delivery date, address, and optional message.
- List own orders with item/vendor details (`GET /customer/orders`).
- Cancel own **pending** order (`PATCH /customer/orders/:id/cancel`).
- Every order records a **status history** (`statusHistory`): an initial `pending`
  entry at creation, then `accepted`/`rejected` (vendor) or `cancelled` (customer)
  appended atomically with the status change. The client renders it as an Order
  Status Timeline using the real timestamps.

### Vendor
- Create menu items (`POST /menu-items`, status starts `pending`, ImgBB image URLs
  validated server-side). Free plan: max 3 active (approved) items — enforced at
  creation, at admin approval, and at re-activation. Premium: unlimited.
- Own items: list, edit (returns item to `pending` for re-review), delete (refused
  once the item has order history, to preserve it), activate/deactivate.
- Incoming orders (`GET /vendor/orders`) and accept/reject (`PATCH /vendor/orders/:id/status`,
  pending orders only, exactly once).
- Subscription: current plan/expiry/cancel schedule (`GET /vendor/subscription`),
  cancel at period end (`PATCH /vendor/subscription/cancel`).

### Admin
- Menu review queue (`GET /admin/menu-items?status=pending|approved|rejected|inactive|all`,
  `PATCH /admin/menu-items/:id/status` approve/reject pending items, optional
  `rejectionReason`; approving respects the vendor's Free-plan limit).
- Users (`GET /admin/users?search=&role=`) — search by name/email, filter by role.
- Transactions (`GET /admin/transactions`) — read-only Stripe subscription payments
  with vendor information. There is intentionally **no** endpoint that lets an admin
  create, edit, or delete payment results.
- Role-based dashboard statistics (`GET /dashboard/overview`).

## Technology Stack (from `package.json`)

| Area | Technology / Package |
| --- | --- |
| Runtime/server | Node.js (ESM, `"type": "module"`), Express 5.3 |
| Database | `mongodb` 7.10 (official driver; no ORM) |
| Auth verification | `jose` 6.3 — remote JWKS JWT verification against Better Auth |
| Payments | `stripe` 23 — subscription retrieval/updates + webhook signature verification |
| Config/utilities | `dotenv` 18, `cors` 2.8 |
| Dev | `nodemon` 3.1 |

Authentication itself (registration, login, sessions, JWT issuance) lives in the
**client** repository's Better Auth server (`/api/auth/*` on the Next.js app). This
server verifies the JWTs Better Auth issues.

## Getting Started

### Prerequisites
- Node.js 18+ and npm
- The same MongoDB database the client uses (users are created by Better Auth)
- Stripe test-mode keys + a recurring subscription Price, and a webhook signing secret

### 1. Install
```bash
git clone https://github.com/nabin-90/pizzahub-server.git
cd pizzahub-server
npm install
```

### 2. Environment variables
Copy `.env.example` to `.env` and fill in your own values:
```bash
cp .env.example .env
```
See the **Environment Variables** table below. Never commit `.env`.

### 3. Run
| Script | Command | Purpose |
| --- | --- | --- |
| `npm run dev` | `nodemon index.js` | Development (auto-restart), default port 8000 |
| `npm start` | `node index.js` | Production |

The server throws at startup if `MONGODB_URI`, `CLIENT_URL`, or `STRIPE_SECRET_KEY`
is missing. On startup it also creates the unique partial index on
`transactions.stripeInvoiceId` used for webhook idempotency.

### Health check
`GET /` returns a running message; `GET /health` returns `{ success: true, ... }`.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (defaults to `8000` in code). |
| `MONGODB_URI` | MongoDB connection string (same database as the client). |
| `DB_NAME` | Database name (defaults to `pizzahub` in code). |
| `CLIENT_URL` | Public origin of the Next.js client. Used for CORS **and** as the JWT issuer/audience + JWKS base URL — it must exactly match the client's `BETTER_AUTH_URL` origin. |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_test_…` for testing). |
| `STRIPE_PRICE_ID` | Recurring Premium subscription Price ID expected on subscriptions/invoices. |
| `STRIPE_WEBHOOK_SECRET` | Webhook endpoint signing secret (`whsec_…`) for `POST /stripe/webhook`. |

> **Security:** never commit `.env` or any real secret values. `.env.example` contains
> placeholders only and is the only env file that may be committed (real env files are
> git-ignored via `.env*` with `!.env.example`).

## API Documentation

All routes are served from `index.js`. Unless noted, protected routes require
`Authorization: Bearer <Better Auth JWT>`. Error bodies are
`{ success: false, message: string }`.

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /` | public | Running message |
| `GET /health` | public | Health check |
| `GET /menu/featured` | public | Up to 6 featured approved & active items; Premium vendors sorted first |
| `GET /menu` | public | Browse menu (see query params below) |
| `GET /menu/:id` | any signed-in user | Single approved & active item + vendor info (400 invalid ObjectId, 404 missing/unavailable) |
| `POST /orders` | customer, vendor | Place an order (see below) |
| `GET /customer/orders` | customer | Own orders with item + vendor details |
| `PATCH /customer/orders/:id/cancel` | customer | Cancel own pending order (409 if already processed) |
| `POST /menu-items` | vendor | Create menu item (starts `pending`; Free-plan limit enforced) |
| `GET /vendor/menu-items` | vendor | Own menu items (all statuses) |
| `PATCH /vendor/menu-items/:id` | vendor | Edit own item → status returns to `pending` for re-review |
| `PATCH /vendor/menu-items/:id/availability` | vendor | Activate/deactivate own approved/inactive item (Free-plan limit on activate) |
| `DELETE /vendor/menu-items/:id` | vendor | Delete own item (409 if it has order history) |
| `GET /vendor/orders` | vendor | Orders placed with this vendor, with customer + item details |
| `PATCH /vendor/orders/:id/status` | vendor | Accept/reject own pending order (`{ status: "accepted" \| "rejected" }`, once only) |
| `GET /vendor/subscription` | vendor | Current plan, expiry, Stripe status, `cancelAtPeriodEnd`, `canCancel` |
| `PATCH /vendor/subscription/cancel` | vendor | Schedule cancellation at period end (verifies subscription ownership/metadata/price first) |
| `GET /admin/menu-items?status=` | admin | Items by status (`pending` default, `approved`, `rejected`, `inactive`, `all`) |
| `PATCH /admin/menu-items/:id/status` | admin | Approve/reject a **pending** item (optional `rejectionReason` ≤500 chars) |
| `GET /admin/users?search=&role=` | admin | Users; search name/email, filter `customer\|vendor\|admin` |
| `GET /admin/transactions` | admin | Read-only Stripe transactions with vendor info |
| `GET /dashboard/overview` | any signed-in user | Role-based statistics (vendor/customer/admin branches) |
| `GET /auth/me` | any signed-in user | Echoes the verified user from the token + database |
| `GET /auth/vendor-check` | vendor | Vendor authorization check |
| `POST /stripe/webhook` | Stripe signature | Webhook receiver (see below) |

### Ordering — `POST /orders`
Body: `{ itemId, deliveryDate (YYYY-MM-DD, not in the past, Asia/Dhaka), deliveryAddress (8–300 chars), message? (≤500) }`.
The server derives `customerId` from the verified token and `vendorId` from the menu
item — client-supplied IDs/status are never trusted. Only `approved` items can be
ordered; a vendor cannot order their own item (403); admins are excluded by role (403);
a duplicate active (`pending`/`accepted`) order for the same customer + item + delivery
date is refused (409). New orders are stored with `status: "pending"` and
`statusHistory: [{ status: "pending", at: createdAt }]`.

### Menu search query parameters — `GET /menu`
| Param | Values | Meaning |
| --- | --- | --- |
| `search` | any string | Case-insensitive substring match on `itemName` (regex-escaped) |
| `category` | one of the 6 categories | Exact (case-insensitive) category match: `Classic Pizzas`, `Vegetarian Pizzas`, `Meat Lovers`, `Specialty / Gourmet Pizzas`, `Sides & Appetizers`, `Beverages & Desserts` |
| `location` | any string | Case-insensitive substring match on `location` |
| `sort` | `newest` (default), `price_asc`, `price_desc` | `price_asc` = price ascending (low → high), `price_desc` = price descending (high → low), `newest` = `createdAt` descending |
| `page` | ≥1 (default 1) | Page number |
| `limit` | 1–24 (default 12, clamped) | Items per page |

Response includes `pagination: { currentPage, totalItems, totalPages, limit }`.
Only `status: "approved"` items are ever returned publicly. `GET /admin/users` accepts
the same style of parameters: `search` (name/email substring) and `role`
(`customer|vendor|admin`; anything else → 400).

## Authentication Middleware Flow

### `verifyToken` (`middleware/verifyToken.js`)
1. Requires an `Authorization: Bearer <token>` header — otherwise **401**.
2. Verifies the JWT signature against Better Auth's remote JWKS endpoint
   (`<CLIENT_URL>/api/auth/jwks`) using `jose`, enforcing issuer = `CLIENT_URL`,
   audience = `CLIENT_URL`, algorithm `EdDSA`, and expiry. Invalid/expired → **401**.
3. Loads the user from MongoDB by the token subject (supporting both Better Auth string
   IDs and ObjectId `_id`s). Unknown user → **401**.
4. Blocked users (`isBlocked === true`) → **403**.
5. Attaches fresh database state to `req.user` (`id`, `name`, `email`, `role`,
   `isBlocked`, `subscriptionPlan`, `subscriptionExpiresAt`) — role/subscription changes
   made in the database take effect immediately, without waiting for a new token.

### `verifyRole(...roles)` (`middleware/verifyRole.js`)
Runs after `verifyToken`. No `req.user` → **401**; role not in the allowed list →
**403 Forbidden**. Example: `verifyRole("admin")` on all `/admin/*` routes.

### Resource ownership
Beyond role checks, every mutating route scopes its query to the caller:
vendor routes filter by `vendorId: req.user.id`, customer routes by
`customerId: req.user.id`. Acting on another user's resource returns 404 (not found
within the caller's scope), and status transitions are atomic single updates guarded
by `status: "pending"` filters, so an order/item can only be processed once.

## Database Collections

Four business collections in the shared `pizzahub` database:

| Collection | Contents |
| --- | --- |
| `users` | Accounts managed by Better Auth (client repo): name, email, image, `role` (`customer`/`vendor`/`admin`), `isBlocked`, `businessName`, `subscriptionPlan`, `subscriptionExpiresAt`, plus Stripe references written by this server (`stripeCustomerId`, `stripeSubscriptionId`, `stripeSubscriptionStatus`, `stripeCheckoutSessionId`, `stripeCheckoutInvoiceId`, `subscriptionCancelAtPeriodEnd`). |
| `menuItems` | `vendorId`, `itemName`, `category` (6 allowed values), `description`, `price`, `location`, `images` (1–4 ImgBB URLs), `status` (`pending`/`approved`/`rejected`/`inactive`), review fields (`reviewedAt`, `reviewedBy`, `rejectionReason`). |
| `orders` | `itemId`, `vendorId`, `customerId`, `deliveryDate`, `deliveryAddress`, `message`, `status` (`pending`/`accepted`/`rejected`/`cancelled`), `statusHistory` (`[{ status, at }]`, appended on placement and on every transition), timestamps. |
| `transactions` | One record per Stripe invoice: `stripeInvoiceId` (unique), `stripeSessionId`, `stripeSubscriptionId`, `vendorId`, `plan`, `amount` (USD, major units), `currency`, `status` (`paid`/`failed`), `createdAt`. |

Better Auth also maintains its own internal collections (sessions/accounts) in the same
database; they are not business collections of this API.

## Stripe Webhooks & Premium Activation

Endpoint: **`POST /stripe/webhook`** (registered before `express.json()` and reading the
raw body with `express.raw({ type: "application/json" })`, because Stripe signature
verification requires the exact bytes).

**Verification:** `stripe.webhooks.constructEvent(req.body, stripe-signature,
STRIPE_WEBHOOK_SECRET)`. Bad signature → 400. Handlers then re-validate business data
(metadata `userId`/`role: "vendor"`/`plan: "premium"`, the configured `STRIPE_PRICE_ID`,
and — for invoice/checkout events — the *live* subscription state fetched from Stripe)
before writing anything. Processing errors return 500 so Stripe retries.

**Why `invoice.paid` is required before activating Premium:** Checkout completion only
means a session finished; money movement is confirmed by the signed `invoice.paid`
webhook. The client success page also never activates Premium (it only verifies the
session belongs to the vendor). Activation happens solely in the `invoice.paid` handler:
it retrieves the subscription, checks metadata + Price + `active|trialing` status,
refuses to let a different subscription replace a currently-active Premium one, sets
`subscriptionPlan: "premium"` + expiry, and upserts the transaction by
`stripeInvoiceId` with `amount_paid / 100` (Stripe cents → USD) — making repeated/
duplicate deliveries idempotent (backed by the unique partial index on
`stripeInvoiceId`, created at startup).

| Event | Handling |
| --- | --- |
| `checkout.session.completed` | Validates mode/metadata/client reference, fetches the subscription, saves Stripe customer/subscription/checkout IDs on the vendor — does **not** activate Premium |
| `invoice.paid` | **Activates Premium** (see above) and upserts a `paid` transaction |
| `customer.subscription.created` / `.updated` | Syncs subscription status, `cancel_at_period_end`, and expiry; stale subscriptions (different ID) are ignored; terminal statuses (`canceled`, `unpaid`, `incomplete_expired`) downgrade to Free and clear expiry |
| `customer.subscription.deleted` | Downgrades to Free — only when the event's subscription ID still matches the vendor's stored ID |
| `invoice.payment_failed` | Upserts a `failed` transaction (unless that invoice is already `paid`) — **never activates Premium** |

**Lifecycle consequences:**
- *Payment failure:* a failed transaction is recorded; if the invoice later succeeds,
  `invoice.paid` updates that same transaction to `paid` and activates Premium.
- *Scheduled cancellation:* `PATCH /vendor/subscription/cancel` sets Stripe's
  `cancel_at_period_end: true` (after ownership/metadata/price checks) and mirrors the
  flag locally; Premium remains active until the paid period ends.
- *Expiration downgrade:* when the period ends, Stripe deletes/expires the subscription;
  the handlers above downgrade the vendor to the Free plan and clear the expiry.
- Checkout sessions are created by the **client** repo's server route
  (`POST /api/stripe/checkout_sessions`, subscription mode, vendor-only) — this server
  is the webhook/activation authority. Customer pizza orders never touch Stripe.

### Stripe Testing (Test Mode only)
- Use test-mode keys and a test **recurring** Price (`STRIPE_PRICE_ID`).
- Test card: `4242 4242 4242 4242`, any future expiry date, any 3-digit CVC.
- Local webhook testing requires a reachable endpoint: forward events with the Stripe
  CLI, e.g. `stripe listen --forward-to localhost:8000/stripe/webhook`, and set the
  printed `whsec_…` value as `STRIPE_WEBHOOK_SECRET`.
- Official reference: https://docs.stripe.com/testing

## Production Deployment

- Live API: https://pizzahub-server-gray.vercel.app/ · Live client:
  https://pizzahub-client-neon-six.vercel.app/
- Deploy this repo as a Node service (`npm start`); set `CLIENT_URL` to the deployed
  client origin and register `<server origin>/stripe/webhook` as a Stripe webhook
  endpoint subscribed to `checkout.session.completed`, `invoice.paid`,
  `invoice.payment_failed`, `customer.subscription.created`,
  `customer.subscription.updated`, and `customer.subscription.deleted`.
- Stripe keys, Price ID, and webhook secret must belong to the same Stripe account/mode
  (all test or all live).

## Admin Account Provisioning

Public registration in the client only allows `customer`/`vendor` — there is no admin
sign-up. To provision an admin: register a normal account through the client, then set
that user's `role` to `"admin"` directly in MongoDB (`users` collection). Never publish
or commit admin credentials.

## Security Notes

- Real `.env` files are git-ignored — never commit them or any secret values;
  `.env.example` holds placeholders only.
- JWTs are verified cryptographically (JWKS) on every protected request, and
  authorization always uses fresh database role/blocked/subscription state.
- Webhook activation requires a valid Stripe signature **and** live subscription
  metadata/Price checks; unsigned or spoofed events cannot activate Premium.
