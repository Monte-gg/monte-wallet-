import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { getStorageMode, getUserByEmail, saveUser } from "./store.js";
import {
  getStkPushStatus,
  initiateStkPush,
  isProwlpayConfigured,
  normalizeKenyanPhone
} from "./prowlpay.js";

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT) || 3000;
const TOKEN_SECRET =
  (process.env.TOKEN_SECRET || "").trim() ||
  crypto.createHash("sha256").update(`monte-wallet-dev:${process.cwd()}`).digest("hex");

const DEFAULT_ORIGINS = [
  "https://monte-gg.github.io",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:3000",
  "http://127.0.0.1:3000"
];

const configuredOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((item) => item.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const allowedOrigins = new Set([...DEFAULT_ORIGINS, ...configuredOrigins]);

app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/+$/, "");
      if (allowedOrigins.has(normalized) || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(normalized)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true
  })
);
app.use(express.json({ limit: "1mb" }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many requests. Please slow down and try again shortly." }
});

const stkLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many M-Pesa deposit attempts. Please wait a few minutes." }
});

app.use("/api", apiLimiter);

/* ---------- Helpers ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "10minutemail.com",
  "tempmail.com",
  "yopmail.com",
  "trashmail.com"
]);

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signToken(payload) {
  const data = Buffer.from(
    JSON.stringify({ ...payload, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes(".")) return null;
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(data).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!parsed?.email || (parsed.exp && Date.now() > parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function requireWalletAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const claims = verifyToken(token);
  if (!claims) {
    return res.status(401).json({ ok: false, error: "Authentication required. Please log in." });
  }
  req.walletAuth = claims;
  return next();
}

function defaultWallet(wallet = {}) {
  return {
    balance: Number(wallet.balance) || 0,
    billsBudget: Number(wallet.billsBudget) || 0,
    currency: wallet.currency || "KES",
    lowBalanceThreshold: Number(wallet.lowBalanceThreshold ?? 500),
    alertsEnabled: wallet.alertsEnabled !== false,
    methods: Array.isArray(wallet.methods) ? wallet.methods : [],
    bills: Array.isArray(wallet.bills) ? wallet.bills : [],
    goals: Array.isArray(wallet.goals) ? wallet.goals : [],
    transactions: Array.isArray(wallet.transactions) ? wallet.transactions.slice(0, 120) : []
  };
}

/* ---------- Health ---------- */

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "monte-wallet-api",
    message: "Monte Wallet Render backend is running."
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "monte-wallet-api",
    database: getStorageMode(),
    prowlpay: isProwlpayConfigured() ? "configured" : "simulated",
    timestamp: new Date().toISOString()
  });
});

/* ---------- Validation & Optional Welcome Email ---------- */

app.post("/api/auth/validate-signup", (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: "Please enter a valid email address."
    });
  }
  const domain = email.split("@")[1] || "";
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: "Please use a permanent email address instead of a disposable inbox."
    });
  }
  return res.json({ ok: true, normalizedEmail: email });
});

app.post("/api/emails/welcome", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const name = String(req.body?.name || "there").trim();
  const brevoKey = (process.env.BREVO_API_KEY || "").trim();
  const senderEmail = (process.env.BREVO_SENDER_EMAIL || "").trim();
  const senderName = (process.env.BREVO_SENDER_NAME || "Monte Wallet").trim();

  if (!email || !brevoKey || !senderEmail) {
    return res.json({ ok: true, sent: false });
  }

  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": brevoKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sender: { email: senderEmail, name: senderName },
        to: [{ email, name }],
        subject: "Welcome to Monte Wallet",
        htmlContent: `<p>Hi ${name},</p><p>Your Monte Wallet account is ready.</p>`
      })
    });
    return res.json({ ok: true, sent: response.ok });
  } catch (err) {
    console.warn("[mailer] welcome email failed:", err.message);
    return res.json({ ok: true, sent: false });
  }
});

/* ---------- Wallet Auth & Sync ---------- */

app.post("/api/wallet/signup", async (req, res) => {
  try {
    const fullName = String(req.body?.fullName || "").trim();
    const email = normalizeEmail(req.body?.email);
    const phone = String(req.body?.phone || "").trim();
    const country = String(req.body?.country || "Kenya").trim();
    const authProvider = String(req.body?.authProvider || "email").trim();
    const passwordHash = String(req.body?.passwordHash || "").trim();
    const pinHash = String(req.body?.pinHash || "").trim();

    if (fullName.length < 2) {
      return res.status(400).json({ ok: false, error: "Please enter your full name." });
    }
    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
    }
    if (!pinHash || pinHash.length < 8) {
      return res.status(400).json({ ok: false, error: "Invalid PIN hash." });
    }

    const existing = await getUserByEmail(email);
    if (existing) {
      return res.status(409).json({
        ok: false,
        error: "An account with this email already exists. Try logging in."
      });
    }

    const user = {
      id: `user_${crypto.randomUUID()}`,
      fullName,
      email,
      phone,
      country,
      authProvider,
      passwordHash,
      pinHash,
      createdAt: new Date().toISOString(),
      wallet: defaultWallet(req.body?.wallet)
    };

    const saved = await saveUser(user);
    const token = signToken({ id: saved.id, email: saved.email });
    return res.status(201).json({ ok: true, token, user: saved });
  } catch (err) {
    console.error("POST /api/wallet/signup failed:", err);
    return res.status(500).json({ ok: false, error: "Could not create wallet account." });
  }
});

