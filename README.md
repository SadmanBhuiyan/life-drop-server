# Life Drop — Server

Express and MongoDB API for **Life Drop**, a blood donation platform that connects patients who need blood with willing donors nearby. All server code lives in a single `index.js` file, following the server setup guide.

## Project Information

- **Name:** Life Drop Server
- **Purpose:** Provide the REST API for the Life Drop client: JWT-protected MongoDB operations for donation requests, profiles, users, funding, donor search, contact messages and the blood donation chatbot.
- **Live URL:** `To be added after deployment` (for example `https://life-drop-server.vercel.app`)
- **Client repository:** `../life-drop-client`
- **Stack:** Node.js, Express, MongoDB, Better Auth JWKS + JWT verification, ImgBB, Google Gemini (optional), Stripe / SSLCommerz (optional)

## Features

- Express server with CORS, JSON/form parsing and `dotenv/config`.
- MongoDB connection with indexes and safe startup when `MONGODB_URI` is not filled in yet.
- JWT verification with `jose` against Better Auth's remote JWKS endpoint (`${CLIENT_URL}/api/auth/jwks`).
- Role-based authorization for `donor`, `volunteer` and `admin`, with fresh role/status loaded from MongoDB on every private request.
- Blocked users are denied private API access, including creating donation requests.
- Donation request APIs: create, list, details, edit, delete, donate (`pending` → `inprogress`) and status updates.
- Donor dashboard APIs with status counts, recent requests, daily and monthly trend data.
- Admin user management: active/blocked filter, search, role filter, block/unblock, make volunteer, make admin.
- Public donor search by blood group, district and upazila (only active users, no default listing).
- Profile API with read-only email protection.
- Funding API with manual fallback, optional Stripe Checkout and optional SSLCommerz checkout/callback validation.
- ImgBB avatar upload endpoint.
- Contact form storage and an AI blood donation chatbot (Google Gemini when `GEMINI_API_KEY` is set, built-in guide fallback otherwise). The chatbot also receives public-safe live website counts (open requests, active donors, total funding, pending blood groups/districts) so it can answer questions about the website without exposing private user data.
- Rate limiting for public contact, chatbot and upload endpoints.
- Configurable CORS origins and Vercel preview URL support.
- JSON 404 and error handlers, plus graceful MongoDB shutdown in local mode.
- Vercel-ready export guarded by `if (!process.env.VERCEL)`.

## Packages Used

| Package | Purpose |
| --- | --- |
| `express` | Web server and routing |
| `cors` | Allows requests from the Life Drop client |
| `dotenv` | Loads environment variables from `.env` |
| `mongodb` | Official MongoDB driver |
| `jose` | Verifies Better Auth JWTs using the remote JWKS endpoint |

Node.js built-ins used: `node:crypto` for payment transaction ids.

## Getting Started

1. Install dependencies:

   ```bash
   npm install
   ```

2. Make sure a `.env` file exists in this folder and fill in the values you have:

   ```bash
   cp .env.example .env
   ```

3. Start the server:

   ```bash
   npm run dev
   ```

   Or for production:

   ```bash
   npm start
   ```

