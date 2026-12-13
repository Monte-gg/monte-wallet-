import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} from "@simplewebauthn/server";
import {
  creditWalletDeposit,
  createChama,
  createDepositRecord,
  deleteUserByEmail,
  findChamaByContributionReference,
  findPublicReceiptByReference,
  getChamaById,
  getDepositByReference,
  getStorageMode,
  getUserByEmail,
  getUserByIdentifier,
  getUserByReferralCode,
  listChamas,
  migrateUserEmailReferences,
  normalizePhoneDigits,
  reserveWalletWithdrawal,
  saveUser,
  syncWalletUser,
  transferWalletFunds,
  updateChama,
  updateWalletWithdrawal,
  updateDepositRecord
} from "./store.js";
import {
  calculateDepositBreakdown,
  getPublicProwlpayConfig,
  getProwlpayTransferFee,
  getProwlpayTransferStatus,
  getStkPushStatus,
  initiateProwlpayTransfer,
  initiateStkPush,
  MIN_MPESA_DEPOSIT_KES,
  MIN_MPESA_WITHDRAWAL_KES,
  isProwlpayConfigured,
  normalizeKenyanPhone
} from "./prowlpay.js";
import {
  isBrevoConfigured,
  sendAccountDeletedEmail,
  sendBillReminderEmail,
  sendDepositConfirmationEmail,
  sendEmailChangedEmail,
  sendLoginAlertEmail,
  sendPinResetEmail,
  sendSecurityCodeEmail,
  sendSupportTicketEmail,
  sendWithdrawalAlertEmail,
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

const withdrawLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many withdrawal attempts. Please wait before trying again." }
});
const withdrawalLocks = new Map();
const withdrawalAlertSent = new Set();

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

function eatDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function hasWithdrawalToday(user, now = new Date()) {
  const today = eatDateKey(now);
  return (user?.wallet?.transactions || []).some((item) => {
    if (item?.type !== "withdrawal" || item?.payoutProvider !== "prowlpay") return false;
    if (!["PROCESSING", "COMPLETED"].includes(String(item.status || "").toUpperCase())) return false;
    return eatDateKey(item.date || item.createdAt) === today;
  });
}

async function getWithdrawalFeeQuote(user, amount) {
  const scheduledQuote = await getProwlpayTransferFee(amount);
  if (hasWithdrawalToday(user)) return { ...scheduledQuote, fee: scheduledQuote.fee, freeDailyWithdrawal: false };
  return { ...scheduledQuote, fee: 0, total: amount, freeDailyWithdrawal: true };
}

async function withWithdrawalLock(email, task) {
  const key = normalizeEmail(email);
  const previous = withdrawalLocks.get(key) || Promise.resolve();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => {}).then(() => held);
  withdrawalLocks.set(key, queued);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (withdrawalLocks.get(key) === queued) withdrawalLocks.delete(key);
  }
}

function signToken(payload) {
  const data = Buffer.from(
    JSON.stringify({ ...payload, sessionVersion: Number(payload.sessionVersion) || 0, exp: Number(payload.exp) || Date.now() + 30 * 24 * 60 * 60 * 1000 })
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

function verifySessionToken(token) {
  const claims = verifyToken(token);
  // Scoped tokens (e.g. 2FA login challenges) must never act as sessions.
  if (!claims || claims.scope) return null;
  return claims;
}

async function requireWalletAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const claims = verifySessionToken(token);
  if (!claims) {
    return res.status(401).json({ ok: false, error: "Authentication required. Please log in." });
  }
  try {
    const user = await getUserByEmail(normalizeEmail(claims.email));
    if (!user || Number(claims.sessionVersion || 0) !== Number(user.wallet?.sessionVersion || 0)) {
      return res.status(401).json({ ok: false, error: "This session has ended. Please log in again." });
    }
    req.walletAuth = claims;
    return next();
  } catch (err) {
    console.error("Wallet session validation failed:", err.message);
    return res.status(503).json({ ok: false, error: "Could not verify your wallet session right now." });
  }
}

const depositLinkSecret = crypto
  .createHmac("sha256", TOKEN_SECRET)
  .update("monte-wallet-deposit-link-v1")
  .digest();

function createDepositLinkToken({ email, fullName, amount, note }) {
  const claims = JSON.stringify({
    scope: "deposit-link",
    id: crypto.randomUUID(),
    email: normalizeEmail(email),
    fullName: String(fullName || "Monte Wallet user").slice(0, 80),
    amount: Number(amount),
    note: String(note || "").slice(0, 80),
    exp: Date.now() + 30 * 24 * 60 * 60 * 1000
  });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", depositLinkSecret, iv);
  const ciphertext = Buffer.concat([cipher.update(claims, "utf8"), cipher.final()]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function verifyDepositLinkToken(token) {
  const [encodedIv, encodedTag, encodedCiphertext, extra] = String(token || "").split(".");
  if (!encodedIv || !encodedTag || !encodedCiphertext || extra) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", depositLinkSecret, Buffer.from(encodedIv, "base64url"));
    decipher.setAuthTag(Buffer.from(encodedTag, "base64url"));
    const claims = JSON.parse(Buffer.concat([
      decipher.update(Buffer.from(encodedCiphertext, "base64url")),
      decipher.final()
    ]).toString("utf8"));
    if (claims.scope !== "deposit-link" || !claims.id || !EMAIL_RE.test(claims.email) ||
        !Number.isInteger(claims.amount) || claims.amount < MIN_MPESA_DEPOSIT_KES ||
        !claims.exp || Date.now() > claims.exp) return null;
    return claims;
  } catch {
    return null;
  }
}

function defaultWallet(wallet = {}, phone = "") {
  const methods = Array.isArray(wallet.methods)
    ? wallet.methods.filter((method) => method?.type === "mpesa")
    : [];
  if (!methods.length && normalizeKenyanPhone(phone)) {
    methods.push({
      id: `method_${crypto.randomUUID()}`,
      type: "mpesa",
      name: "M-Pesa",
      detail: String(phone).trim(),
      isDefault: true
    });
  }
  if (methods.length && !methods.some((method) => method.isDefault)) {
    methods[0].isDefault = true;
  }

  return {
    balance: Number(wallet.balance) || 0,
    _serverVersion:
      Number.isSafeInteger(Number(wallet._serverVersion)) && Number(wallet._serverVersion) >= 0
        ? Number(wallet._serverVersion)
        : 0,
    billsBudget: Number(wallet.billsBudget) || 0,
    autoSavePercent: Math.max(0, Math.min(50, Number(wallet.autoSavePercent) || 0)),
    autoLockMinutes: [0, 1, 5, 15].includes(Number(wallet.autoLockMinutes)) ? Number(wallet.autoLockMinutes) : 5,
    sessionVersion: Math.max(0, Number(wallet.sessionVersion) || 0),
    loginHistory: Array.isArray(wallet.loginHistory) ? wallet.loginHistory.slice(0, 10) : [],
    emailAlerts: {
      loginAlerts: wallet.emailAlerts?.loginAlerts !== false,
      depositConfirmations: wallet.emailAlerts?.depositConfirmations !== false,
      withdrawalAlerts: wallet.emailAlerts?.withdrawalAlerts !== false,
      billDueReminders: wallet.emailAlerts?.billDueReminders !== false
    },
    roundUpSavings: {
      enabled: wallet.roundUpSavings?.enabled === true,
      step: [50, 100].includes(Number(wallet.roundUpSavings?.step)) ? Number(wallet.roundUpSavings.step) : 50,
      goalId: String(wallet.roundUpSavings?.goalId || "")
    },
    billReminderSent: wallet.billReminderSent && typeof wallet.billReminderSent === "object" ? wallet.billReminderSent : {},
    currency: wallet.currency || "KES",
    lowBalanceThreshold: Number(wallet.lowBalanceThreshold ?? 500),
    alertsEnabled: wallet.alertsEnabled !== false,
    referralCode: String(wallet.referralCode || "").trim().toUpperCase(),
    referredBy: String(wallet.referredBy || "").trim().toUpperCase(),
    referralCount: Math.max(0, Number(wallet.referralCount) || 0),
    notifications: Array.isArray(wallet.notifications) ? wallet.notifications.slice(0, 100) : [],
    methods,
    bills: Array.isArray(wallet.bills) ? wallet.bills : [],
    goals: Array.isArray(wallet.goals) ? wallet.goals : [],
    transactions: Array.isArray(wallet.transactions) ? wallet.transactions.slice(0, 120) : [],
    _meta:
      wallet._meta && typeof wallet._meta === "object" && !Array.isArray(wallet._meta)
        ? wallet._meta
        : {}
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

function makeReferralCode(userId) {
  return `MW${crypto.createHash("sha256").update(String(userId)).digest("hex").slice(0, 10).toUpperCase()}`;
}

async function attachReferral(user, rawCode) {
  user.wallet.referralCode = makeReferralCode(user.id);
  const code = String(rawCode || "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{4,32}$/.test(code)) return user;
  const referrer = await getUserByReferralCode(code);
  if (!referrer || referrer.id === user.id || referrer.email === user.email) return user;
  user.wallet.referredBy = code;
  return user;
}

async function incrementReferralCount(code, newUser) {
  if (!code) return;
  try {
    const referrer = await getUserByReferralCode(code);
    if (!referrer || referrer.id === newUser.id || referrer.email === newUser.email) return;
    referrer.wallet = defaultWallet(referrer.wallet, referrer.phone);
    referrer.wallet.referralCount = Math.max(0, Number(referrer.wallet.referralCount) || 0) + 1;
    await saveUser(referrer);
  } catch (err) {
    console.warn("Could not update referral counter:", err.message);
  }
}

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
      wallet: defaultWallet({}, phone)
    };

    await attachReferral(user, req.body?.referralCode);

    const saved = await saveUser(user);
    await incrementReferralCount(saved.wallet?.referredBy, saved);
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
      wallet: defaultWallet({}, phone)
    };

    await attachReferral(user, req.body?.referralCode);

    const saved = await saveUser(user);
    await incrementReferralCount(saved.wallet?.referredBy, saved);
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

    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    if (security.email2fa.enabled) {
      const code = issueSecurityOtp(user.email, "login");
      sendSecurityCodeEmail({ email: user.email, name: user.fullName, code, purpose: "login" }).catch(() => {});
      const twoFactorToken = signToken({
        scope: "2fa-login",
        email: user.email,
        sessionVersion: Number(user.wallet?.sessionVersion) || 0,
        exp: Date.now() + OTP_TTL_MS
      });
      return res.json({ ok: true, requiresTwoFactor: true, twoFactorToken });
    }

    user.wallet = defaultWallet(user.wallet, user.phone);
    const timestamp = new Date().toISOString();
    const userAgent = String(req.get("user-agent") || "Browser").replace(/[\r\n]/g, " ").slice(0, 120);
    user.wallet.loginHistory = [{ id: `login_${crypto.randomUUID()}`, timestamp, device: userAgent }, ...(user.wallet.loginHistory || [])].slice(0, 10);
    const saved = await saveUser(user);
    const token = signToken({ id: saved.id, email: saved.email, sessionVersion: saved.wallet.sessionVersion });
    if (saved.wallet.emailAlerts.loginAlerts) sendLoginAlertEmail({ email: saved.email, name: saved.fullName, timestamp }).catch(() => {});
    return res.json({ ok: true, token, user: saved });
  } catch (err) {
    console.error("POST /api/wallet/login failed:", err);
    return res.status(500).json({ ok: false, error: "Could not log in right now." });
  }
});

app.post("/api/wallet/verify-pin", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const pinHash = String(req.body?.pinHash || "").trim();
    if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect PIN." });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /api/wallet/verify-pin failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not verify PIN." });
  }
});

app.post("/api/wallet/logout-all", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    user.wallet = defaultWallet(user.wallet, user.phone);
    user.wallet.sessionVersion += 1;
    const saved = await saveUser(user);
    return res.json({ ok: true, user: saved });
  } catch (err) {
    console.error("POST /api/wallet/logout-all failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not end your other sessions." });
  }
});

