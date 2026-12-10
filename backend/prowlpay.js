import crypto from "node:crypto";

const DEFAULT_PROWLPAY_BASE_URL = "https://api.prowlpay.co.ke/v1";
const DEFAULT_DEPOSIT_FEE_RATE = 0.025;
export const MIN_MPESA_DEPOSIT_KES = 50;

function cleanEnv(value) {
  return String(value || "")
    .replace(/[\r\n]/g, "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

function getProwlpayConfig() {
  const apiKey = cleanEnv(process.env.PROWLPAY_API_KEY);
  const baseUrl = (cleanEnv(process.env.PROWLPAY_BASE_URL) || DEFAULT_PROWLPAY_BASE_URL).replace(
    /\/+$/,
    ""
  );
  const rawRate = Number(process.env.DEPOSIT_FEE_RATE);
  const feeRate =
    Number.isFinite(rawRate) && rawRate >= 0 && rawRate < 0.5
      ? rawRate
      : DEFAULT_DEPOSIT_FEE_RATE;
  return { apiKey, baseUrl, feeRate };
}

export function isProwlpayConfigured() {
  return Boolean(getProwlpayConfig().apiKey);
}

export function getPublicProwlpayConfig() {
  const { apiKey, feeRate } = getProwlpayConfig();
  return {
    configured: Boolean(apiKey),
    feeRate,
    minDepositKes: MIN_MPESA_DEPOSIT_KES
  };
}

/**
 * Pass-through gross-up fee formula so the merchant never loses money on gateway fees:
 *   totalStkAmount = Math.ceil(walletAmount / (1 - feeRate))
 *   serviceFee     = totalStkAmount - walletAmount
 */
export function calculateDepositBreakdown(rawWalletAmount) {
  const { feeRate } = getProwlpayConfig();
  const walletAmount = Math.round((Number(rawWalletAmount) + Number.EPSILON) * 100) / 100;
  if (!Number.isFinite(walletAmount) || walletAmount < MIN_MPESA_DEPOSIT_KES) {
    const err = new Error(`Minimum M-Pesa deposit is KES ${MIN_MPESA_DEPOSIT_KES}.`);
    err.statusCode = 400;
    throw err;
  }

  const totalStkAmount = Math.ceil(walletAmount / (1 - feeRate));
  const serviceFee = Math.round((totalStkAmount - walletAmount + Number.EPSILON) * 100) / 100;
  return {
    walletAmount,
    serviceFee,
    totalStkAmount,
    feeRate
  };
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

export async function initiateStkPush({ phone, amount, reference = "", callbackUrl = "" }) {
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("ProwlPay is not configured on this server (missing PROWLPAY_API_KEY).");
    err.statusCode = 503;
    throw err;
  }

  const roundedAmount = Math.ceil(Number(amount));
  if (!Number.isFinite(roundedAmount) || roundedAmount < 1) {
    const err = new Error("STK Push amount must be at least KES 1.");
    err.statusCode = 400;
    throw err;
  }

  const txReference =
    String(reference || "").trim() ||
    `MW-${Date.now()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
  const body = {
    phone: String(phone),
    amount: roundedAmount,
    reference: txReference,
    ...(callbackUrl ? { callback_url: String(callbackUrl) } : {})
  };

  const res = await fetch(`${baseUrl}/stk-push`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000)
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
      data?.CheckoutRequestID ||
      data?.checkout_request_id ||
      data?.reference ||
      data?.id ||
      json.id ||
      txReference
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
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("PROWLPAY_API_KEY is not configured on this server.");
    err.statusCode = 503;
    throw err;
  }

  const res = await fetch(
    `${baseUrl}/stk-push/${encodeURIComponent(String(providerReference))}/status`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(15_000)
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
