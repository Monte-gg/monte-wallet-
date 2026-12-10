(() => {
  "use strict";

  const API_BASE_URL = (window.MONTE_WALLET_API_URL || "https://monte-wallet-api.onrender.com").replace(/\/+$/, "");
  const token = new URLSearchParams(window.location.search).get("link") || "";
  const $ = (selector) => document.querySelector(selector);
  let requestReference = "";
  let polling = false;

  function showStatus(message, kind = "info") {
    const status = $("#payment-status");
    status.textContent = message;
    status.dataset.kind = kind;
    status.hidden = false;
  }

  function money(value) {
    return `KES ${Number(value).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  async function api(path, options = {}) {
    const response = await fetch(`${API_BASE_URL}${path}`, {
      method: options.method || "GET",
      headers: { Accept: "application/json", ...(options.body ? { "Content-Type": "application/json" } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || "Could not connect to the payment service.");
    return data;
  }

  async function loadLink() {
    if (!token) throw new Error("This payment link is missing or incomplete.");
    const link = await api(`/api/prowlpay/deposit-links/${encodeURIComponent(token)}`);
    $("#payment-recipient").textContent = `${link.recipientName} is requesting a wallet deposit${link.note ? ` · ${link.note}` : ""}.`;
    $("#payment-credit").textContent = money(link.amount);
    $("#payment-fee").textContent = money(link.serviceFee);
    $("#payment-total").textContent = money(link.totalCharged);
    $("#payment-details").hidden = false;
  }

  async function handleSubmit(event) {
    event.preventDefault();
    $("#payment-error").hidden = true;
    const button = $("#payment-submit");
    button.disabled = true;
    button.textContent = "Sending M-Pesa prompt…";
    try {
      const response = await api(`/api/prowlpay/deposit-links/${encodeURIComponent(token)}/stk-push`, {
        method: "POST",
        body: { phone: $("#payment-phone").value.trim() }
      });
      requestReference = response.reference;
      button.textContent = "Waiting for payment…";
      showStatus(`M-Pesa prompt sent. Approve ${money(response.totalCharged)} on your phone.`, "info");
      pollStatus(0);
    } catch (error) {
      $("#payment-error").textContent = error.message;
      $("#payment-error").hidden = false;
      button.disabled = false;
      button.textContent = "Continue with M-Pesa";
    }
  }

  async function pollStatus(attempt) {
    if (polling || !requestReference) return;
    if (attempt >= 45) {
      $("#payment-submit").disabled = false;
      $("#payment-submit").textContent = "Try payment again";
      showStatus("We have not received confirmation yet. If you approved the prompt, check again shortly or contact the wallet owner.", "error");
      return;
    }
    polling = true;
    try {
      const result = await api(`/api/prowlpay/deposit-links/${encodeURIComponent(token)}/status/${encodeURIComponent(requestReference)}`);
      if (result.status === "completed") {
        $("#payment-submit").disabled = true;
        showStatus(`Payment confirmed. The wallet has been credited. M-Pesa receipt: ${result.mpesaReceipt || requestReference}.`, "success");
        return;
      }
      if (result.status === "failed") {
        $("#payment-submit").disabled = false;
        $("#payment-submit").textContent = "Try payment again";
        showStatus(result.reason || "The payment was not completed. You can try again.", "error");
        return;
      }
      showStatus("Waiting for M-Pesa confirmation…", "info");
    } catch (error) {
      showStatus(error.message || "Could not check the payment status yet.", "error");
    } finally {
      polling = false;
    }
    window.setTimeout(() => pollStatus(attempt + 1), 4000);
  }

  document.addEventListener("DOMContentLoaded", async () => {
    $("#payment-form").addEventListener("submit", handleSubmit);
    try {
      await loadLink();
    } catch (error) {
      $("#payment-recipient").textContent = "This deposit request is not available.";
      showStatus(error.message || "This payment link is invalid or expired.", "error");
    }
  });
})();