/* ---------- Account Security: 2FA, passkeys, withdrawal limit & freeze ---------- */

const securityOtps = new Map(); // email -> { hash, expiresAt, attempts, purpose }
const passkeyChallenges = new Map(); // key -> { challenge, rpId, expiresAt }
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_SECRET = (process.env.OTP_SECRET || TOKEN_SECRET || "monte-otp").trim();
const WEBAUTHN_RP_NAME = "Monte Wallet";
const WEBAUTHN_RP_IDS = String(process.env.WEBAUTHN_RP_IDS || "monte-gg.github.io,localhost,127.0.0.1")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const WEBAUTHN_ORIGINS = String(
  process.env.WEBAUTHN_ORIGINS ||
    "https://monte-gg.github.io,http://localhost:8899,http://localhost:3000,http://127.0.0.1:8899,http://127.0.0.1:3000"
)
  .split(",")
  .map((item) => item.trim().replace(/\/+$/, ""))
  .filter(Boolean);

function getSecurityMeta(wallet) {
  const security = wallet?._meta?.security;
  return security && typeof security === "object" && !Array.isArray(security) ? security : {};
}

function ensureSecurityMeta(user) {
  if (!user.wallet || typeof user.wallet !== "object") user.wallet = {};
  if (!user.wallet._meta || typeof user.wallet._meta !== "object") user.wallet._meta = {};
  if (!user.wallet._meta.security || typeof user.wallet._meta.security !== "object") {
    user.wallet._meta.security = {};
  }
  return user.wallet._meta.security;
}

function normalizeSecurityMeta(security) {
  const meta = security && typeof security === "object" ? security : {};
  const passkeys = Array.isArray(meta.passkeys)
    ? meta.passkeys
        .filter((item) => item && typeof item === "object" && item.id)
        .map((item) => ({
          id: String(item.id),
          publicKey: String(item.publicKey || ""),
          counter: Math.max(0, Number(item.counter) || 0),
          deviceName: String(item.deviceName || "Passkey").slice(0, 60),
          transports: Array.isArray(item.transports) ? item.transports.map(String).slice(0, 8) : [],
          createdAt: String(item.createdAt || "")
        }))
    : [];
  const limit = Number(meta.withdrawalLimitKes);
  return {
    email2fa: {
      enabled: meta.email2fa?.enabled === true,
      updatedAt: String(meta.email2fa?.updatedAt || "")
    },
    passkeys,
    withdrawalLimitKes:
      meta.withdrawalLimitKes === null || meta.withdrawalLimitKes === undefined || meta.withdrawalLimitKes === ""
        ? null
        : Number.isFinite(limit) && limit > 0
          ? Math.floor(limit)
          : null,
    frozen: meta.frozen === true,
    frozenAt: String(meta.frozenAt || "")
  };
}

async function saveSecurityMeta(user, patch = {}) {
  const security = { ...getSecurityMeta(user.wallet), ...patch };
  ensureSecurityMeta(user);
  user.wallet._meta.security = normalizeSecurityMeta(security);
  return saveUser(user);
}

function hashOtp(code) {
  return crypto.createHash("sha256").update(`${OTP_SECRET}:${code}`).digest("hex");
}

function issueSecurityOtp(email, purpose = "security") {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  securityOtps.set(normalizeEmail(email), {
    hash: hashOtp(code),
    expiresAt: Date.now() + OTP_TTL_MS,
    attempts: 0,
    purpose
  });
  return code;
}

function consumeSecurityOtp(email, code, purpose = "security") {
  const key = normalizeEmail(email);
  const record = securityOtps.get(key);
  if (!record) return false;
  if (record.expiresAt < Date.now() || record.attempts >= OTP_MAX_ATTEMPTS) {
    securityOtps.delete(key);
    return false;
  }
  if (record.purpose !== purpose || !safeEqual(record.hash, hashOtp(String(code || "")))) {
    record.attempts += 1;
    return false;
  }
  securityOtps.delete(key);
  return true;
}

function requestAuthEmail(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const claims = verifySessionToken(token);
  return claims?.email ? normalizeEmail(claims.email) : "";
}

function pickRpId(hint) {
  const candidate = String(hint || "").trim().toLowerCase();
  return WEBAUTHN_RP_IDS.includes(candidate) ? candidate : WEBAUTHN_RP_IDS[0];
}

const b64urlToBuffer = (value) =>
  Buffer.from(String(value || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
const bufferToB64url = (value) => Buffer.from(value).toString("base64url");

function dailyWithdrawalTotalKes(user) {
  const today = eatDateKey(new Date());
  return (user?.wallet?.transactions || [])
    .filter((item) => {
      if (item?.type !== "withdrawal") return false;
      if (!["PROCESSING", "COMPLETED"].includes(String(item.status || "").toUpperCase())) return false;
      return eatDateKey(item.date || item.createdAt) === today;
    })
    .reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
}

function securityPayoutBlock(user, amount) {
  const security = normalizeSecurityMeta(getSecurityMeta(user?.wallet));
  if (security.frozen) {
    return { status: 403, code: "WALLET_FROZEN", error: "This wallet is frozen. Unfreeze it in Security settings to send money." };
  }
  if (Number.isFinite(security.withdrawalLimitKes) && security.withdrawalLimitKes > 0) {
    const projected = dailyWithdrawalTotalKes(user) + Number(amount || 0);
    if (projected > security.withdrawalLimitKes) {
      return {
        status: 429,
        code: "DAILY_LIMIT",
        error: `Daily M-Pesa withdrawal limit of KSH. ${security.withdrawalLimitKes.toLocaleString("en-KE")} reached (KSH. ${dailyWithdrawalTotalKes(user).toLocaleString("en-KE")} already sent today).`
      };
    }
  }
  return null;
}

app.post("/api/security/2fa/toggle", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const user = await getUserByEmail(email);
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const pinHash = String(req.body?.pinHash || "").trim();
    if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect PIN." });
    }
    const enabled = req.body?.enabled === true;
    if (enabled && !isBrevoConfigured()) {
      return res.status(503).json({ ok: false, error: "Email codes are not configured on the server yet, so 2-Step Verification cannot be enabled." });
    }
    const current = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    const saved = await saveSecurityMeta(user, {
      email2fa: { enabled, updatedAt: new Date().toISOString() }
    });
    return res.json({ ok: true, user: saved, security: normalizeSecurityMeta(getSecurityMeta(saved.wallet)) });
  } catch (err) {
    console.error("POST /api/security/2fa/toggle failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not update two-step verification." });
  }
});

app.post("/api/security/2fa/send-code", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const code = issueSecurityOtp(user.email, "security");
    const mail = await sendSecurityCodeEmail({ email: user.email, name: user.fullName, code, purpose: "verification" });
    if (!mail?.ok && !isBrevoConfigured()) {
      return res.status(503).json({ ok: false, error: "Email is not configured on the server, so codes cannot be sent." });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /api/security/2fa/send-code failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not send the verification code." });
  }
});

app.post("/api/security/2fa/verify-code", async (req, res) => {
  try {
    const code = String(req.body?.code || "").trim();
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ ok: false, error: "Enter the 6-digit code from your email." });
    }
    const twoFactorToken = String(req.body?.twoFactorToken || "").trim();

    if (twoFactorToken) {
      const claims = verifyToken(twoFactorToken);
      if (!claims || claims.scope !== "2fa-login" || !claims.email || (claims.exp && Date.now() > claims.exp)) {
        return res.status(401).json({ ok: false, error: "That sign-in challenge expired. Please log in again." });
      }
      const user = await getUserByEmail(normalizeEmail(claims.email));
      if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
      if (!consumeSecurityOtp(user.email, code, "login")) {
        return res.status(401).json({ ok: false, error: "That code is incorrect or has expired." });
      }
      user.wallet = defaultWallet(user.wallet, user.phone);
      const timestamp = new Date().toISOString();
      const userAgent = String(req.get("user-agent") || "Browser").replace(/[\r\n]/g, " ").slice(0, 120);
      user.wallet.loginHistory = [{ id: `login_${crypto.randomUUID()}`, timestamp, device: userAgent }, ...(user.wallet.loginHistory || [])].slice(0, 10);
      const saved = await saveUser(user);
      const token = signToken({ id: saved.id, email: saved.email, sessionVersion: saved.wallet.sessionVersion });
      if (saved.wallet.emailAlerts.loginAlerts) {
        sendLoginAlertEmail({ email: saved.email, name: saved.fullName, timestamp }).catch(() => {});
      }
      return res.json({ ok: true, token, user: saved });
    }

    const email = requestAuthEmail(req);
    if (!email) return res.status(401).json({ ok: false, error: "Authentication required. Please log in." });
    const user = await getUserByEmail(email);
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    if (!consumeSecurityOtp(user.email, code, "security")) {
      return res.status(401).json({ ok: false, error: "That code is incorrect or has expired." });
    }
    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    security.email2fa = { ...security.email2fa, lastVerifiedAt: new Date().toISOString() };
    const saved = await saveSecurityMeta(user, { email2fa: security.email2fa });
    return res.json({ ok: true, user: saved });
  } catch (err) {
    console.error("POST /api/security/2fa/verify-code failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not verify the code." });
  }
});

app.post("/api/security/freeze", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const pinHash = String(req.body?.pinHash || "").trim();
    if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect PIN." });
    }
    const frozen = req.body?.frozen === true;
    const current = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    if (!frozen && current.frozen && current.email2fa.enabled) {
      const code = String(req.body?.code || "").trim();
      if (!code) {
        const otp = issueSecurityOtp(user.email, "security");
        sendSecurityCodeEmail({ email: user.email, name: user.fullName, code: otp, purpose: "verification" }).catch(() => {});
        return res.status(401).json({
          ok: false,
          requiresTwoFactor: true,
          error: "Two-step verification is on. We emailed you a 6-digit code — enter it to unfreeze."
        });
      }
      if (!consumeSecurityOtp(user.email, code, "security")) {
        return res.status(401).json({ ok: false, error: "That code is incorrect or has expired." });
      }
    }
    const saved = await saveSecurityMeta(user, {
      frozen,
      frozenAt: frozen ? new Date().toISOString() : ""
    });
    return res.json({ ok: true, user: saved, security: normalizeSecurityMeta(getSecurityMeta(saved.wallet)) });
  } catch (err) {
    console.error("POST /api/security/freeze failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not update the freeze setting." });
  }
});

app.post("/api/security/withdrawal-limit", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const pinHash = String(req.body?.pinHash || "").trim();
    if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect PIN." });
    }
    const raw = req.body?.limitKes;
    const limit =
      raw === null || raw === undefined || raw === "" || raw === "unlimited" || Number(raw) === 0
        ? null
        : Math.floor(Number(raw));
    if (limit !== null && (!Number.isFinite(limit) || limit < 10 || limit > 1_000_000)) {
      return res.status(400).json({ ok: false, error: "Choose a limit of at least KSH. 10 or Unlimited." });
    }
    const saved = await saveSecurityMeta(user, { withdrawalLimitKes: limit });
    return res.json({ ok: true, user: saved, security: normalizeSecurityMeta(getSecurityMeta(saved.wallet)) });
  } catch (err) {
    console.error("POST /api/security/withdrawal-limit failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not update the withdrawal limit." });
  }
});

/* ---------- Passkeys (WebAuthn) ---------- */

app.post("/api/security/passkey/register-options", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const user = await getUserByEmail(email);
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const rpId = pickRpId(req.body?.rpId);
    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    const options = await generateRegistrationOptions({
      rpName: WEBAUTHN_RP_NAME,
      rpID: rpId,
      userName: user.email,
      userDisplayName: user.fullName || user.email,
      attestationType: "none",
      excludeCredentials: security.passkeys.map((item) => ({ id: item.id, transports: item.transports })),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred"
      }
    });
    passkeyChallenges.set(`reg:${email}`, {
      challenge: options.challenge,
      rpId,
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    return res.json({ ok: true, options });
  } catch (err) {
    console.error("POST /api/security/passkey/register-options failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not start passkey registration." });
  }
});

