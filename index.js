import "dotenv/config";
import express from "express";
import cors from "cors";
import { randomUUID } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

const app = express();
const port = process.env.PORT || 8000;

// Vercel and other proxies put the real client IP in X-Forwarded-For.
app.set("trust proxy", 1);

// Read URLs from the environment and remove any trailing slash so that
// CORS origins and the JWKS URL always have the same shape.
const stripTrailingSlash = (value) => String(value || "").replace(/\/+$/, "");
const clientUrl = stripTrailingSlash(
  process.env.CLIENT_URL ||
    process.env.BETTER_AUTH_URL ||
    "http://localhost:3000"
);

// CLIENT_URL is the main deployed client. Extra comma-separated origins can
// be added with ALLOWED_ORIGINS, and Life Drop Vercel preview URLs are allowed.
const extraOrigins = String(process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => stripTrailingSlash(origin.trim()))
  .filter(Boolean);

const allowedOrigins = new Set([
  clientUrl,
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  ...extraOrigins,
]);

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.has(stripTrailingSlash(origin))) return true;
  if (
    process.env.NODE_ENV !== "production" &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  ) {
    return true;
  }
  return /^https:\/\/life-drop[a-z0-9-]*\.vercel\.app$/i.test(origin);
};

app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "10mb" }));
// SSLCommerz sends its callback fields as application/x-www-form-urlencoded.
app.use(express.urlencoded({ extended: true }));

// ---------- Simple in-memory rate limiting ----------

// Protects public forms from accidental double clicks and basic abuse. Each
// server instance keeps its own counter, which is enough for this project.
const rateLimitStore = new Map();

