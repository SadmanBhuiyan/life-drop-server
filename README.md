# Life Drop — Server

Express and MongoDB API for **Life Drop**, a blood donation platform. All server code lives in a single `index.js` file, following the server setup guide.

## Project Information

- **Name:** Life Drop Server
- **Purpose:** Provide the REST API for the Life Drop client: MongoDB access, JWT verification through Better Auth JWKS, role-based authorization and (in later steps) donation requests, users, funding and chatbot endpoints.
- **Live URL:** `To be added after deployment` (for example `https://life-drop-server.vercel.app`)
- **Client repository:** `../life-drop-client`

## Current Status

Initialized foundation:

- Express app with CORS, JSON parsing and `dotenv/config`.
- MongoDB connection helper with `serverSelectionTimeoutMS` so a bad connection fails cleanly instead of hanging.
- `verifyToken` middleware using `jose` and Better Auth's remote JWKS.
- `requireRole(...roles)` middleware for role-based routes.
- Health endpoints: `GET /` and `GET /api/health`.
- JSON 404 and error handlers.
- Vercel-ready export guarded by `if (!process.env.VERCEL)`.

Feature routes will be added to the same `index.js` file as each part of Life Drop is built.

## Packages Used

| Package | Purpose |
| --- | --- |
| `express` | Web server and routing |
| `cors` | Allows requests from the Life Drop client |
| `dotenv` | Loads environment variables from `.env` |
| `mongodb` | Official MongoDB driver |
| `jose` | Verifies Better Auth JWTs using the remote JWKS endpoint |

## Getting Started

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in real values.

3. Start the server:

   ```bash
   npm run dev
   ```

   Or for production:

   ```bash
   npm start
   ```

4. Open [http://localhost:8000](http://localhost:8000). You should see:

   ```json
   { "message": "Life Drop API is running", "status": "ok" }
   ```

### Available scripts

| Script | Description |
| --- | --- |
| `npm start` | Run `node index.js` |
| `npm run dev` | Run `node --watch index.js` |

## Environment Variables

Copy `.env.example` to `.env` and fill in real values. Never commit `.env`; it is ignored by git.

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No | Local server port (defaults to `8000`) |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `BETTER_AUTH_URL` | Yes | URL of the Next.js client (used as fallback for CORS/JWKS) |
| `CLIENT_URL` | Yes | URL of the Next.js client; must match the `BETTER_AUTH_URL` used by the client so JWKS verification works |
| `SERVER_URL` | No | Public URL of this server |
| `IMGBB_API_KEY` | Later | ImgBB key for avatar uploads |

Payment gateway variables will be added after Stripe or SSLCommerz is selected.

## Authentication and Roles

The Next.js client issues a JWT with Better Auth's JWT plugin. Protected routes use the Bearer token:

```js
app.get("/api/example", verifyToken, requireRole("admin", "volunteer"), (req, res) => {
  res.json({ user: req.user });
});
```

- `verifyToken` checks `Authorization: Bearer <token>` against `${CLIENT_URL}/api/auth/jwks` and attaches the payload to `req.user`.
- `requireRole(...roles)` returns `403` when `req.user.role` is not allowed.
- JWT payload includes `id`, `name`, `email`, `role` and `status`.

Roles:

- `donor` — default role for every new account.
- `volunteer` — can create requests and update request status.
- `admin` — full access, including blocking users and managing roles.

## Endpoints

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/` | Public | API status message |
| `GET` | `/api/health` | Public | Server status and database connection status |

## Deployment Notes

- `vercel.json` routes all requests to `index.js` using `@vercel/node`.
- Set `MONGODB_URI`, `CLIENT_URL`, `BETTER_AUTH_URL` and `SERVER_URL` in Vercel project settings.
- Make sure `CLIENT_URL` is exactly the deployed client origin without a trailing slash.
- Keep `.env`, keys and credentials out of git; they are listed in `.gitignore`.