app.post("/api/wallet/login", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const passwordHash = String(req.body?.passwordHash || "").trim();
    const pinHash = String(req.body?.pinHash || "").trim();

    if (!EMAIL_RE.test(email) || (!passwordHash && !pinHash)) {
      return res.status(400).json({ ok: false, error: "Email and password are required." });
    }

    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(404).json({ ok: false, error: "No wallet found for that email." });
    }

    if (user.passwordHash) {
      if (!passwordHash || !safeEqual(user.passwordHash, passwordHash)) {
        return res.status(401).json({ ok: false, error: "Incorrect password. Please try again." });
      }
    } else if (!pinHash || !safeEqual(user.pinHash, pinHash)) {
      return res.status(401).json({ ok: false, error: "That PIN is not correct. Please try again." });
    }

    const token = signToken({ id: user.id, email: user.email });
    return res.json({ ok: true, token, user });
  } catch (err) {
    console.error("POST /api/wallet/login failed:", err);
    return res.status(500).json({ ok: false, error: "Could not log in right now." });
  }
});

app.get("/api/wallet/me", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(req.walletAuth.email);
    if (!user) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }
    return res.json({ ok: true, user });
  } catch (err) {
    console.error("GET /api/wallet/me failed:", err);
    return res.status(500).json({ ok: false, error: "Failed to load wallet." });
  }
});

app.put("/api/wallet/sync", requireWalletAuth, async (req, res) => {
  try {
    const currentEmail = normalizeEmail(req.walletAuth.email);
    const existing = await getUserByEmail(currentEmail);
    if (!existing) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }

    const nextEmail = normalizeEmail(req.body?.email) || currentEmail;
    if (!EMAIL_RE.test(nextEmail)) {
      return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
    }
    if (nextEmail !== currentEmail) {
      const conflict = await getUserByEmail(nextEmail);
      if (conflict && conflict.id !== existing.id) {
        return res.status(409).json({ ok: false, error: "Another wallet already uses that email." });
      }
    }

    const updated = {
      ...existing,
      fullName: String(req.body?.fullName || existing.fullName).trim(),
      email: nextEmail,
      phone: req.body?.phone !== undefined ? String(req.body.phone).trim() : existing.phone || "",
      country: req.body?.country !== undefined ? String(req.body.country).trim() : existing.country || "Kenya",
      passwordHash: req.body?.passwordHash ? String(req.body.passwordHash).trim() : existing.passwordHash || "",
      pinHash: String(req.body?.pinHash || existing.pinHash).trim(),
      wallet: defaultWallet(req.body?.wallet || existing.wallet)
    };

    const saved = await saveUser(updated, currentEmail);
    const token = nextEmail !== currentEmail ? signToken({ id: saved.id, email: saved.email }) : undefined;
    return res.json({ ok: true, user: saved, ...(token ? { token } : {}) });
  } catch (err) {
    console.error("PUT /api/wallet/sync failed:", err);
    return res.status(500).json({ ok: false, error: "Failed to sync wallet." });
  }
});

/* ---------- M-Pesa STK Push Deposits (ProwlPay) ---------- */

app.post("/api/wallet/deposit/stk-push", stkLimiter, async (req, res) => {
  try {
    const normalizedPhone = normalizeKenyanPhone(req.body?.phone);
    if (!normalizedPhone) {
      return res.status(400).json({
        ok: false,
        error: "Enter a valid Kenyan M-Pesa number (e.g. 0712345678 or 254712345678)."
      });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount < 1) {
      return res.status(400).json({ ok: false, error: "Deposit amount must be at least KES 1." });
    }

    const result = await initiateStkPush({ phone: normalizedPhone, amount });
    return res.json({
      ok: true,
      providerReference: result.providerReference,
      phone: normalizedPhone,
      amount: Math.round(amount)
    });
  } catch (err) {
    console.error("POST /api/wallet/deposit/stk-push failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Failed to initiate M-Pesa deposit."
    });
  }
});

app.get("/api/wallet/deposit/status/:reference", async (req, res) => {
  try {
    const reference = String(req.params.reference || "").trim();
    if (!reference) {
      return res.status(400).json({ ok: false, error: "Reference is required." });
    }
    const result = await getStkPushStatus(reference);
    return res.json({ ok: true, ...result });
  } catch (err) {
    console.error("GET /api/wallet/deposit/status failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Failed to check M-Pesa deposit status."
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `[monte-wallet-api] listening on http://0.0.0.0:${PORT} (storage: ${getStorageMode()}, prowlpay: ${
      isProwlpayConfigured() ? "enabled" : "simulated"
    })`
  );
});
