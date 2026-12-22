import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

const app = express();
const port = process.env.PORT || 8000;

// Read URLs from the environment and remove any trailing slash so that
// CORS origins and the JWKS URL always have the same shape.
const stripTrailingSlash = (value) => value.replace(/\/+$/, "");
const clientUrl = stripTrailingSlash(
  process.env.CLIENT_URL ||
    process.env.BETTER_AUTH_URL ||
    "http://localhost:3000"
);

app.use(
  cors({
    origin: [clientUrl, "http://localhost:3000"],
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));

// ---------- MongoDB ----------

// The client is only created when the URI exists, so the server can still
// start and show a helpful message before the .env file is filled in.
const client = process.env.MONGODB_URI
  ? new MongoClient(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
    })
  : null;
let db = null;

export async function connectToMongoDB() {
  if (!client) {
    console.warn(
      "MONGODB_URI is not set. Add it to life-drop-server/.env to connect to MongoDB."
    );
    return null;
  }

  try {
    await client.connect();
    db = client.db("life_drop");
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    return null;
  }
}

await connectToMongoDB();

// ---------- JWT verification ----------

// Better Auth publishes its public signing keys at /api/auth/jwks.
const jwks = createRemoteJWKSet(
  new URL(`${clientUrl}/api/auth/jwks`)
);

export async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).json({ message: "Unauthorized!" });
  }

  const token = authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({ message: "Unauthorized!" });
  }

  try {
    const { payload } = await jwtVerify(token, jwks);
    req.user = payload;
    next();
  } catch (error) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ message: "You do not have permission to do that" });
    }

    next();
  };
}

// ---------- Routes ----------

app.get("/", (req, res) => {
  res.json({ message: "Life Drop API is running", status: "ok" });
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    database: db ? "connected" : "not connected",
  });
});

// ---------- Error handling ----------

app.use((req, res) => {
  res.status(404).json({ message: "Route not found" });
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ message: "Something went wrong on the server" });
});

// On Vercel the app is exported instead of listening on a local port.
if (!process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`Life Drop server listening on port ${port}`);
  });
}

export default app;
