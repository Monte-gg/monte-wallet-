const DEFAULT_PAYPAL_BASE_URL = "https://api-m.paypal.com";
const DEFAULT_KES_PER_USD = 130;

let cachedToken = {
  accessToken: "",
  expiresAt: 0
};

function cleanEnv(value) {
  return String(value || "")
    .replace(/[\r\n]/g, "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

export function getPayPalStartupSummary() {
  const { clientId, clientSecret, baseUrl } = getPayPalCredentials();
  return {
    configured: Boolean(clientId && clientSecret),
    baseUrl,
    clientIdPrefix: clientId ? clientId.slice(0, 8) : "(unset)",
    clientIdLength: clientId.length,
    secretLength: clientSecret.length
  };
}

function getPayPalCredentials() {
  const clientId = cleanEnv(process.env.PAYPAL_CLIENT_ID);
  const clientSecret = cleanEnv(process.env.PAYPAL_CLIENT_SECRET);
  const baseUrl = (cleanEnv(process.env.PAYPAL_BASE_URL) || DEFAULT_PAYPAL_BASE_URL)
    .replace(/\/+$/, "")
    .replace(/\/v[12]$/i, "");
  const kesPerUsd = Math.max(1, Number(process.env.PAYPAL_KES_PER_USD) || DEFAULT_KES_PER_USD);
  return { clientId, clientSecret, baseUrl, kesPerUsd };
}

export function isPayPalConfigured() {
  const { clientId, clientSecret } = getPayPalCredentials();
  return Boolean(clientId && clientSecret);
}

export function getPayPalPublicConfig() {
  const { clientId, clientSecret, baseUrl, kesPerUsd } = getPayPalCredentials();
  return {
    clientId,
    currency: "USD",
    kesPerUsd,
    baseUrl,
    secretLength: clientSecret.length
  };
}

export function convertKesToUsd(amountKes) {
  const { kesPerUsd } = getPayPalCredentials();
  const kes = Math.round((Number(amountKes) + Number.EPSILON) * 100) / 100;
  if (!Number.isFinite(kes) || kes < 1) {
    const err = new Error("Deposit amount must be at least KES 1.");
    err.statusCode = 400;
    throw err;
  }
  const usd = Math.max(0.01, Math.round(((kes / kesPerUsd) + Number.EPSILON) * 100) / 100);
  return {
    amountKes: kes,
    amountUsd: usd,
    rate: kesPerUsd
  };
}

export async function getPayPalAccessToken() {
  const { clientId, clientSecret, baseUrl } = getPayPalCredentials();
  if (!clientId || !clientSecret) {
    const err = new Error("PayPal is not configured on the server yet.");
    err.statusCode = 503;
    throw err;
  }

  if (cachedToken.accessToken && Date.now() < cachedToken.expiresAt - 60_000) {
    return cachedToken.accessToken;
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(`${baseUrl}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(15_000)
  });

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }

  if (!res.ok || !json.access_token) {
    const err = new Error(
      json.error_description || json.error || `PayPal OAuth failed (HTTP ${res.status})`
    );
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  const expiresInMs = Math.max(60, Number(json.expires_in) || 3000) * 1000;
  cachedToken = {
    accessToken: json.access_token,
    expiresAt: Date.now() + expiresInMs
  };
  return cachedToken.accessToken;
}

export async function createPayPalOrder({ amountKes, note = "", customId = "" }) {
  const { baseUrl } = getPayPalCredentials();
  const { amountKes: kes, amountUsd, rate } = convertKesToUsd(amountKes);
  const accessToken = await getPayPalAccessToken();

  const description = String(
    note || `Monte Wallet deposit (KES ${kes.toFixed(2)})`
  )
    .trim()
    .slice(0, 127);

  const payload = {
    intent: "CAPTURE",
    purchase_units: [
      {
        amount: {
          currency_code: "USD",
          value: amountUsd.toFixed(2)
        },
        description,
        ...(customId ? { custom_id: String(customId).slice(0, 127) } : {})
      }
    ],
    application_context: {
      brand_name: "Monte Wallet",
      shipping_preference: "NO_SHIPPING",
      user_action: "PAY_NOW"
    }
  };

  const res = await fetch(`${baseUrl}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000)
  });

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }

  if (!res.ok || !json.id) {
    const detail = json.details?.[0]?.description || json.message || `PayPal create-order failed (HTTP ${res.status})`;
    const err = new Error(String(detail));
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  return {
    orderId: json.id,
    status: json.status || "CREATED",
    amountKes: kes,
    amountUsd,
    rate
  };
}

export async function capturePayPalOrder(orderId) {
  const { baseUrl } = getPayPalCredentials();
  const cleanOrderId = String(orderId || "").trim();
  if (!cleanOrderId) {
    const err = new Error("PayPal orderId is required.");
    err.statusCode = 400;
    throw err;
  }

  const accessToken = await getPayPalAccessToken();
  const res = await fetch(
    `${baseUrl}/v2/checkout/orders/${encodeURIComponent(cleanOrderId)}/capture`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: "{}",
      signal: AbortSignal.timeout(20_000)
    }
  );

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }

  if (!res.ok) {
    const issue = json.details?.[0]?.issue || "";
    const detail = json.details?.[0]?.description || json.message || `PayPal capture failed (HTTP ${res.status})`;
    const err = new Error(String(detail));
    err.statusCode = res.status >= 400 ? res.status : 502;
    err.paypalIssue = issue;
    throw err;
  }

  const unit = json.purchase_units?.[0] || {};
  const capture = unit.payments?.captures?.[0] || {};
  const status = String(capture.status || json.status || "").toUpperCase();
  const captureId = String(capture.id || "").trim();
  const capturedUsd = Number(capture.amount?.value || 0);
  const currency = String(capture.amount?.currency_code || "USD").toUpperCase();
  const payerEmail = String(json.payer?.email_address || "").trim();

  return {
    orderId: json.id || cleanOrderId,
    captureId,
    status,
    amountUsd: capturedUsd,
    currency,
    payerEmail,
    raw: json
  };
}
