const PROWLPAY_B2C_TOPUP_URL = "https://api.prowlpay.co.ke/v1/wallet/b2c/topup";

function getApiKey() {
  return (process.env.PROWLPAY_API_KEY || "").trim();
}

export function isProwlpayConfigured() {
  return Boolean(getApiKey());
}

/**
 * Normalize Kenyan M-Pesa phone numbers (+2547..., 2547..., 07..., 01..., 7..., 1...)
 * to 2547XXXXXXXX / 2541XXXXXXXX format.
 */
export function normalizeKenyanPhone(rawPhone = "") {
  const cleaned = String(rawPhone).replace(/[\s\-()]/g, "");
  if (/^\+254(7|1)\d{8}$/.test(cleaned)) return cleaned.slice(1);
  if (/^254(7|1)\d{8}$/.test(cleaned)) return cleaned;
  if (/^0(7|1)\d{8}$/.test(cleaned)) return `254${cleaned.slice(1)}`;
  if (/^(7|1)\d{8}$/.test(cleaned)) return `254${cleaned}`;
  return null;
}

export async function initiateStkPush({ phone, amount }) {
  const apiKey = getApiKey();
  if (!apiKey) {
    const err = new Error("ProwlPay is not configured on this server (missing PROWLPAY_API_KEY).");
    err.statusCode = 503;
    throw err;
  }

  const roundedAmount = Math.round(Number(amount));
  if (!Number.isFinite(roundedAmount) || roundedAmount < 1) {
    const err = new Error("Deposit amount must be at least KES 1.");
    err.statusCode = 400;
    throw err;
  }

  const res = await fetch(PROWLPAY_B2C_TOPUP_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      phone: String(phone),
      amount: roundedAmount
    })
  });

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }

  const data = json.data || json;
  const providerReference = String(
    data?.provider_reference ||
      json.provider_reference ||
      data?.reference ||
      data?.id ||
      json.id ||
      ""
  ).trim();

  if (!res.ok || json.success === false || !providerReference) {
    const errMsg =
      json.message ||
      json.error ||
      data?.message ||
      data?.error ||
      `M-Pesa STK Push failed (HTTP ${res.status})`;
    const err = new Error(String(errMsg));
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  return { providerReference, raw: json };
}

export async function getStkPushStatus(providerReference) {
  const apiKey = getApiKey();
  if (!apiKey) {
    const err = new Error("PROWLPAY_API_KEY is not configured on this server.");
    err.statusCode = 503;
    throw err;
  }

  const res = await fetch(
    `${PROWLPAY_B2C_TOPUP_URL}/status/${encodeURIComponent(String(providerReference))}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      }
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
    const err = new Error(json.message || json.error || `Status check failed (HTTP ${res.status})`);
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  const data = json.data || json;
  const resultCode = data?.result_code ?? data?.ResultCode ?? json.result_code;
  const resultDesc = String(
    data?.result_desc || data?.ResultDesc || data?.reason || data?.error_message || ""
  ).trim();

  let status = String(data?.status || json.status || data?.payment_status || "PENDING")
    .trim()
    .toUpperCase();

  if (
    status === "PENDING" &&
    resultCode !== undefined &&
    resultCode !== null &&
    String(resultCode) !== "0" &&
    String(resultCode) !== ""
  ) {
    status = String(resultCode) === "1032" ? "CANCELLED" : "FAILED";
  }

  const mpesaReceipt = String(
    data?.mpesa_receipt ||
      data?.mpesa_receipt_number ||
      data?.receipt_number ||
      data?.MpesaReceiptNumber ||
      json.mpesa_receipt ||
      ""
  ).trim();

  return {
    status,
    mpesaReceipt: mpesaReceipt || null,
    reason: resultDesc || null
  };
}
