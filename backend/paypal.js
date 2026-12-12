/* =========================================================
   PAYPAL.JS — PayPal REST API client for Monte Wallet
   - Client-credentials OAuth token (cached until expiry)
   - Orders v2 create / capture / fetch
   - Webhook signature verification
   ========================================================= */

const PAYPAL_MODE = String(process.env.PAYPAL_MODE || "sandbox").trim().toLowerCase() === "live"
  ? "live"
  : "sandbox";

const PAYPAL_BASE_URL =
  PAYPAL_MODE === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

const SDK_BASE_URL = "https://www.paypal.com";

export const MIN_PAYPAL_DEPOSIT_KES = 100;
export const DEFAULT_USD_TO_KES_RATE = 130;

function cleanEnv(value) {
  return String(value || "")
    .replace(/[\r\n]/g, "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

export function getPayPalConfig() {
  return {
    clientId: cleanEnv(process.env.PAYPAL_CLIENT_ID),
    clientSecret: cleanEnv(process.env.PAYPAL_CLIENT_SECRET),
    webhookId: cleanEnv(process.env.PAYPAL_WEBHOOK_ID),
    mode: PAYPAL_MODE,
    baseUrl: PAYPAL_BASE_URL,
    usdToKesRate: Number(process.env.PAYPAL_USD_TO_KES_RATE) || DEFAULT_USD_TO_KES_RATE
  };
}

export function isPayPalConfigured() {
  const { clientId, clientSecret } = getPayPalConfig();
  return Boolean(clientId && clientSecret);
}

export function getPublicPayPalConfig() {
  const { clientId, mode, usdToKesRate } = getPayPalConfig();
  return {
    enabled: Boolean(clientId),
    clientId: clientId || "",
    mode,
    sdkUrl: `${SDK_BASE_URL}/sdk/js`,
    usdToKesRate,
    minDepositKes: MIN_PAYPAL_DEPOSIT_KES
  };
}

export function kesToUsd(amountKes, rate = getPayPalConfig().usdToKesRate) {
  const kes = Number(amountKes);
  const r = Number(rate) > 0 ? Number(rate) : DEFAULT_USD_TO_KES_RATE;
  if (!Number.isFinite(kes) || kes <= 0) return "0.00";
  return (kes / r).toFixed(2);
}

let cachedToken = null;

async function paypalFetch(path, { method = "GET", body, useToken = true } = {}) {
  const { clientId, clientSecret, baseUrl } = getPayPalConfig();
  if (!clientId || !clientSecret) {
    const err = new Error("PayPal is not configured on this server (missing PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET).");
    err.statusCode = 503;
    throw err;
  }

  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json"
  };

  if (useToken) {
    headers.Authorization = `Bearer ${await getAccessToken()}`;
  } else {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000)
  });

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }
  return { ok: res.ok, status: res.status, data: json, rawText };
}