const createRateLimit = (name, { windowMs, max, message }) => {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${name}:${req.ip || "unknown"}`;
    const entry = rateLimitStore.get(key);

    if (rateLimitStore.size > 1000) {
      for (const [storedKey, stored] of rateLimitStore) {
        if (stored.resetAt <= now) rateLimitStore.delete(storedKey);
      }
    }

    if (!entry || entry.resetAt <= now) {
      rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= max) {
      res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ message });
    }

    entry.count += 1;
    next();
  };
};

const contactLimiter = createRateLimit("contact", {
  windowMs: 10 * 60 * 1000,
  max: 10,
  message: "Too many contact messages. Please try again a little later.",
});

const chatbotLimiter = createRateLimit("chatbot", {
  windowMs: 60 * 1000,
  max: 20,
  message: "You are sending questions too quickly. Please wait a moment.",
});

const uploadLimiter = createRateLimit("uploads", {
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: "Too many uploads. Please try again a little later.",
});

// ---------- MongoDB ----------

// The client is only created when the URI exists, so the server can still
// start and show a helpful message before the .env file is filled in.
const client = process.env.MONGODB_URI
  ? new MongoClient(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
    })
  : null;

let db = null;
let users = null;
let donationRequests = null;
let funds = null;
let contactMessages = null;
let payments = null;

export async function connectToMongoDB() {
  if (!client) {
    console.warn(
      "MONGODB_URI is not set. Add it to life-drop-server/.env to use the database."
    );
    return null;
  }

  try {
    await client.connect();
    db = client.db("life_drop");
    users = db.collection("user");
    donationRequests = db.collection("donationRequests");
    funds = db.collection("funds");
    contactMessages = db.collection("contactMessages");
    payments = db.collection("payments");

    await Promise.all([
      donationRequests
        .createIndex({ status: 1, createdAt: -1 })
        .catch(() => {}),
      donationRequests
        .createIndex({ requesterId: 1, createdAt: -1 })
        .catch(() => {}),
      funds.createIndex({ date: -1 }).catch(() => {}),
      funds
        .createIndex(
          { paymentReference: 1 },
          { unique: true, partialFilterExpression: { paymentReference: { $type: "string" } } }
        )
        .catch(() => {}),
      payments
        .createIndex({ tranId: 1 }, { unique: true, sparse: true })
        .catch(() => {}),
      users
        .createIndex({ bloodGroup: 1, district: 1, upazila: 1 })
        .catch(() => {}),
    ]);

    console.log("You successfully connected to MongoDB (life_drop)!");
    return client;
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    return null;
  }
}

await connectToMongoDB();

// ---------- Shared helpers ----------

const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
const REQUEST_STATUSES = ["pending", "inprogress", "done", "canceled"];
const USER_STATUSES = ["active", "blocked"];
const USER_ROLES = ["donor", "volunteer", "admin"];

const parseObjectId = (value) => {
  if (!value || !ObjectId.isValid(String(value))) return null;
  return new ObjectId(String(value));
};

const withId = (doc) => {
  if (!doc) return null;
  return { ...doc, _id: doc._id.toString(), id: doc._id.toString() };
};

const cleanText = (value) => String(value ?? "").trim();

const isNonEmpty = (value) =>
  typeof value === "string" && value.trim().length > 0;

const escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const publicUser = (user) => ({
  id: user._id.toString(),
  _id: user._id.toString(),
  name: user.name || "",
  email: user.email || "",
  image: user.image || "",
  role: user.role || "donor",
  status: user.status || "active",
  bloodGroup: user.bloodGroup || "",
  district: user.district || "",
  upazila: user.upazila || "",
  createdAt: user.createdAt || null,
});

const parsePagination = (query, defaultLimit = 10, maxLimit = 50) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(
    maxLimit,
    Math.max(1, Number.parseInt(query.limit, 10) || defaultLimit)
  );
  return { page, limit, skip: (page - 1) * limit };
};

const ensureDatabase = (req, res, next) => {
  if (!db) {
    return res.status(503).json({
      message:
        "Database is not connected yet. Add MONGODB_URI to life-drop-server/.env and restart the server.",
    });
  }
  next();
};

// Validates the body of a create/edit donation request.
const readDonationRequestFields = (body = {}) => {
  const fields = {
    recipientName: cleanText(body.recipientName),
    recipientDistrict: cleanText(body.recipientDistrict),
    recipientUpazila: cleanText(body.recipientUpazila),
    hospitalName: cleanText(body.hospitalName),
    fullAddress: cleanText(body.fullAddress),
    bloodGroup: cleanText(body.bloodGroup),
    donationDate: cleanText(body.donationDate),
    donationTime: cleanText(body.donationTime),
    message: cleanText(body.message),
  };

  const labels = {
    recipientName: "Recipient name",
    recipientDistrict: "Recipient district",
    recipientUpazila: "Recipient upazila",
    hospitalName: "Hospital name",
    fullAddress: "Full address",
    bloodGroup: "Blood group",
    donationDate: "Donation date",
    donationTime: "Donation time",
    message: "Request message",
  };

  for (const [key, label] of Object.entries(labels)) {
    if (!fields[key]) {
      return { error: `${label} is required` };
    }
  }

  if (!BLOOD_GROUPS.includes(fields.bloodGroup)) {
    return { error: "Please choose a valid blood group" };
  }

  const shortFields = [
    ["recipientName", 120],
    ["recipientDistrict", 120],
    ["recipientUpazila", 120],
    ["hospitalName", 200],
    ["fullAddress", 300],
  ];

  for (const [key, maxLength] of shortFields) {
    if (fields[key].length > maxLength) {
      return { error: `${labels[key]} must be ${maxLength} characters or less` };
    }
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.donationDate)) {
    return { error: "Please choose a valid donation date" };
  }

  const [year, month, day] = fields.donationDate.split("-").map(Number);
  const parsedDate = new Date(Date.UTC(year, month - 1, day));

  if (
    parsedDate.getUTCFullYear() !== year ||
    parsedDate.getUTCMonth() !== month - 1 ||
    parsedDate.getUTCDate() !== day
  ) {
    return { error: "Please choose a valid donation date" };
  }

  if (!/^\d{2}:\d{2}$/.test(fields.donationTime)) {
    return { error: "Please choose a valid donation time" };
  }

  const [hours, minutes] = fields.donationTime.split(":").map(Number);

  if (hours > 23 || minutes > 59) {
    return { error: "Please choose a valid donation time" };
  }

  if (fields.message.length > 2000) {
    return { error: "Request message must be 2000 characters or less" };
  }

  return { fields };
};

// ---------- JWT verification ----------

// Better Auth publishes its public signing keys at /api/auth/jwks.
const jwks = createRemoteJWKSet(new URL(`${clientUrl}/api/auth/jwks`));

export async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || "";

  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Unauthorized!" });
  }

  const token = authHeader.slice(7).trim();

  if (!token) {
    return res.status(401).json({ message: "Unauthorized!" });
  }

  try {
    const { payload } = await jwtVerify(token, jwks);
    req.user = payload;
    next();
  } catch {
    return res
      .status(401)
      .json({ message: "Your session is invalid or expired. Please sign in again." });
  }
}

// Loads the newest user data from MongoDB, so role changes and blocks take
// effect immediately even before the JWT expires.
export async function loadAccount(req, res, next) {
  if (!db) {
    return res.status(503).json({
      message:
        "Database is not connected yet. Add MONGODB_URI to life-drop-server/.env and restart the server.",
    });
  }

  const userId = parseObjectId(req.user?.id);

  if (!userId) {
    return res.status(401).json({ message: "Invalid session" });
  }

  const account = await users.findOne({ _id: userId });

  if (!account) {
    return res.status(401).json({ message: "Your account was not found" });
  }

  if (account.status === "blocked") {
    return res
      .status(403)
      .json({ message: "Your account has been blocked by an admin" });
  }

  req.account = account;
  req.user = {
    ...req.user,
    id: account._id.toString(),
    name: account.name,
    email: account.email,
    role: account.role || "donor",
    status: account.status || "active",
  };

  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    const role = req.account?.role || req.user?.role;

    if (!role || !roles.includes(role)) {
      return res
        .status(403)
        .json({ message: "You do not have permission to do that" });
    }

    next();
  };
}

// ---------- Dashboard statistics ----------

const emptyStatusCounts = () => ({
  pending: 0,
  inprogress: 0,
  done: 0,
  canceled: 0,
});

const statusCountsFromRows = (rows) => {
  const counts = emptyStatusCounts();
  for (const row of rows) {
    if (row._id in counts) counts[row._id] = row.count;
  }
  return counts;
};

const dayKey = (date) => date.toISOString().slice(0, 10);

const monthKey = (date) => date.toISOString().slice(0, 7);

const makeDailySeries = (matchFilter, days = 7) => {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { start, days };
};

const aggregateDailyCounts = async (matchFilter) => {
  const { start, days } = makeDailySeries(matchFilter);
  const rows = await donationRequests
    .aggregate([
      { $match: { ...matchFilter, createdAt: { $gte: start } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const counts = new Map(rows.map((row) => [row._id, row.count]));
  const series = [];

  for (let index = 0; index < days; index += 1) {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + index);
    series.push({
      key: dayKey(date),
      label: date.toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      }),
      count: counts.get(dayKey(date)) || 0,
    });
  }

  return series;
};

const aggregateMonthlyCounts = async (matchFilter) => {
  const now = new Date();
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1)
  );

  const rows = await donationRequests
    .aggregate([
      { $match: { ...matchFilter, createdAt: { $gte: start } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const counts = new Map(rows.map((row) => [row._id, row.count]));
  const series = [];

  for (let index = 0; index < 6; index += 1) {
    const date = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + index, 1)
    );
    series.push({
      key: monthKey(date),
      label: date.toLocaleDateString("en-GB", {
        month: "short",
        timeZone: "UTC",
      }),
      count: counts.get(monthKey(date)) || 0,
    });
  }

  return series;
};

const aggregateStatusCounts = async (matchFilter = {}) => {
  const rows = await donationRequests
    .aggregate([
      ...(Object.keys(matchFilter).length ? [{ $match: matchFilter }] : []),
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ])
    .toArray();
  return statusCountsFromRows(rows);
};

// ---------- Contact and chatbot helpers ----------

// Public-safe aggregate data for the chatbot. No emails, addresses, messages
// or donor identities are included.
const getSiteSnapshot = async () => {
  if (!db) return null;

  try {
    const [
      statusRows,
      totalUsers,
      activeDonors,
      pendingBloodGroups,
      pendingDistricts,
      fundingRows,
    ] = await Promise.all([
      donationRequests
        .aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])
        .toArray(),
      users.countDocuments({}),
      users.countDocuments({
        status: "active",
        bloodGroup: { $in: BLOOD_GROUPS },
      }),
      donationRequests
        .aggregate([
          { $match: { status: "pending" } },
          { $group: { _id: "$bloodGroup", count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ])
        .toArray(),
      donationRequests
        .aggregate([
          { $match: { status: "pending" } },
          { $group: { _id: "$recipientDistrict", count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ])
        .toArray(),
      funds
        .aggregate([{ $group: { _id: null, total: { $sum: "$amount" } } }])
        .toArray(),
    ]);

    const statusCounts = statusCountsFromRows(statusRows);

    return {
      statusCounts,
      totalRequests: REQUEST_STATUSES.reduce(
        (sum, status) => sum + statusCounts[status],
        0
      ),
      totalUsers,
      activeDonors,
      totalFunding: fundingRows[0]?.total || 0,
      pendingBloodGroups: pendingBloodGroups.map((row) => ({
        bloodGroup: row._id,
        count: row.count,
      })),
      pendingDistricts: pendingDistricts.map((row) => ({
        district: row._id,
        count: row.count,
      })),
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    console.error("Could not load site snapshot for chatbot:", error.message);
    return null;
  }
};

const formatPendingGroups = (snapshot) =>
  snapshot.pendingBloodGroups.length
    ? snapshot.pendingBloodGroups
        .map((item) => `${item.bloodGroup}: ${item.count}`)
        .join(", ")
    : "none";

const formatPendingDistricts = (snapshot) =>
  snapshot.pendingDistricts.length
    ? snapshot.pendingDistricts
        .map((item) => `${item.district}: ${item.count}`)
        .join(", ")
    : "none";

const getLocalChatReply = (rawMessage, snapshot = null) => {
  const message = rawMessage.toLowerCase();
  const siteDataUnavailable =
    "I cannot read live Life Drop website data right now because the server is not connected to the database.";

  // ---------- Life Drop website help ----------

  if (/(what is|about).*(life drop|website|site|app)/.test(message)) {
    return "Life Drop is a blood donation platform where donors can find open requests, respond to donate, search donors by blood group and location, and support the organization through funding. Volunteers and admins can manage requests, users and roles from the dashboard.";
  }

  if (
    /(how (do|can) i|where (do|can) i|how to|steps to).*(create|make|send|post).*(request|donation)|create (a )?donation request/.test(
      message
    )
  ) {
    return "To create a donation request, log in and open Dashboard → Create Donation Request. Fill in the recipient details, district, upazila, hospital, address, blood group, date, time and message, then press Send Request. Your name and email are added automatically and the request starts as pending.";
  }

  if (
    /(how (do|can) i|how to|where).*(donate|respond).*(request|blood)|donate button|donation request details/.test(
      message
    )
  ) {
    return "Open the Donation Requests page, choose a pending request and press View. On the details page press Donate, check your read-only donor name and email, and confirm. The request then moves from pending to in progress.";
  }

  if (/(register|sign up|create (an )?account|join as a donor)/.test(message)) {
    return "To join Life Drop, open the Register page and fill in your name, email, avatar (optional), blood group, district, upazila, password and confirm password. Every new account starts as an active donor.";
  }

  if (/(search|find).*(donor|donors)/.test(message)) {
    return "Open the Search Donors page, choose a blood group, district and upazila, then press Search donors. No donor list is shown until you search, and results only include active donors.";
  }

  if (/(funding|give fund|donate money|support the organization)/.test(message) && !/(how much|how many|total|raised|received)/.test(message)) {
    return "Log in and open the Funding page from the navbar. Press Give fund, enter an amount in BDT and confirm. The page also shows the full funding history with each supporter's name, amount and date.";
  }

  if (/(profile|edit profile|update profile)/.test(message)) {
    return "Open Dashboard → Profile to view your details. Press Edit to update your name, avatar, blood group, district or upazila, then press Save. Your email address can never be changed.";
  }

  if (
    /(role|admin|volunteer)/.test(message) &&
    /(what|how|become|difference|permission|can do)/.test(message)
  ) {
    return "Life Drop has three roles: donors can create requests, respond to requests and manage their profile; volunteers can view/filter all requests and update donation status only; admins can manage all users (block/unblock and promote roles) and manage all donation requests.";
  }

  // ---------- Live website counts ----------

  const bloodGroupMatch = rawMessage.match(
    /\b(AB|A|B|O)\s?([+-])(?![A-Za-z0-9])/i
  );
  if (
    bloodGroupMatch &&
    /(request|open|pending|how many|count|need)/.test(message)
  ) {
    if (!snapshot) return siteDataUnavailable;

    const group = `${bloodGroupMatch[1].toUpperCase()}${bloodGroupMatch[2]}`;
    const found = snapshot.pendingBloodGroups.find(
      (item) => item.bloodGroup === group
    );
    const count = found?.count || 0;

    return `There ${count === 1 ? "is" : "are"} ${count} pending (open) donation ${count === 1 ? "request" : "requests"} for blood group ${group} on Life Drop right now.`;
  }

  if (snapshot && /(request|open|pending)/.test(message)) {
    const districtMatch = snapshot.pendingDistricts.find((item) =>
      message.includes(String(item.district).toLowerCase())
    );

    if (districtMatch) {
      return `There ${districtMatch.count === 1 ? "is" : "are"} ${districtMatch.count} pending (open) donation ${districtMatch.count === 1 ? "request" : "requests"} in ${districtMatch.district} on Life Drop right now.`;
    }
  }

  if (
    /(how many|total|number of|count).*(request|donation request)|(open|pending).*(request|donation request)|(request|donation request).*(open|pending|total)/.test(
      message
    )
  ) {
    if (!snapshot) return siteDataUnavailable;

    const counts = snapshot.statusCounts;
    const pendingLabel = counts.pending === 1 ? "request" : "requests";
    return `On Life Drop right now there ${counts.pending === 1 ? "is" : "are"} ${counts.pending} pending (open) donation ${pendingLabel}, ${counts.inprogress} in progress, ${counts.done} done and ${counts.canceled} canceled (${snapshot.totalRequests} total). Pending requests by blood group: ${formatPendingGroups(snapshot)}. Pending requests by district: ${formatPendingDistricts(snapshot)}.`;
  }

  if (
    /(how many|total|number of|count).*(donor|user|account)|(active|total).*(donor|user|account)/.test(
      message
    )
  ) {
    if (!snapshot) return siteDataUnavailable;

    return `Life Drop currently has ${snapshot.activeDonors} active ${snapshot.activeDonors === 1 ? "donor" : "donors"} and ${snapshot.totalUsers} registered user ${snapshot.totalUsers === 1 ? "account" : "accounts"}.`;
  }

  if (
    /(total|how much|how many).*(fund|funding|money)|(fund|funding).*(total|raised|received)/.test(
      message
    )
  ) {
    if (!snapshot) return siteDataUnavailable;

    return `Life Drop has received ${snapshot.totalFunding} BDT in funding so far. Logged-in users can see the full funding history on the Funding page.`;
  }

  // ---------- General blood donation knowledge ----------

  if (/(eligib|who can|can i donate|age|weight|diabet|pregnan|tattoo|medicine)/.test(message)) {
    return "In general, blood donors should be healthy adults (usually 18-65 years old), weigh at least 50 kg, and have safe hemoglobin levels. Some medicines, recent surgery, pregnancy, certain illnesses or recent tattoos may delay donation. A doctor or blood bank staff will do a quick screening before you donate.";
  }

  if (/(prepare|preparation|before|eat|food|drink|water|sleep)/.test(message)) {
    return "Before donating: eat a healthy meal with iron-rich foods, drink plenty of water, get a good night's sleep, and avoid alcohol. Bring your photo ID and wear a shirt with sleeves that can roll up easily. Tell the staff about any medicines or health conditions.";
  }

  if (/(process|how long|pain|needle|how much|amount|procedure)/.test(message)) {
    return "Donating blood is quick: registration and a mini health check come first, then the actual donation normally takes about 8-10 minutes and collects around 350-450 ml of blood. You will rest for 10-15 minutes afterwards with a snack and drink.";
  }

  if (/(after|aftercare|recover|dizzy|rest|exercise|work|next day)/.test(message)) {
    return "After donating: rest for 10-15 minutes, have a snack and drink extra fluids for the rest of the day. Avoid heavy lifting, intense exercise, alcohol and smoking for 24 hours. Keep the bandage on for a few hours. If you feel very dizzy or unwell, sit or lie down and seek medical help.";
  }

  if (/(how often|interval|again|months|frequency)/.test(message)) {
    return "The usual interval between whole blood donations is about 3 months for men and 4 months for women, but always follow your local blood bank's guidance and your own health.";
  }

  if (/(blood group|group|universal|o-|o negative|ab|rh)/.test(message)) {
    return "O- is often called the universal red blood cell donor because O- blood can be given to many patients in emergencies. AB+ plasma is often called universal plasma. For transfusions, doctors match blood groups and also check compatibility carefully.";
  }

  if (/(emergency|urgent|bleeding|accident)/.test(message)) {
    return "If someone is bleeding heavily or in immediate danger, call your local emergency service (999 in Bangladesh) right away. Blood banks and hospitals can guide urgent blood arrangements while medical care is started.";
  }

  if (/(benefit|why|good|save|healthy)/.test(message)) {
    return "One blood donation can help save up to three lives. Donors also get a basic health check during screening. Regular donors should still keep a healthy diet and enough iron.";
  }

  return "I can help with blood donation questions (eligibility, preparation, the donation process, aftercare and blood groups) and Life Drop website questions such as how many requests are open, how many donors are active, how to create a request, donate, search donors, fund the organization or update your profile. What would you like to know?";
};

const CHAT_DISCLAIMER =
  "This is general blood donation information, not medical advice. Please consult a healthcare professional for personal medical advice.";

const buildSiteContext = (snapshot) => {
  if (!snapshot) {
    return "\n\nLive Life Drop website data is currently unavailable (the database is not connected). Do not invent any website counts.";
  }

  return `\n\nLive Life Drop website data (updated ${snapshot.updatedAt}):\n- Pending (open) donation requests: ${snapshot.statusCounts.pending}\n- In-progress donation requests: ${snapshot.statusCounts.inprogress}\n- Done donation requests: ${snapshot.statusCounts.done}\n- Canceled donation requests: ${snapshot.statusCounts.canceled}\n- Total donation requests: ${snapshot.totalRequests}\n- Active donors: ${snapshot.activeDonors}\n- Total user accounts: ${snapshot.totalUsers}\n- Total funding received: ${snapshot.totalFunding} BDT\n- Pending requests by blood group: ${formatPendingGroups(snapshot)}\n- Pending requests by district: ${formatPendingDistricts(snapshot)}\nUse these exact numbers when the user asks about the website. If the user asks for a count or data that is not above, say you do not have that information instead of inventing it. Never reveal private personal details such as emails, phone numbers, full addresses, request messages or donor identities.`;
};

async function getChatReply(message) {
  const snapshot = await getSiteSnapshot();
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return { reply: getLocalChatReply(message, snapshot), source: "guide" };
  }

  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const systemPrompt =
    `You are the Life Drop assistant for both general blood donation questions and questions about the Life Drop website itself. Answer briefly and clearly using simple, beginner-friendly language. Do not diagnose or prescribe. Always remind the user to consult a healthcare professional for personal medical advice. Keep replies under 180 words.

Website help facts:
- Register at /register, Login at /login.
- Donation Requests page: /donation-requests (shows pending requests only; View opens the private details page and Donate confirms a request, changing it from pending to inprogress).
- Search Donors page: /donors (choose blood group, district and upazila, then press Search donors; no default donor list).
- Funding page: /funding (press Give fund, enter amount in BDT; shows funding history).
- Donor dashboard: /dashboard (overview), /dashboard/my-donation-requests, /dashboard/create-donation-request, /dashboard/profile.
- Admin/volunteer: /dashboard/all-blood-donation-request; admin also has /dashboard/all-users.
- Donors can create requests, donate and manage their own requests. Volunteers can view/filter all requests and update status only. Admins can manage all users (block/unblock and promote donor → volunteer → admin) and all requests.
Use the live website data below only when the user asks about website counts, statistics or current activity; do not add unrelated counts to other answers.${buildSiteContext(snapshot)}`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: message }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 350 },
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      throw new Error(
        `Gemini returned ${response.status}: ${errorBody?.error?.message || "unknown error"}`
      );
    }

    const data = await response.json();
    const reply = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("")
      .trim();

    if (!reply) throw new Error("Gemini returned an empty reply");

    return { reply, source: "ai" };
  } catch (error) {
    console.error("Chatbot AI request failed, using built-in guide:", error.message);
    return { reply: getLocalChatReply(message, snapshot), source: "guide" };
  }
}

// ---------- Funding payment helpers ----------

const getPaymentGateway = () => cleanText(process.env.PAYMENT_GATEWAY).toLowerCase();

const readFundingAmount = (value) => {
  const amount = Number(value);

  if (!Number.isFinite(amount) || amount < 1) {
    return { error: "Please enter a valid funding amount of at least 1" };
  }

  if (amount > 10000000) {
    return { error: "Funding amount is too large" };
  }

  return { amount: Math.round(amount * 100) / 100 };
};

const sslcommerzBaseUrl = () =>
  String(process.env.SSLCOMMERZ_IS_LIVE).toLowerCase() === "true"
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";

// Saves one funding record. A payment reference (Stripe session id or
// SSLCommerz transaction id) makes this safe to call twice for the same payment.
const recordFunding = async ({
  account,
  amount,
  gateway = "manual",
  reference = null,
  extra = {},
}) => {
  if (reference) {
    const existing = await funds.findOne({ paymentReference: reference });
    if (existing) return { fund: existing, duplicate: true };
  }

  const document = {
    userId: account._id.toString(),
    userName: account.name || "",
    userEmail: account.email || "",
    amount,
    date: new Date(),
    paymentMethod: gateway,
    status: "completed",
    ...(reference ? { paymentReference: reference } : {}),
    ...extra,
  };

  const result = await funds.insertOne(document);
  return { fund: { ...document, _id: result.insertedId }, duplicate: false };
};

async function createStripeCheckout(account, amount) {
  const secretKey = cleanText(process.env.STRIPE_SECRET_KEY);

  if (!secretKey) {
    return {
      status: 503,
      message:
        "Stripe is not configured yet. Add STRIPE_SECRET_KEY to life-drop-server/.env.",
    };
  }

  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set(
    "success_url",
    `${clientUrl}/funding?payment=success&session_id={CHECKOUT_SESSION_ID}`
  );
  params.set("cancel_url", `${clientUrl}/funding?payment=cancel`);
  params.set("customer_email", account.email || "");
  params.set("client_reference_id", account._id.toString());
  params.set("metadata[userId]", account._id.toString());
  params.set("metadata[userName]", account.name || "");
  params.set("metadata[amount]", String(amount));
  params.set("line_items[0][price_data][currency]", "bdt");
  params.set(
    "line_items[0][price_data][product_data][name]",
    "Life Drop Funding"
  );
  params.set(
    "line_items[0][price_data][unit_amount]",
    String(Math.round(amount * 100))
  );
  params.set("line_items[0][quantity]", "1");

  try {
    const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params,
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.url) {
      return {
        status: 502,
        message: data?.error?.message || "Could not start Stripe checkout",
      };
    }

    return {
      status: 200,
      data: { gateway: "stripe", url: data.url, sessionId: data.id },
    };
  } catch (error) {
    console.error("Stripe checkout failed:", error.message);
    return { status: 502, message: "Could not reach Stripe right now" };
  }
}

async function createSslcommerzCheckout(account, amount) {
  const storeId = cleanText(process.env.SSLCOMMERZ_STORE_ID);
  const storePassword = cleanText(process.env.SSLCOMMERZ_STORE_PASSWORD);

  if (!storeId || !storePassword) {
    return {
      status: 503,
      message:
        "SSLCommerz is not configured yet. Add SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD to life-drop-server/.env.",
    };
  }

  const serverUrl = stripTrailingSlash(
    process.env.SERVER_URL || `http://localhost:${port}`
  );
  const tranId = `LD-${Date.now()}-${randomUUID().slice(0, 8)}`;

  await payments.insertOne({
    tranId,
    userId: account._id.toString(),
    userName: account.name || "",
    userEmail: account.email || "",
    amount,
    gateway: "sslcommerz",
    status: "pending",
    createdAt: new Date(),
  });

  const body = new URLSearchParams({
    store_id: storeId,
    store_passwd: storePassword,
    total_amount: String(amount),
    currency: "BDT",
    tran_id: tranId,
    success_url: `${serverUrl}/api/payments/sslcommerz/success`,
    fail_url: `${serverUrl}/api/payments/sslcommerz/fail`,
    cancel_url: `${serverUrl}/api/payments/sslcommerz/cancel`,
    cus_name: account.name || "Life Drop Donor",
    cus_email: account.email || "donor@lifedrop.test",
    cus_add1: "Dhaka",
    cus_city: "Dhaka",
    cus_country: "Bangladesh",
    cus_phone: "01700000000",
    product_name: "Life Drop Funding",
    product_category: "Donation",
    product_profile: "non-physical-goods",
    shipping_method: "NO",
    num_of_item: "1",
  });

  try {
    const response = await fetch(
      `${sslcommerzBaseUrl()}/gwprocess/v4/api.php`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      }
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data?.GatewayPageURL) {
      await payments
        .updateOne(
          { tranId },
          { $set: { status: "failed", updatedAt: new Date() } }
        )
        .catch(() => {});
      return {
        status: 502,
        message:
          data?.failedreason || data?.status || "Could not start SSLCommerz checkout",
      };
    }

    return {
      status: 200,
      data: { gateway: "sslcommerz", url: data.GatewayPageURL, tranId },
    };
  } catch (error) {
    console.error("SSLCommerz checkout failed:", error.message);
    await payments
      .updateOne(
        { tranId },
        { $set: { status: "failed", updatedAt: new Date() } }
      )
      .catch(() => {});
    return { status: 502, message: "Could not reach SSLCommerz right now" };
  }
}

