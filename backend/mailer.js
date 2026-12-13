const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";
const APP_URL = (process.env.FRONTEND_URL || "https://monte-gg.github.io/monte-wallet-").replace(/\/+$/, "");
const LOGO_URL = `${APP_URL}/logo-dark.png`;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };
    return map[ch];
  });
}

export function isBrevoConfigured() {
  return Boolean((process.env.BREVO_API_KEY || "").trim());
}

/**
 * Shared Monte Wallet email layout matching the app's forest-green, lime, and warm-paper design.
 */
function renderWalletEmail({ preheader = "", eyebrow = "MONTE WALLET", heading, bodyHtml, code = "", ctaLabel = "", ctaUrl = "" }) {
  const codeBlock = code
    ? `
      <div style="margin:24px 0;padding:20px 24px;border-radius:16px;background:#f6f3ec;border:1px dashed #c9d5cd;text-align:center;">
        <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#1c6a53;margin-bottom:8px;">
          Verification Code
        </div>
        <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:34px;font-weight:800;letter-spacing:0.28em;color:#0d3b2e;line-height:1.1;">
          ${escapeHtml(code)}
        </div>
        <div style="font-size:12px;color:#718079;margin-top:10px;">
          Expires in 15 minutes · Do not share this code with anyone
        </div>
      </div>`
    : "";

  const ctaBlock =
    ctaLabel && ctaUrl
      ? `
      <div style="margin:26px 0 8px;">
        <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:13px 24px;border-radius:12px;background:#c9f26c;color:#0d3b2e;font-weight:800;font-size:14px;text-decoration:none;">
          ${escapeHtml(ctaLabel)}
        </a>
      </div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:#f6f3ec;font-family:'Plus Jakarta Sans','Segoe UI',Arial,sans-serif;color:#13241f;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f3ec;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:24px;overflow:hidden;border:1px solid #e5e3da;box-shadow:0 18px 44px rgba(19,36,31,0.08);">
          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,#0d3b2e,#14503e);padding:26px 32px;border-bottom:4px solid #c9f26c;">
              <img src="${LOGO_URL}" alt="Monte Wallet" height="34" style="display:block;height:34px;width:auto;border:0;" />
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              <div style="font-size:11px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#1c6a53;margin-bottom:8px;">
                ${escapeHtml(eyebrow)}
              </div>
              <h1 style="margin:0 0 14px;font-size:24px;line-height:1.2;color:#13241f;letter-spacing:-0.02em;">
                ${escapeHtml(heading)}
              </h1>
              <div style="font-size:15px;line-height:1.65;color:#334c43;">
                ${bodyHtml}
              </div>
              ${codeBlock}
              ${ctaBlock}
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background:#fbf9f4;padding:20px 32px;border-top:1px solid #e5e3da;font-size:12px;color:#718079;line-height:1.6;">
              <strong style="color:#13241f;">Monte Wallet</strong> · Your everyday money, bills, savings &amp; PDF receipts in one calm place.<br />
              <a href="${APP_URL}/" style="color:#1c6a53;text-decoration:none;font-weight:600;">Open Monte Wallet</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendEmail({ to, toName = "", subject, html }) {
  const apiKey = (process.env.BREVO_API_KEY || "").trim();
  const senderEmail = (
    process.env.BREVO_SENDER_EMAIL ||
    process.env.EMAIL_FROM ||
    "samuelnzunga405@gmail.com"
  ).trim();
  const senderName = (process.env.BREVO_SENDER_NAME || "Monte Wallet").trim();

  if (!apiKey) {
    console.warn("[monte-wallet-mailer] BREVO_API_KEY is not set; skipping email send.");
    return { sent: false, error: "BREVO_API_KEY not configured" };
  }
  if (!to) {
    return { sent: false, error: "Recipient email is required" };
  }

  try {
    const response = await fetch(BREVO_ENDPOINT, {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email: String(to).trim(), name: String(toName || to).trim() }],
        subject,
        htmlContent: html
      }),
      signal: AbortSignal.timeout(10_000)
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.error(`[monte-wallet-mailer] Brevo error ${response.status}:`, errText.slice(0, 240));
      return { sent: false, error: `Brevo HTTP ${response.status}` };
    }
    return { sent: true };
  } catch (err) {
    console.error("[monte-wallet-mailer] Failed to send email:", err.message);
    return { sent: false, error: err.message };
  }
}

export async function sendVerificationCodeEmail({ email, name = "there", code }) {
  const safeName = escapeHtml(name || "there");
  const html = renderWalletEmail({
    preheader: `Your Monte Wallet verification code is ${code}`,
    eyebrow: "VERIFY YOUR ACCOUNT",
    heading: `Confirm your email, ${safeName}`,
    bodyHtml: `
      <p style="margin:0 0 12px;">Welcome to <strong>Monte Wallet</strong>! Enter the 6-digit verification code below to confirm your email address and activate your new wallet.</p>
      <p style="margin:0;">If you didn't request this code, you can safely ignore this email.</p>
    `,
    code
  });
  return sendEmail({
    to: email,
    toName: name,
    subject: `${code} is your Monte Wallet verification code`,
    html
  });
}

export async function sendWelcomeEmail({ email, name = "there" }) {
  const safeName = escapeHtml(name || "there");
  const html = renderWalletEmail({
    preheader: "Your Monte Wallet account is verified and ready.",
    eyebrow: "WELCOME TO MONTE WALLET",
    heading: `Your wallet is ready, ${safeName}!`,
    bodyHtml: `
      <p style="margin:0 0 12px;">Your email has been verified and your Monte Wallet account is now active starting cleanly at <strong>KSH. 0.00</strong>.</p>
      <ul style="margin:0 0 12px;padding-left:20px;color:#334c43;">
        <li style="margin-bottom:6px;">Connect your M-Pesa number for live deposits and withdrawals.</li>
        <li style="margin-bottom:6px;">Automate recurring bills from a dedicated bills budget.</li>
        <li style="margin-bottom:6px;">Grow locked savings goals and download official PDF receipts.</li>
      </ul>
    `,
    ctaLabel: "Open my Monte Wallet",
    ctaUrl: `${APP_URL}/`
  });
  return sendEmail({
    to: email,
    toName: name,
    subject: "Welcome to Monte Wallet — Your account is ready",
    html
  });
}

export async function sendPinResetEmail({ email, name = "there", code }) {
  const safeName = escapeHtml(name || "there");
  const html = renderWalletEmail({
    preheader: `Your Monte Wallet PIN reset code is ${code}`,
    eyebrow: "SECURITY · PIN RESET",
    heading: `Reset your 4-digit PIN`,
    bodyHtml: `
      <p style="margin:0 0 12px;">Hi ${safeName}, we received a request to reset the 4-digit PIN for your Monte Wallet account.</p>
      <p style="margin:0;">Enter the 6-digit code below in Monte Wallet to choose a new PIN. If you didn't request this, ignore this message.</p>
    `,
    code
  });
  return sendEmail({
    to: email,
    toName: name,
    subject: `${code} — Monte Wallet PIN reset code`,
    html
  });
}

export async function sendSecurityCodeEmail({ email, name = "there", code, purpose = "verification" }) {
  const safeName = escapeHtml(name || "there");
  const purposeLabel = purpose === "login" ? "sign-in" : "security verification";
  const html = renderWalletEmail({
    preheader: `Your Monte Wallet ${purposeLabel} code is ${code}`,
    eyebrow: "SECURITY · 2-STEP VERIFICATION",
    heading: `Your ${purposeLabel} code`,
    bodyHtml: `
      <p style="margin:0 0 12px;">Hi ${safeName}, use the 6-digit code below to complete your ${purposeLabel} for Monte Wallet.</p>
      <p style="margin:0;">This code expires in 10 minutes. If you didn't request it, secure your account and ignore this email.</p>
    `,
    code
  });
  return sendEmail({
    to: email,
    toName: name,
    subject: `${code} is your Monte Wallet ${purposeLabel} code`,
    html
  });
}

export async function sendAccountDeletedEmail({ email, name = "there" }) {
  const safeName = escapeHtml(name || "there");
  const html = renderWalletEmail({
    preheader: "Your Monte Wallet account has been permanently deleted.",
    eyebrow: "ACCOUNT DELETED",
    heading: `Goodbye, ${safeName}`,
    bodyHtml: `
      <p style="margin:0 0 12px;">This confirms that your <strong>Monte Wallet</strong> account and associated wallet records have been permanently deleted as requested.</p>
      <p style="margin:0;">You are always welcome back anytime if you decide to create a fresh wallet in the future.</p>
    `,
    ctaLabel: "Visit Monte Wallet",
    ctaUrl: `${APP_URL}/`
  });
  return sendEmail({
    to: email,
    toName: name,
    subject: "Monte Wallet — Account permanently deleted",
    html
  });
}

export async function sendLoginAlertEmail({ email, name = "there", timestamp = new Date().toISOString() }) {
  const safeName = escapeHtml(name || "there");
  const safeTime = escapeHtml(new Date(timestamp).toLocaleString("en-KE", { timeZone: "Africa/Nairobi" }));
  const html = renderWalletEmail({
    preheader: "A successful sign-in to your Monte Wallet was recorded.",
    eyebrow: "SECURITY ALERT",
    heading: `New login, ${safeName}`,
    bodyHtml: `<p style="margin:0;">Your Monte Wallet account was signed into at <strong>${safeTime} (EAT)</strong>. If this was not you, change your PIN and contact support.</p>`
  });
  return sendEmail({ to: email, toName: name, subject: "Monte Wallet — New login alert", html });
}

export async function sendWithdrawalAlertEmail({ email, name = "there", amount, fee, phone, reference, timestamp = new Date().toISOString() }) {
  const safeName = escapeHtml(name || "there");
  const safeTime = escapeHtml(new Date(timestamp).toLocaleString("en-KE", { timeZone: "Africa/Nairobi" }));
  const html = renderWalletEmail({
    preheader: `M-Pesa withdrawal of KSH. ${Number(amount || 0).toFixed(2)} completed.`,
    eyebrow: "WITHDRAWAL ALERT",
    heading: `Withdrawal completed, ${safeName}`,
    bodyHtml: `<p style="margin:0 0 10px;">KSH. <strong>${Number(amount || 0).toFixed(2)}</strong> was sent to M-Pesa number <strong>${escapeHtml(phone || "")}</strong>. Service fee: KSH. ${Number(fee || 0).toFixed(2)}.</p><p style="margin:0;">Reference: <strong>${escapeHtml(reference || "")}</strong><br />Time: ${safeTime} (EAT)</p>`
  });
  return sendEmail({ to: email, toName: name, subject: "Monte Wallet — M-Pesa withdrawal completed", html });
}

export async function sendDepositConfirmationEmail({ email, name = "there", amount, fee, reference, timestamp = new Date().toISOString() }) {
  const safeName = escapeHtml(name || "there");
  const safeTime = escapeHtml(new Date(timestamp).toLocaleString("en-KE", { timeZone: "Africa/Nairobi" }));
  const html = renderWalletEmail({
    preheader: `Your M-Pesa deposit of KSH. ${Number(amount || 0).toFixed(2)} is in your Monte Wallet.`,
    eyebrow: "DEPOSIT CONFIRMED",
    heading: `Money added, ${safeName}`,
    bodyHtml: `<p style="margin:0 0 10px;">KSH. <strong>${Number(amount || 0).toFixed(2)}</strong> was credited to your wallet. M-Pesa service fee: KSH. ${Number(fee || 0).toFixed(2)}.</p><p style="margin:0;">Reference: <strong>${escapeHtml(reference || "")}</strong><br />Time: ${safeTime} (EAT)</p>`
  });
  return sendEmail({ to: email, toName: name, subject: "Monte Wallet — M-Pesa deposit confirmed", html });
}

export async function sendBillReminderEmail({ email, name = "there", billName, amount, daysUntilDue }) {
  const safeName = escapeHtml(name || "there");
  const safeBill = escapeHtml(billName || "Your bill");
  const dueText = Number(daysUntilDue) === 0 ? "is due today" : `is due in ${Number(daysUntilDue)} day${Number(daysUntilDue) === 1 ? "" : "s"}`;
  const html = renderWalletEmail({
    preheader: `${safeBill} ${dueText}.`,
    eyebrow: "BILL REMINDER",
    heading: `Upcoming bill, ${safeName}`,
    bodyHtml: `<p style="margin:0;">${safeBill} ${dueText}. Planned amount: <strong>KSH. ${Number(amount || 0).toFixed(2)}</strong>. Check that your Bills Budget has enough funds.</p>`
  });
  return sendEmail({ to: email, toName: name, subject: `Monte Wallet — ${safeBill} ${dueText}`, html });
}

export async function sendEmailChangedEmail({ oldEmail, newEmail, name = "there" }) {
  const safeName = escapeHtml(name || "there");
  const safeOld = escapeHtml(oldEmail || "");
  const safeNew = escapeHtml(newEmail || "");

  const newHtml = renderWalletEmail({
    preheader: `Your Monte Wallet email is now ${newEmail}.`,
    eyebrow: "ACCOUNT · EMAIL UPDATED",
    heading: `Email updated, ${safeName}`,
    bodyHtml: `<p style="margin:0 0 10px;">Your Monte Wallet sign-in and alert email address has been changed from <strong>${safeOld}</strong> to <strong>${safeNew}</strong>.</p><p style="margin:0;">Future receipts, security alerts, and 2-Step Verification codes will arrive at this address.</p>`,
    ctaLabel: "Open Monte Wallet",
    ctaUrl: `${APP_URL}/`
  });

  const oldHtml = renderWalletEmail({
    preheader: "Your Monte Wallet email address was changed.",
    eyebrow: "SECURITY NOTICE",
    heading: `Email changed on your wallet`,
    bodyHtml: `<p style="margin:0;">Hi ${safeName}, the email address on your Monte Wallet was changed from <strong>${safeOld}</strong> to <strong>${safeNew}</strong>. If you did not authorize this change, contact Monte Wallet Support immediately.</p>`
  });

  const [newRes] = await Promise.all([
    sendEmail({ to: newEmail, toName: name, subject: "Monte Wallet — Your email address was updated", html: newHtml }),
    oldEmail && oldEmail !== newEmail
      ? sendEmail({ to: oldEmail, toName: name, subject: "Monte Wallet — Security notice: email changed", html: oldHtml }).catch(() => ({ sent: false }))
      : Promise.resolve({ sent: false })
  ]);
  return newRes;
}

export async function sendSupportTicketEmail({ fromEmail, fromName = "Monte User", category = "General", reference = "", message = "" }) {
  const supportInbox = (
    process.env.SUPPORT_EMAIL ||
    process.env.BREVO_SENDER_EMAIL ||
    process.env.EMAIL_FROM ||
    "samuelnzunga405@gmail.com"
  ).trim();
  const ticketId = `MW-SUP-${Date.now().toString(36).toUpperCase()}`;
  const safeName = escapeHtml(fromName || "Monte User");
  const safeEmail = escapeHtml(fromEmail || "unknown");
  const safeCat = escapeHtml(category || "General");
  const safeRef = escapeHtml(reference || "—");
  const safeMsg = escapeHtml(message || "").replace(/\n/g, "<br />");

  const adminHtml = renderWalletEmail({
    preheader: `[${ticketId}] ${category} support request from ${fromEmail}`,
    eyebrow: `SUPPORT TICKET · ${ticketId}`,
    heading: `${safeCat} help request`,
    bodyHtml: `
      <p style="margin:0 0 10px;"><strong>From:</strong> ${safeName} (${safeEmail})<br />
      <strong>Category:</strong> ${safeCat}<br />
      <strong>Transaction / Ref:</strong> ${safeRef}</p>
      <div style="padding:14px 16px;border-radius:12px;background:#f6f3ec;border:1px solid #e5e3da;font-size:14px;color:#13241f;">
        ${safeMsg}
      </div>
    `
  });

  const sent = await sendEmail({
    to: supportInbox,
    toName: "Monte Wallet Support",
    subject: `[${ticketId}] Monte Wallet Support: ${category}`,
    html: adminHtml
  });

  if (fromEmail && sent?.sent) {
    const ackHtml = renderWalletEmail({
      preheader: `We received your Monte Wallet support request (${ticketId}).`,
      eyebrow: "HELP & SUPPORT",
      heading: `We got your message, ${safeName}`,
      bodyHtml: `<p style="margin:0 0 10px;">Thanks for reaching out! Your support ticket <strong>${escapeHtml(ticketId)}</strong> (${safeCat}) has been received and our team will reply to <strong>${safeEmail}</strong>.</p><p style="margin:0;color:#718079;font-size:13px;">Reference: ${safeRef}</p>`
    });
    sendEmail({
      to: fromEmail,
      toName: fromName,
      subject: `Monte Wallet Support — Ticket ${ticketId} received`,
      html: ackHtml
    }).catch(() => {});
  }

  return { ticketId, sent: Boolean(sent?.sent) };
}
