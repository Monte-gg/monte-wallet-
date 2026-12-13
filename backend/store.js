import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "wallets.json");
const DEPOSITS_FILE = path.join(DATA_DIR, "deposits.json");

const DEFAULT_SUPABASE_URL = "https://zffoozoifgmgplukzxzd.supabase.co";
const DEFAULT_SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_ZIi8Hol_U8AMTrrRdgAJdw_CxUiMNpa";

const SUPABASE_URL = (process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL)
  .trim()
  .replace(/\/+$/, "");
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  DEFAULT_SUPABASE_PUBLISHABLE_KEY
).trim();
const SUPABASE_ADMIN_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  ""
).trim();

const hasSupabaseConfig = Boolean(SUPABASE_URL && SUPABASE_KEY);
let lastStorageMode = hasSupabaseConfig ? "supabase" : "local-json";

function buildSupabaseHeaders(extra = {}, prefer = "return=representation") {
  const headers = {
    apikey: SUPABASE_KEY,
    "Content-Type": "application/json",
    Prefer: prefer,
    ...extra
  };
  // Legacy JWT keys (anon/service_role) also expect Authorization: Bearer <jwt>.
  // New sb_publishable_ / sb_secret_ keys authenticate via the apikey header.
  if (SUPABASE_KEY.split(".").length === 3) {
    headers.Authorization = `Bearer ${SUPABASE_KEY}`;
  }
  return headers;
}

async function supabaseRest(relativePath, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${relativePath}`, {
    method: options.method || "GET",
    headers: buildSupabaseHeaders(options.headers, options.prefer),
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(8000)
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Supabase REST error ${res.status}: ${text.slice(0, 220)}`);
    err.status = res.status;
    throw err;
  }

  const text = await res.text().catch(() => "");
  return text ? JSON.parse(text) : null;
}

async function supabaseAdminRpc(functionName, body) {
  if (!SUPABASE_ADMIN_KEY) {
    const err = new Error(
      "Secure Supabase service-role configuration is required for live withdrawals."
    );
    err.status = 503;
    err.statusCode = 503;
    throw err;
  }

  const headers = {
    apikey: SUPABASE_ADMIN_KEY,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  if (SUPABASE_ADMIN_KEY.split(".").length === 3) {
    headers.Authorization = `Bearer ${SUPABASE_ADMIN_KEY}`;
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let responseError = {};
    try {
      responseError = text ? JSON.parse(text) : {};
    } catch {
      responseError = {};
    }
    const err = new Error(
      `Supabase RPC failed (${res.status}): ${String(
        responseError.message || text
      ).slice(0, 220)}`
    );
    err.status = res.status;
    err.statusCode = res.status;
    err.code = responseError.code;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

function rowToUser(row) {
  if (!row) return null;
  const wallet = row.wallet || {};
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone || wallet._meta?.phone || "",
    country: row.country || wallet._meta?.country || "Kenya",
    avatar: row.avatar || wallet._meta?.avatar || "",
    authProvider: row.auth_provider || wallet._meta?.authProvider || "email",
    passwordHash: row.password_hash || wallet._meta?.passwordHash || "",
    pinHash: row.pin_hash,
    createdAt: row.created_at,
    wallet
  };
}

async function readLocalStore() {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

async function writeLocalStore(data) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${DATA_FILE}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tempFile, DATA_FILE);
}

export function getStorageMode() {
  return lastStorageMode;
}

export async function getUserByEmail(email) {
  const key = String(email || "").trim().toLowerCase();
  if (!key) return null;

  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `monte_wallets?email=eq.${encodeURIComponent(key)}&select=*&limit=1`
      );
      lastStorageMode = "supabase";
      return Array.isArray(rows) && rows[0] ? rowToUser(rows[0]) : null;
    } catch (err) {
      console.warn("[store] Supabase read failed, falling back to local JSON:", err.message);
      lastStorageMode = "local-json-fallback";
    }
  }

  const store = await readLocalStore();
  return store[key] || null;
}

export function normalizePhoneDigits(raw = "") {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  return digits;
}

