import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import {
  deleteUserByEmail,
  getStorageMode,
  getUserByEmail,
  getUserByIdentifier,
  normalizePhoneDigits,
  saveUser
} from "./store.js";
import {
  getStkPushStatus,
  initiateStkPush,
  isProwlpayConfigured,
  normalizeKenyanPhone
} from "./prowlpay.js";
import {
  isBrevoConfigured,
  sendAccountDeletedEmail,
  sendPinResetEmail,
  sendVerificationCodeEmail,
  sendWelcomeEmail
} from "./mailer.js";
import {
  capturePayPalOrder,
  createPayPalOrder,
  getPayPalAccessToken,
  getPayPalPublicConfig,
  getPayPalStartupSummary,
  isPayPalConfigured
} from "./paypal.js";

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
    email: isBrevoConfigured() ? "brevo" : "unconfigured",
    paypal: isPayPalConfigured() ? "configured" : "unconfigured",
    prowlpay: isProwlpayConfigured() ? "configured" : "simulated",
    timestamp: new Date().toISOString()
  });
});

/* ---------- Validation & Optional Welcome Email ---------- */

const DOMAIN_TYPOS = {
  "gamil.com": "gmail.com",
  "gmial.com": "gmail.com",
  "gmai.com": "gmail.com",
  "gnail.com": "gmail.com",
  "gmal.com": "gmail.com",
  "gmail.co": "gmail.com",
  "yaho.com": "yahoo.com",
  "yahooo.com": "yahoo.com",
  "outlok.com": "outlook.com",
  "hotmial.com": "hotmail.com"
};

function validatePhoneNumber(phone, country = "") {
  const raw = String(phone || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, error: "Enter a valid phone number (7 to 15 digits)." };
  }
  if (/^(\d)\1+$/.test(digits)) {
    return { valid: false, error: "That phone number does not appear to be valid." };
  }
  if (String(country).toLowerCase() === "kenya") {
    const okKe =
      /^0(7|1)\d{8}$/.test(digits) ||
      /^254(7|1)\d{8}$/.test(digits) ||
      /^(7|1)\d{8}$/.test(digits);
    if (!okKe) {
      return { valid: false, error: "Enter a valid Kenyan phone number (e.g. 0712 345 678 or +254 712 345 678)." };
    }
  }
  return { valid: true, normalized: normalizePhoneDigits(raw) };
}

app.post("/api/auth/validate-signup", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const phone = String(req.body?.phone || "").trim();
  const country = String(req.body?.country || "").trim();

  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: "Please enter a valid email address."
    });
  }

  const [localPart, domain] = email.split("@");
  if (DOMAIN_TYPOS[domain]) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: `Did you mean ${localPart}@${DOMAIN_TYPOS[domain]}? Please check your email spelling.`
    });
  }
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: "Please use a real permanent email address instead of a disposable inbox."
    });
  }
  if (domain === "gmail.com") {
    const cleanLocal = localPart.split("+")[0];
    if (
      cleanLocal.length < 6 ||
      cleanLocal.length > 30 ||
      !/^[a-z0-9.]+$/.test(cleanLocal) ||
      cleanLocal.startsWith(".") ||
      cleanLocal.endsWith(".") ||
      cleanLocal.includes("..")
    ) {
      return res.status(400).json({
        ok: false,
        field: "email",
        error: "That Gmail address format is not valid. Gmail usernames use 6–30 letters, numbers, or dots."
      });
    }
  }

  try {
    const mx = await Promise.race([
      dns.resolveMx(domain),
      new Promise((_, reject) => setTimeout(() => reject(new Error("MX timeout")), 3000))
    ]);
    if (!Array.isArray(mx) || mx.length === 0) {
      return res.status(400).json({
        ok: false,
        field: "email",
        error: `The email domain "${domain}" cannot receive mail. Please use a valid email address.`
      });
    }
  } catch (err) {
    if (err?.code === "ENOTFOUND" || err?.code === "ENODATA") {
      return res.status(400).json({
        ok: false,
        field: "email",
        error: `The email domain "${domain}" does not exist. Please check your email address.`
      });
    }
  }

  if (phone) {
    const phoneCheck = validatePhoneNumber(phone, country);
    if (!phoneCheck.valid) {
      return res.status(400).json({
        ok: false,
        field: "phone",
        error: phoneCheck.error
      });
    }
  }

  return res.json({ ok: true, normalizedEmail: email });
});

app.post("/api/emails/welcome", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const name = String(req.body?.name || "there").trim();
  if (!email) {
    return res.status(400).json({ ok: false, error: "email is required" });
  }
  const result = await sendWelcomeEmail({ email, name });
  return res.json({ ok: true, sent: Boolean(result.sent) });
});