4. Open [http://localhost:8000](http://localhost:8000). You should see a JSON response with the API status and endpoint map.

> Without `MONGODB_URI`, the server still starts, health checks work, and database routes return a clear `503` message. Add the MongoDB connection string when you are ready.

### Available scripts

| Script | Description |
| --- | --- |
| `npm start` | Run `node index.js` |
| `npm run dev` | Run `node --watch index.js` |

## Environment Variables

`.env` is ignored by git. Fill values locally and in Vercel project settings.

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No | Local server port (defaults to `8000`) |
| `CLIENT_URL` | Yes | Deployed client origin used for CORS and JWKS (`https://your-client.vercel.app`) |
| `BETTER_AUTH_URL` | Yes | Better Auth client URL (fallback for `CLIENT_URL`) |
| `SERVER_URL` | Yes for SSLCommerz | Public URL of this server; SSLCommerz posts callbacks to `${SERVER_URL}/api/payments/sslcommerz/...` |
| `ALLOWED_ORIGINS` | No | Comma-separated extra CORS origins |
| `MONGODB_URI` | Yes | MongoDB connection string (same database as the client, database name `life_drop`) |
| `IMGBB_API_KEY` | For uploads | ImgBB API key used by `POST /api/uploads` |
| `GEMINI_API_KEY` | No | Google Gemini API key for AI chatbot replies; without it a built-in guide answers |
| `GEMINI_MODEL` | No | Gemini model name (defaults to `gemini-3.5-flash-lite`) |
| `PAYMENT_GATEWAY` | No | `stripe`, `sslcommerz` or empty/`manual` for direct funding records |
| `STRIPE_SECRET_KEY` | For Stripe | Stripe secret key used by checkout and verification |
| `SSLCOMMERZ_STORE_ID` | For SSLCommerz | SSLCommerz store id |
| `SSLCOMMERZ_STORE_PASSWORD` | For SSLCommerz | SSLCommerz store password |
| `SSLCOMMERZ_IS_LIVE` | No | `true` for live SSLCommerz, `false` (default) for sandbox |

## Authentication and Roles

The Next.js client issues a short-lived JWT with Better Auth's JWT plugin. Private routes require:

```http
Authorization: Bearer <token>
```

- `verifyToken` verifies the JWT using `${CLIENT_URL}/api/auth/jwks` and attaches the payload to `req.user`.
- `loadAccount` loads the newest user from MongoDB, attaches it to `req.account`, refreshes `req.user.role`/`status`, and rejects blocked accounts.
- `requireRole(...roles)` returns `403` when the current role is not allowed.

Roles:

| Role | Access |
| --- | --- |
| `donor` | Default role. View requests, donate, manage own requests, profile, funding |
| `volunteer` | Staff dashboard overview, all requests list/filter, update donation status only, create own requests, profile, funding |
| `admin` | Full access: all users, block/unblock, promote roles, all requests (edit/delete/status), create requests, profile, funding |

New accounts start as `active` donors. To create the first admin, edit a user's `role` field to `"admin"` in the MongoDB `user` collection.

## API Endpoints

### Public

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/` | API status, version and endpoint map |
| `GET` | `/api/health` | Health, database status and feature readiness |
| `GET` | `/api/meta` | Public feature flags (payment gateway, uploads, chatbot mode) |
| `GET` | `/api/donation-requests` | Pending donation requests only |
| `GET` | `/api/donors/search` | Active donor search by `bloodGroup`, `district`, `upazila` |
| `POST` | `/api/contact` | Save a contact message (rate limited) |
| `POST` | `/api/chatbot` | Ask the blood donation chatbot (rate limited) |
| `POST` | `/api/uploads` | Upload an image to ImgBB (rate limited) |
| `POST` | `/api/payments/sslcommerz/success` | SSLCommerz success callback (validates and records funding) |
| `POST` | `/api/payments/sslcommerz/fail` | SSLCommerz failure callback |
| `POST` | `/api/payments/sslcommerz/cancel` | SSLCommerz cancel callback |

### Private (`Authorization: Bearer <token>`)

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/api/profile` | Any active user | Current user profile |
| `PATCH` | `/api/profile` | Any active user | Update name, avatar, blood group, district, upazila (email is never updated) |
| `POST` | `/api/donation-requests` | Any active user | Create request (`status` forced to `pending`) |
| `GET` | `/api/donation-requests/:id` | Any active user | Full request details |
| `PATCH` | `/api/donation-requests/:id` | Owner or admin | Edit request fields |
| `DELETE` | `/api/donation-requests/:id` | Owner or admin | Delete request |
| `POST` | `/api/donation-requests/:id/donate` | Any active user | Confirm donation (`pending` → `inprogress`, sets donor info) |
| `PATCH` | `/api/donation-requests/:id/status` | Donor owner (inprogress → done/canceled), admin/volunteer (any status) | Update status |
| `GET` | `/api/my-donation-requests` | Any active user | Own requests with `status` filter and pagination |
| `GET` | `/api/all-donation-requests` | Admin, volunteer | All requests with `status` filter and pagination |
| `GET` | `/api/dashboard/overview` | Any active user | Role-aware dashboard stats, charts and recent requests |
| `GET` | `/api/admin/users` | Admin | Users with `status`, `role`, `search` filters and pagination |
| `PATCH` | `/api/admin/users/:id/status` | Admin | Block or unblock a user |
| `PATCH` | `/api/admin/users/:id/role` | Admin | Change role (`donor`, `volunteer`, `admin`) |
| `GET` | `/api/funds` | Any active user | Funding history and total funds |
| `POST` | `/api/funds` | Any active user | Record a manual funding contribution |
| `POST` | `/api/payments/checkout` | Any active user | Start Stripe/SSLCommerz checkout when configured; otherwise returns manual mode |
| `GET` | `/api/payments/verify?session_id=...` | Any active user | Verify and record a completed Stripe Checkout session |

## Payment Flow

- **No gateway configured:** `POST /api/funds` records the contribution directly, and the funding page shows a manual funding flow.
- **Stripe:** set `PAYMENT_GATEWAY=stripe` and `STRIPE_SECRET_KEY`. Checkout creates a Stripe Checkout Session and redirects back to `/funding?payment=success&session_id=...`; the client calls `/api/payments/verify`, which checks the session is paid and belongs to the logged-in user before recording it once.
- **SSLCommerz:** set `PAYMENT_GATEWAY=sslcommerz`, `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASSWORD`, `SSLCOMMERZ_IS_LIVE` and `SERVER_URL`. A pending payment record is created, SSLCommerz redirects back to this server's callback, the server validates the payment with SSLCommerz and then records the funding and redirects to `/funding?payment=success`.

Payment records are duplicate-safe using a unique `paymentReference`.

## Rate Limits and CORS

- Contact form: 10 requests per 10 minutes per IP.
- Chatbot: 20 requests per minute per IP.
- Image uploads: 20 requests per 10 minutes per IP.
- CORS allows `CLIENT_URL`, local development origins, extra `ALLOWED_ORIGINS`, and Life Drop Vercel preview URLs.

## Deployment Notes

- `vercel.json` routes all requests to `index.js` using `@vercel/node`.
- Set `MONGODB_URI`, `CLIENT_URL`, `BETTER_AUTH_URL`, `SERVER_URL` and any optional feature keys in Vercel project settings.
- Make sure `CLIENT_URL` is exactly the deployed client origin without a trailing slash.
- For SSLCommerz, `SERVER_URL` must be the public HTTPS URL of this server so callbacks can reach it.
- Never commit `.env`, keys or credentials; they are ignored by `.gitignore`.
