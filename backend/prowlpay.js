import crypto from "node:crypto";

const DEFAULT_PROWLPAY_BASE_URL = "https://api.prowlpay.co.ke/v1";
export const MIN_MPESA_DEPOSIT_KES = 10;
export const MIN_MPESA_WITHDRAWAL_KES = 10;

export function getProwlpayScheduledTransferFee(rawAmount) {
  const amount = Number(rawAmount);
  if (!Number.isInteger(amount) || amount < 1) return 0;
  return amount <= 100 ? 2 : amount <= 500 ? 8 : amount <= 1_000 ? 12 : amount <= 5_000 ? 15 : 30;
}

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
  return { apiKey, baseUrl };
}

export function isProwlpayConfigured() {
  return Boolean(getProwlpayConfig().apiKey);
}

export function getPublicProwlpayConfig() {
  const { apiKey } = getProwlpayConfig();
  return {
    configured: Boolean(apiKey),
    minDepositKes: MIN_MPESA_DEPOSIT_KES
  };
}

/**
 * Split the ProwlPay B2C tier fee evenly between ProwlPay and the platform.
 * The wallet user pays both halves so the platform covers the payout cost.
 */
export function calculateDepositBreakdown(rawWalletAmount) {
  const walletAmount = Math.round((Number(rawWalletAmount) + Number.EPSILON) * 100) / 100;
  if (!Number.isFinite(walletAmount) || !Number.isInteger(walletAmount) || walletAmount < MIN_MPESA_DEPOSIT_KES) {
    const err = new Error(`Minimum M-Pesa deposit is KSH. ${MIN_MPESA_DEPOSIT_KES}. Enter a whole KSH. amount.`);
    err.statusCode = 400;
    throw err;
  }

  const serviceFee = getProwlpayScheduledTransferFee(walletAmount) * 2;
  const totalStkAmount = walletAmount + serviceFee;
  return {
    walletAmount,
    serviceFee,
    totalStkAmount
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

export async function initiateStkPush({ phone, amount, reference = "" }) {
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("ProwlPay is not configured on this server (missing PROWLPAY_API_KEY).");
    err.statusCode = 503;
    throw err;
  }

  const roundedAmount = Math.ceil(Number(amount));
  if (!Number.isFinite(roundedAmount) || roundedAmount < 1) {
    const err = new Error("STK Push amount must be at least KSH. 1.");
    err.statusCode = 400;
    throw err;
  }

  const txReference = String(reference || "").trim() || `MONTE-WALLET-${crypto.randomUUID().toUpperCase()}`;
  const res = await fetch(`${baseUrl}/wallet/b2c/topup`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      phone: String(phone),
      amount: roundedAmount,
      reference: txReference
    }),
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
      data?.reference ||
      data?.id ||
      json.id ||
      ""
  ).trim();

  if (!res.ok || json.success === false || !providerReference) {
    const errMsg =
      json.message ||
      json.error ||
      json.error_message ||
      data?.message ||
      data?.error ||
      (rawText ? rawText.slice(0, 220) : "") ||
      `ProwlPay B2C wallet top-up failed (HTTP ${res.status})`;
    const err = new Error(String(errMsg));
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  return { providerReference, reference: txReference, raw: json };
}

export async function getStkPushStatus(providerReference) {
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("PROWLPAY_API_KEY is not configured on this server.");
    err.statusCode = 503;
    throw err;
  }

  const res = await fetch(
    `${baseUrl}/wallet/b2c/topup/status/${encodeURIComponent(String(providerReference))}`,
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

  if (!res.ok || json.success === false) {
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

export async function getProwlpayTransferFee(rawAmount) {
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("ProwlPay is not configured on this server (missing PROWLPAY_API_KEY).");
    err.statusCode = 503;
    throw err;
  }

  const amount = Number(rawAmount);
  if (!Number.isInteger(amount) || amount < MIN_MPESA_WITHDRAWAL_KES) {
    const err = new Error(`Minimum withdrawal is KSH. ${MIN_MPESA_WITHDRAWAL_KES}.`);
    err.statusCode = 400;
    throw err;
  }

  const scheduledFee = getProwlpayScheduledTransferFee(amount);

  try {
    const res = await fetch(`${baseUrl}/transfers/fees?amount=${encodeURIComponent(String(amount))}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(15_000)
    });

    const rawText = await res.text().catch(() => "");
    let json = {};
    try {
      json = rawText ? JSON.parse(rawText) : {};
    } catch {
      json = {};
    }

    const data = json.data || json;
    const fee = Number(data?.fee);
    const total = Number(data?.total);
    if (res.ok && json.success !== false && Number.isFinite(fee) && fee >= 0 &&
        Number.isFinite(total) && total === amount + fee) {
      const protectedFee = Math.max(fee, scheduledFee);
      return {
        amount,
        fee: protectedFee,
        total: amount + protectedFee,
        currency: String(data?.currency || "KES")
      };
    }
  } catch (err) {
    console.warn("ProwlPay B2C fee lookup failed; using the published schedule:", err.message);
  }

  return {
    amount,
    fee: scheduledFee,
    total: amount + scheduledFee,
    currency: "KES"
  };
}

export async function initiateProwlpayTransfer({
  phone,
  amount,
  remarks = "",
  idempotencyKey
}) {
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("ProwlPay is not configured on this server (missing PROWLPAY_API_KEY).");
    err.statusCode = 503;
    throw err;
  }

  if (!idempotencyKey || String(idempotencyKey).length > 80) {
    const err = new Error("A valid idempotency key is required for a ProwlPay B2C transfer.");
    err.statusCode = 400;
    throw err;
  }

  const res = await fetch(`${baseUrl}/transfers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "Idempotency-Key": String(idempotencyKey)
    },
    body: JSON.stringify({
      phone: String(phone),
      amount: Number(amount),
      ...(remarks ? { remarks: String(remarks) } : {})
    }),
    signal: AbortSignal.timeout(25_000)
  });

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }

  const data = json.data || json;
  const status = String(data?.status || "").trim().toUpperCase();
  if (!res.ok || json.success === false || status === "FAILED") {
    const err = new Error(
      json.message || json.error || data?.message || `ProwlPay rejected the B2C transfer (HTTP ${res.status})`
    );
    err.statusCode = res.status >= 400 ? res.status : 502;
    err.providerRejected = true;
    throw err;
  }

  return {
    transferId: String(data?.id || data?.transfer_id || "").trim(),
    providerReference: String(data?.provider_reference || "").trim(),
    status: status || "UNKNOWN",
    raw: json
  };
}

export async function getProwlpayTransferStatus(transferId) {
  const { apiKey, baseUrl } = getProwlpayConfig();
  if (!apiKey) {
    const err = new Error("ProwlPay is not configured on this server (missing PROWLPAY_API_KEY).");
    err.statusCode = 503;
    throw err;
  }

  const encodedId = encodeURIComponent(String(transferId || "").trim());
  if (!encodedId) {
    const err = new Error("ProwlPay transfer ID is required.");
    err.statusCode = 400;
    throw err;
  }

  const res = await fetch(`${baseUrl}/transfers/${encodedId}/status`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(15_000)
  });

  const rawText = await res.text().catch(() => "");
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = {};
  }

  const data = json.data || json;
  if (!res.ok || json.success === false) {
    const err = new Error(
      json.message || json.error || `ProwlPay transfer status failed (HTTP ${res.status})`
    );
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }

  return {
    transferId: String(data?.id || transferId).trim(),
    providerReference: String(data?.provider_reference || "").trim(),
    status: String(data?.status || "UNKNOWN").trim().toUpperCase(),
    raw: json
  };
}
