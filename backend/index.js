import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import {
  createDepositRecord,
  deleteUserByEmail,
  getDepositByReference,
  getStorageMode,
  getUserByEmail,
  getUserByIdentifier,
  normalizePhoneDigits,
  saveUser,
  updateDepositRecord
} from "./store.js";
import {
  calculateDepositBreakdown,
  getPublicProwlpayConfig,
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

/* ---------- Live ProwlPay M-Pesa STK Push Deposits (Pass-through Fee) ---------- */

const inFlightDepositCredits = new Set();

async function finalizeDepositCredit(deposit, { mpesaReceipt = "" } = {}) {
  const ref = String(deposit?.reference || "").trim();
  if (!ref) return { user: null, transaction: null, deposit };

  // Prevent concurrent double-crediting between webhook callback and status polling
  if (inFlightDepositCredits.has(ref)) {
    const freshDeposit = await getDepositByReference(ref);
    const freshUser = await getUserByEmail(deposit.user_email);
    const existingTx = freshUser?.wallet?.transactions?.find(
      (tx) => tx?.prowlpayReference === ref || tx?.reference === (mpesaReceipt || ref)
    );
    return { user: freshUser, transaction: existingTx || null, deposit: freshDeposit || deposit };
  }

  inFlightDepositCredits.add(ref);
  try {
    const latestDeposit = (await getDepositByReference(ref)) || deposit;
    const user = await getUserByEmail(latestDeposit.user_email);
    if (!user) {
      return { user: null, transaction: null, deposit: latestDeposit };
    }

    const wallet = defaultWallet(user.wallet);
    const existingTx = wallet.transactions.find(
      (tx) =>
        tx?.prowlpayReference === ref ||
        (mpesaReceipt && tx?.reference === mpesaReceipt) ||
        tx?.reference === ref
    );

    if (latestDeposit.credited || existingTx) {
      const updatedDep =
        latestDeposit.status === "completed" && latestDeposit.credited
          ? latestDeposit
          : await updateDepositRecord(ref, {
              status: "completed",
              credited: true,
              mpesa_receipt: mpesaReceipt || latestDeposit.mpesa_receipt || null
            });
      return { user, transaction: existingTx || null, deposit: updatedDep || latestDeposit };
    }

    // Credit ONLY wallet_amount (not total_charged) to user's available balance
    const creditKes = Math.round((Number(latestDeposit.wallet_amount) + Number.EPSILON) * 100) / 100;
    const feeKes = Math.round((Number(latestDeposit.service_fee || 0) + Number.EPSILON) * 100) / 100;
    const chargedKes = Math.round((Number(latestDeposit.total_charged || creditKes) + Number.EPSILON) * 100) / 100;
    const receiptRef = mpesaReceipt || ref;
    const feeNote = `M-Pesa STK Push · Credited KES ${creditKes.toLocaleString("en-KE")} (Service fee KES ${feeKes.toLocaleString("en-KE")}, Total paid KES ${chargedKes.toLocaleString("en-KE")})`;

    const transaction = {
      id: `tx_${crypto.randomUUID()}`,
      reference: receiptRef,
      prowlpayReference: ref,
      type: "deposit",
      direction: "in",
      title: "Deposit from M-Pesa",
      amount: creditKes,
      serviceFee: feeKes,
      totalCharged: chargedKes,
      method: latestDeposit.method_name || "M-Pesa",
      category: "Deposit",
      note: latestDeposit.note ? `${latestDeposit.note} · ${feeNote}` : feeNote,
      status: "Completed",
      date: new Date().toISOString()
    };

    wallet.balance = Math.round((Number(wallet.balance || 0) + creditKes + Number.EPSILON) * 100) / 100;
    wallet.transactions = [transaction, ...wallet.transactions].slice(0, 120);

    const savedUser = await saveUser({ ...user, wallet });
    const updatedDeposit = await updateDepositRecord(ref, {
      status: "completed",
      credited: true,
      mpesa_receipt: mpesaReceipt || null,
      failure_reason: null
    });

    return {
      user: savedUser,
      transaction,
      deposit: updatedDeposit || { ...latestDeposit, status: "completed", credited: true, mpesa_receipt: mpesaReceipt || null }
    };
  } finally {
    inFlightDepositCredits.delete(ref);
  }
}

app.get("/api/prowlpay/config", (_req, res) => {
  return res.json({
    ok: true,
    ...getPublicProwlpayConfig()
  });
});

app.post("/api/prowlpay/stk-push", requireWalletAuth, stkLimiter, async (req, res) => {
  try {
    const normalizedPhone = normalizeKenyanPhone(req.body?.phone);
    if (!normalizedPhone) {
      return res.status(400).json({
        ok: false,
        error: "Enter a valid Kenyan M-Pesa number (e.g. 0712345678 or 254712345678)."
      });
    }

    const breakdown = calculateDepositBreakdown(req.body?.amount);
    const email = normalizeEmail(req.walletAuth.email);
    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }

    const note = String(req.body?.note || "").trim().slice(0, 120);
    const methodName = String(req.body?.methodName || "M-Pesa").trim().slice(0, 60);
    const callbackUrl = `${req.protocol}://${req.get("host")}/api/prowlpay/callback`;

    const stk = await initiateStkPush({
      phone: normalizedPhone,
      amount: breakdown.totalStkAmount,
      callbackUrl
    });

    const deposit = await createDepositRecord({
      reference: stk.providerReference,
      user_id: user.id,
      user_email: email,
      phone: normalizedPhone,
      wallet_amount: breakdown.walletAmount,
      service_fee: breakdown.serviceFee,
      total_charged: breakdown.totalStkAmount,
      status: "pending",
      note,
      method_name: methodName,
      credited: false
    });

    return res.json({
      ok: true,
      reference: deposit.reference,
      providerReference: deposit.reference,
      phone: normalizedPhone,
      walletAmount: breakdown.walletAmount,
      serviceFee: breakdown.serviceFee,
      totalCharged: breakdown.totalStkAmount,
      feeRate: breakdown.feeRate,
      status: "pending"
    });
  } catch (err) {
    console.error("POST /api/prowlpay/stk-push failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Failed to initiate M-Pesa STK Push."
    });
  }
});