// ---------- Public routes ----------

app.get("/", (req, res) => {
  res.json({
    name: "Life Drop API",
    status: "ok",
    version: "1.0.0",
    database: db ? "connected" : "not connected",
    endpoints: {
      health: "/api/health",
      meta: "/api/meta",
      publicRequests: "/api/donation-requests",
      donorSearch: "/api/donors/search",
      contact: "/api/contact",
      chatbot: "/api/chatbot",
    },
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    database: db ? "connected" : "not connected",
    features: {
      imageUploads: Boolean(process.env.IMGBB_API_KEY),
      aiChatbot: Boolean(process.env.GEMINI_API_KEY),
      paymentGateway: process.env.PAYMENT_GATEWAY || "manual",
    },
  });
});

// Public feature flags let the client show helpful messages without exposing
// any secret values.
app.get("/api/meta", (req, res) => {
  res.json({
    paymentGateway: process.env.PAYMENT_GATEWAY || "manual",
    imageUploadsEnabled: Boolean(process.env.IMGBB_API_KEY),
    chatbotMode: process.env.GEMINI_API_KEY ? "ai" : "guide",
    databaseConnected: Boolean(db),
  });
});

app.post("/api/contact", contactLimiter, ensureDatabase, async (req, res) => {
  const name = cleanText(req.body?.name);
  const email = cleanText(req.body?.email);
  const message = cleanText(req.body?.message);

  if (!name || !email || !message) {
    return res
      .status(400)
      .json({ message: "Name, email and message are required" });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: "Please enter a valid email" });
  }

  if (message.length > 2000) {
    return res
      .status(400)
      .json({ message: "Message must be 2000 characters or less" });
  }

  await contactMessages.insertOne({
    name,
    email,
    message,
    createdAt: new Date(),
  });

  res.status(201).json({ message: "Your message has been sent to the Life Drop team" });
});