/* ---------- Email Verification for New Accounts (with Resend) ---------- */

const signupVerificationCodes = new Map();

app.post("/api/wallet/send-verification", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const name = String(req.body?.fullName || req.body?.name || "there").trim();

    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
    }

    const existing = await getUserByEmail(email);
    if (existing) {
      return res.status(409).json({
        ok: false,
        error: "An account with this email already exists. Try logging in."
      });
    }

    const prev = signupVerificationCodes.get(email);
    if (prev && Date.now() - prev.sentAt < 25_000) {
      const waitSec = Math.ceil((25_000 - (Date.now() - prev.sentAt)) / 1000);
      return res.status(429).json({
        ok: false,
        error: `Please wait ${waitSec}s before requesting a new code.`
      });
    }

    const code = String(crypto.randomInt(100000, 999999));
    signupVerificationCodes.set(email, {
      code,
      sentAt: Date.now(),
      expiresAt: Date.now() + 15 * 60 * 1000
    });

    const mail = await sendVerificationCodeEmail({ email, name, code });
    return res.json({
      ok: true,
      emailSent: Boolean(mail.sent),
      maskedEmail: email.replace(/(^.).+(@.*$)/, "$1***$2"),
      ...(!mail.sent ? { verificationCode: code } : {})
    });
  } catch (err) {
    console.error("POST /api/wallet/send-verification failed:", err);
    return res.status(500).json({ ok: false, error: "Could not send verification code." });
  }
});

app.post("/api/wallet/verify-signup", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code || "").trim();
    const fullName = String(req.body?.fullName || "").trim();
    const phone = String(req.body?.phone || "").trim();
    const country = String(req.body?.country || "Kenya").trim();
    const authProvider = String(req.body?.authProvider || "email").trim();
    const pinHash = String(req.body?.pinHash || "").trim();

    if (!EMAIL_RE.test(email) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ ok: false, error: "Enter the 6-digit verification code sent to your email." });
    }

    const entry = signupVerificationCodes.get(email);
    if (!entry || Date.now() > entry.expiresAt || !safeEqual(entry.code, code)) {
      return res.status(400).json({ ok: false, error: "Invalid or expired verification code. Try resending a new code." });
    }

    const existing = await getUserByEmail(email);
    if (existing) {
      signupVerificationCodes.delete(email);
      return res.status(409).json({ ok: false, error: "An account with this email already exists. Try logging in." });
    }

    signupVerificationCodes.delete(email);
    const user = {
      id: `user_${crypto.randomUUID()}`,
      fullName,
      email,
      phone,
      country,
      authProvider,
      emailVerified: true,
      pinHash,
      createdAt: new Date().toISOString(),
      wallet: defaultWallet(req.body?.wallet)
    };

    const saved = await saveUser(user);
    const token = signToken({ id: saved.id, email: saved.email });
    sendWelcomeEmail({ email: saved.email, name: saved.fullName }).catch(() => {});
    return res.status(201).json({ ok: true, token, user: saved });
  } catch (err) {
    console.error("POST /api/wallet/verify-signup failed:", err);
    return res.status(500).json({ ok: false, error: "Could not verify and create account." });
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
    const identifier = String(req.body?.identifier || req.body?.email || "").trim();
    const pinHash = String(req.body?.pinHash || "").trim();

    if (!identifier || !pinHash) {
      return res.status(400).json({ ok: false, error: "Email or phone number and 4-digit PIN are required." });
    }

    const user = await getUserByIdentifier(identifier);
    if (!user) {
      return res.status(404).json({ ok: false, error: "No wallet found for that email or phone number." });
    }

    if (!safeEqual(user.pinHash, pinHash)) {
      return res.status(401).json({ ok: false, error: "That PIN is not correct. Please try again." });
    }

    const token = signToken({ id: user.id, email: user.email });
    return res.json({ ok: true, token, user });
  } catch (err) {
    console.error("POST /api/wallet/login failed:", err);
    return res.status(500).json({ ok: false, error: "Could not log in right now." });
  }
});

/* ---------- Forgot PIN & Permanent Account Deletion ---------- */

const pinResetCodes = new Map();