app.post("/api/security/passkey/register-verify", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const user = await getUserByEmail(email);
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const challenge = passkeyChallenges.get(`reg:${email}`);
    if (!challenge || challenge.expiresAt < Date.now()) {
      return res.status(400).json({ ok: false, error: "Passkey registration expired. Please try again." });
    }
    const verification = await verifyRegistrationResponse({
      response: req.body?.credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: WEBAUTHN_ORIGINS,
      expectedRPID: WEBAUTHN_RP_IDS
    });
    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ ok: false, error: "Passkey verification failed." });
    }
    const info = verification.registrationInfo;
    const credential = info.credential || info;
    if (!credential?.id || !credential?.publicKey) {
      return res.status(400).json({ ok: false, error: "Passkey verification failed." });
    }
    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    const entry = {
      id: String(credential.id),
      publicKey: bufferToB64url(credential.publicKey),
      counter: Math.max(0, Number(credential.counter) || 0),
      deviceName: String(req.body?.deviceName || "Passkey").trim().slice(0, 60) || "Passkey",
      transports: Array.isArray(credential.transports) ? credential.transports.map(String).slice(0, 8) : [],
      createdAt: new Date().toISOString()
    };
    security.passkeys = [...security.passkeys.filter((item) => item.id !== entry.id), entry].slice(-10);
    const saved = await saveSecurityMeta(user, { passkeys: security.passkeys });
    passkeyChallenges.delete(`reg:${email}`);
    return res.json({ ok: true, user: saved, security: normalizeSecurityMeta(getSecurityMeta(saved.wallet)) });
  } catch (err) {
    console.error("POST /api/security/passkey/register-verify failed:", err.message);
    return res.status(400).json({ ok: false, error: err.message || "Passkey verification failed." });
  }
});

async function resolveUserByIdentifier(identifier) {
  const raw = String(identifier || "").trim();
  if (!raw) return null;
  return raw.includes("@") ? getUserByEmail(normalizeEmail(raw)) : getUserByIdentifier(raw);
}

app.post("/api/security/passkey/auth-options", async (req, res) => {
  try {
    const identifier = String(req.body?.identifier || req.body?.email || "").trim();
    const user = identifier ? await resolveUserByIdentifier(identifier) : null;
    if (!user) return res.status(404).json({ ok: false, error: "No wallet found for that email or phone number." });
    const email = normalizeEmail(user.email);
    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    if (!security.passkeys.length) {
      return res.status(404).json({ ok: false, error: "No passkeys registered on this account." });
    }
    const rpId = pickRpId(req.body?.rpId);
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      userVerification: "preferred",
      allowCredentials: security.passkeys.map((item) => ({
        id: item.id,
        transports: item.transports
      }))
    });
    passkeyChallenges.set(`auth:${email}`, {
      challenge: options.challenge,
      rpId,
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    return res.json({ ok: true, options, email: user.email });
  } catch (err) {
    console.error("POST /api/security/passkey/auth-options failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not start passkey sign-in." });
  }
});

app.post("/api/security/passkey/auth-verify", async (req, res) => {
  try {
    const identifier = String(req.body?.identifier || req.body?.email || "").trim();
    const user = identifier ? await resolveUserByIdentifier(identifier) : null;
    if (!user) return res.status(404).json({ ok: false, error: "No wallet found for that email or phone number." });
    const email = normalizeEmail(user.email);
    const challenge = passkeyChallenges.get(`auth:${email}`);
    if (!challenge || challenge.expiresAt < Date.now()) {
      return res.status(400).json({ ok: false, error: "Passkey sign-in expired. Please try again." });
    }
    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    const credentialId = String(req.body?.credential?.id || "");
    const stored = security.passkeys.find((item) => item.id === credentialId);
    if (!stored) {
      return res.status(400).json({ ok: false, error: "That passkey is not registered on this account." });
    }
    const verification = await verifyAuthenticationResponse({
      response: req.body?.credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: WEBAUTHN_ORIGINS,
      expectedRPID: WEBAUTHN_RP_IDS,
      credential: {
        id: stored.id,
        publicKey: new Uint8Array(b64urlToBuffer(stored.publicKey)),
        counter: stored.counter,
        transports: stored.transports
      }
    });
    if (!verification.verified) {
      return res.status(401).json({ ok: false, error: "Passkey verification failed." });
    }
    const newCounter = Number(verification.authenticationInfo?.newCounter ?? stored.counter);
    stored.counter = Math.max(stored.counter, Number.isFinite(newCounter) ? newCounter : stored.counter);
    const saved = await saveSecurityMeta(user, { passkeys: security.passkeys });
    passkeyChallenges.delete(`auth:${email}`);
    user.wallet = defaultWallet(saved.wallet || user.wallet, user.phone);
    const timestamp = new Date().toISOString();
    const userAgent = String(req.get("user-agent") || "Browser").replace(/[\r\n]/g, " ").slice(0, 120);
    user.wallet.loginHistory = [{ id: `login_${crypto.randomUUID()}`, timestamp, device: userAgent }, ...(user.wallet.loginHistory || [])].slice(0, 10);
    const finalUser = await saveUser(user);
    const token = signToken({ id: finalUser.id, email: finalUser.email, sessionVersion: finalUser.wallet.sessionVersion });
    if (finalUser.wallet.emailAlerts.loginAlerts) {
      sendLoginAlertEmail({ email: finalUser.email, name: finalUser.fullName, timestamp }).catch(() => {});
    }
    return res.json({ ok: true, token, user: finalUser });
  } catch (err) {
    console.error("POST /api/security/passkey/auth-verify failed:", err.message);
    return res.status(400).json({ ok: false, error: err.message || "Passkey verification failed." });
  }
});

app.post("/api/security/passkey/remove", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const pinHash = String(req.body?.pinHash || "").trim();
    if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect PIN." });
    }
    const credentialId = String(req.body?.credentialId || "").trim();
    const security = normalizeSecurityMeta(getSecurityMeta(user.wallet));
    const remaining = security.passkeys.filter((item) => item.id !== credentialId);
    if (remaining.length === security.passkeys.length) {
      return res.status(404).json({ ok: false, error: "Passkey not found." });
    }
    const saved = await saveSecurityMeta(user, { passkeys: remaining });
    return res.json({ ok: true, user: saved, security: normalizeSecurityMeta(getSecurityMeta(saved.wallet)) });
  } catch (err) {
    console.error("POST /api/security/passkey/remove failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not remove the passkey." });
  }
});

app.post("/api/wallet/bill-reminders", requireWalletAuth, async (req, res) => {
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    user.wallet = defaultWallet(user.wallet, user.phone);
    if (!user.wallet.emailAlerts.billDueReminders) return res.json({ ok: true, sent: 0 });
    const eatNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Africa/Nairobi" }));
    const currentMonth = eatDateKey(eatNow).slice(0, 7);
    let sent = 0;
    for (const bill of user.wallet.bills) {
      if (!bill.active || bill.autoPay === false || bill.lastPaidMonth === currentMonth) continue;
      const dueDay = Math.min(Number(bill.dueDay) || 1, new Date(eatNow.getFullYear(), eatNow.getMonth() + 1, 0).getDate());
      const daysUntilDue = dueDay - eatNow.getDate();
      if (daysUntilDue < 0 || daysUntilDue > 2) continue;
      const key = `${currentMonth}:${bill.id}`;
      if (user.wallet.billReminderSent[key]) continue;
      user.wallet.billReminderSent[key] = new Date().toISOString();
      sent += 1;
      sendBillReminderEmail({ email: user.email, name: user.fullName, billName: bill.name, amount: bill.amount, daysUntilDue }).catch(() => {});
    }
    if (sent) await saveUser(user);
    return res.json({ ok: true, sent });
  } catch (err) {
    console.error("POST /api/wallet/bill-reminders failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not process bill reminders." });
  }
});