app.post("/api/chatbot", chatbotLimiter, async (req, res) => {
  const message = cleanText(req.body?.message);

  if (!message) {
    return res.status(400).json({ message: "Please type a question first" });
  }

  if (message.length > 2000) {
    return res
      .status(400)
      .json({ message: "Question must be 2000 characters or less" });
  }

  const { reply, source } = await getChatReply(message);
  res.json({ reply, source, disclaimer: CHAT_DISCLAIMER });
});

// Public donation requests page only shows pending requests.
app.get("/api/donation-requests", ensureDatabase, async (req, res) => {
  const items = await donationRequests
    .find({ status: "pending" })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();

  res.json({ items: items.map(withId), total: items.length });
});

app.get("/api/donors/search", ensureDatabase, async (req, res) => {
  const bloodGroup = cleanText(req.query.bloodGroup);
  const district = cleanText(req.query.district);
  const upazila = cleanText(req.query.upazila);
  const limit = Math.min(
    100,
    Math.max(1, Number.parseInt(req.query.limit, 10) || 50)
  );

  if (!bloodGroup && !district && !upazila) {
    return res.json({ donors: [], total: 0 });
  }

  if (bloodGroup && !BLOOD_GROUPS.includes(bloodGroup)) {
    return res.status(400).json({ message: "Invalid blood group filter" });
  }

  if (district.length > 120 || upazila.length > 120) {
    return res.status(400).json({ message: "Invalid location filter" });
  }

  const query = { status: "active" };
  if (bloodGroup) query.bloodGroup = bloodGroup;
  if (district) query.district = district;
  if (upazila) query.upazila = upazila;

  const [donors, total] = await Promise.all([
    users.find(query).sort({ createdAt: -1 }).limit(limit).toArray(),
    users.countDocuments(query),
  ]);

  res.json({
    donors: donors.map((user) => ({
      id: user._id.toString(),
      name: user.name || "",
      image: user.image || "",
      bloodGroup: user.bloodGroup || "",
      district: user.district || "",
      upazila: user.upazila || "",
    })),
    total,
  });
});