app.post("/api/wallet/forgot-pin", async (req, res) => {
  try {
    const identifier = String(req.body?.identifier || req.body?.email || "").trim();
    if (!identifier) {
      return res.status(400).json({ ok: false, error: "Enter your email address or phone number." });
    }

    const user = await getUserByIdentifier(identifier);
    if (!user) {
      return res.status(404).json({ ok: false, error: "No wallet found for that email or phone number." });
    }

    const code = String(crypto.randomInt(100000, 999999));
    pinResetCodes.set(user.email, {
      code,
      expiresAt: Date.now() + 15 * 60 * 1000
    });

    const mail = await sendPinResetEmail({
      email: user.email,
      name: user.fullName,
      code
    });

    return res.json({
      ok: true,
      emailSent: Boolean(mail.sent),
      maskedEmail: user.email.replace(/(^.).+(@.*$)/, "$1***$2"),
      ...(!mail.sent ? { resetCode: code } : {})
    });
  } catch (err) {
    console.error("POST /api/wallet/forgot-pin failed:", err);
    return res.status(500).json({ ok: false, error: "Could not start PIN reset." });
  }
});

app.post("/api/wallet/reset-pin", async (req, res) => {
  try {
    const identifier = String(req.body?.identifier || req.body?.email || "").trim();
    const code = String(req.body?.code || "").trim();
    const newPinHash = String(req.body?.newPinHash || "").trim();

    if (!identifier || !code || newPinHash.length < 8) {
      return res.status(400).json({ ok: false, error: "Account, 6-digit reset code, and new 4-digit PIN are required." });
    }

    const user = await getUserByIdentifier(identifier);
    if (!user) {
      return res.status(404).json({ ok: false, error: "Account not found." });
    }

    const entry = pinResetCodes.get(user.email);
    if (!entry || Date.now() > entry.expiresAt || !safeEqual(entry.code, code)) {
      return res.status(400).json({ ok: false, error: "Invalid or expired reset code." });
    }

    pinResetCodes.delete(user.email);
    const updated = { ...user, pinHash: newPinHash };
    const saved = await saveUser(updated);
    return res.json({ ok: true, user: saved });
  } catch (err) {
    console.error("POST /api/wallet/reset-pin failed:", err);
    return res.status(500).json({ ok: false, error: "Could not reset PIN." });
  }
});

app.delete("/api/wallet/account", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const pinHash = String(req.body?.pinHash || "").trim();
    const user = await getUserByEmail(email);

    if (!user) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }
    if (!pinHash || !safeEqual(user.pinHash, pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect 4-digit PIN. Account was not deleted." });
    }

    await deleteUserByEmail(email);
    sendAccountDeletedEmail({ email: user.email, name: user.fullName }).catch(() => {});
    return res.json({ ok: true, deleted: true });
  } catch (err) {
    console.error("DELETE /api/wallet/account failed:", err);
    return res.status(500).json({ ok: false, error: "Could not delete account." });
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
      avatar: req.body?.avatar !== undefined ? String(req.body.avatar) : existing.avatar || "",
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

/* ---------- Live PayPal Checkout Deposits ---------- */

const pendingPayPalOrders = new Map();
const inFlightPayPalCaptures = new Set();

app.get("/api/paypal/config", (_req, res) => {
  if (!isPayPalConfigured()) {
    return res.status(503).json({
      ok: false,
      error: "PayPal is not configured on the server yet."
    });
  }
  const config = getPayPalPublicConfig();
  return res.json({
    ok: true,
    clientId: config.clientId,
    currency: config.currency,
    kesPerUsd: config.kesPerUsd,
    baseUrl: config.baseUrl,
    secretLength: config.secretLength
  });
});

app.post("/api/paypal/create-order", requireWalletAuth, stkLimiter, async (req, res) => {
  try {
    if (!isPayPalConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "PayPal is not configured on the server yet."
      });
    }

    const amountKes = Number(req.body?.amount);
    if (!Number.isFinite(amountKes) || amountKes < 1) {
      return res.status(400).json({ ok: false, error: "Deposit amount must be at least KES 1." });
    }

    const email = normalizeEmail(req.walletAuth.email);
    const note = String(req.body?.note || "").trim().slice(0, 120);
    const methodName = String(req.body?.methodName || "PayPal").trim().slice(0, 60);

    const order = await createPayPalOrder({
      amountKes,
      note: note || `Monte Wallet deposit (${email})`,
      customId: `${req.walletAuth.id || email}:${Math.round(amountKes * 100)}`
    });

    pendingPayPalOrders.set(order.orderId, {
      email,
      amountKes: order.amountKes,
      amountUsd: order.amountUsd,
      rate: order.rate,
      note,
      methodName,
      createdAt: Date.now()
    });

    // Prune stale pending orders older than 2 hours
    if (pendingPayPalOrders.size > 500) {
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const [id, meta] of pendingPayPalOrders.entries()) {
        if (meta.createdAt < cutoff) pendingPayPalOrders.delete(id);
      }
    }

    return res.json({
      ok: true,
      orderId: order.orderId,
      amountKes: order.amountKes,
      amountUsd: order.amountUsd,
      rate: order.rate
    });
  } catch (err) {
    console.error("POST /api/paypal/create-order failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Could not create PayPal order."
    });
  }
});

