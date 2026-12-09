import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "wallets.json");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const hasSupabaseConfig = Boolean(SUPABASE_URL && SUPABASE_KEY);

let supabaseReady = hasSupabaseConfig;

async function supabaseRest(relativePath, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${relativePath}`, {
    method: options.method || "GET",
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...(options.headers || {})
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Supabase REST error ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  const text = await res.text().catch(() => "");
  return text ? JSON.parse(text) : null;
}

function rowToUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    pinHash: row.pin_hash,
    createdAt: row.created_at,
    wallet: row.wallet || {}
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
  return supabaseReady ? "supabase" : "local-json";
}

export async function getUserByEmail(email) {
  const key = String(email || "").trim().toLowerCase();
  if (!key) return null;

  if (supabaseReady) {
    try {
      const rows = await supabaseRest(
        `monte_wallets?email=eq.${encodeURIComponent(key)}&select=*&limit=1`
      );
      return Array.isArray(rows) && rows[0] ? rowToUser(rows[0]) : null;
    } catch (err) {
      console.warn("[store] Supabase read failed, falling back to local JSON:", err.message);
      supabaseReady = false;
    }
  }

  const store = await readLocalStore();
  return store[key] || null;
}

export async function saveUser(user, previousEmail = null) {
  const key = String(user.email || "").trim().toLowerCase();
  const prevKey = previousEmail ? String(previousEmail).trim().toLowerCase() : null;

  if (supabaseReady) {
    try {
      if (prevKey && prevKey !== key) {
        await supabaseRest(
          `monte_wallets?email=eq.${encodeURIComponent(prevKey)}`,
          { method: "DELETE", prefer: "return=minimal" }
        );
      }

      const payload = {
        email: key,
        id: user.id,
        full_name: user.fullName,
        pin_hash: user.pinHash,
        wallet: user.wallet || {},
        created_at: user.createdAt || new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      const rows = await supabaseRest("monte_wallets?on_conflict=email", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=representation",
        body: payload
      });
      return Array.isArray(rows) && rows[0] ? rowToUser(rows[0]) : user;
    } catch (err) {
      console.warn("[store] Supabase write failed, falling back to local JSON:", err.message);
      supabaseReady = false;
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