// ---------- Profile ----------

app.get("/api/profile", verifyToken, loadAccount, (req, res) => {
  res.json({ user: publicUser(req.account) });
});

app.patch("/api/profile", verifyToken, loadAccount, async (req, res) => {
  const body = req.body || {};
  const updates = {};

  if ("name" in body) {
    const name = cleanText(body.name);
    if (!name) {
      return res.status(400).json({ message: "Name is required" });
    }
    updates.name = name;
  }

  if ("image" in body) {
    const image = cleanText(body.image);
    if (image && !/^https?:\/\//i.test(image)) {
      return res.status(400).json({ message: "Avatar must be a valid URL" });
    }
    updates.image = image;
  }

  if ("bloodGroup" in body) {
    const bloodGroup = cleanText(body.bloodGroup);
    if (!BLOOD_GROUPS.includes(bloodGroup)) {
      return res.status(400).json({ message: "Please choose a valid blood group" });
    }
    updates.bloodGroup = bloodGroup;
  }

  if ("district" in body) {
    const district = cleanText(body.district);
    if (!district) {
      return res.status(400).json({ message: "District is required" });
    }
    updates.district = district;
  }

  if ("upazila" in body) {
    const upazila = cleanText(body.upazila);
    if (!upazila) {
      return res.status(400).json({ message: "Upazila is required" });
    }
    updates.upazila = upazila;
  }

  if (!Object.keys(updates).length) {
    return res.status(400).json({ message: "No valid fields to update" });
  }

  updates.updatedAt = new Date();

  const result = await users.findOneAndUpdate(
    { _id: req.account._id },
    { $set: updates },
    { returnDocument: "after" }
  );

  res.json({
    message: "Profile updated successfully",
    user: publicUser(result),
  });
});