async function getAccessToken() {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 30_000) {
    return cachedToken.value;
  }

  const form = new URLSearchParams({ grant_type: "client_credentials" });
  const res = await fetch(`${getPayPalConfig().baseUrl}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(
        `${getPayPalConfig().clientId}:${getPayPalConfig().clientSecret}`
      ).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000)
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const err = new Error(
      json.error_description || json.message || `PayPal authentication failed (HTTP ${res.status})`
    );
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  const ttlMs = Math.max(60, Number(json.expires_in) || 300) * 1000;
  cachedToken = { value: json.access_token, expiresAt: now + ttlMs };
  return cachedToken.value;
}

function paypalErrorMessage(result, fallback) {
  const detail = Array.isArray(result?.data?.details) ? result.data.details[0] : null;
  const parts = [];
  if (result?.data?.message) parts.push(String(result.data.message));
  if (detail?.issue) parts.push(`issue: ${detail.issue}`);
  if (detail?.description) parts.push(String(detail.description));
  if (!parts.length && Array.isArray(result?.data?.details)) {
    for (const item of result.data.details) {
      if (item?.description) parts.push(String(item.description));
    }
  }
  if (!parts.length && result?.rawText) parts.push(result.rawText.slice(0, 220));
  if (!parts.length) parts.push(fallback);
  const debugId = result?.data?.debug_id ? ` (debug_id: ${result.data.debug_id})` : "";
  return `${parts.join(" — ")}${debugId}`;
}

export async function createPayPalOrder({ amountUsd, referenceId = "", note = "" }) {
  const value = Number(amountUsd).toFixed(2);
  if (!/^\d+\.\d{2}$/.test(value) || Number(value) < 0.5) {
    const err = new Error("PayPal order amount must be at least USD 0.50.");
    err.statusCode = 400;
    throw err;
  }

  const result = await paypalFetch("/v2/checkout/orders", {
    method: "POST",
    body: {
      intent: "CAPTURE",
      purchase_units: [
        {
          ...(referenceId ? { reference_id: String(referenceId).slice(0, 127) } : {}),
          description: String(note || "Monte Wallet deposit").slice(0, 127),
          amount: { currency_code: "USD", value }
        }
      ],
      application_context: {
        shipping_preference: "NO_SHIPPING",
        user_action: "PAY_NOW"
      }
    }
  });

  const orderId = String(result.data?.id || "").trim();
  if (!result.ok || !orderId) {
    const err = new Error(paypalErrorMessage(result, `PayPal could not create the order (HTTP ${result.status}).`));
    err.statusCode = result.status >= 400 && result.status < 500 ? result.status : 502;
    throw err;
  }

  return { orderId, status: result.data.status || "CREATED", raw: result.data };
}

export async function capturePayPalOrder(orderId) {
  const id = String(orderId || "").trim();
  if (!id) {
    const err = new Error("PayPal order ID is required.");
    err.statusCode = 400;
    throw err;
  }

  const result = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(id)}/capture`, {
    method: "POST",
    body: {}
  });

  const status = String(result.data?.status || "").trim().toUpperCase();
  if (!result.ok) {
    const err = new Error(paypalErrorMessage(result, `PayPal capture failed (HTTP ${result.status}).`));
    err.statusCode = result.status >= 400 && result.status < 500 ? result.status : 502;
    throw err;
  }

  const purchaseUnit = result.data?.purchase_units?.[0] || {};
  const capture = purchaseUnit?.payments?.captures?.[0] || {};
  return {
    orderId: id,
    status,
    captureId: String(capture.id || "").trim(),
    amountUsd: String(capture.amount?.value || purchaseUnit?.amount?.value || ""),
    raw: result.data
  };
}

export async function getPayPalOrder(orderId) {
  const id = String(orderId || "").trim();
  if (!id) return null;
  const result = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(id)}`, { method: "GET" });
  if (!result.ok) return null;
  return result.data;
}

export async function verifyPayPalWebhookSignature({
  transmissionId,
  transmissionTime,
  certUrl,
  authAlgo,
  transmissionSig,
  webhookEvent
}) {
  const { webhookId } = getPayPalConfig();
  if (!webhookId) {
    const err = new Error("PAYPAL_WEBHOOK_ID is not configured on this server.");
    err.statusCode = 503;
    throw err;
  }
  if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
    const err = new Error("Missing PayPal webhook signature headers.");
    err.statusCode = 400;
    throw err;
  }

  const result = await paypalFetch("/v1/notifications/verify-webhook-signature", {
    method: "POST",
    body: {
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      cert_url: certUrl,
      auth_algo: authAlgo,
      transmission_sig: transmissionSig,
      webhook_id: webhookId,
      webhook_event: webhookEvent
    }
  });

  const status = String(result.data?.verification_status || "").trim().toUpperCase();
  return { verified: result.ok && status === "SUCCESS", status, raw: result.data };
}