app.post("/api/wallet/goals/unlock", requireWalletAuth, async (req, res) => {
  const email = normalizeEmail(req.walletAuth.email);
  try {
    const goalId = String(req.body?.goalId || "").trim();
    const amount = Number(req.body?.amount);
    const pinHash = String(req.body?.pinHash || "").trim();
    let outcome;
    await withWithdrawalLock(email, async () => {
      const user = await getUserByEmail(email);
      if (!user) { outcome = { error: "not_found" }; return; }
      if (!pinHash || !safeEqual(pinHash, user.pinHash)) { outcome = { error: "pin" }; return; }
      const wallet = defaultWallet(user.wallet, user.phone);
      const goal = wallet.goals.find((item) => item.id === goalId);
      if (!goal) { outcome = { error: "goal" }; return; }
      const saved = Number(goal.saved || 0);
      if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) !== amount * 100 || amount > saved) { outcome = { error: "amount" }; return; }
      const timestamp = new Date().toISOString();
      const transaction = {
        id: `tx_${crypto.randomUUID()}`, reference: `MW-UNLOCK-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
        type: "transfer", direction: "internal", title: `Savings goal unlocked • ${goal.name}`,
        amount, method: "Savings goal", category: "Savings transfer", note: "PIN-protected savings returned to wallet.",
        status: "Completed", date: timestamp
      };
      goal.saved = Math.round((saved - amount) * 100) / 100;
      wallet.balance = Math.round((Number(wallet.balance || 0) + amount) * 100) / 100;
      wallet.transactions = [transaction, ...(wallet.transactions || [])].slice(0, 120);
      const updated = await syncWalletUser({ ...user, wallet }, user.email);
      outcome = { user: updated, transaction };
    });
    if (outcome?.error === "pin") return res.status(401).json({ ok: false, error: "Incorrect transaction PIN." });
    if (outcome?.error === "not_found") return res.status(404).json({ ok: false, error: "Wallet account not found." });
    if (outcome?.error === "goal") return res.status(404).json({ ok: false, error: "Savings goal not found." });
    if (outcome?.error === "amount") return res.status(400).json({ ok: false, error: "Enter an amount up to the savings available in this goal." });
    if (!outcome) return res.status(500).json({ ok: false, error: "Could not unlock savings." });
    return res.json({ ok: true, user: outcome.user, transaction: outcome.transaction });
  } catch (err) {
    console.error("POST /api/wallet/goals/unlock failed:", err.message);
    return res.status(err.status || 500).json({ ok: false, error: err.message || "Could not unlock savings." });
  }
});

app.post("/api/wallet/transfer", requireWalletAuth, async (req, res) => {
  const email = normalizeEmail(req.walletAuth.email);
  try {
    const recipientIdentifier = String(req.body?.recipientIdentifier || "").trim();
    const amount = Number(req.body?.amount);
    const pinHash = String(req.body?.pinHash || "").trim();
    const note = String(req.body?.note || "").trim().slice(0, 120);
    const transferRequestId = String(req.body?.requestId || "").trim();
    if (!recipientIdentifier) return res.status(400).json({ ok: false, error: "Enter the recipient email or phone number." });
    if (!Number.isInteger(amount) || amount < 10) return res.status(400).json({ ok: false, error: "Minimum Monte transfer is KSH. 10. Enter a whole KSH. amount." });
    let outcome;
    await withWithdrawalLock(email, async () => {
      const sender = await getUserByEmail(email);
      if (!sender) { outcome = { error: "not_found" }; return; }
      if (!pinHash || !safeEqual(pinHash, sender.pinHash)) { outcome = { error: "pin" }; return; }
      const recipient = await getUserByIdentifier(recipientIdentifier);
      if (!recipient) { outcome = { error: "recipient" }; return; }
      if (recipient.id === sender.id || normalizeEmail(recipient.email) === email) { outcome = { error: "self" }; return; }
      const balance = Number(sender.wallet?.balance || 0);
      if (balance < amount) { outcome = { error: "balance", balance }; return; }
      const reference = /^[A-Za-z0-9_-]{1,70}$/.test(transferRequestId)
        ? `MW-TX-${crypto.createHash("sha256").update(String(sender.id || email)).digest("hex").slice(0, 10)}-${transferRequestId}`
        : `MW-TX-${crypto.randomUUID()}`;
      const timestamp = new Date().toISOString();
      const senderReceipt = {
        id: `tx_${crypto.randomUUID()}`, reference, type: "transfer", direction: "out",
        title: `Sent to ${recipient.fullName || recipient.email}`, amount, serviceFee: 0,
        totalCharged: amount, method: "Monte Wallet", category: "Transfer", note,
        recipientEmail: recipient.email, status: "Completed", date: timestamp
      };
      const recipientReceipt = {
        id: `tx_${crypto.randomUUID()}`, reference, type: "receive", direction: "in",
        title: `Received from ${sender.fullName || sender.email}`, amount, serviceFee: 0,
        method: "Monte Wallet", category: "Transfer", note,
        senderEmail: sender.email, status: "Completed", date: timestamp
      };
      const saved = await transferWalletFunds({
        senderEmail: sender.email,
        recipientEmail: recipient.email,
        amount,
        senderTransaction: senderReceipt,
        recipientTransaction: recipientReceipt
      });
      outcome = { sender: saved.sender, recipient: saved.recipient, transaction: senderReceipt };
    });
    if (!outcome || outcome.error) {
      const errors = {
        not_found: [404, "Wallet account not found."], pin: [401, "Incorrect transaction PIN."],
        recipient: [404, "No Monte Wallet account found for that email or phone number."],
        self: [400, "You cannot send money to your own wallet."], balance: [409, "Insufficient wallet balance."]
      };
      const [status, message] = errors[outcome?.error] || [500, "Could not complete transfer."];
      return res.status(status).json({ ok: false, error: message, ...(outcome?.balance !== undefined ? { balance: outcome.balance } : {}) });
    }
    return res.json({ ok: true, user: outcome.sender, transaction: outcome.transaction, fee: 0, recipientName: outcome.recipient.fullName });
  } catch (err) {
    console.error("POST /api/wallet/transfer failed:", err.message);
    const message = err.code === "insufficient_balance"
      ? "Insufficient wallet balance. Refresh your wallet and try again."
      : err.code === "idempotency_conflict"
        ? "This transfer request key was already used for different details. Start a new transfer."
        : "Could not complete the transfer. If the balance changed, refresh and check your receipts.";
    return res.status(err.status || 500).json({ ok: false, error: message });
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
    const saved = await syncWalletUser(updated, user.email);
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
    if (
      (user.wallet?.transactions || []).some(
        (transaction) =>
          transaction?.type === "withdrawal" &&
          transaction?.payoutProvider === "prowlpay" &&
          String(transaction.status || "").toUpperCase() === "PROCESSING"
      )
    ) {
      return res.status(409).json({
        ok: false,
        error: "Wait for pending M-Pesa withdrawals to finish before deleting this account."
      });
    }

    const deleted = await deleteUserByEmail(email);
    if (!deleted) {
      return res.status(409).json({
        ok: false,
        error: "Account deletion was blocked because wallet records changed or a withdrawal is still processing."
      });
    }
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

    const nextPhone = req.body?.phone !== undefined ? String(req.body.phone).trim() : existing.phone || "";
    const updated = {
      ...existing,
      fullName: String(req.body?.fullName || existing.fullName).trim(),
      email: nextEmail,
      phone: nextPhone,
      country: req.body?.country !== undefined ? String(req.body.country).trim() : existing.country || "Kenya",
      avatar: req.body?.avatar !== undefined ? String(req.body.avatar) : existing.avatar || "",
      passwordHash: req.body?.passwordHash ? String(req.body.passwordHash).trim() : existing.passwordHash || "",
      pinHash: String(req.body?.pinHash || existing.pinHash).trim(),
      wallet: defaultWallet(req.body?.wallet || existing.wallet, nextPhone)
    };

    const saved = await syncWalletUser(updated, currentEmail);
    if (nextEmail !== currentEmail) {
      migrateUserEmailReferences(currentEmail, nextEmail).catch(() => {});
    }
    const token = nextEmail !== currentEmail ? signToken({ id: saved.id, email: saved.email, sessionVersion: saved.wallet.sessionVersion }) : undefined;
    return res.json({ ok: true, user: saved, ...(token ? { token } : {}) });
  } catch (err) {
    console.error("PUT /api/wallet/sync failed:", err);
    if (err.status === 409 && err.user) {
      return res.status(409).json({
        ok: false,
        error: "Wallet changed elsewhere. Your latest server balance has been returned.",
        user: err.user
      });
    }
    return res.status(500).json({ ok: false, error: "Failed to sync wallet." });
  }
});

app.post("/api/wallet/change-email", requireWalletAuth, async (req, res) => {
  try {
    const currentEmail = normalizeEmail(req.walletAuth.email);
    const existing = await getUserByEmail(currentEmail);
    if (!existing) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }

    const nextEmail = normalizeEmail(req.body?.newEmail || req.body?.email);
    const pinHash = String(req.body?.pinHash || "").trim();
    const otpCode = String(req.body?.otpCode || req.body?.code || "").trim();

    if (!EMAIL_RE.test(nextEmail)) {
      return res.status(400).json({ ok: false, error: "Please enter a valid new email address." });
    }
    if (nextEmail === currentEmail) {
      return res.status(400).json({ ok: false, error: "Please enter a different email address from your current one." });
    }

    const [localPart, domain] = nextEmail.split("@");
    if (DOMAIN_TYPOS[domain]) {
      return res.status(400).json({
        ok: false,
        error: `Did you mean ${localPart}@${DOMAIN_TYPOS[domain]}? Please check your email spelling.`
      });
    }
    if (DISPOSABLE_DOMAINS.has(domain)) {
      return res.status(400).json({
        ok: false,
        error: "Please use a permanent email address instead of a disposable inbox."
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
          error: `The email domain "${domain}" cannot receive mail. Please use a valid email address.`
        });
      }
    } catch (mxErr) {
      if (mxErr?.code === "ENOTFOUND" || mxErr?.code === "ENODATA") {
        return res.status(400).json({
          ok: false,
          error: `The email domain "${domain}" does not exist. Please check your email address.`
        });
      }
    }

    if (!pinHash || !safeEqual(pinHash, existing.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect 4-digit PIN." });
    }

    const security = normalizeSecurityMeta(getSecurityMeta(existing.wallet));
    if (security.email2fa?.enabled) {
      if (!/^\d{6}$/.test(otpCode)) {
        return res.status(401).json({
          ok: false,
          requireOtp: true,
          error: "2-Step Verification is enabled. Send and enter the 6-digit code from your current email."
        });
      }
      if (!consumeSecurityOtp(existing.email, otpCode, "security")) {
        return res.status(401).json({
          ok: false,
          requireOtp: true,
          error: "That 6-digit security code is incorrect or expired."
        });
      }
    }

    const conflict = await getUserByEmail(nextEmail);
    if (conflict && conflict.id !== existing.id) {
      return res.status(409).json({ ok: false, error: "Another Monte Wallet account already uses that email address." });
    }

    const updatedCandidate = {
      ...existing,
      email: nextEmail,
      wallet: defaultWallet(existing.wallet, existing.phone)
    };

    let saved;
    try {
      saved = await syncWalletUser(updatedCandidate, currentEmail);
    } catch (syncErr) {
      if (syncErr?.status === 503) {
        saved = await saveUser(updatedCandidate, currentEmail);
      } else {
        throw syncErr;
      }
    }

    const authOutcome = await migrateUserEmailReferences(currentEmail, nextEmail);
    const token = signToken({
      id: saved.id,
      email: saved.email,
      sessionVersion: saved.wallet?.sessionVersion
    });

    sendEmailChangedEmail({
      oldEmail: currentEmail,
      newEmail: nextEmail,
      name: saved.fullName
    }).catch(() => {});

    const isGoogleAccount = String(saved.authProvider || existing.authProvider || "").toLowerCase() === "google";
    const authNote = isGoogleAccount
      ? authOutcome.supabaseAuthUpdated
        ? "Your Monte Wallet and Supabase account emails were updated. Note: Google sign-in remained linked to your original Google account; log in anytime with your new email + 4-digit PIN."
        : "Your Monte Wallet email was updated! Because this account originally signed up with Google, log in using your new email (or phone) + 4-digit PIN."
      : "Your email address has been updated across your Monte Wallet account.";

    return res.json({
      ok: true,
      user: saved,
      token,
      isGoogleAccount,
      supabaseAuthUpdated: authOutcome.supabaseAuthUpdated,
      message: authNote
    });
  } catch (err) {
    console.error("POST /api/wallet/change-email failed:", err);
    return res.status(500).json({ ok: false, error: "Could not change email right now. Please try again." });
  }
});

app.post("/api/support/ticket", async (req, res) => {
  try {
    const authEmail = requestAuthEmail(req);
    const fromEmail = normalizeEmail(req.body?.email || authEmail);
    const fromName = String(req.body?.name || "Monte Wallet User").trim().slice(0, 80);
    const category = String(req.body?.category || "General").trim().slice(0, 60);
    const reference = String(req.body?.reference || "").trim().slice(0, 60);
    const message = String(req.body?.message || "").trim().slice(0, 2000);

    if (!EMAIL_RE.test(fromEmail)) {
      return res.status(400).json({ ok: false, error: "Please provide a valid reply email address." });
    }
    if (message.length < 8) {
      return res.status(400).json({ ok: false, error: "Please describe your issue or question (at least 8 characters)." });
    }

    const result = await sendSupportTicketEmail({
      fromEmail,
      fromName,
      category,
      reference,
      message
    });

    return res.json({
      ok: true,
      ticketId: result.ticketId,
      delivered: result.sent
    });
  } catch (err) {
    console.error("POST /api/support/ticket failed:", err);
    return res.status(500).json({ ok: false, error: "Could not submit support request right now." });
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

    const existingTx = (user.wallet?.transactions || []).find(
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
      let settledUser = existingTx ? await applyDepositAutoSave(user, existingTx, ref) : user;
      if (existingTx) settledUser = await applyDepositRoundUp(settledUser, existingTx, ref);
      return { user: settledUser, transaction: existingTx || null, deposit: updatedDep || latestDeposit };
    }

    // Credit only after the provider confirms payment; the Supabase RPC updates
    // the wallet and deposit ledger together to avoid races with withdrawals.
    const creditKes = Math.round((Number(latestDeposit.wallet_amount) + Number.EPSILON) * 100) / 100;
    const feeKes = Math.round((Number(latestDeposit.service_fee || 0) + Number.EPSILON) * 100) / 100;
    const chargedKes = Math.round((Number(latestDeposit.total_charged || creditKes) + Number.EPSILON) * 100) / 100;
    const receiptRef = mpesaReceipt || ref;
    const feeNote = `M-Pesa STK Push · Credited KSH. ${creditKes.toLocaleString("en-KE")} (Service fee KSH. ${feeKes.toLocaleString("en-KE")}, Total paid KSH. ${chargedKes.toLocaleString("en-KE")})`;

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

    const credited = await creditWalletDeposit({
      email: user.email,
      reference: ref,
      transaction,
      mpesaReceipt
    });

    const creditedUser = { ...user, wallet: credited.wallet };
    let savedUser = await applyDepositAutoSave(creditedUser, credited.transaction || transaction, ref);
    savedUser = await applyDepositRoundUp(savedUser, credited.transaction || transaction, ref);
    if (savedUser.wallet?.emailAlerts?.depositConfirmations) {
      sendDepositConfirmationEmail({
        email: savedUser.email,
        name: savedUser.fullName,
        amount: creditKes,
        fee: feeKes,
        reference: receiptRef,
        timestamp: new Date().toISOString()
      }).catch(() => {});
    }
    return {
      user: savedUser,
      transaction: savedUser.wallet.transactions.find((tx) => tx.prowlpayReference === ref) || credited.transaction || transaction,
      deposit: credited.deposit || { ...latestDeposit, status: "completed", credited: true }
    };
  } finally {
    inFlightDepositCredits.delete(ref);
  }
}

async function applyDepositAutoSave(user, depositTransaction, reference) {
  const wallet = user?.wallet || {};
  const percent = Math.max(0, Math.min(50, Number(wallet.autoSavePercent) || 0));
  if (!percent || !depositTransaction) return user;
  const alreadyApplied = (wallet.transactions || []).some((tx) => tx?.autoSaveDepositReference === reference);
  if (alreadyApplied) return user;
  const savedKes = Math.floor(Number(depositTransaction.amount || 0) * percent / 100);
  if (savedKes < 1) return user;
  const updatedTransactions = (wallet.transactions || []).map((tx) => tx.id === depositTransaction.id
    ? { ...tx, autoSavePercent: percent, autoSaveAmount: savedKes, note: `${tx.note || ""}${tx.note ? " · " : ""}Auto-Save ${percent}%: KSH. ${savedKes} locked to savings; KSH. ${Number(tx.amount || 0) - savedKes} remains available.` }
    : tx);
  const goals = Array.isArray(wallet.goals) ? [...wallet.goals] : [];
  let goal = goals[0];
  if (!goal) {
    goal = { id: `goal_${crypto.randomUUID()}`, name: "Auto-Save Vault", target: 0, saved: 0, createdAt: new Date().toISOString(), autoSave: true };
    goals.push(goal);
  }
  const amountSaved = Number(goal.saved || goal.currentAmount || 0) + savedKes;
  goal.saved = amountSaved;
  goal.currentAmount = amountSaved;
  const savingsReceipt = {
    id: `tx_${crypto.randomUUID()}`, reference: `MW-AUTOSAVE-${reference}`,
    type: "savings", direction: "internal", title: `Auto-Save · ${goal.name || "Savings goal"}`,
    amount: savedKes, method: "Monte Wallet", category: "Auto-Save",
    autoSavePercent: percent,
    note: `${percent}% of deposit ${reference} locked automatically.`,
    autoSaveDepositReference: reference, status: "Completed", date: new Date().toISOString()
  };
  const updatedWallet = {
    ...wallet,
    balance: Math.max(0, Number(wallet.balance || 0) - savedKes),
    goals,
    transactions: [savingsReceipt, ...updatedTransactions].slice(0, 120)
  };
  const updated = await syncWalletUser({ ...user, wallet: updatedWallet }, user.email);
  return updated;
}

async function applyDepositRoundUp(user, depositTransaction, reference) {
  const wallet = user?.wallet || {};
  const settings = wallet.roundUpSavings || {};
  if (!settings.enabled || !depositTransaction) return user;
  if ((wallet.transactions || []).some((tx) => tx?.roundUpDepositReference === reference)) return user;
  const goal = (wallet.goals || []).find((item) => item.id === settings.goalId);
  if (!goal) return user;
  const step = [50, 100].includes(Number(settings.step)) ? Number(settings.step) : 50;
  const cents = Math.round(Number(depositTransaction.amount || 0) * 100);
  const roundUpKes = (step - (cents / 100) % step) % step;
  if (roundUpKes <= 0 || Number(wallet.balance || 0) < roundUpKes) return user;
  goal.saved = Number(goal.saved || goal.currentAmount || 0) + roundUpKes;
  goal.currentAmount = goal.saved;
  const receipt = {
    id: `tx_${crypto.randomUUID()}`, reference: `MW-ROUNDUP-${reference}`,
    type: "savings", direction: "internal", title: `Round-Up · ${goal.name || "Savings goal"}`,
    amount: roundUpKes, method: "Monte Wallet", category: "Round-Up Auto-Save",
    note: `Rounded deposit ${reference} up to the nearest KSH. ${step}.`,
    roundUpDepositReference: reference, status: "Completed", date: new Date().toISOString()
  };
  const updated = await syncWalletUser({
    ...user,
    wallet: {
      ...wallet,
      balance: Math.round((Number(wallet.balance || 0) - roundUpKes) * 100) / 100,
      goals: wallet.goals,
      transactions: [receipt, ...(wallet.transactions || [])].slice(0, 120)
    }
  }, user.email);
  return updated;
}

function getWithdrawalStatus(providerStatus) {
  const status = String(providerStatus || "").trim().toUpperCase();
  if (["COMPLETED", "SUCCESS", "PAID"].includes(status)) return "COMPLETED";
  if (["FAILED", "REJECTED"].includes(status)) return "FAILED";
  return "PROCESSING";
}

async function saveWithdrawalStatus(user, transaction, providerResult, extraPatch = {}) {
  const status = getWithdrawalStatus(providerResult.status);
  const result = await updateWalletWithdrawal({
    email: user.email,
    transactionId: transaction.id,
    status,
    patch: {
      providerTransferId: providerResult.transferId || transaction.providerTransferId || null,
      providerReference: providerResult.providerReference || transaction.providerReference || null,
      providerStatus: providerResult.status,
      ...extraPatch
    }
  });
  if (!result?.ok) {
    throw new Error(`Could not update withdrawal receipt (${result?.error || "unknown error"}).`);
  }
  if (status === "COMPLETED" && user.wallet?.emailAlerts?.withdrawalAlerts !== false) {
    const alertKey = `${user.email}:${transaction.reference}`;
    if (!withdrawalAlertSent.has(alertKey)) {
      withdrawalAlertSent.add(alertKey);
      sendWithdrawalAlertEmail({
        email: user.email,
        name: user.fullName,
        amount: transaction.amount,
        fee: transaction.serviceFee,
        phone: transaction.phone,
        reference: transaction.reference,
        timestamp: new Date().toISOString()
      }).catch(() => {});
    }
  }
  return {
    status,
    user: { ...user, wallet: result.wallet },
    transaction: result.transaction
  };
}

async function refundRejectedWithdrawal(user, transaction, reason, providerStatus = "FAILED") {
  const result = await updateWalletWithdrawal({
    email: user.email,
    transactionId: transaction.id,
    status: "FAILED",
    patch: {
      failureReason: String(reason || "ProwlPay rejected the transfer."),
      providerStatus,
      refunded: true
    }
  });
  if (!result?.ok) {
    throw new Error(`Could not refund rejected withdrawal (${result?.error || "unknown error"}).`);
  }
  return {
    status: "FAILED",
    user: { ...user, wallet: result.wallet },
    transaction: result.transaction
  };
}

async function submitReservedWithdrawal(user, transaction) {
  const result = await initiateProwlpayTransfer({
    phone: transaction.phone,
    amount: transaction.amount,
    remarks: transaction.note,
    idempotencyKey: transaction.reference
  });
  return saveWithdrawalStatus(user, transaction, result);
}

app.get("/api/prowlpay/config", (_req, res) => {
  return res.json({
    ok: true,
    ...getPublicProwlpayConfig()
  });
});

app.post("/api/prowlpay/deposit-links", requireWalletAuth, async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!Number.isInteger(amount) || amount < MIN_MPESA_DEPOSIT_KES) {
    return res.status(400).json({ ok: false, error: `Minimum deposit request is KSH. ${MIN_MPESA_DEPOSIT_KES}. Enter a whole KSH. amount.` });
  }
  try {
    const user = await getUserByEmail(normalizeEmail(req.walletAuth.email));
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const token = createDepositLinkToken({
      email: user.email,
      fullName: user.fullName,
      amount,
      note: String(req.body?.note || "").trim().slice(0, 80)
    });
    const breakdown = calculateDepositBreakdown(amount);
    return res.json({ ok: true, token, amount: breakdown.walletAmount, serviceFee: breakdown.serviceFee, totalCharged: breakdown.totalStkAmount, expiresInDays: 30 });
  } catch (err) {
    console.error("POST /api/prowlpay/deposit-links failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not create deposit link." });
  }
});

app.get("/api/prowlpay/deposit-links/:token", (req, res) => {
  const claims = verifyDepositLinkToken(req.params.token);
  if (!claims) return res.status(404).json({ ok: false, error: "This payment link is invalid or has expired." });
  const breakdown = calculateDepositBreakdown(claims.amount);
  return res.json({ ok: true, recipientName: claims.fullName, amount: breakdown.walletAmount, serviceFee: breakdown.serviceFee, totalCharged: breakdown.totalStkAmount, note: claims.note, expiresAt: new Date(claims.exp).toISOString() });
});

app.post("/api/prowlpay/deposit-links/:token/stk-push", stkLimiter, async (req, res) => {
  const claims = verifyDepositLinkToken(req.params.token);
  if (!claims) return res.status(404).json({ ok: false, error: "This payment link is invalid or has expired." });
  try {
    const phone = normalizeKenyanPhone(req.body?.phone);
    if (!phone) return res.status(400).json({ ok: false, error: "Enter a valid Kenyan M-Pesa number." });
    const owner = await getUserByEmail(claims.email);
    if (!owner) return res.status(404).json({ ok: false, error: "The wallet receiving this payment could not be found." });
    const breakdown = calculateDepositBreakdown(claims.amount);
    const stk = await initiateStkPush({
      phone,
      amount: breakdown.totalStkAmount,
      reference: `MONTE-WALLET-LINK-${claims.id}-${crypto.randomUUID().toUpperCase()}`
    });
    const deposit = await createDepositRecord({
      reference: stk.providerReference,
      user_id: owner.id,
      user_email: owner.email,
      phone,
      wallet_amount: breakdown.walletAmount,
      service_fee: breakdown.serviceFee,
      total_charged: breakdown.totalStkAmount,
      status: "pending",
      note: `Payment link ${claims.id}${claims.note ? `: ${claims.note}` : ""}`,
      method_name: "M-Pesa Payment Link",
      credited: false
    });
    return res.json({ ok: true, reference: deposit.reference, amount: breakdown.walletAmount, serviceFee: breakdown.serviceFee, totalCharged: breakdown.totalStkAmount });
  } catch (err) {
    console.error("POST /api/prowlpay/deposit-links/:token/stk-push failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not send M-Pesa payment prompt." });
  }
});

app.get("/api/prowlpay/deposit-links/:token/status/:reference", async (req, res) => {
  const claims = verifyDepositLinkToken(req.params.token);
  if (!claims) return res.status(404).json({ ok: false, error: "This payment link is invalid or has expired." });
  try {
    const reference = String(req.params.reference || "").trim();
    const deposit = await getDepositByReference(reference);
    const linkNotePrefix = `Payment link ${claims.id}`;
    if (!deposit || normalizeEmail(deposit.user_email) !== claims.email ||
        !(deposit.note === linkNotePrefix || String(deposit.note || "").startsWith(`${linkNotePrefix}: `))) {
      return res.status(404).json({ ok: false, error: "Payment request not found." });
    }
    if (deposit.status === "completed" && deposit.credited) return res.json({ ok: true, status: "completed", mpesaReceipt: deposit.mpesa_receipt || reference });
    if (deposit.status === "failed") return res.json({ ok: true, status: "failed", reason: deposit.failure_reason || "M-Pesa payment failed." });
    const live = await getStkPushStatus(reference);
    const liveStatus = String(live.status || "PENDING").toUpperCase();
    if (["PAID", "COMPLETED", "SUCCESS"].includes(liveStatus)) {
      const result = await finalizeDepositCredit(deposit, { mpesaReceipt: live.mpesaReceipt || "" });
      return res.json({ ok: true, status: "completed", mpesaReceipt: result.deposit.mpesa_receipt || reference });
    }
    if (["FAILED", "CANCELLED"].includes(liveStatus)) {
      const reason = live.reason || (liveStatus === "CANCELLED" ? "Payment was cancelled." : "M-Pesa payment failed.");
      await updateDepositRecord(reference, { status: "failed", failure_reason: reason });
      return res.json({ ok: true, status: "failed", reason });
    }
    return res.json({ ok: true, status: "pending" });
  } catch (err) {
    console.error("GET /api/prowlpay/deposit-links status failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not check payment status." });
  }
});

app.get("/api/prowlpay/withdraw-fee", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const user = await getUserByEmail(email);
    if (!user) return res.status(404).json({ ok: false, error: "Wallet account not found." });
    const fee = await getWithdrawalFeeQuote(user, req.query.amount);
    return res.json({ ok: true, ...fee });
  } catch (err) {
    console.error("GET /api/prowlpay/withdraw-fee failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Could not calculate the M-Pesa withdrawal fee."
    });
  }
});

app.post("/api/prowlpay/withdraw", requireWalletAuth, withdrawLimiter, async (req, res) => {
  let user;
  let transaction;
  let reserved = false;
  const email = normalizeEmail(req.walletAuth.email);

  try {
    user = await getUserByEmail(email);
    if (!user) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }

    const pinHash = String(req.body?.pinHash || "").trim();
    if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
      return res.status(401).json({ ok: false, error: "Incorrect transaction PIN. Money was not moved." });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount < MIN_MPESA_WITHDRAWAL_KES) {
      return res.status(400).json({
        ok: false,
        error: `Minimum withdrawal is KSH. ${MIN_MPESA_WITHDRAWAL_KES}. Enter a whole KSH. amount.`
      });
    }

    const phone = normalizeKenyanPhone(req.body?.phone);
    if (!phone) {
      return res.status(400).json({
        ok: false,
        error: "Enter a valid Kenyan M-Pesa number."
      });
    }

    const method = (user.wallet?.methods || []).find(
      (item) => item?.type === "mpesa" && normalizeKenyanPhone(item.detail) === phone
    );
    if (!method) {
      return res.status(400).json({
        ok: false,
        error: "Choose a saved M-Pesa payment method to withdraw to."
      });
    }

    const clientRequestKey = String(req.get("Idempotency-Key") || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,65}$/.test(clientRequestKey)) {
      return res.status(400).json({ ok: false, error: "A valid withdrawal request key is required." });
    }
    const requestKey = `MW-${crypto.createHash("sha256")
      .update(String(user.id || email))
      .digest("hex")
      .slice(0, 10)}-${clientRequestKey}`;
    let feeQuote;
    let reservation;
    await withWithdrawalLock(email, async () => {
      user = await getUserByEmail(email);
      if (!user) {
        reservation = { ok: false, error: "wallet_not_found" };
        return;
      }
      if (!pinHash || !safeEqual(pinHash, user.pinHash)) {
        reservation = { ok: false, error: "invalid_pin" };
        return;
      }

      const existing = (user.wallet?.transactions || []).find(
        (item) => item?.type === "withdrawal" && item?.reference === requestKey
      );
      if (existing) {
        if (Number(existing.amount) !== amount || normalizeKenyanPhone(existing.phone) !== phone) {
          reservation = { ok: false, error: "idempotency_conflict" };
          return;
        }
        feeQuote = {
          fee: Number(existing.serviceFee || 0),
          total: Number(existing.totalCharged || 0),
          freeDailyWithdrawal: Boolean(existing.freeDailyWithdrawal)
        };
        transaction = existing;
      } else {
        const payoutBlock = securityPayoutBlock(user, amount);
        if (payoutBlock) {
          reservation = { ok: false, error: payoutBlock.code, block: payoutBlock };
          return;
        }
        feeQuote = await getWithdrawalFeeQuote(user, amount);
        transaction = {
          id: `tx_${crypto.randomUUID()}`,
          reference: requestKey,
          type: "withdrawal",
          direction: "out",
          payoutProvider: "prowlpay",
          title: `Withdrawal to ${method.name || "M-Pesa"}`,
          amount,
          serviceFee: feeQuote.fee,
          totalCharged: feeQuote.total,
          freeDailyWithdrawal: Boolean(feeQuote.freeDailyWithdrawal),
          method: method.name || "M-Pesa",
          category: "Withdrawal",
          phone,
          note: String(req.body?.note || "").trim().slice(0, 80),
          status: "Processing",
          date: new Date().toISOString()
        };
      }

      reservation = await reserveWalletWithdrawal({
        email,
        total: feeQuote.total,
        transaction
      });
      if (reservation?.ok) {
        transaction = reservation.transaction || transaction;
        user = { ...user, wallet: reservation.wallet };
      }
    });
    if (!reservation?.ok) {
      if (reservation?.block) {
        return res.status(reservation.block.status).json({
          ok: false,
          code: reservation.block.code,
          error: reservation.block.error
        });
      }
      if (reservation?.error === "insufficient_balance") {
        return res.status(409).json({
          ok: false,
          error: `Insufficient balance. You need KSH. ${feeQuote.total.toFixed(2)}${feeQuote.fee ? " including the ProwlPay fee" : ""}.`,
          balance: Number(reservation.balance || 0)
        });
      }
      if (reservation?.error === "insufficient_verified_balance") {
        return res.status(409).json({
          ok: false,
          error: "Only available funds backed by confirmed M-Pesa deposits can be withdrawn. Check your bills budget and savings goals.",
          balance: Number(reservation.balance || 0),
          cashableBalance: Number(reservation.cashableBalance || 0)
        });
      }
      if (reservation?.error === "wallet_not_found") {
        return res.status(404).json({ ok: false, error: "Wallet account not found." });
      }
      if (reservation?.error === "invalid_pin") {
        return res.status(401).json({ ok: false, error: "Incorrect transaction PIN. Money was not moved." });
      }
      if (reservation?.error === "idempotency_conflict") {
        return res.status(409).json({
          ok: false,
          error: "This withdrawal request key was already used for a different payment."
        });
      }
      return res.status(503).json({
        ok: false,
        error: "Could not safely reserve wallet funds for this withdrawal."
      });
    }

    reserved = true;
    transaction = reservation.transaction || transaction;
    user = { ...user, wallet: reservation.wallet };

    if (["COMPLETED", "FAILED"].includes(String(transaction.status).toUpperCase())) {
      return res.status(transaction.status.toUpperCase() === "FAILED" ? 409 : 200).json({
        ok: transaction.status.toUpperCase() !== "FAILED",
        status: transaction.status.toLowerCase(),
        error: transaction.failureReason || undefined,
        user,
        transaction
      });
    }

    if (reservation.duplicate && transaction.providerTransferId) {
      return res.status(202).json({
        ok: true,
        status: "processing",
        user,
        transaction
      });
    }

    const settled = await submitReservedWithdrawal(user, transaction);
    return res.status(settled.status === "COMPLETED" ? 200 : 202).json({
      ok: true,
      status: settled.status.toLowerCase(),
      user: settled.user,
      transaction: settled.transaction,
      amount: Number(transaction.amount),
      fee: Number(transaction.serviceFee),
      total: Number(transaction.totalCharged)
    });
  } catch (err) {
    console.error("POST /api/prowlpay/withdraw failed:", err.message);

    if (reserved && user && transaction && err.providerRejected) {
      try {
        const refunded = await refundRejectedWithdrawal(user, transaction, err.message);
        return res.status(err.statusCode || 502).json({
          ok: false,
          status: "failed",
          error: `${err.message} Your wallet has been refunded.`,
          user: refunded.user,
          transaction: refunded.transaction
        });
      } catch (refundErr) {
        console.error("ProwlPay rejected a withdrawal but wallet refund failed:", refundErr.message);
        return res.status(500).json({
          ok: false,
          status: "processing",
          reference: transaction.reference,
          error: "ProwlPay rejected this withdrawal, but the wallet refund could not be recorded. Contact support with the reference."
        });
      }
    }

    if (reserved && user && transaction) {
      try {
        const pending = await saveWithdrawalStatus(user, transaction, {
          status: "PROCESSING",
          transferId: transaction.providerTransferId,
          providerReference: transaction.providerReference
        }, { lastProviderError: String(err.message || "Transfer confirmation pending").slice(0, 160) });
        return res.status(202).json({
          ok: true,
          status: "processing",
          error: "ProwlPay has not confirmed the transfer yet. Funds remain reserved while the status is checked.",
          user: pending.user,
          transaction: pending.transaction
        });
      } catch (saveErr) {
        console.error("Could not save pending withdrawal state:", saveErr.message);
      }
    }

    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Could not submit the M-Pesa withdrawal."
    });
  }
});

function monthKeyNairobi(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}`;
}

function roundKes(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/* ---------- Automated Bill Pay (ProwlPay B2C to M-Pesa phone numbers only) ---------- */

app.post("/api/bills/pay", requireWalletAuth, withdrawLimiter, async (req, res) => {
  const email = normalizeEmail(req.walletAuth.email);

  try {
    const initial = await getUserByEmail(email);
    if (!initial) {
      return res.status(404).json({ ok: false, error: "Wallet account not found." });
    }

    const billId = String(req.body?.billId || "").trim();
    const bill = (initial.wallet?.bills || []).find((item) => String(item?.id) === billId);
    if (!bill) {
      return res.status(404).json({ ok: false, error: "Bill not found." });
    }
    if (bill.destinationType !== "mpesa") {
      return res.status(400).json({
        ok: false,
        error: "This bill is a manual tracker (Paybill/Till/Pochi/Bank). Pay it yourself, then mark it as paid."
      });
    }

    const phone = normalizeKenyanPhone(bill.recipientPhone);
    if (!phone) {
      return res.status(400).json({
        ok: false,
        error: "This bill has no valid Kenyan M-Pesa recipient number. Edit the bill to add one."
      });
    }

    const amount = Number(bill.amount);
    if (!Number.isInteger(amount) || amount < MIN_MPESA_WITHDRAWAL_KES) {
      return res.status(400).json({
        ok: false,
        error: `Automated bill pay requires a whole KSH. amount of at least ${MIN_MPESA_WITHDRAWAL_KES}.`
      });
    }

    const monthKey = monthKeyNairobi();
    const reference = `BILL-${String(bill.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}-${monthKey}`;

    const priorTx = (initial.wallet?.transactions || []).find(
      (item) => item?.type === "bill" && item?.reference === reference && String(item?.status || "").toUpperCase() !== "FAILED"
    );
    if (priorTx) {
      return res.json({
        ok: true,
        status: String(priorTx.status || "PROCESSING").toLowerCase(),
        alreadyPaid: String(priorTx.status || "").toUpperCase() === "COMPLETED",
        user: initial,
        transaction: priorTx
      });
    }

    const outcome = await withWithdrawalLock(email, async () => {
      const user = await getUserByEmail(email);
      if (!user) return { httpStatus: 404, ok: false, error: "Wallet account not found." };

      const freshBill = (user.wallet?.bills || []).find((item) => String(item?.id) === billId);
      if (!freshBill || freshBill.destinationType !== "mpesa") {
        return { httpStatus: 400, ok: false, error: "This bill is not payable via M-Pesa auto-pay." };
      }
      const freshPhone = normalizeKenyanPhone(freshBill.recipientPhone);
      if (!freshPhone) {
        return { httpStatus: 400, ok: false, error: "This bill has no valid M-Pesa recipient number." };
      }

      const existing = (user.wallet?.transactions || []).find(
        (item) => item?.type === "bill" && item?.reference === reference && String(item?.status || "").toUpperCase() !== "FAILED"
      );
      if (existing) {
        return {
          httpStatus: 200,
          ok: true,
          status: String(existing.status || "PROCESSING").toLowerCase(),
          alreadyPaid: String(existing.status || "").toUpperCase() === "COMPLETED",
          user,
          transaction: existing
        };
      }

      const payoutBlock = securityPayoutBlock(user, amount);
      if (payoutBlock) {
        return { httpStatus: payoutBlock.status, ok: false, code: payoutBlock.code, error: payoutBlock.error };
      }

      const feeQuote = await getProwlpayTransferFee(amount);
      const fee = roundKes(feeQuote?.fee || 0);
      const total = roundKes(amount + fee);
      const budget = roundKes(user.wallet?.billsBudget || 0);
      if (budget < total) {
        return {
          httpStatus: 409,
          ok: false,
          error: `Insufficient bills budget. This payment needs KSH. ${total.toFixed(2)} (bill KSH. ${amount.toFixed(2)} + ProwlPay fee KSH. ${fee.toFixed(2)}); your bills budget has KSH. ${budget.toFixed(2)}.`,
          billsBudget: budget,
          required: total
        };
      }

      const transaction = {
        id: `tx_${crypto.randomUUID()}`,
        reference,
        type: "bill",
        direction: "out",
        payoutProvider: "prowlpay",
        title: `Bill paid • ${freshBill.name || "Bill"}`,
        amount,
        serviceFee: fee,
        totalCharged: total,
        method: "M-Pesa",
        category: "Bill payment",
        phone: freshPhone,
        billId: String(freshBill.id),
        note: `ProwlPay B2C to ${freshPhone} · ${freshBill.name || "bill"}`,
        status: "PROCESSING",
        date: new Date().toISOString()
      };

      user.wallet = user.wallet || {};
      user.wallet.billsBudget = roundKes(budget - total);
      user.wallet.transactions = [transaction, ...(user.wallet.transactions || [])].slice(0, 120);
      let savedUser = await saveUser(user);

      try {
        const transfer = await initiateProwlpayTransfer({
          phone: freshPhone,
          amount,
          remarks: `Monte bill ${String(freshBill.name || "payment").slice(0, 40)}`,
          idempotencyKey: reference
        });
        const completed = String(transfer.status || "").toUpperCase() === "COMPLETED";
        const settledUser = await getUserByEmail(email);
        if (settledUser) {
          const settledBill = (settledUser.wallet?.bills || []).find((item) => String(item?.id) === billId);
          const settledTx = (settledUser.wallet?.transactions || []).find((item) => item?.id === transaction.id);
          if (settledTx) {
            settledTx.status = completed ? "COMPLETED" : "PROCESSING";
            settledTx.providerTransferId = transfer.transferId || "";
            settledTx.providerReference = transfer.providerReference || "";
          }
          if (completed && settledBill) settledBill.lastPaidMonth = monthKey;
          savedUser = await saveUser(settledUser);
        }
        transaction.status = completed ? "COMPLETED" : "PROCESSING";
        transaction.providerTransferId = transfer.transferId || "";
        transaction.providerReference = transfer.providerReference || "";
        if (completed) freshBill.lastPaidMonth = monthKey;
        return {
          httpStatus: completed ? 200 : 202,
          ok: true,
          status: completed ? "completed" : "processing",
          user: savedUser,
          transaction
        };
      } catch (transferErr) {
        if (transferErr.providerRejected) {
          const failedUser = await getUserByEmail(email);
          if (failedUser) {
            failedUser.wallet = failedUser.wallet || {};
            failedUser.wallet.billsBudget = roundKes(Number(failedUser.wallet.billsBudget || 0) + total);
            const failedTx = (failedUser.wallet.transactions || []).find((item) => item?.id === transaction.id);
            if (failedTx) {
              failedTx.status = "FAILED";
              failedTx.failureReason = String(transferErr.message || "ProwlPay rejected the transfer").slice(0, 200);
            }
            savedUser = await saveUser(failedUser);
          }
          return {
            httpStatus: 502,
            ok: false,
            status: "failed",
            error: `${transferErr.message} Your bills budget has been refunded.`,
            user: savedUser,
            transaction
          };
        }
        try {
          const pendingUser = await getUserByEmail(email);
          if (pendingUser) {
            const pendingTx = (pendingUser.wallet?.transactions || []).find((item) => item?.id === transaction.id);
            if (pendingTx) pendingTx.lastProviderError = String(transferErr.message || "confirmation pending").slice(0, 160);
            savedUser = await saveUser(pendingUser);
          }
        } catch (_) { /* keep reserved state */ }
        return {
          httpStatus: 202,
          ok: true,
          status: "processing",
          error: "ProwlPay has not confirmed the transfer yet. The amount stays reserved from your bills budget.",
          user: savedUser,
          transaction
        };
      }
    });

    return res.status(outcome.httpStatus || 500).json(outcome);
  } catch (err) {
    console.error("POST /api/bills/pay failed:", err.message);
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || "Could not pay this bill right now."
    });
  }
});

/* ---------- Chama & Groups (STK Push contributions + ProwlPay B2C payouts) ---------- */

const CHAMA_FREQUENCIES = new Set(["weekly", "monthly", "one_time"]);

function roundChama(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function publicChamaSummary(chama) {
  if (!chama) return null;
  const members = Array.isArray(chama.members) ? chama.members : [];
  const turnIndex = Math.min(
    Math.max(0, Number(chama.current_turn_index) || 0),
    Math.max(0, members.length - 1)
  );
  const recipient = members[turnIndex] || null;
  return {
    id: chama.id,
    name: chama.name,
    contributionAmount: Number(chama.contribution_amount) || 0,
    frequency: chama.frequency || "monthly",
    autoPayout: Boolean(chama.auto_payout),
    currentRound: Math.max(1, Number(chama.current_round) || 1),
    potBalance: roundChama(chama.pot_balance || 0),
    currentRecipientName: recipient?.name || "",
    members: members.map((member) => ({
      id: member.id,
      name: member.name,
      paidThisRound: Boolean(member.paidThisRound)
    }))
  };
}

function findChamaMember(chama, { memberId = "", phone = "" } = {}) {
  const members = Array.isArray(chama?.members) ? chama.members : [];
  const wantedId = String(memberId || "").trim();
  if (wantedId) {
    const byId = members.find((member) => String(member?.id) === wantedId);
    if (byId) return byId;
  }
  const wantedPhone = normalizeKenyanPhone(phone);
  if (wantedPhone) {
    return (
      members.find(
        (member) => normalizeKenyanPhone(member?.phone) === wantedPhone
      ) || null
    );
  }
  return null;
}

async function settleChamaContribution(chama, providerReference, { success, reason = "", mpesaReceipt = "" } = {}) {
  const ref = String(providerReference || "").trim();
  const history = Array.isArray(chama?.history) ? [...chama.history] : [];
  const pendingIndex = history.findIndex(
    (entry) =>
      String(entry?.providerReference || "") === ref &&
      entry?.type === "pending_contribution" &&
      String(entry?.status || "pending") === "pending"
  );
  if (pendingIndex === -1) {
    return { chama, duplicate: true };
  }

  const pending = history[pendingIndex];
  const now = new Date().toISOString();

  if (!success) {
    history[pendingIndex] = {
      ...pending,
      status: "failed",
      reason: reason || null,
      settled_at: now
    };
    const updated = await updateChama(chama.id, { history: history.slice(-100) });
    return { chama: updated || chama, duplicate: false, failed: true, reason };
  }

  const memberId = String(pending.memberId || "");
  const members = (Array.isArray(chama.members) ? chama.members : []).map((member) =>
    String(member?.id) === memberId && member?.paidThisRound !== true
      ? { ...member, paidThisRound: true }
      : member
  );
  const amount = roundChama(pending.amount || chama.contribution_amount || 0);
  const potBalance = roundChama(Number(chama.pot_balance || 0) + amount);

  history[pendingIndex] = {
    ...pending,
    type: "contribution",
    status: "completed",
    mpesaReceipt: mpesaReceipt || null,
    settled_at: now
  };

  const updated = await updateChama(chama.id, {
    members,
    pot_balance: potBalance,
    history: history.slice(-100)
  });

  const settled = updated || { ...chama, members, pot_balance: potBalance, history };

  const allPaid = members.length > 0 && members.every((member) => member?.paidThisRound === true);
  const expectedPot = roundChama(Number(chama.contribution_amount || 0) * members.length);
  if (chama.auto_payout && allPaid && potBalance >= expectedPot && potBalance >= MIN_MPESA_WITHDRAWAL_KES) {
    try {
      await payoutChamaPot(settled, { auto: true });
    } catch (payoutErr) {
      console.error("Chama auto-payout failed:", payoutErr.message);
    }
  }

  return { chama: settled, duplicate: false };
}

async function payoutChamaPot(chama, { auto = false } = {}) {
  const members = Array.isArray(chama?.members) ? chama.members : [];
  if (!members.length) {
    const err = new Error("This Chama has no members.");
    err.statusCode = 400;
    throw err;
  }
  const turnIndex = Math.min(
    Math.max(0, Number(chama.current_turn_index) || 0),
    members.length - 1
  );
  const recipient = members[turnIndex];
  const phone = normalizeKenyanPhone(recipient?.phone);
  const amount = roundChama(chama.pot_balance || 0);
  if (!phone) {
    const err = new Error("The current turn recipient has no valid M-Pesa number.");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isFinite(amount) || amount < MIN_MPESA_WITHDRAWAL_KES) {
    const err = new Error(`The Chama pot needs at least KSH. ${MIN_MPESA_WITHDRAWAL_KES} to pay out.`);
    err.statusCode = 400;
    throw err;
  }

  return withWithdrawalLock(normalizeEmail(chama.owner_email), async () => {
    const fresh = (await getChamaById(chama.id)) || chama;
    const freshMembers = Array.isArray(fresh.members) ? fresh.members : [];
    if (!freshMembers.length) {
      const err = new Error("This Chama has no members.");
      err.statusCode = 400;
      throw err;
    }
    const freshIndex = Math.min(
      Math.max(0, Number(fresh.current_turn_index) || 0),
      freshMembers.length - 1
    );
    const freshRecipient = freshMembers[freshIndex];
    const freshPhone = normalizeKenyanPhone(freshRecipient?.phone);
    const freshAmount = roundChama(fresh.pot_balance || 0);
    if (!freshPhone || freshAmount < MIN_MPESA_WITHDRAWAL_KES) {
      const err = new Error("The Chama pot is empty or the recipient is invalid. Nothing was sent.");
      err.statusCode = 409;
      throw err;
    }

    const feeQuote = await getProwlpayTransferFee(freshAmount);
    const idempotencyKey = `CHAMA-PAYOUT-${String(fresh.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}-R${Math.max(1, Number(fresh.current_round) || 1)}-T${freshIndex}`;
    const transfer = await initiateProwlpayTransfer({
      phone: freshPhone,
      amount: freshAmount,
      remarks: `Chama ${String(fresh.name || "").slice(0, 40)} round ${fresh.current_round || 1}`,
      idempotencyKey
    });

    const now = new Date().toISOString();
    const history = Array.isArray(fresh.history) ? [...fresh.history] : [];
    history.push({
      type: "payout",
      round: Math.max(1, Number(fresh.current_round) || 1),
      turnIndex: freshIndex,
      toName: freshRecipient?.name || "",
      toPhone: freshPhone,
      amount: freshAmount,
      fee: roundChama(feeQuote?.fee || 0),
      transferId: transfer.transferId || "",
      providerReference: transfer.providerReference || "",
      status: String(transfer.status || "").toUpperCase() || "UNKNOWN",
      auto: Boolean(auto),
      date: now
    });

    const nextMembers = freshMembers.map((member) => ({ ...member, paidThisRound: false }));
    const updated = await updateChama(fresh.id, {
      pot_balance: 0,
      members: nextMembers,
      history: history.slice(-100),
      current_round: Math.max(1, Number(fresh.current_round) || 1) + 1,
      current_turn_index: (freshIndex + 1) % freshMembers.length
    });

    return {
      ok: true,
      chama: updated,
      payout: {
        toName: freshRecipient?.name || "",
        toPhone: freshPhone,
        amount: freshAmount,
        fee: roundChama(feeQuote?.fee || 0),
        round: Math.max(1, Number(fresh.current_round) || 1),
        transferId: transfer.transferId || "",
        status: String(transfer.status || "").toUpperCase() || "UNKNOWN"
      }
    };
  });
}

app.get("/api/chamas", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const chamas = await listChamas(email);
    return res.json({ ok: true, chamas });
  } catch (err) {
    console.error("GET /api/chamas failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not load Chama groups." });
  }
});