export async function getUserByIdentifier(identifier) {
  const raw = String(identifier || "").trim();
  if (!raw) return null;
  if (raw.includes("@")) {
    return getUserByEmail(raw);
  }

  const targetDigits = normalizePhoneDigits(raw);
  if (!targetDigits || targetDigits.length < 7) return null;

  const matchesPhone = (user) => {
    const userDigits = normalizePhoneDigits(user?.phone || "");
    if (!userDigits) return false;
    return (
      userDigits === targetDigits ||
      userDigits.endsWith(targetDigits.slice(-9)) ||
      targetDigits.endsWith(userDigits.slice(-9))
    );
  };

  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest("monte_wallets?select=*&limit=500");
      lastStorageMode = "supabase";
      if (Array.isArray(rows)) {
        const found = rows.map(rowToUser).find(matchesPhone);
        if (found) return found;
      }
      return null;
    } catch (err) {
      console.warn("[store] Supabase phone lookup failed, falling back to local JSON:", err.message);
      lastStorageMode = "local-json-fallback";
    }
  }

  const store = await readLocalStore();
  return Object.values(store).find(matchesPhone) || null;
}

export async function getUserByReferralCode(code) {
  const target = String(code || "").trim().toUpperCase();
  if (!target) return null;
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(`monte_wallets?wallet->>referralCode=eq.${encodeURIComponent(target)}&select=*&limit=1`);
      lastStorageMode = "supabase";
      return Array.isArray(rows)
        ? rows.map(rowToUser).find((user) => String(user.wallet?.referralCode || "").toUpperCase() === target) || null
        : null;
    } catch (err) {
      console.warn("[store] Supabase referral lookup failed, falling back to local JSON:", err.message);
    }
  }
  const store = await readLocalStore();
  return Object.values(store).find((user) => String(user?.wallet?.referralCode || "").toUpperCase() === target) || null;
}

export async function deleteUserByEmail(email) {
  const key = String(email || "").trim().toLowerCase();
  if (!key) return false;

  if (!SUPABASE_ADMIN_KEY) {
    const err = new Error("Supabase service-role configuration is required to delete a wallet account.");
    err.status = 503;
    throw err;
  }

  const result = await supabaseAdminRpc("monte_wallet_delete_user", { p_email: key });
  if (!result?.ok || !result.deleted) return false;
  lastStorageMode = "supabase";
  return true;
}

export async function saveUser(user, previousEmail = null) {
  const key = String(user.email || "").trim().toLowerCase();
  const prevKey = previousEmail ? String(previousEmail).trim().toLowerCase() : null;

  if (hasSupabaseConfig) {
    try {
      if (prevKey && prevKey !== key) {
        await supabaseRest(
          `monte_wallets?email=eq.${encodeURIComponent(prevKey)}`,
          { method: "DELETE", prefer: "return=minimal" }
        );
      }

      const walletWithMeta = {
        ...(user.wallet || {}),
        _meta: {
          ...(user.wallet?._meta && typeof user.wallet._meta === "object" ? user.wallet._meta : {}),
          phone: user.phone || "",
          country: user.country || "Kenya",
          avatar: user.avatar || "",
          authProvider: user.authProvider || "email",
          passwordHash: user.passwordHash || ""
        }
      };

      const payload = {
        email: key,
        id: user.id,
        full_name: user.fullName,
        pin_hash: user.pinHash,
        wallet: walletWithMeta,
        created_at: user.createdAt || new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      const rows = await supabaseRest("monte_wallets?on_conflict=email", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=representation",
        body: payload
      });
      lastStorageMode = "supabase";
      return Array.isArray(rows) && rows[0] ? rowToUser(rows[0]) : user;
    } catch (err) {
      console.warn("[store] Supabase write failed, falling back to local JSON:", err.message);
      lastStorageMode = "local-json-fallback";
    }
  }

  const store = await readLocalStore();
  if (prevKey && prevKey !== key) {
    delete store[prevKey];
  }
  store[key] = { ...user, email: key };
  await writeLocalStore(store);
  return store[key];
}

export async function syncWalletUser(user, currentEmail) {
  const result = await supabaseAdminRpc("monte_wallet_sync_user", {
    p_current_email: String(currentEmail || "").trim().toLowerCase(),
    p_email: String(user.email || "").trim().toLowerCase(),
    p_id: String(user.id || ""),
    p_full_name: String(user.fullName || ""),
    p_pin_hash: String(user.pinHash || ""),
    p_wallet: {
      ...(user.wallet || {}),
      _meta: {
        ...(user.wallet?._meta && typeof user.wallet._meta === "object" ? user.wallet._meta : {}),
        phone: user.phone || "",
        country: user.country || "Kenya",
        avatar: user.avatar || "",
        authProvider: user.authProvider || "email",
        passwordHash: user.passwordHash || ""
      }
    }
  });
  if (!result?.ok || !result.user) {
    const err = new Error(`Supabase wallet sync failed (${result?.error || "unknown error"}).`);
    err.status =
      result?.error === "wallet_not_found"
        ? 404
        : result?.error === "sync_conflict"
          ? 409
          : 500;
    if (result?.error === "sync_conflict") err.user = rowToUser(result.user);
    throw err;
  }
  return rowToUser(result.user);
}