// ---------- Uploads (ImgBB) ----------

app.post("/api/uploads", uploadLimiter, async (req, res) => {
  const apiKey = process.env.IMGBB_API_KEY;

  if (!apiKey) {
    return res.status(503).json({
      message:
        "Image uploads are not configured yet. Add IMGBB_API_KEY to life-drop-server/.env.",
    });
  }

  const image = cleanText(req.body?.image);

  if (!image) {
    return res.status(400).json({ message: "Please choose an image first" });
  }

  // Accepts a data URL (data:image/png;base64,...) from the browser.
  const match = image.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
  if (!match) {
    return res
      .status(400)
      .json({ message: "Please upload a PNG, JPG, WEBP or GIF image" });
  }

  if (match[2].length > 3 * 1024 * 1024) {
    return res
      .status(400)
      .json({ message: "Image is too large. Please choose an image under 2 MB." });
  }

  try {
    const form = new FormData();
    form.append("image", match[2]);

    const response = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`,
      { method: "POST", body: form }
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data?.data?.url) {
      return res
        .status(502)
        .json({ message: data?.error?.message || "ImgBB upload failed" });
    }

    res.status(201).json({ url: data.data.url });
  } catch (error) {
    console.error("Image upload failed:", error.message);
    res.status(502).json({ message: "Could not upload the image right now" });
  }
});

// ---------- Donation requests (private) ----------

app.post(
  "/api/donation-requests",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const { fields, error } = readDonationRequestFields(req.body);

    if (error) {
      return res.status(400).json({ message: error });
    }

    const now = new Date();
    const document = {
      ...fields,
      requesterId: req.account._id.toString(),
      requesterName: req.account.name || "",
      requesterEmail: req.account.email || "",
      status: "pending",
      donorId: null,
      donorName: null,
      donorEmail: null,
      donorConfirmedAt: null,
      statusUpdatedAt: now,
      statusUpdatedBy: null,
      createdAt: now,
      updatedAt: now,
    };

    const result = await donationRequests.insertOne(document);

    res.status(201).json({
      message: "Donation request created successfully",
      request: withId({ ...document, _id: result.insertedId }),
    });
  }
);

app.get(
  "/api/donation-requests/:id",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const id = parseObjectId(req.params.id);

    if (!id) {
      return res.status(400).json({ message: "Invalid donation request id" });
    }

    const request = await donationRequests.findOne({ _id: id });

    if (!request) {
      return res.status(404).json({ message: "Donation request not found" });
    }

    res.json({ request: withId(request) });
  }
);

app.patch(
  "/api/donation-requests/:id",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const id = parseObjectId(req.params.id);

    if (!id) {
      return res.status(400).json({ message: "Invalid donation request id" });
    }

    const request = await donationRequests.findOne({ _id: id });

    if (!request) {
      return res.status(404).json({ message: "Donation request not found" });
    }

    const isOwner = request.requesterId === req.account._id.toString();
    const isAdmin = req.account.role === "admin";

    if (!isOwner && !isAdmin) {
      return res
        .status(403)
        .json({ message: "You can only edit your own donation requests" });
    }

    const { fields, error } = readDonationRequestFields(req.body);

    if (error) {
      return res.status(400).json({ message: error });
    }

    const result = await donationRequests.findOneAndUpdate(
      { _id: id },
      { $set: { ...fields, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    res.json({
      message: "Donation request updated successfully",
      request: withId(result),
    });
  }
);

app.delete(
  "/api/donation-requests/:id",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const id = parseObjectId(req.params.id);

    if (!id) {
      return res.status(400).json({ message: "Invalid donation request id" });
    }

    const request = await donationRequests.findOne({ _id: id });

    if (!request) {
      return res.status(404).json({ message: "Donation request not found" });
    }

    const isOwner = request.requesterId === req.account._id.toString();
    const isAdmin = req.account.role === "admin";

    if (!isOwner && !isAdmin) {
      return res
        .status(403)
        .json({ message: "You can only delete your own donation requests" });
    }

    await donationRequests.deleteOne({ _id: id });

    res.json({ message: "Donation request deleted successfully" });
  }
);

// A logged-in user confirms they will donate for a pending request.
app.post(
  "/api/donation-requests/:id/donate",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const id = parseObjectId(req.params.id);

    if (!id) {
      return res.status(400).json({ message: "Invalid donation request id" });
    }

    const request = await donationRequests.findOne({ _id: id });

    if (!request) {
      return res.status(404).json({ message: "Donation request not found" });
    }

    if (request.status !== "pending") {
      return res.status(400).json({
        message: "This request is no longer open for new donors",
      });
    }

    const now = new Date();
    const actorId = req.account._id.toString();
    const result = await donationRequests.findOneAndUpdate(
      { _id: id, status: "pending" },
      {
        $set: {
          status: "inprogress",
          donorId: actorId,
          donorName: req.account.name || "",
          donorEmail: req.account.email || "",
          donorConfirmedAt: now,
          statusUpdatedAt: now,
          statusUpdatedBy: actorId,
          updatedAt: now,
        },
      },
      { returnDocument: "after" }
    );

    if (!result) {
      return res
        .status(400)
        .json({ message: "Someone else just responded to this request" });
    }

    res.json({
      message: "Thank you! The request is now in progress.",
      request: withId(result),
    });
  }
);

// Donors can mark their in-progress request as done/canceled. Admins and
// volunteers can update statuses on any request.
app.patch(
  "/api/donation-requests/:id/status",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const id = parseObjectId(req.params.id);
    const status = cleanText(req.body?.status);

    if (!id) {
      return res.status(400).json({ message: "Invalid donation request id" });
    }

    if (!REQUEST_STATUSES.includes(status)) {
      return res.status(400).json({ message: "Invalid donation status" });
    }

    const request = await donationRequests.findOne({ _id: id });

    if (!request) {
      return res.status(404).json({ message: "Donation request not found" });
    }

    const role = req.account.role;
    const isOwner = request.requesterId === req.account._id.toString();

    if (role === "donor") {
      if (!isOwner) {
        return res
          .status(403)
          .json({ message: "You can only update your own donation requests" });
      }

      if (request.status !== "inprogress") {
        return res.status(400).json({
          message: "Only in-progress requests can be marked done or canceled",
        });
      }

      if (!["done", "canceled"].includes(status)) {
        return res.status(400).json({
          message: "Donors can only mark a request as done or canceled",
        });
      }
    } else if (!["volunteer", "admin"].includes(role)) {
      return res
        .status(403)
        .json({ message: "You do not have permission to do that" });
    }

    const now = new Date();
    const updates = {
      status,
      statusUpdatedAt: now,
      statusUpdatedBy: req.account._id.toString(),
      updatedAt: now,
    };

    if (status === "pending") {
      updates.donorId = null;
      updates.donorName = null;
      updates.donorEmail = null;
      updates.donorConfirmedAt = null;
    }

    const result = await donationRequests.findOneAndUpdate(
      { _id: id },
      { $set: updates },
      { returnDocument: "after" }
    );

    res.json({
      message: "Donation status updated successfully",
      request: withId(result),
    });
  }
);

// Donor's own requests with status filter and pagination.
app.get(
  "/api/my-donation-requests",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const requesterId = req.account._id.toString();
    const status = cleanText(req.query.status);
    const { page, limit, skip } = parsePagination(req.query, 10, 50);
    const query = { requesterId };

    if (status && status !== "All") {
      if (!REQUEST_STATUSES.includes(status)) {
        return res.status(400).json({ message: "Invalid donation status" });
      }
      query.status = status;
    }

    const [items, total] = await Promise.all([
      donationRequests
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      donationRequests.countDocuments(query),
    ]);

    res.json({
      items: items.map(withId),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }
);

// Admin and volunteer list of all donation requests.
app.get(
  "/api/all-donation-requests",
  verifyToken,
  loadAccount,
  requireRole("admin", "volunteer"),
  async (req, res) => {
    const status = cleanText(req.query.status);
    const { page, limit, skip } = parsePagination(req.query, 10, 50);
    const query = {};

    if (status && status !== "All") {
      if (!REQUEST_STATUSES.includes(status)) {
        return res.status(400).json({ message: "Invalid donation status" });
      }
      query.status = status;
    }

    const [items, total] = await Promise.all([
      donationRequests
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      donationRequests.countDocuments(query),
    ]);

    res.json({
      items: items.map(withId),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }
);

// ---------- Dashboard overview ----------

app.get(
  "/api/dashboard/overview",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const role = req.account.role || "donor";

    if (role === "admin" || role === "volunteer") {
      const [totalUsers, totalRequests, fundingRows, statusCounts, daily, monthly, recentRequests] =
        await Promise.all([
          users.countDocuments({}),
          donationRequests.countDocuments({}),
          funds
            .aggregate([{ $group: { _id: null, total: { $sum: "$amount" } } }])
            .toArray(),
          aggregateStatusCounts(),
          aggregateDailyCounts(),
          aggregateMonthlyCounts(),
          donationRequests
            .find({})
            .sort({ createdAt: -1 })
            .limit(4)
            .toArray(),
        ]);

      return res.json({
        role,
        totalUsers,
        totalFunding: fundingRows[0]?.total || 0,
        totalRequests,
        statusCounts,
        daily,
        monthly,
        recentRequests: recentRequests.map(withId),
      });
    }

    const requesterId = req.account._id.toString();
    const matchFilter = { requesterId };

    const [totalRequests, statusCounts, daily, monthly, recentRequests] =
      await Promise.all([
        donationRequests.countDocuments(matchFilter),
        aggregateStatusCounts(matchFilter),
        aggregateDailyCounts(matchFilter),
        aggregateMonthlyCounts(matchFilter),
        donationRequests
          .find(matchFilter)
          .sort({ createdAt: -1 })
          .limit(3)
          .toArray(),
      ]);

    res.json({
      role: "donor",
      totalRequests,
      statusCounts,
      daily,
      monthly,
      recentRequests: recentRequests.map(withId),
    });
  }
);

// ---------- Admin user management ----------

app.get(
  "/api/admin/users",
  verifyToken,
  loadAccount,
  requireRole("admin"),
  async (req, res) => {
    const status = cleanText(req.query.status);
    const role = cleanText(req.query.role);
    const search = cleanText(req.query.search);
    const { page, limit, skip } = parsePagination(req.query, 10, 50);
    const query = {};

    if (status && status !== "All") {
      if (!USER_STATUSES.includes(status)) {
        return res.status(400).json({ message: "Invalid user status" });
      }
      query.status = status;
    }

    if (role && role !== "All") {
      if (!USER_ROLES.includes(role)) {
        return res.status(400).json({ message: "Invalid user role" });
      }
      query.role = role;
    }

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      query.$or = [{ name: pattern }, { email: pattern }];
    }

    const [items, total] = await Promise.all([
      users.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      users.countDocuments(query),
    ]);

    res.json({
      users: items.map(publicUser),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }
);

app.patch(
  "/api/admin/users/:id/status",
  verifyToken,
  loadAccount,
  requireRole("admin"),
  async (req, res) => {
    const id = parseObjectId(req.params.id);
    const status = cleanText(req.body?.status);

    if (!id) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    if (!USER_STATUSES.includes(status)) {
      return res.status(400).json({ message: "Invalid user status" });
    }

    if (id.equals(req.account._id) && status === "blocked") {
      return res
        .status(400)
        .json({ message: "You cannot block your own admin account" });
    }

    const result = await users.findOneAndUpdate(
      { _id: id },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      message: status === "blocked" ? "User blocked" : "User unblocked",
      user: publicUser(result),
    });
  }
);

app.patch(
  "/api/admin/users/:id/role",
  verifyToken,
  loadAccount,
  requireRole("admin"),
  async (req, res) => {
    const id = parseObjectId(req.params.id);
    const role = cleanText(req.body?.role);

    if (!id) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    if (!USER_ROLES.includes(role)) {
      return res.status(400).json({ message: "Invalid user role" });
    }

    if (id.equals(req.account._id)) {
      return res
        .status(400)
        .json({ message: "You cannot change your own role" });
    }

    const result = await users.findOneAndUpdate(
      { _id: id },
      { $set: { role, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      message: `User role updated to ${role}`,
      user: publicUser(result),
    });
  }
);

// ---------- Funding ----------

app.get("/api/funds", verifyToken, loadAccount, async (req, res) => {
  const [items, totals] = await Promise.all([
    funds.find({}).sort({ date: -1 }).limit(200).toArray(),
    funds
      .aggregate([{ $group: { _id: null, total: { $sum: "$amount" } } }])
      .toArray(),
  ]);

  res.json({
    funds: items.map(withId),
    total: totals[0]?.total || 0,
  });
});

app.post("/api/funds", verifyToken, loadAccount, async (req, res) => {
  const { amount, error } = readFundingAmount(req.body?.amount);

  if (error) {
    return res.status(400).json({ message: error });
  }

  const { fund } = await recordFunding({
    account: req.account,
    amount,
    gateway: "manual",
  });

  res.status(201).json({
    message: "Thank you for supporting Life Drop!",
    fund: withId(fund),
  });
});

// Starts an online payment when Stripe or SSLCommerz is configured. Without a
// gateway, the client falls back to the manual funding endpoint above.
app.post(
  "/api/payments/checkout",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const { amount, error } = readFundingAmount(req.body?.amount);

    if (error) {
      return res.status(400).json({ message: error });
    }

    const gateway = getPaymentGateway();

    if (gateway === "stripe") {
      const result = await createStripeCheckout(req.account, amount);
      if (result.status !== 200) {
        return res.status(result.status).json({ message: result.message });
      }
      return res.json(result.data);
    }

    if (gateway === "sslcommerz") {
      const result = await createSslcommerzCheckout(req.account, amount);
      if (result.status !== 200) {
        return res.status(result.status).json({ message: result.message });
      }
      return res.json(result.data);
    }

    if (gateway && gateway !== "manual") {
      return res.status(500).json({
        message: "Unsupported PAYMENT_GATEWAY. Use stripe or sslcommerz.",
      });
    }

    res.json({
      gateway: "manual",
      url: null,
      message:
        "No online payment gateway is configured; funding will be recorded directly.",
    });
  }
);

// Confirms a completed Stripe Checkout session and records the funding once.
app.get(
  "/api/payments/verify",
  verifyToken,
  loadAccount,
  async (req, res) => {
    const sessionId = cleanText(req.query.session_id);

    if (!sessionId) {
      return res.status(400).json({ message: "session_id is required" });
    }

    const secretKey = cleanText(process.env.STRIPE_SECRET_KEY);

    if (!secretKey) {
      return res.status(503).json({
        message:
          "Stripe is not configured yet. Add STRIPE_SECRET_KEY to life-drop-server/.env.",
      });
    }

    try {
      const response = await fetch(
        `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
        { headers: { Authorization: `Bearer ${secretKey}` } }
      );
      const session = await response.json().catch(() => ({}));

      if (!response.ok) {
        return res.status(502).json({
          message: session?.error?.message || "Could not verify Stripe payment",
        });
      }

      if (session.payment_status !== "paid") {
        return res
          .status(400)
          .json({ message: "Payment is not completed yet" });
      }

      if (session.metadata?.userId !== req.account._id.toString()) {
        return res
          .status(403)
          .json({ message: "This payment belongs to another account" });
      }

      const amount =
        Number(session.metadata?.amount) ||
        Number(session.amount_total || 0) / 100;

      if (!Number.isFinite(amount) || amount < 1) {
        return res
          .status(400)
          .json({ message: "Could not read the payment amount" });
      }

      const { fund, duplicate } = await recordFunding({
        account: req.account,
        amount: Math.round(amount * 100) / 100,
        gateway: "stripe",
        reference: session.id,
        extra: { stripeSessionId: session.id },
      });

      res.json({
        message: duplicate
          ? "Payment already recorded"
          : "Thank you for supporting Life Drop!",
        fund: withId(fund),
        duplicate,
      });
    } catch (verifyError) {
      console.error("Stripe verification failed:", verifyError.message);
      res.status(502).json({ message: "Could not reach Stripe right now" });
    }
  }
);