app.post("/api/chamas", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const name = String(req.body?.name || "").trim();
    if (name.length < 2 || name.length > 60) {
      return res.status(400).json({ ok: false, error: "Give the Chama group a name (2–60 characters)." });
    }
    const contributionAmount = Math.round(Number(req.body?.contributionAmount));
    if (!Number.isInteger(contributionAmount) || contributionAmount < MIN_MPESA_DEPOSIT_KES) {
      return res.status(400).json({ ok: false, error: `Contribution amount must be a whole KSH. amount of at least ${MIN_MPESA_DEPOSIT_KES}.` });
    }
    const frequency = String(req.body?.frequency || "monthly").trim().toLowerCase();
    if (!CHAMA_FREQUENCIES.has(frequency)) {
      return res.status(400).json({ ok: false, error: "Frequency must be weekly, monthly or one_time." });
    }
    const rawMembers = Array.isArray(req.body?.members) ? req.body.members : [];
    if (rawMembers.length < 2 || rawMembers.length > 20) {
      return res.status(400).json({ ok: false, error: "A Chama needs between 2 and 20 members." });
    }
    const seenPhones = new Set();
    const members = [];
    for (const [index, raw] of rawMembers.entries()) {
      const memberName = String(raw?.name || "").trim();
      const phone = normalizeKenyanPhone(raw?.phone);
      if (memberName.length < 2 || memberName.length > 60) {
        return res.status(400).json({ ok: false, error: `Member ${index + 1} needs a name.` });
      }
      if (!phone) {
        return res.status(400).json({ ok: false, error: `Member ${index + 1} needs a valid Kenyan M-Pesa number.` });
      }
      if (seenPhones.has(phone)) {
        return res.status(400).json({ ok: false, error: "Each member needs a unique M-Pesa number." });
      }
      seenPhones.add(phone);
      members.push({
        id: String(raw?.id || "").trim() || `m${index + 1}`,
        name: memberName,
        phone,
        turnOrder: index + 1,
        paidThisRound: false
      });
    }

    const chama = await createChama({
      id: `chama_${crypto.randomUUID()}`,
      owner_email: email,
      name,
      contribution_amount: contributionAmount,
      frequency,
      auto_payout: req.body?.autoPayout === true,
      current_round: 1,
      current_turn_index: 0,
      pot_balance: 0,
      members,
      history: []
    });
    return res.status(201).json({ ok: true, chama });
  } catch (err) {
    console.error("POST /api/chamas failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not create the Chama group." });
  }
});