export async function transferWalletFunds({ senderEmail, recipientEmail, amount, senderTransaction, recipientTransaction }) {
  const result = await supabaseAdminRpc("monte_wallet_transfer", {
    p_sender_email: String(senderEmail || "").trim().toLowerCase(),
    p_recipient_email: String(recipientEmail || "").trim().toLowerCase(),
    p_amount: Number(amount),
    p_sender_transaction: senderTransaction,
    p_recipient_transaction: recipientTransaction
  });
  if (!result?.ok || !result.sender || !result.recipient) {
    const err = new Error(`Supabase wallet transfer failed (${result?.error || "unknown error"}).`);
    err.code = result?.error || "unknown_error";
    err.status = ["insufficient_balance", "idempotency_conflict"].includes(err.code) ? 409 : err.code === "wallet_not_found" ? 404 : 500;
    throw err;
  }
  return { sender: rowToUser(result.sender), recipient: rowToUser(result.recipient) };
}

export async function creditWalletDeposit({ email, reference, transaction, mpesaReceipt = "" }) {
  const result = await supabaseAdminRpc("monte_wallet_credit_deposit", {
    p_email: String(email || "").trim().toLowerCase(),
    p_reference: String(reference || "").trim(),
    p_transaction: transaction,
    p_mpesa_receipt: String(mpesaReceipt || "").trim() || null
  });
  if (!result?.ok || !result.wallet) {
    const err = new Error(`Supabase deposit credit failed (${result?.error || "unknown error"}).`);
    err.status = result?.error === "wallet_not_found" ? 404 : 500;
    throw err;
  }
  return {
    wallet: result.wallet,
    transaction: result.transaction || null,
    deposit: result.deposit || null,
    alreadyCredited: Boolean(result.alreadyCredited)
  };
}

/* ---------- Wallet Deposits Ledger (Supabase + Local JSON fallback) ---------- */

async function readLocalDeposits() {
  try {
    const raw = await fs.readFile(DEPOSITS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

async function writeLocalDeposits(data) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${DEPOSITS_FILE}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tempFile, DEPOSITS_FILE);
}

export async function createDepositRecord(record) {
  const ref = String(record.reference || "").trim();
  const payload = {
    reference: ref,
    user_id: String(record.user_id || ""),
    user_email: String(record.user_email || "").trim().toLowerCase(),
    phone: String(record.phone || ""),
    wallet_amount: Number(record.wallet_amount),
    service_fee: Number(record.service_fee || 0),
    total_charged: Number(record.total_charged),
    status: record.status || "pending",
    mpesa_receipt: record.mpesa_receipt || null,
    failure_reason: record.failure_reason || null,
    note: String(record.note || ""),
    method_name: String(record.method_name || "M-Pesa"),
    credited: Boolean(record.credited),
    created_at: record.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest("wallet_deposits?on_conflict=reference", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=representation",
        body: payload
      });
      if (Array.isArray(rows) && rows[0]) return rows[0];
      return payload;
    } catch (err) {
      console.warn("[store] Supabase deposit write failed, using local fallback:", err.message);
    }
  }

  const deposits = await readLocalDeposits();
  deposits[ref] = payload;
  await writeLocalDeposits(deposits);
  return payload;
}

export async function getDepositByReference(reference) {
  const ref = String(reference || "").trim();
  if (!ref) return null;

  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `wallet_deposits?reference=eq.${encodeURIComponent(ref)}&select=*&limit=1`
      );
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (err) {
      console.warn("[store] Supabase deposit read failed, using local fallback:", err.message);
    }
  }

  const deposits = await readLocalDeposits();
  return deposits[ref] || null;
}

export async function updateDepositRecord(reference, patch) {
  const ref = String(reference || "").trim();
  if (!ref) return null;

  const updateBody = {
    ...patch,
    updated_at: new Date().toISOString()
  };

  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `wallet_deposits?reference=eq.${encodeURIComponent(ref)}`,
        {
          method: "PATCH",
          prefer: "return=representation",
          body: updateBody
        }
      );
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (err) {
      console.warn("[store] Supabase deposit update failed, using local fallback:", err.message);
    }
  }

  const deposits = await readLocalDeposits();
  if (!deposits[ref]) return null;
  deposits[ref] = { ...deposits[ref], ...updateBody };
  await writeLocalDeposits(deposits);
  return deposits[ref];
}