app.post("/api/paypal/capture-order", requireWalletAuth, async (req, res) => {
  const orderId = String(req.body?.orderId || req.body?.orderID || "").trim();
  if (!orderId) {
    return res.status(400).json({ ok: false, error: "PayPal orderId is required." });
  }

  if (inFlightPayPalCaptures.has(orderId)) {
    return res.status(409).json({
      ok: false,
      error: "This PayPal order is already being processed. Please wait."
    });
  }

  inFlightPayPalCaptures.add(orderId);
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }

    const wallet = defaultWallet(user.wallet);
    // Duplicate-capture protection against persisted Supabase / store receipts
    const alreadyCredited = wallet.transactions.find(
      (tx) => tx?.paypalOrderId === orderId || tx?.reference === orderId
    );
    if (alreadyCredited) {
      return res.json({
        ok: true,
        alreadyCaptured: true,
        user,
        transaction: alreadyCredited,
        captureId: alreadyCredited.paypalCaptureId || alreadyCredited.reference
      });
    }

    const capture = await capturePayPalOrder(orderId);
    if (capture.status !== "COMPLETED") {
      return res.status(400).json({
        ok: false,
        error: `PayPal payment was not completed (status: ${capture.status || "UNKNOWN"}).`
      });
    }

    // Double-check duplicate by captureId as well
    if (capture.captureId) {
      const dupByCapture = wallet.transactions.find(
        (tx) => tx?.paypalCaptureId === capture.captureId || tx?.reference === capture.captureId
      );
      if (dupByCapture) {
        return res.json({
          ok: true,
          alreadyCaptured: true,
          user,
          transaction: dupByCapture,
          captureId: capture.captureId
        });
      }
    }

    const pending = pendingPayPalOrders.get(orderId);
    const { kesPerUsd } = getPayPalPublicConfig();
    const creditKes = pending?.email === email && Number.isFinite(pending.amountKes)
      ? Math.round((pending.amountKes + Number.EPSILON) * 100) / 100
      : Math.round(((capture.amountUsd * kesPerUsd) + Number.EPSILON) * 100) / 100;

    const noteText =
      String(pending?.note || req.body?.note || "").trim() ||
      `PayPal payment ($${capture.amountUsd.toFixed(2)} USD${capture.payerEmail ? ` · ${capture.payerEmail}` : ""})`;

    const transaction = {
      id: `tx_${crypto.randomUUID()}`,
      reference: capture.captureId || orderId,
      paypalOrderId: orderId,
      paypalCaptureId: capture.captureId || "",
      type: "deposit",
      direction: "in",
      title: "Deposit from PayPal",
      amount: creditKes,
      method: pending?.methodName || String(req.body?.methodName || "PayPal").trim(),
      category: "Deposit",
      note: noteText,
      status: "Completed",
      date: new Date().toISOString()
    };

    wallet.balance = Math.round(((Number(wallet.balance || 0) + creditKes) + Number.EPSILON) * 100) / 100;
    wallet.transactions = [transaction, ...wallet.transactions].slice(0, 120);

    const saved = await saveUser({ ...user, wallet });
    pendingPayPalOrders.delete(orderId);

    return res.json({
      ok: true,
      user: saved,
      transaction,
      captureId: capture.captureId || orderId,
      amountKes: creditKes,
      amountUsd: capture.amountUsd
    });
  } catch (err) {
    console.error("POST /api/paypal/capture-order failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Could not capture PayPal payment."
    });
  } finally {
    inFlightPayPalCaptures.delete(orderId);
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
  const pp = getPayPalStartupSummary();
  console.log(
    `[monte-wallet-api] listening on http://0.0.0.0:${PORT} (storage: ${getStorageMode()}, paypal: ${
      pp.configured ? "configured" : "unconfigured"
    }, prowlpay: ${isProwlpayConfigured() ? "enabled" : "simulated"})`
  );
  console.log(
    `[paypal] startup config -> PAYPAL_BASE_URL=${pp.baseUrl}, PAYPAL_CLIENT_ID=${pp.clientIdPrefix}... (len=${pp.clientIdLength}), secretLen=${pp.secretLength}`
  );
  if (pp.configured) {
    getPayPalAccessToken()
      .then(() => console.log(`[paypal] OAuth token check PASSED against ${pp.baseUrl}`))
      .catch((err) =>
        console.error(
          `[paypal] OAuth token check FAILED against ${pp.baseUrl}: ${err.message}`
        )
      );
  }
});