app.get("/api/chamas/public/:id", async (req, res) => {
  try {
    const chama = await getChamaById(req.params.id);
    if (!chama) {
      return res.status(404).json({ ok: false, error: "This Chama group was not found." });
    }
    return res.json({ ok: true, chama: publicChamaSummary(chama) });
  } catch (err) {
    console.error("GET /api/chamas/public/:id failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not load this Chama group." });
  }
});

app.post("/api/chamas/public/:id/contribute", stkLimiter, async (req, res) => {
  try {
    const chama = await getChamaById(req.params.id);
    if (!chama) {
      return res.status(404).json({ ok: false, error: "This Chama group was not found." });
    }
    const member = findChamaMember(chama, {
      memberId: req.body?.memberId,
      phone: req.body?.phone
    });
    if (!member) {
      return res.status(404).json({ ok: false, error: "We could not match you to a member of this Chama." });
    }
    if (member.paidThisRound === true) {
      return res.status(409).json({ ok: false, error: `${member.name} has already paid for this round.` });
    }

    const historyList = Array.isArray(chama.history) ? chama.history : [];
    const existingPending = historyList.find(
      (entry) =>
        entry?.type === "pending_contribution" &&
        String(entry?.status || "pending") === "pending" &&
        String(entry?.memberId || "") === String(member.id) &&
        Number(entry?.round || 0) === Math.max(1, Number(chama.current_round) || 1)
    );
    if (existingPending?.providerReference) {
      return res.json({
        ok: true,
        reference: existingPending.providerReference,
        amount: Number(chama.contribution_amount) || 0,
        memberName: member.name,
        alreadyPending: true
      });
    }

    const phone = normalizeKenyanPhone(member.phone);
    if (!phone) {
      return res.status(400).json({ ok: false, error: "This member has no valid M-Pesa number on file." });
    }
    const amount = Math.round(Number(chama.contribution_amount));
    if (!Number.isInteger(amount) || amount < MIN_MPESA_DEPOSIT_KES) {
      return res.status(400).json({ ok: false, error: "This Chama's contribution amount is invalid." });
    }
    const round = Math.max(1, Number(chama.current_round) || 1);
    const ts = Date.now();
    const stk = await initiateStkPush({
      phone,
      amount,
      reference: `MONTE-CHAMA-${String(chama.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}-R${round}-${String(member.id).replace(/[^A-Za-z0-9_-]/g, "")}-${ts}`
    });

    const nextHistory = [
      ...historyList,
      {
        type: "pending_contribution",
        status: "pending",
        providerReference: stk.providerReference,
        txReference: stk.reference || "",
        memberId: String(member.id),
        memberName: member.name,
        phone,
        amount,
        round,
        created_at: new Date().toISOString()
      }
    ].slice(-100);
    await updateChama(chama.id, { history: nextHistory });

    return res.json({
      ok: true,
      reference: stk.providerReference,
      amount,
      memberName: member.name,
      phone,
      status: "pending"
    });
  } catch (err) {
    console.error("POST /api/chamas/public/:id/contribute failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not send the M-Pesa prompt." });
  }
});