export async function reserveWalletWithdrawal({ email, total, transaction }) {
  return supabaseAdminRpc("monte_wallet_reserve_withdrawal", {
    p_email: String(email || "").trim().toLowerCase(),
    p_total: Number(total),
    p_transaction: transaction
  });
}

export async function updateWalletWithdrawal({ email, transactionId, status, patch = {} }) {
  return supabaseAdminRpc("monte_wallet_update_withdrawal", {
    p_email: String(email || "").trim().toLowerCase(),
    p_transaction_id: String(transactionId || ""),
    p_status: String(status || "").trim().toUpperCase(),
    p_patch: patch
  });
}

/* ---------- Chama & Groups (Supabase monte_chamas + local JSON fallback) ---------- */

const CHAMAS_FILE = path.join(DATA_DIR, "chamas.json");

async function readLocalChamas() {
  try {
    const raw = await fs.readFile(CHAMAS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

async function writeLocalChamas(data) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${CHAMAS_FILE}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tempFile, CHAMAS_FILE);
}

function chamaPayload(record) {
  return {
    id: String(record.id || ""),
    owner_email: String(record.owner_email || "").trim().toLowerCase(),
    name: String(record.name || "").trim(),
    contribution_amount: Number(record.contribution_amount),
    frequency: String(record.frequency || "monthly"),
    auto_payout: Boolean(record.auto_payout),
    current_round: Math.max(1, Number(record.current_round) || 1),
    current_turn_index: Math.max(0, Number(record.current_turn_index) || 0),
    pot_balance: Number(record.pot_balance) || 0,
    members: Array.isArray(record.members) ? record.members : [],
    history: Array.isArray(record.history) ? record.history : [],
    created_at: record.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
}

export async function listChamas(ownerEmail) {
  const email = String(ownerEmail || "").trim().toLowerCase();
  let remote = [];
  let remoteOk = false;
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `monte_chamas?owner_email=eq.${encodeURIComponent(email)}&order=created_at.desc&select=*`
      );
      remote = Array.isArray(rows) ? rows : [];
      remoteOk = true;
    } catch (err) {
      console.warn("[store] Supabase chama list failed, using local fallback:", err.message);
    }
  }
  // Merge the local fallback store so groups created while Supabase writes
  // were unavailable (e.g. missing service-role key) still show up.
  const chamas = await readLocalChamas();
  const local = Object.values(chamas)
    .filter((item) => String(item?.owner_email || "").toLowerCase() === email)
    .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  if (!remoteOk) return local;
  const seen = new Set(remote.map((item) => String(item?.id)));
  return [...remote, ...local.filter((item) => !seen.has(String(item?.id)))];
}

export async function getChamaById(id) {
  const key = String(id || "").trim();
  if (!key) return null;
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `monte_chamas?id=eq.${encodeURIComponent(key)}&select=*&limit=1`
      );
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (err) {
      console.warn("[store] Supabase chama read failed, using local fallback:", err.message);
    }
  }
  const chamas = await readLocalChamas();
  return chamas[key] || null;
}

export async function createChama(record) {
  const payload = chamaPayload(record);
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest("monte_chamas", {
        method: "POST",
        prefer: "return=representation",
        body: payload
      });
      if (Array.isArray(rows) && rows[0]) return rows[0];
      return payload;
    } catch (err) {
      console.warn("[store] Supabase chama create failed, using local fallback:", err.message);
    }
  }
  const chamas = await readLocalChamas();
  chamas[payload.id] = payload;
  await writeLocalChamas(chamas);
  return payload;
}

export async function updateChama(id, patch) {
  const key = String(id || "").trim();
  if (!key) return null;
  const updateBody = { ...patch, updated_at: new Date().toISOString() };
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `monte_chamas?id=eq.${encodeURIComponent(key)}`,
        {
          method: "PATCH",
          prefer: "return=representation",
          body: updateBody
        }
      );
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (err) {
      console.warn("[store] Supabase chama update failed, using local fallback:", err.message);
    }
  }
  const chamas = await readLocalChamas();
  if (!chamas[key]) return null;
  chamas[key] = { ...chamas[key], ...updateBody };
  await writeLocalChamas(chamas);
  return chamas[key];
}