app.post("/api/prowlpay/callback", async (req, res) => {
  try {
    const body = req.body || {};
    const data = body.data || body;
    const reference = String(
      data?.provider_reference ||
        body.provider_reference ||
        data?.checkout_request_id ||
        data?.reference ||
        body.reference ||
        ""
    ).trim();

    if (!reference) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const deposit = await getDepositByReference(reference);
    if (!deposit) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const resultCode = data?.result_code ?? data?.ResultCode ?? body.result_code;
    const reason = String(
      data?.result_desc || data?.ResultDesc || data?.reason || data?.error_message || ""
    ).trim();
    const rawStatus = String(data?.status || body.status || data?.payment_status || "")
      .trim()
      .toUpperCase();
    const mpesaReceipt = String(
      data?.mpesa_receipt ||
        data?.mpesa_receipt_number ||
        data?.receipt_number ||
        data?.MpesaReceiptNumber ||
        body.mpesa_receipt ||
        ""
    ).trim();

    const isSuccess =
      rawStatus === "PAID" ||
      rawStatus === "COMPLETED" ||
      rawStatus === "SUCCESS" ||
      (resultCode !== undefined && resultCode !== null && String(resultCode) === "0");

    const isFailure =
      rawStatus === "FAILED" ||
      rawStatus === "CANCELLED" ||
      (resultCode !== undefined &&
        resultCode !== null &&
        String(resultCode) !== "0" &&
        String(resultCode) !== "");

    if (isSuccess) {
      await finalizeDepositCredit(deposit, { mpesaReceipt });
    } else if (isFailure && !deposit.credited) {
      await updateDepositRecord(reference, {
        status: "failed",
        failure_reason: reason || (rawStatus === "CANCELLED" ? "Payment cancelled by user." : "M-Pesa payment failed.")
      });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("POST /api/prowlpay/callback error:", err.message);
    return res.status(200).json({ ok: true });
  }
});

app.get("/api/prowlpay/status/:reference", requireWalletAuth, async (req, res) => {
  try {
    const reference = String(req.params.reference || "").trim();
    if (!reference) {
      return res.status(400).json({ ok: false, error: "Reference is required." });
    }

    const deposit = await getDepositByReference(reference);
    if (!deposit) {
      return res.status(404).json({ ok: false, error: "Deposit record not found." });
    }

    const authEmail = normalizeEmail(req.walletAuth.email);
    if (normalizeEmail(deposit.user_email) !== authEmail) {
      return res.status(403).json({ ok: false, error: "Not authorized to view this deposit." });
    }

    if (deposit.status === "completed" && deposit.credited) {
      const user = await getUserByEmail(authEmail);
      const tx = user?.wallet?.transactions?.find(
        (item) => item?.prowlpayReference === reference || item?.reference === (deposit.mpesa_receipt || reference)
      );
      return res.json({
        ok: true,
        status: "completed",
        mpesaReceipt: deposit.mpesa_receipt || reference,
        deposit,
        user,
        transaction: tx || null
      });
    }

    if (deposit.status === "failed") {
      return res.json({
        ok: true,
        status: "failed",
        reason: deposit.failure_reason || "M-Pesa payment was cancelled or failed.",
        deposit
      });
    }

    // Still pending -> poll ProwlPay directly
    const live = await getStkPushStatus(reference);
    const liveStatus = String(live.status || "PENDING").toUpperCase();

    if (liveStatus === "PAID" || liveStatus === "COMPLETED" || liveStatus === "SUCCESS") {
      const result = await finalizeDepositCredit(deposit, { mpesaReceipt: live.mpesaReceipt || "" });
      return res.json({
        ok: true,
        status: "completed",
        mpesaReceipt: live.mpesaReceipt || reference,
        deposit: result.deposit,
        user: result.user,
        transaction: result.transaction
      });
    }

    if (liveStatus === "FAILED" || liveStatus === "CANCELLED") {
      const reason =
        live.reason ||
        (liveStatus === "CANCELLED"
          ? "You cancelled the M-Pesa prompt on your phone."
          : "M-Pesa payment failed. Please try again.");
      const updated = await updateDepositRecord(reference, {
        status: "failed",
        failure_reason: reason
      });
      return res.json({
        ok: true,
        status: "failed",
        reason,
        deposit: updated || { ...deposit, status: "failed", failure_reason: reason }
      });
    }

    return res.json({
      ok: true,
      status: "pending",
      deposit
    });
  } catch (err) {
    console.error("GET /api/prowlpay/status failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Failed to check M-Pesa deposit status."
    });
  }
});

/* ---------- Legacy alias routes (kept for backwards compatibility) ---------- */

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