app.get("/api/chamas/public/:id/status/:reference", async (req, res) => {
  try {
    const chama = await getChamaById(req.params.id);
    if (!chama) {
      return res.status(404).json({ ok: false, error: "This Chama group was not found." });
    }
    const ref = String(req.params.reference || "").trim();
    const historyList = Array.isArray(chama.history) ? chama.history : [];
    const entry = historyList.find(
      (item) =>
        (item?.type === "pending_contribution" || item?.type === "contribution") &&
        String(item?.providerReference || "") === ref
    );
    if (!entry) {
      return res.status(404).json({ ok: false, error: "Contribution not found." });
    }
    if (entry.type === "contribution" || String(entry.status || "") === "completed") {
      return res.json({ ok: true, status: "completed" });
    }
    if (String(entry.status || "") === "failed") {
      return res.json({ ok: true, status: "failed", reason: entry.reason || "M-Pesa payment failed." });
    }
    const live = await getStkPushStatus(ref);
    const liveStatus = String(live.status || "PENDING").toUpperCase();
    if (["PAID", "COMPLETED", "SUCCESS"].includes(liveStatus)) {
      await settleChamaContribution(chama, ref, { success: true, mpesaReceipt: live.mpesaReceipt || "" });
      return res.json({ ok: true, status: "completed" });
    }
    if (["FAILED", "CANCELLED"].includes(liveStatus)) {
      await settleChamaContribution(chama, ref, {
        success: false,
        reason: live.reason || (liveStatus === "CANCELLED" ? "Payment was cancelled." : "M-Pesa payment failed.")
      });
      return res.json({ ok: true, status: "failed" });
    }
    return res.json({ ok: true, status: "pending" });
  } catch (err) {
    console.error("GET /api/chamas/public/:id/status failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not check payment status." });
  }
});