export async function findChamaByContributionReference(reference) {
  const ref = String(reference || "").trim();
  if (!ref) return null;
  const needle = encodeURIComponent(
    JSON.stringify([{ providerReference: ref, type: "pending_contribution" }])
  );
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `monte_chamas?history=cs.${needle}&select=*&limit=1`
      );
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (err) {
      console.warn("[store] Supabase chama reference lookup failed:", err.message);
    }
  }
  const chamas = await readLocalChamas();
  return (
    Object.values(chamas).find((item) =>
      (item?.history || []).some(
        (entry) =>
          String(entry?.providerReference || "") === ref &&
          entry?.type === "pending_contribution"
      )
    ) || null
  );
}

export async function migrateUserEmailReferences(oldEmail, newEmail) {
  const prevKey = String(oldEmail || "").trim().toLowerCase();
  const nextKey = String(newEmail || "").trim().toLowerCase();
  const outcome = { supabaseAuthUpdated: false, authNote: "" };
  if (!prevKey || !nextKey || prevKey === nextKey) return outcome;

  // 1. Update Supabase Auth user email when service-role / secret key is configured
  if (SUPABASE_URL && SUPABASE_ADMIN_KEY) {
    try {
      const adminHeaders = {
        apikey: SUPABASE_ADMIN_KEY,
        "Content-Type": "application/json",
        Accept: "application/json"
      };
      if (SUPABASE_ADMIN_KEY.split(".").length === 3) {
        adminHeaders.Authorization = `Bearer ${SUPABASE_ADMIN_KEY}`;
      }
      const listRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=200`, {
        method: "GET",
        headers: adminHeaders,
        signal: AbortSignal.timeout(8000)
      });
      if (listRes.ok) {
        const listJson = await listRes.json().catch(() => ({}));
        const users = Array.isArray(listJson?.users) ? listJson.users : [];
        const authUser = users.find((u) => String(u?.email || "").trim().toLowerCase() === prevKey);
        if (authUser?.id) {
          const updRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(authUser.id)}`, {
            method: "PUT",
            headers: adminHeaders,
            body: JSON.stringify({ email: nextKey, email_confirm: true }),
            signal: AbortSignal.timeout(8000)
          });
          outcome.supabaseAuthUpdated = updRes.ok;
        }
      }
    } catch (err) {
      console.warn("[store] Supabase Auth admin email update skipped:", err.message);
    }
  }

  // 2. Update monte_chamas.owner_email and wallet_deposits.user_email in Supabase REST
  if (hasSupabaseConfig) {
    try {
      await supabaseRest(`monte_chamas?owner_email=eq.${encodeURIComponent(prevKey)}`, {
        method: "PATCH",
        prefer: "return=minimal",
        body: { owner_email: nextKey, updated_at: new Date().toISOString() }
      });
    } catch (err) {
      console.warn("[store] Supabase chama owner_email migration skipped:", err.message);
    }
    try {
      await supabaseRest(`wallet_deposits?user_email=eq.${encodeURIComponent(prevKey)}`, {
        method: "PATCH",
        prefer: "return=minimal",
        body: { user_email: nextKey, updated_at: new Date().toISOString() }
      });
    } catch (err) {
      console.warn("[store] Supabase deposit user_email migration skipped:", err.message);
    }
  }

  // 3. Update local fallback stores
  try {
    const chamas = await readLocalChamas();
    let chamasDirty = false;
    for (const item of Object.values(chamas)) {
      if (String(item?.owner_email || "").toLowerCase() === prevKey) {
        item.owner_email = nextKey;
        chamasDirty = true;
      }
    }
    if (chamasDirty) await writeLocalChamas(chamas);
  } catch {}

  try {
    const deposits = await readLocalDeposits();
    let depositsDirty = false;
    for (const item of Object.values(deposits)) {
      if (String(item?.user_email || "").toLowerCase() === prevKey) {
        item.user_email = nextKey;
        depositsDirty = true;
      }
    }
    if (depositsDirty) await writeLocalDeposits(deposits);
  } catch {}

  return outcome;
}

/* ---------- Public receipt lookup (safe fields only) ---------- */

const RECEIPT_TYPE_LABELS = {
  deposit: "Deposit",
  withdrawal: "Withdrawal",
  receive: "Money received",
  transfer: "Money sent",
  bill: "Bill payment",
  budget: "Bills budget transfer",
  savings: "Savings transfer",
  chama: "Chama contribution",
  stk: "M-Pesa deposit"
};