// SSLCommerz posts the payment result to these URLs and expects a redirect
// back to the client funding page.
app.post("/api/payments/sslcommerz/success", async (req, res) => {
  const redirect = (payment) =>
    res.redirect(`${clientUrl}/funding?payment=${payment}`);

  if (!db || !payments) return redirect("fail");

  const tranId = cleanText(req.body?.tran_id);
  const valId = cleanText(req.body?.val_id);
  const status = cleanText(req.body?.status);

  if (!tranId || !valId) return redirect("fail");

  try {
    const payment = await payments.findOne({
      tranId,
      gateway: "sslcommerz",
    });

    if (!payment) return redirect("fail");
    if (payment.status === "completed") return redirect("success");

    if (!["VALID", "VALIDATED"].includes(status)) {
      await payments.updateOne(
        { tranId },
        { $set: { status: "failed", updatedAt: new Date() } }
      );
      return redirect("fail");
    }

    const storeId = cleanText(process.env.SSLCOMMERZ_STORE_ID);
    const storePassword = cleanText(process.env.SSLCOMMERZ_STORE_PASSWORD);

    if (!storeId || !storePassword) return redirect("fail");

    const validationUrl = `${sslcommerzBaseUrl()}/validator/api/validationserverAPI.php?val_id=${encodeURIComponent(valId)}&store_id=${encodeURIComponent(storeId)}&store_passwd=${encodeURIComponent(storePassword)}&format=json`;
    const response = await fetch(validationUrl);
    const validation = await response.json().catch(() => ({}));

    if (!response.ok || !["VALID", "VALIDATED"].includes(validation.status)) {
      return redirect("fail");
    }

    if (
      String(validation.tran_id) !== tranId ||
      Number(validation.amount) < Number(payment.amount)
    ) {
      return redirect("fail");
    }

    const updated = await payments.findOneAndUpdate(
      { tranId, status: "pending" },
      {
        $set: {
          status: "completed",
          valId,
          validatedAt: new Date(),
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      const existing = await payments.findOne({ tranId });
      return redirect(existing?.status === "completed" ? "success" : "fail");
    }

    const account = await users.findOne({
      _id: parseObjectId(payment.userId),
    });

    if (!account) return redirect("fail");

    await recordFunding({
      account,
      amount: payment.amount,
      gateway: "sslcommerz",
      reference: tranId,
      extra: { sslcommerzValId: valId },
    });

    return redirect("success");
  } catch (error) {
    console.error("SSLCommerz success callback failed:", error.message);
    return redirect("fail");
  }
});

const handleSslcommerzStop = (finalStatus) => async (req, res) => {
  const tranId = cleanText(req.body?.tran_id);

  if (db && payments && tranId) {
    await payments
      .updateOne(
        { tranId, status: "pending" },
        { $set: { status: finalStatus, updatedAt: new Date() } }
      )
      .catch(() => {});
  }

  const paymentResult = finalStatus === "canceled" ? "cancel" : "fail";
  res.redirect(`${clientUrl}/funding?payment=${paymentResult}`);
};

app.post("/api/payments/sslcommerz/fail", handleSslcommerzStop("failed"));
app.post("/api/payments/sslcommerz/cancel", handleSslcommerzStop("canceled"));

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
  const server = app.listen(port, () => {
    console.log(`Life Drop server listening on port ${port}`);
  });

  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down Life Drop server...`);
    server.close(async () => {
      if (client) {
        await client.close().catch(() => {});
      }
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

export default app;