app.get("/api/public/receipt/:ref", async (req, res) => {
  try {
    const result = await findPublicReceiptByReference(req.params.ref);
    if (!result) {
      return res.status(404).json({ ok: false, error: "Receipt not found." });
    }
    return res.json(result);
  } catch (err) {
    console.error("GET /api/public/receipt/:ref failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not load this receipt." });
  }
});

app.post("/api/chamas/:id/payout", requireWalletAuth, async (req, res) => {
  try {
    const email = normalizeEmail(req.walletAuth.email);
    const chama = await getChamaById(req.params.id);
    if (!chama) {
      return res.status(404).json({ ok: false, error: "Chama group not found." });
    }
    if (normalizeEmail(chama.owner_email) !== email) {
      return res.status(403).json({ ok: false, error: "Only the group admin can send the round payout." });
    }
    const owner = await getUserByEmail(email);
    const payoutBlock = securityPayoutBlock(owner, Number(chama.pot_balance || chama.potBalance) || 0);
    if (payoutBlock) {
      return res.status(payoutBlock.status).json({ ok: false, code: payoutBlock.code, error: payoutBlock.error });
    }
    const result = await payoutChamaPot(chama, { auto: false });
    return res.json(result);
  } catch (err) {
    console.error("POST /api/chamas/:id/payout failed:", err.message);
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message || "Could not send the Chama payout." });
  }
});

app.get(
  "/api/prowlpay/withdraw/:reference/status",
  requireWalletAuth,
  async (req, res) => {
    try {
      const email = normalizeEmail(req.walletAuth.email);
      const user = await getUserByEmail(email);
      if (!user) {
        return res.status(404).json({ ok: false, error: "Wallet account not found." });
      }

      const reference = String(req.params.reference || "").trim();
      const transaction = (user.wallet?.transactions || []).find(
        (item) => item?.type === "withdrawal" && item?.reference === reference
      );
      if (!transaction) {
        return res.status(404).json({ ok: false, error: "Withdrawal receipt not found." });
      }

      const currentStatus = String(transaction.status || "").toUpperCase();
      if (["COMPLETED", "FAILED"].includes(currentStatus)) {
        return res.json({
          ok: true,
          status: currentStatus.toLowerCase(),
          user,
          transaction
        });
      }

      let providerResult;
      try {
        providerResult = transaction.providerTransferId
          ? await getProwlpayTransferStatus(transaction.providerTransferId)
          : await initiateProwlpayTransfer({
              phone: transaction.phone,
              amount: transaction.amount,
              remarks: transaction.note,
              idempotencyKey: transaction.reference
            });
      } catch (err) {
        if (err.providerRejected) {
          const refunded = await refundRejectedWithdrawal(user, transaction, err.message);
          return res.json({
            ok: true,
            status: "failed",
            user: refunded.user,
            transaction: refunded.transaction
          });
        }
        console.error("GET withdrawal status could not reach ProwlPay:", err.message);
        return res.status(502).json({
          ok: false,
          status: "processing",
          error: "ProwlPay has not confirmed this withdrawal yet.",
          user,
          transaction
        });
      }

      if (providerResult.status === "FAILED" || providerResult.status === "REJECTED") {
        const refunded = await refundRejectedWithdrawal(
          user,
          transaction,
          "ProwlPay reported that the transfer failed.",
          providerResult.status
        );
        return res.json({
          ok: true,
          status: "failed",
          user: refunded.user,
          transaction: refunded.transaction
        });
      }

      const settled = await saveWithdrawalStatus(user, transaction, providerResult);
      return res.status(settled.status === "COMPLETED" ? 200 : 202).json({
        ok: true,
        status: settled.status.toLowerCase(),
        user: settled.user,
        transaction: settled.transaction
      });
    } catch (err) {
      console.error("GET /api/prowlpay/withdraw/:reference/status failed:", err.message);
      return res.status(err.status || 500).json({
        ok: false,
        error: err.message || "Could not check the M-Pesa withdrawal status."
      });
    }
  }
);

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
    const stk = await initiateStkPush({
      phone: normalizedPhone,
      amount: breakdown.totalStkAmount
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

    // Chama contributions are tracked on the monte_chamas row, not wallet_deposits.
    const chama = await findChamaByContributionReference(reference);
    if (chama) {
      if (isSuccess) {
        await settleChamaContribution(chama, reference, { success: true, mpesaReceipt });
      } else if (isFailure) {
        await settleChamaContribution(chama, reference, {
          success: false,
          reason: reason || (rawStatus === "CANCELLED" ? "Payment cancelled by user." : "M-Pesa payment failed.")
        });
      }
      return res.status(200).json({ ok: true });
    }

    const deposit = await getDepositByReference(reference);
    if (!deposit) {
      return res.status(200).json({ ok: true, ignored: true });
    }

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
      return res.status(400).json({ ok: false, error: "Deposit amount must be at least KSH. 1." });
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