function safePublicReceipt({ type, status, amount, fee, total, description, reference, date, method, accountName, note, direction, netAmount, autoSaved }) {
  return {
    type: String(type || "transaction"),
    typeLabel: RECEIPT_TYPE_LABELS[String(type || "").toLowerCase()] || "Transaction",
    status: String(status || "Completed"),
    amount: Number(amount) || 0,
    fee: Number(fee) || 0,
    total: Number(total) || 0,
    netAmount: Number(netAmount ?? amount) || 0,
    description: String(description || ""),
    reference: String(reference || ""),
    date: String(date || new Date().toISOString()),
    method: String(method || "M-Pesa"),
    accountName: String(accountName || "Monte Wallet member"),
    note: String(note || ""),
    direction: String(direction || "internal"),
    autoSaved: Number(autoSaved) || 0
  };
}

function receiptFromDepositRow(row, accountName = "") {
  return safePublicReceipt({
    type: "deposit",
    status: row.status,
    amount: row.wallet_amount,
    fee: row.service_fee,
    total: row.total_charged,
    description: "M-Pesa wallet deposit",
    reference: row.mpesa_receipt || row.reference,
    date: row.created_at,
    method: row.method_name || "M-Pesa",
    accountName,
    note: row.note,
    direction: "in"
  });
}

function receiptFromWalletTransaction(tx, accountName = "") {
  const type = String(tx?.type || "").toLowerCase();
  const amount = Number(tx?.amount ?? tx?.netAmount) || 0;
  const fee = Number(tx?.fee ?? tx?.serviceFee) || 0;
  const direction = String(tx?.direction || "internal");
  return safePublicReceipt({
    type,
    status: tx?.status,
    amount,
    fee,
    total: Number(tx?.totalDeducted ?? tx?.totalCharged) || (direction === "out" ? amount + fee : amount),
    description: String(tx?.title || tx?.description || ""),
    reference: String(tx?.reference || tx?.id || ""),
    date: tx?.date || tx?.createdAt,
    method: String(tx?.method || "M-Pesa"),
    accountName,
    note: String(tx?.note || ""),
    direction,
    netAmount: Number(tx?.netAmount) || amount,
    autoSaved: Number(tx?.autoSaved ?? tx?.autoSaveAmount) || 0
  });
}

function walletHasReceiptReference(wallet, ref) {
  const transactions = Array.isArray(wallet?.transactions) ? wallet.transactions : [];
  return transactions.find(
    (tx) => String(tx?.reference || "") === ref || String(tx?.id || "") === ref
  ) || null;
}

export async function findPublicReceiptByReference(reference) {
  const ref = String(reference || "").trim();
  if (!ref || ref.length > 160) return null;

  // 1) Dedicated deposits ledger (richest data for M-Pesa deposits).
  try {
    const deposit = await getDepositByReference(ref);
    if (deposit) {
      const owner = await getUserByEmail(deposit.user_email).catch(() => null);
      return { ok: true, receipt: receiptFromDepositRow(deposit, owner?.fullName || "") };
    }
  } catch (err) {
    console.warn("[store] public receipt deposit lookup failed:", err.message);
  }

  // 2) Scan wallet transaction lists for withdrawals, bills, transfers, chama, etc.
  if (hasSupabaseConfig) {
    try {
      const rows = await supabaseRest(
        `monte_wallets?select=full_name,wallet&limit=2000`
      );
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const tx = walletHasReceiptReference(row.wallet, ref);
          if (tx) {
            return { ok: true, receipt: receiptFromWalletTransaction(tx, row.full_name || "") };
          }
        }
      }
    } catch (err) {
      console.warn("[store] public receipt wallet scan failed:", err.message);
    }
  }

  // 3) Local JSON fallback.
  try {
    const store = await readLocalStore();
    for (const user of Object.values(store)) {
      const tx = walletHasReceiptReference(user?.wallet, ref);
      if (tx) {
        return { ok: true, receipt: receiptFromWalletTransaction(tx, user?.fullName || "") };
      }
    }
  } catch (err) {
    console.warn("[store] public receipt local scan failed:", err.message);
  }

  const deposits = await readLocalDeposits().catch(() => ({}));
  const localDeposit = deposits[ref];
  if (localDeposit) {
    const owner = await getUserByEmail(localDeposit.user_email).catch(() => null);
    return { ok: true, receipt: receiptFromDepositRow(localDeposit, owner?.fullName || "") };
  }

  return null;
}
