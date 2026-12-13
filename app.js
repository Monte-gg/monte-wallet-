/* =========================================================
   MONTE WALLET — APP.JS
   Wallet dashboard with local demo flows and server-side ProwlPay payments.

   BIG IDEA:
   1. The browser caches wallet state and the logged-in session.
   2. Live ProwlPay deposits and withdrawals are handled by the backend.
   3. Local demo changes call saveCurrentUser() and renderAll().
   ========================================================= */

(() => {
  "use strict";

  /* ---------- 1. Constants ---------- */

  const API_BASE_URL = (
    window.MONTE_WALLET_API_URL || "https://monte-wallet-api.onrender.com"
  ).replace(/\/+$/, "");

  const SUPABASE_URL = "https://zffoozoifgmgplukzxzd.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY =
    "sb_publishable_ZIi8Hol_U8AMTrrRdgAJdw_CxUiMNpa";

  window.MONTE_WALLET_API_URL = API_BASE_URL;

  const STORAGE = {
    users: "monteWallet.users.v1",
    session: "monteWallet.session.v1",
    token: "monteWallet.token.v1",
    withdrawalRequests: "monteWallet.withdrawalRequests.v1",
    transferRequests: "monteWallet.transferRequests.v1",
    theme: "monteWallet.theme.v1"
  };

  const CURRENCIES = {
    KES: { rate: 1, label: "KES", symbol: "KSH. " },
    USD: { rate: 0.0077, label: "USD", symbol: "$" },
    EUR: { rate: 0.0071, label: "EUR", symbol: "€" },
    GBP: { rate: 0.0061, label: "GBP", symbol: "£" }
  };

  const METHOD_META = {
    mpesa: {
      label: "M-Pesa",
      icon: "phone",
      detailLabel: "M-Pesa phone number",
      placeholder: "e.g. 0712 345 678"
    }
  };

  const VIEW_META = {
    overview: {
      eyebrow: "Overview",
      title: "Your wallet",
      subtitle: "Here is what is happening with your money today."
    },
    activity: {
      eyebrow: "Activity",
      title: "All transactions",
      subtitle: "Every deposit, withdrawal, bill payment and transfer in one place."
    },
    bills: {
      eyebrow: "Bills & budget",
      title: "Bills & budget",
      subtitle: "Set money aside and let scheduled bills pay themselves."
    },
    savings: {
      eyebrow: "Savings",
      title: "Locked savings",
      subtitle: "Keep goals separate from your everyday spending money."
    },
    chama: {
      eyebrow: "Chama & Groups",
      title: "Chama & Groups",
      subtitle: "Rotate contributions with friends and family — the pot pays one member each round."
    },
    receipts: {
      eyebrow: "Receipts",
      title: "Transaction receipts",
      subtitle: "View, print, or download PDF receipts for every transaction."
    },
    profile: {
      eyebrow: "Profile",
      title: "Your profile",
      subtitle: "Manage your personal details, photo and invites."
    },
    security: {
      eyebrow: "Security",
      title: "Account security",
      subtitle: "PIN, two-step verification, passkeys, limits and emergency freeze."
    },
    "payment-methods": {
      eyebrow: "Payment methods",
      title: "Payment methods",
      subtitle: "Add, view, and manage M-Pesa numbers saved in Monte Wallet."
    },
    settings: {
      eyebrow: "Settings",
      title: "Wallet settings",
      subtitle: "Manage currency display, auto-save rules, alerts, and appearance."
    },
    help: {
      eyebrow: "Help & Support",
      title: "Help center",
      subtitle: "Answers, troubleshooting tips, and direct support for Monte Wallet."
    }
  };

  const TYPE_LABELS = {
    deposit: "Deposit",
    withdrawal: "Withdrawal",
    receive: "Money received",
    transfer: "Money sent",
    bill: "Bill payment",
    budget: "Bills budget transfer",
    savings: "Savings transfer"
  };

  /* ---------- 2. App state ---------- */

  const state = {
    user: null,
    isGuest: false,
    activeView: "overview",
    authMode: "login",
    activityFilter: "all",
    activityMonth: monthKey(),
    activityFrom: "",
    activityTo: "",
    activityQuery: "",
    activityResults: [],
    pendingPayRequest: (() => {
      const params = new URLSearchParams(window.location.search);
      const recipient = params.get("pay");
      return recipient ? { recipient, amount: params.get("amount") || "", note: params.get("note") || "" } : null;
    })(),
    referralCode: new URLSearchParams(window.location.search).get("ref") || "",
    receiptsQuery: "",
    receiptsFilter: "all",
    chamas: [],
    privacyHidden: false,
    virtualCardRevealed: false,
    virtualCardFrozen: false,
    pendingVirtualCardCopy: "",
    selectedReceiptId: null,
    depositTimer: null,
    syncTimer: null,
    googleSignup: null,
    pendingSignup: null,
    resendCooldownTimer: null,
    forgotPinSession: null,
    inactivityTimer: null,
    lastActivityAt: 0,
    isWalletLocked: false,
    prowlpay: {
      minDepositKes: 10,
      loaded: false
    },
    theme: "light",
    backend: {
      url: API_BASE_URL,
      online: false,
      checking: false,
      service: null,
      database: null,
      lastChecked: null
    }
  };

  let withdrawFeeTimer = null;
  let withdrawFeeRequestId = 0;
  let withdrawalRequest = null;
  let transferRequest = null;
  const withdrawalPolls = new Set();
  let chamasLoadedAt = 0;
  let chamaDraftMembers = [];

  /* ---------- 3. Tiny helpers ---------- */

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => {
      const map = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
      };
      return map[character];
    });
  }

  function icon(name, className = "icon") {
    return `<svg class="${className}" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
  }

  function uid(prefix = "id") {
    if (window.crypto?.randomUUID) {
      return `${prefix}_${crypto.randomUUID()}`;
    }
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function round2(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  function makeReference() {
    const random = Math.random().toString(36).slice(2, 6).toUpperCase();
    return `MW-${Date.now().toString(36).toUpperCase()}-${random}`;
  }

  function monthKey(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }

  function daysInMonth(date = new Date()) {
    return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  }

  function isEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
  }

  function isPin(value) {
    return /^\d{4}$/.test(value);
  }

  function initials(name) {
    const parts = String(name || "Monte User")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!parts.length) return "MW";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  function firstName(name) {
    return String(name || "there").trim().split(/\s+/)[0];
  }

  function greeting() {
    const hour = new Date().getHours();
    if (hour < 12) return "Good morning";
    if (hour < 17) return "Good afternoon";
    return "Good evening";
  }

  function ordinal(day) {
    const value = Number(day);
    if (value % 100 >= 11 && value % 100 <= 13) return `${value}th`;
    if (value % 10 === 1) return `${value}st`;
    if (value % 10 === 2) return `${value}nd`;
    if (value % 10 === 3) return `${value}rd`;
    return `${value}th`;
  }

  function formatDateTime(isoDate) {
    const date = new Date(isoDate);
    return new Intl.DateTimeFormat("en-KE", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }).format(date);
  }

  function formatShortDate(isoDate) {
    return new Intl.DateTimeFormat("en-KE", {
      day: "numeric",
      month: "short",
      year: "numeric"
    }).format(new Date(isoDate));
  }

  function formatMoney(amount, { reveal = false } = {}) {
    const currencyCode = state.user?.wallet?.currency || "KES";
    const currency = CURRENCIES[currencyCode] || CURRENCIES.KES;
    if (state.privacyHidden && !reveal) return `${currency.symbol}••••••`;
    const converted = Number(amount || 0) * currency.rate;
    const formatted = new Intl.NumberFormat("en-KE", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(converted);
    return `${currency.symbol}${formatted}`;
  }

  function animateBalanceDisplay(element, targetAmount) {
    if (!element) return;
    const target = Number(targetAmount || 0);
    const previous = Number(element._balanceCurrent ?? element.dataset.balanceValue ?? 0);
    if (element._balanceFrame) window.cancelAnimationFrame(element._balanceFrame);
    if (state.privacyHidden || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || !Number.isFinite(previous) || previous === target) {
      element._balanceCurrent = target;
      element.dataset.balanceValue = String(target);
      element.textContent = formatMoney(target);
      return;
    }
    const start = performance.now();
    const duration = 620;
    const tick = (now) => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - progress) ** 3;
      const value = previous + (target - previous) * eased;
      element._balanceCurrent = value;
      element.textContent = formatMoney(value);
      if (progress < 1) element._balanceFrame = window.requestAnimationFrame(tick);
      else {
        element._balanceFrame = null;
        element._balanceCurrent = target;
        element.dataset.balanceValue = String(target);
        element.textContent = formatMoney(target);
      }
    };
    element._balanceFrame = window.requestAnimationFrame(tick);
  }

  function amountFrom(input, max = 1000000) {
    const raw = String(input.value || "").trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value <= 0) {
      return { error: "Enter an amount greater than zero." };
    }
    if (value > max) {
      return { error: "That amount is too large for this demo." };
    }
    const rounded = round2(value);
    if (rounded < 0.01) {
      return { error: "Enter at least KSH. 0.01." };
    }
    return { value: rounded };
  }

  function setFormError(id, message) {
    const element = document.getElementById(id);
    if (!element) return;
    element.textContent = message;
    element.hidden = false;
  }

  function clearFormError(id) {
    const element = document.getElementById(id);
    if (!element) return;
    element.textContent = "";
    element.hidden = true;
  }

  function setIfIdle(selector, value) {
    const element = $(selector);
    if (element && document.activeElement !== element) {
      element.value = value;
    }
  }

  function emptyState(title, message, iconName = "activity", actionHtml = "") {
    return `
      <div class="empty-state">
        <span class="empty-state-icon">${icon(iconName)}</span>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(message)}</p>
        ${actionHtml}
      </div>
    `;
  }

  /* ---------- 4. Saving and loading localStorage ---------- */

  function loadUsers() {
    try {
      const raw = localStorage.getItem(STORAGE.users);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      console.warn("Could not read saved users:", error);
      return {};
    }
  }

  function writeUsers(users) {
    try {
      localStorage.setItem(STORAGE.users, JSON.stringify(users));
    } catch (error) {
      console.warn("Could not save users:", error);
      showToast("Storage problem", "Your browser could not save this change.", "error");
    }
  }

  function readWithdrawalRequest(email) {
    try {
      const requests = JSON.parse(localStorage.getItem(STORAGE.withdrawalRequests) || "{}");
      return requests[email.trim().toLowerCase()] || null;
    } catch (error) {
      console.warn("Could not read the pending withdrawal request:", error);
      return null;
    }
  }

  function writeWithdrawalRequest(email, request) {
    try {
      const requests = JSON.parse(localStorage.getItem(STORAGE.withdrawalRequests) || "{}");
      requests[email.trim().toLowerCase()] = request;
      localStorage.setItem(STORAGE.withdrawalRequests, JSON.stringify(requests));
    } catch (error) {
      console.warn("Could not save the pending withdrawal request:", error);
    }
  }

  function clearWithdrawalRequest(email) {
    try {
      const requests = JSON.parse(localStorage.getItem(STORAGE.withdrawalRequests) || "{}");
      delete requests[email.trim().toLowerCase()];
      localStorage.setItem(STORAGE.withdrawalRequests, JSON.stringify(requests));
    } catch (error) {
      console.warn("Could not clear the pending withdrawal request:", error);
    }
  }

  function readTransferRequest(email) {
    try {
      const requests = JSON.parse(localStorage.getItem(STORAGE.transferRequests) || "{}");
      return requests[email.trim().toLowerCase()] || null;
    } catch { return null; }
  }

  function writeTransferRequest(email, request) {
    try {
      const requests = JSON.parse(localStorage.getItem(STORAGE.transferRequests) || "{}");
      requests[email.trim().toLowerCase()] = request;
      localStorage.setItem(STORAGE.transferRequests, JSON.stringify(requests));
    } catch { /* Request remains retryable for this page session. */ }
  }

  function clearTransferRequest(email) {
    try {
      const requests = JSON.parse(localStorage.getItem(STORAGE.transferRequests) || "{}");
      delete requests[email.trim().toLowerCase()];
      localStorage.setItem(STORAGE.transferRequests, JSON.stringify(requests));
    } catch { /* Ignore optional local cleanup errors. */ }
  }

  function saveCurrentUser() {
    if (!state.user || state.isGuest) return;
    const users = loadUsers();
    users[state.user.email.trim().toLowerCase()] = state.user;
    writeUsers(users);
    scheduleBackendSync();
  }

  function saveSession(email) {
    localStorage.setItem(STORAGE.session, email.trim().toLowerCase());
  }

  function clearSession() {
    localStorage.removeItem(STORAGE.session);
    localStorage.removeItem(STORAGE.token);
  }

  function getAuthToken() {
    try {
      return localStorage.getItem(STORAGE.token) || "";
    } catch {
      return "";
    }
  }

  function saveAuthToken(token) {
    if (!token) return;
    try {
      localStorage.setItem(STORAGE.token, String(token));
    } catch {
      // Ignore storage errors for optional token.
    }
  }

  /* ---------- 4b. Backend API (Render) ---------- */

  async function apiFetch(path, options = {}) {
    const { method = "GET", body, timeoutMs = 15_000, headers = {} } = options;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    try {
      const requestHeaders = {
        Accept: "application/json",
        ...headers
      };
      if (body !== undefined) {
        requestHeaders["Content-Type"] = "application/json";
      }
      const token = getAuthToken();
      if (token && !requestHeaders.Authorization) {
        requestHeaders.Authorization = `Bearer ${token}`;
      }

      const response = await fetch(`${API_BASE_URL}${path}`, {
        method,
        headers: requestHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });

      const text = await response.text().catch(() => "");
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }

      return {
        ok: response.ok,
        status: response.status,
        data
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        networkError: true,
        error: error?.name === "AbortError" ? "Request timed out" : error?.message || "Network error",
        data: null
      };
    } finally {
      window.clearTimeout(timer);
    }
  }

  function updateBackendStatusUI() {
    const el = $("#backend-status-text");
    if (!el) return;

    const host = API_BASE_URL.replace(/^https?:\/\//, "");
    if (state.backend.checking) {
      el.textContent = `Backend: connecting to ${host}...`;
    } else if (state.backend.online) {
      el.textContent = `Connected to backend (${host}). Local backup active.`;
    } else {
      el.textContent = `Backend configured (${host}) — using local storage while offline.`;
    }
  }

  async function checkBackendHealth() {
    state.backend.checking = true;
    updateBackendStatusUI();

    const res = await apiFetch("/health", { timeoutMs: 25_000 });
    state.backend.checking = false;
    state.backend.lastChecked = new Date().toISOString();

    if (res.ok && res.data?.ok) {
      state.backend.online = true;
      state.backend.service = res.data.service || "monte-backend";
      state.backend.database = res.data.database || null;
    } else {
      state.backend.online = false;
    }

    updateBackendStatusUI();
    return state.backend.online;
  }

  function scheduleBackendSync() {
    if (!state.user || state.isGuest) return;
    if (state.syncTimer) {
      window.clearTimeout(state.syncTimer);
    }
    state.syncTimer = window.setTimeout(async () => {
      state.syncTimer = null;
      if (!state.user) return;
      const email = state.user.email;
      const userId = state.user.id;
      const submittedWallet = JSON.stringify(state.user.wallet);
      const syncRes = await apiFetch("/api/wallet/sync", {
        method: "PUT",
        body: {
          email,
          fullName: state.user.fullName,
          phone: state.user.phone || "",
          country: state.user.country || "Kenya",
          avatar: state.user.avatar || "",
          passwordHash: state.user.passwordHash || "",
          pinHash: state.user.pinHash,
          wallet: state.user.wallet
        },
        timeoutMs: 10_000
      });
      if (syncRes.ok && syncRes.data?.user?.wallet) {
        if (syncRes.data.token) saveAuthToken(syncRes.data.token);
        if (
          state.user?.id === userId &&
          JSON.stringify(state.user.wallet) === submittedWallet
        ) {
          state.user = syncRes.data.user;
          const currentUsers = loadUsers();
          currentUsers[state.user.email.trim().toLowerCase()] = state.user;
          writeUsers(currentUsers);
          renderAll();
        } else if (state.user?.id === userId) {
          scheduleBackendSync();
        }
      } else if (syncRes.status === 409 && syncRes.data?.user?.wallet) {
        if (state.user?.id === userId) {
          state.user = syncRes.data.user;
          const currentUsers = loadUsers();
          currentUsers[state.user.email.trim().toLowerCase()] = state.user;
          writeUsers(currentUsers);
          renderAll();
          showToast(
            "Wallet refreshed",
            "A newer server update was applied. Please retry your last wallet change.",
            "info"
          );
        }
      } else {
        console.error(
          "Wallet sync failed:",
          syncRes.data?.error || `HTTP ${syncRes.status || "network error"}`
        );
        showToast(
          "Wallet sync failed",
          "Your wallet could not be verified with the server. Try again before making a withdrawal.",
          "error"
        );
      }
    }, 800);
  }

  /* ---------- 4c. Theme (Light / Dark) ---------- */

  function applyTheme(theme) {
    const resolved = theme === "dark" ? "dark" : "light";
    state.theme = resolved;
    document.documentElement.setAttribute("data-theme", resolved);
    try {
      localStorage.setItem(STORAGE.theme, resolved);
    } catch {
      // Ignore storage errors.
    }
    const themeSwitch = $("#theme-toggle-switch");
    if (themeSwitch) themeSwitch.checked = resolved === "dark";
    const metaTheme = $('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", resolved === "dark" ? "#0c1512" : "#0d3b2e");
  }

  function initTheme() {
    let saved = "";
    try {
      saved = localStorage.getItem(STORAGE.theme) || "";
    } catch {
      saved = "";
    }
    if (saved === "dark" || saved === "light") {
      applyTheme(saved);
    } else {
      const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
      applyTheme(prefersDark ? "dark" : "light");
    }
  }

  function toggleTheme() {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  }

  /* ---------- 4d. Google OAuth (Sign-up only) ---------- */

  function startGoogleSignup() {
    const redirectTo = `${window.location.origin}${window.location.pathname}`;
    const url = `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(
      redirectTo
    )}`;
    window.location.href = url;
  }

  async function handleGoogleOAuthCallback() {
    const hash = window.location.hash || "";
    if (!hash.includes("access_token=")) return;

    const params = new URLSearchParams(hash.replace(/^#/, ""));
    const accessToken = params.get("access_token");
    if (!accessToken) return;

    // Clean OAuth tokens out of the address bar immediately.
    window.history.replaceState(null, document.title, window.location.pathname + window.location.search);

    try {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: `Bearer ${accessToken}`
        }
      });
      if (!res.ok) throw new Error("Could not read Google account details.");
      const googleUser = await res.json();
      const email = String(googleUser?.email || "").trim().toLowerCase();
      const meta = googleUser?.user_metadata || {};
      const fullName = String(
        meta.full_name || meta.name || (email ? email.split("@")[0] : "")
      ).trim();

      if (!email) throw new Error("Google did not return an email address.");

      state.googleSignup = { email, fullName };
      openAuth("signup");
      $("#auth-name").value = fullName;
      $("#auth-email").value = email;
      $("#auth-email").readOnly = true;
      $("#google-signup-wrap").hidden = true;
      $("#google-signup-banner").hidden = false;
      $("#google-signup-banner-text").textContent =
        `Signed in with Google as ${email}. Now enter your 4-digit PIN, phone number and country to finish creating your account.`;
      $("#auth-phone")?.focus();
    } catch (error) {
      console.error("Google OAuth callback error:", error);
      showToast("Google sign-up incomplete", "Please try again or sign up with email.", "error");
    }
  }

  async function hashPin(pin) {
    const text = `monte-wallet-demo-v1:${pin}`;
    if (window.crypto?.subtle) {
      const bytes = new TextEncoder().encode(text);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    }

    // Fallback only for browsers where crypto.subtle is unavailable.
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) {
      hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
    }
    return `fallback-${hash.toString(16)}`;
  }

  async function hashPassword(password) {
    const text = `monte-wallet-pw-v1:${password}`;
    if (window.crypto?.subtle) {
      const bytes = new TextEncoder().encode(text);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    }
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) {
      hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
    }
    return `fallback-pw-${hash.toString(16)}`;
  }

  /* ---------- 5. App start-up ---------- */

  document.addEventListener("DOMContentLoaded", init);

  /* ---------- 4e. Countries with Flags, Validation & Guest Dashboard ---------- */

  const ALL_COUNTRIES = Array.isArray(window.MONTE_COUNTRIES) && window.MONTE_COUNTRIES.length
    ? window.MONTE_COUNTRIES
    : [{ code: "KE", name: "Kenya", dial: "+254" }];

  function flagUrl(code) {
    return `https://flagcdn.com/w40/${String(code || "ke").toLowerCase()}.png`;
  }

  function findCountryByName(name) {
    const target = String(name || "").trim().toLowerCase();
    return (
      ALL_COUNTRIES.find((c) => c.name.toLowerCase() === target) ||
      ALL_COUNTRIES.find((c) => c.code === "KE") ||
      ALL_COUNTRIES[0]
    );
  }

  function setCountryPickerValue(pickerName, countryName) {
    const root = document.querySelector(`[data-country-picker="${pickerName}"]`);
    if (!root) return;
    const country = findCountryByName(countryName);
    const hidden = root.querySelector('input[type="hidden"]');
    const trigger = root.querySelector(".country-trigger");
    if (hidden) hidden.value = country.name;
    if (trigger) {
      trigger.innerHTML = `
        <img class="country-flag" src="${flagUrl(country.code)}" alt="${escapeHtml(country.name)} flag" loading="lazy" />
        <span class="country-label">${escapeHtml(country.name)} (${escapeHtml(country.dial)})</span>
      `;
    }
  }

  function initCountryPickers() {
    $$("[data-country-picker]").forEach((root) => {
      const pickerName = root.dataset.countryPicker;
      const trigger = root.querySelector(".country-trigger");
      const dropdown = root.querySelector(".country-dropdown");
      const search = root.querySelector(".country-search");
      const list = root.querySelector(".country-options");
      const hidden = root.querySelector('input[type="hidden"]');

      const renderOptions = (query = "") => {
        const q = query.trim().toLowerCase();
        const selected = hidden?.value || "Kenya";
        const matches = q
          ? ALL_COUNTRIES.filter(
              (c) =>
                c.name.toLowerCase().includes(q) ||
                c.dial.toLowerCase().includes(q) ||
                c.code.toLowerCase().includes(q)
            )
          : ALL_COUNTRIES;

        list.innerHTML = matches
          .map(
            (c) => `
              <button type="button" class="country-option ${
                c.name === selected ? "is-selected" : ""
              }" data-country-choice="${escapeHtml(c.name)}">
                <img class="country-flag" src="${flagUrl(c.code)}" alt="" loading="lazy" />
                <span>${escapeHtml(c.name)}</span>
                <span class="country-option-dial">${escapeHtml(c.dial)}</span>
              </button>
            `
          )
          .join("");
      };

      setCountryPickerValue(pickerName, hidden?.value || "Kenya");

      trigger?.addEventListener("click", (event) => {
        event.stopPropagation();
        const willOpen = dropdown.hidden;
        $$(".country-dropdown").forEach((d) => {
          d.hidden = true;
        });
        dropdown.hidden = !willOpen;
        trigger.setAttribute("aria-expanded", String(willOpen));
        if (willOpen) {
          if (search) search.value = "";
          renderOptions("");
          search?.focus();
        }
      });

      search?.addEventListener("input", () => {
        renderOptions(search.value);
      });

      list?.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-country-choice]");
        if (!btn) return;
        setCountryPickerValue(pickerName, btn.dataset.countryChoice);
        dropdown.hidden = true;
        trigger?.setAttribute("aria-expanded", "false");
      });
    });

    document.addEventListener("click", (event) => {
      if (!event.target.closest(".country-picker")) {
        $$(".country-dropdown").forEach((d) => {
          d.hidden = true;
        });
      }
    });
  }

  function normalizePhoneDigits(raw) {
    const digits = String(raw || "").replace(/\D/g, "");
    if (!digits) return "";
    if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
    return digits;
  }

  function isKenyanMpesaPhone(value) {
    const digits = String(value || "").replace(/\D/g, "");
    return /^(?:0[71]\d{8}|254[71]\d{8}|[71]\d{8})$/.test(digits);
  }

  function createMpesaMethod(phone, name = "M-Pesa") {
    return {
      id: uid("method"),
      type: "mpesa",
      name,
      detail: String(phone || "").trim(),
      isDefault: true
    };
  }

  function findLocalUserByIdentifier(users, identifier) {
    const raw = String(identifier || "").trim();
    if (!raw) return null;
    if (raw.includes("@")) {
      return users[raw.toLowerCase()] || null;
    }
    const target = normalizePhoneDigits(raw);
    if (!target || target.length < 7) return null;
    return (
      Object.values(users).find((u) => {
        const d = normalizePhoneDigits(u?.phone || "");
        return d && (d === target || d.endsWith(target.slice(-9)) || target.endsWith(d.slice(-9)));
      }) || null
    );
  }

  function validateEmailStrict(email) {
    const value = String(email || "").trim().toLowerCase();
    if (!isEmail(value)) return "Please enter a valid email address.";
    const [localPart, domain] = value.split("@");
    const typos = {
      "gamil.com": "gmail.com",
      "gmial.com": "gmail.com",
      "gmai.com": "gmail.com",
      "gnail.com": "gmail.com",
      "gmal.com": "gmail.com",
      "yaho.com": "yahoo.com",
      "outlok.com": "outlook.com"
    };
    if (typos[domain]) {
      return `Did you mean ${localPart}@${typos[domain]}? Please fix your email address.`;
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
        return "That Gmail address is not valid. Gmail usernames use 6–30 letters, numbers, or dots.";
      }
    }
    return "";
  }

  function validatePhoneStrict(phone, country = "Kenya") {
    const digits = String(phone || "").replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) {
      return "Please enter a valid phone number (7 to 15 digits).";
    }
    if (/^(\d)\1+$/.test(digits)) {
      return "That phone number does not appear to be valid.";
    }
    if (String(country).toLowerCase() === "kenya") {
      const okKe =
        /^0(7|1)\d{8}$/.test(digits) ||
        /^254(7|1)\d{8}$/.test(digits) ||
        /^(7|1)\d{8}$/.test(digits);
      if (!okKe) {
        return "Enter a valid Kenyan phone number (e.g. 0712 345 678 or +254 712 345 678).";
      }
    }
    return "";
  }

  function buildGuestPreviewUser() {
    const now = new Date();
    const ago = (days) =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 11, 15).toISOString();
    return {
      id: "guest_preview",
      fullName: "Guest Explorer",
      email: "guest@monte.wallet",
      phone: "+254 700 000 000",
      country: "Kenya",
      pinHash: "",
      createdAt: now.toISOString(),
      wallet: {
        balance: 14850,
        billsBudget: 4700,
        currency: "KES",
        lowBalanceThreshold: 500,
        alertsEnabled: true,
        autoLockMinutes: 5,
        roundUpSavings: { enabled: false, step: 50, goalId: "" },
        emailAlerts: { loginAlerts: true, depositConfirmations: true, withdrawalAlerts: true, billDueReminders: true },
        loginHistory: [],
        sessionVersion: 0,
        methods: [
          { id: "g_m1", type: "mpesa", name: "M-Pesa", detail: "0712 345 678", isDefault: true }
        ],
        bills: [
          { id: "g_b1", name: "Home Wi-Fi", amount: 3000, dueDay: 15, active: true, lastPaidMonth: "" },
          { id: "g_b2", name: "Electricity", amount: 1500, dueDay: 22, active: true, lastPaidMonth: "" }
        ],
        goals: [
          { id: "g_g1", name: "Emergency Fund", target: 25000, saved: 6500, createdAt: ago(20) },
          { id: "g_g2", name: "Holiday Trip", target: 40000, saved: 12000, createdAt: ago(10) }
        ],
        transactions: [
          {
            id: "g_t1",
            reference: "MW-PREVIEW-01",
            type: "deposit",
            direction: "in",
            title: "Deposit from M-Pesa",
            amount: 15000,
            method: "M-Pesa",
            category: "Deposit",
            note: "Sample preview deposit",
            status: "Completed",
            date: ago(1)
          },
          {
            id: "g_t2",
            reference: "MW-PREVIEW-02",
            type: "savings",
            direction: "internal",
            title: "Locked into Emergency Fund",
            amount: 3500,
            method: "Locked savings",
            category: "Savings transfer",
            note: "Automatic goal contribution",
            status: "Completed",
            date: ago(2)
          }
        ]
      }
    };
  }

  function openGuestDashboard() {
    state.isGuest = true;
    state.user = buildGuestPreviewUser();
    showApp();
    const toast = showToast(
      "Guest Dashboard",
      "Explore freely! Create a free account anytime to start your real wallet at KSH. 0.00.",
      "info",
      1800
    );
    toast?.classList.add("guest-welcome-toast");
    $("#toast-region")?.classList.add("is-guest-welcome");
    window.setTimeout(() => $("#toast-region")?.classList.remove("is-guest-welcome"), 4200);
  }

  function guardGuestAction(actionLabel = "do this") {
    if (!state.isGuest) return false;
    showToast(
      "Create your free account",
      `Sign up in seconds to ${actionLabel} and save your wallet.`,
      "info"
    );
    openAuth("signup");
    return true;
  }

  function init() {
    // Public Chama contribution links work without a wallet login.
    try {
      const params = new URLSearchParams(window.location.search);
      const receiptParam = params.get("receipt");
      if (receiptParam) {
        renderPublicReceiptPage(receiptParam);
        return;
      }
      const chamaParam = params.get("chama");
      if (chamaParam) {
        renderPublicChama(chamaParam);
        return;
      }
    } catch (error) {
      console.error("Chama link check failed:", error);
    }

    // Keep the entry points available even if a secondary widget fails during
    // startup. In particular, Preview and Log in must not depend on every
    // dashboard-specific listener binding successfully.
    try { initTheme(); } catch (error) { console.error("Theme initialization failed:", error); }
    try { initCountryPickers(); } catch (error) { console.error("Country picker initialization failed:", error); }
    try { bindStaticEvents(); } catch (error) { console.error("Some wallet controls could not initialize:", error); }
    try { restoreSession(); } catch (error) {
      console.error("Wallet session initialization failed:", error);
      try { showGuest(); } catch (fallbackError) { console.error("Guest fallback failed:", fallbackError); }
    }
    try { checkBackendHealth(); } catch (error) { console.error("Backend health check could not start:", error); }
    try { handleGoogleOAuthCallback(); } catch (error) { console.error("Google sign-in callback failed:", error); }

    // Check once a minute in case a bill becomes due while the app is open.
    window.setInterval(() => {
      if (state.user && !state.isGuest) processDueBills();
    }, 60_000);
  }

  function restoreSession() {
    const email = localStorage.getItem(STORAGE.session);
    const user = email ? loadUsers()[email.toLowerCase()] : null;

    if (user) {
      state.user = user;
      showApp();
    } else {
      clearSession();
      showGuest();
    }
  }

  function showGuest() {
    if (state.inactivityTimer) window.clearTimeout(state.inactivityTimer);
    state.inactivityTimer = null;
    state.isWalletLocked = false;
    state.user = null;
    state.isGuest = false;
    closeAllDialogs();
    const guestBanner = $("#guest-banner");
    if (guestBanner) guestBanner.hidden = true;
    $("#guest-app").hidden = false;
    $("#app-shell").hidden = true;
    document.title = "Monte Wallet — Your everyday money, in one calm place";
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function showApp() {
    if (!state.user) return;
    closeAllDialogs();
    $("#guest-app").hidden = true;
    $("#app-shell").hidden = false;
    const guestBanner = $("#guest-banner");
    if (guestBanner) guestBanner.hidden = !state.isGuest;
    state.activeView = "overview";
    switchView("overview", { scroll: false });
    renderAll();
    if (!state.isGuest) {
      resetWalletInactivityTimer();
      processDueBills();
      scheduleBackendSync();
      (state.user.wallet.transactions || [])
        .filter(
          (transaction) =>
            transaction?.type === "withdrawal" &&
            transaction?.payoutProvider === "prowlpay" &&
            String(transaction.status || "").toUpperCase() === "PROCESSING"
        )
        .forEach((transaction) => pollWithdrawalStatus(transaction.reference));
      openPendingPayRequest();
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function closeAllDialogs() {
    $$("dialog[open]").forEach((dialog) => dialog.close());
    if (state.depositTimer) {
      window.clearTimeout(state.depositTimer);
      state.depositTimer = null;
    }
  }

  function trackWalletActivity() {
    if (!state.user || state.isGuest || state.isWalletLocked) return;
    const now = Date.now();
    if (now - state.lastActivityAt < 1000) return;
    state.lastActivityAt = now;
    resetWalletInactivityTimer();
  }

  function resetWalletInactivityTimer() {
    if (state.inactivityTimer) window.clearTimeout(state.inactivityTimer);
    if (!state.user || state.isGuest || state.isWalletLocked) return;
    const minutes = Number(state.user.wallet.autoLockMinutes ?? 5);
    if (!minutes) return;
    state.inactivityTimer = window.setTimeout(() => {
      state.inactivityTimer = null;
      openWalletLockScreen();
    }, minutes * 60 * 1000);
  }

  function openWalletLockScreen() {
    if (!state.user || state.isGuest) {
      showToast("Sign in to lock your wallet", "Wallet locking is available for signed-in accounts.", "info");
      return;
    }
    if (state.inactivityTimer) window.clearTimeout(state.inactivityTimer);
    state.inactivityTimer = null;
    state.isWalletLocked = true;
    const dialog = $("#wallet-lock-dialog");
    if (dialog && !dialog.open) dialog.showModal();
    $("#wallet-unlock-form")?.reset();
    clearFormError("wallet-unlock-error");
    updatePasskeyButtonVisibility();
    window.setTimeout(() => $("#wallet-unlock-pin")?.focus(), 0);
  }

  async function handleWalletUnlock(event) {
    event.preventDefault();
    clearFormError("wallet-unlock-error");
    const pin = $("#wallet-unlock-pin").value.trim();
    if (!isPin(pin)) return setFormError("wallet-unlock-error", "Enter your 4-digit PIN.");
    const submit = $("#wallet-unlock-submit");
    submit.disabled = true;
    try {
      const pinHash = await hashPin(pin);
      const result = await apiFetch("/api/wallet/verify-pin", { method: "POST", body: { pinHash }, timeoutMs: 8000 });
      const verified = result.ok && result.data?.ok;
      const localFallback = result.networkError && pinHash === state.user?.pinHash;
      if (!verified && !localFallback) {
        setFormError("wallet-unlock-error", result.data?.error || "That PIN is not correct.");
        return;
      }
      state.isWalletLocked = false;
      state.lastActivityAt = Date.now();
      $("#wallet-lock-dialog").close();
      $("#wallet-unlock-form").reset();
      resetWalletInactivityTimer();
    } catch (error) {
      console.error(error);
      setFormError("wallet-unlock-error", "Could not verify your PIN. Try again.");
    } finally {
      submit.disabled = false;
    }
  }

  /* ---------- 6. Navigation ---------- */

  function switchView(view, options = {}) {
    if (!VIEW_META[view]) return;
    state.activeView = view;

    $$(".view").forEach((section) => {
      section.hidden = section.id !== `view-${view}`;
    });

    $$(".nav-item").forEach((button) => {
      const active = button.dataset.view === view;
      button.classList.toggle("is-active", active);
      if (active) {
        button.setAttribute("aria-current", "page");
      } else {
        button.removeAttribute("aria-current");
      }
    });

    renderTopbar();

    const renderView = {
      profile: renderSettings,
      security: renderSecurity,
      "payment-methods": renderMethods,
      settings: renderSettings,
      help: renderHelp,
      activity: renderActivity,
      bills: renderBills,
      savings: renderSavings,
      chama: renderChamas,
      receipts: renderReceipts,
      overview: renderOverview
    }[view];
    try { renderView?.(); } catch (error) {
      console.error(`Could not render the ${view} page:`, error);
      showToast("This section could not load", "Try another section or refresh Monte Wallet.", "error");
    }

    if (options.scroll !== false) {
      const main = $(".app-main");
      if (main) {
        main.scrollLeft = 0;
        main.scrollTo({ top: 0, behavior: "smooth" });
      }
    }
  }

  function renderTopbar() {
    if (!state.user) return;
    const meta = VIEW_META[state.activeView] || VIEW_META.overview;
    const person = firstName(state.user.fullName);

    $("#top-eyebrow").textContent = meta.eyebrow;
    $("#top-title").textContent =
      state.activeView === "overview" ? `${greeting()}, ${person}` : meta.title;
    $("#top-subtitle").textContent = meta.subtitle;
    document.title = `${meta.title} — Monte Wallet`;
  }

  /* ---------- 7. Full rendering ---------- */

  function renderAll() {
    if (!state.user) return;
    const sections = [
      ["wallet header", renderChrome],
      ["overview", renderOverview],
      ["activity", renderActivity],
      ["bills", renderBills],
      ["savings", renderSavings],
      ["receipts", renderReceipts],
      ["payment methods", renderMethods],
      ["settings", renderSettings],
      ["help", renderHelp],
      ["balance alert", renderLowBalance],
      ["notifications", generateWalletNotifications],
      ["page header", renderTopbar]
    ];
    sections.forEach(([name, render]) => {
      try { render(); } catch (error) { console.error(`Could not render ${name}:`, error); }
    });
  }

  function renderAvatar(el, user) {
    if (!el || !user) return;
    if (user.avatar) {
      el.innerHTML = `<img src="${escapeHtml(user.avatar)}" alt="${escapeHtml(user.fullName)}" class="avatar-img" />`;
      el.classList.add("has-photo");
    } else {
      el.textContent = initials(user.fullName);
      el.classList.remove("has-photo");
    }
  }

  function formatSessionDevice(value) {
    const agent = String(value || "").trim();
    if (!agent) return "Browser";
    if (!/(Mozilla\/|AppleWebKit\/|Chrome\/|Safari\/|Firefox\/|Edg\/|OPR\/|Android|iPhone|Windows NT|Macintosh|Linux)/i.test(agent)) {
      return agent.slice(0, 48);
    }

    let browser = "Browser";
    if (/EdgA?\//i.test(agent)) browser = "Edge";
    else if (/OPR\//i.test(agent)) browser = "Opera";
    else if (/SamsungBrowser\//i.test(agent)) browser = "Samsung Internet";
    else if (/FxiOS\//i.test(agent) || /Firefox\//i.test(agent)) browser = "Firefox";
    else if (/CriOS\//i.test(agent) || /Chrome\//i.test(agent)) browser = "Chrome";
    else if (/Safari\//i.test(agent)) browser = "Safari";

    let platform = "Device";
    if (/iPhone|iPod/i.test(agent)) platform = "iPhone";
    else if (/iPad/i.test(agent)) platform = "iPad";
    else if (/Android/i.test(agent)) platform = "Android";
    else if (/Windows NT/i.test(agent)) platform = "Windows";
    else if (/Macintosh|Mac OS X/i.test(agent)) platform = "macOS";
    else if (/Linux/i.test(agent)) platform = "Linux";
    return `${browser} on ${platform}`;
  }

  function renderChrome() {
    const user = state.user;
    const currency = user.wallet.currency || "KES";

    renderAvatar($("#side-avatar"), user);
    renderAvatar($("#top-avatar"), user);
    $("#side-user-name").textContent = user.fullName;
    $("#side-user-email").textContent = user.email;
    $("#currency-chip").textContent = (CURRENCIES[currency]?.symbol || currency).trim();
  }

  function renderLowBalance() {
    const wallet = state.user.wallet;
    const banner = $("#low-balance-banner");
    const threshold = Number(wallet.lowBalanceThreshold || 0);
    const shouldShow =
      Boolean(wallet.alertsEnabled) &&
      threshold > 0 &&
      Number(wallet.balance) < threshold;

    banner.hidden = !shouldShow;

    if (shouldShow) {
      $("#low-balance-text").textContent =
        `Your balance is ${formatMoney(wallet.balance)} — below your ${formatMoney(threshold)} safety limit.`;
    }
  }

  function generateWalletNotifications() {
    const wallet = state.user?.wallet;
    if (!wallet) return;
    if (!Array.isArray(wallet.notifications)) wallet.notifications = [];
    const notifications = wallet.notifications;
    const existing = new Set(notifications.map((item) => item.id));
    const pending = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const month = monthKey(today);
    const dueBillIds = [];
    (wallet.bills || []).forEach((bill) => {
      if (!bill.active || bill.lastPaidMonth === month) return;
      const dueDay = Math.min(Number(bill.dueDay) || 1, daysInMonth(today));
      const due = new Date(today.getFullYear(), today.getMonth(), dueDay);
      const days = Math.round((due - today) / 86400000);
      if (days < 0 || days > 2) return;
      dueBillIds.push(bill.id);
      const id = `bill-due-${bill.id}-${month}`;
      if (!existing.has(id)) pending.push({ id, type: "bill", title: days === 0 ? `${bill.name} is due today` : `${bill.name} is due in ${days} day${days === 1 ? "" : "s"}`, message: `${formatMoney(bill.amount)} scheduled bill`, date: new Date().toISOString(), read: false, view: "bills" });
    });
    (wallet.transactions || []).forEach((tx) => {
      const incoming = (tx.type === "receive" || tx.type === "deposit") && tx.direction === "in" && String(tx.status || "Completed").toUpperCase() === "COMPLETED";
      if (!incoming) return;
      const id = `incoming-${tx.id || tx.reference}`;
      if (!existing.has(id)) pending.push({ id, type: tx.type, title: tx.type === "receive" ? "Money received" : "M-Pesa deposit completed", message: `${formatMoney(tx.amount)} · ${tx.title || tx.reference}`, date: tx.date || new Date().toISOString(), read: false, view: "activity" });
    });
    const threshold = Number(wallet.lowBalanceThreshold || 0);
    if (wallet.alertsEnabled && threshold > 0 && Number(wallet.balance || 0) < threshold && !existing.has("low-balance-current")) {
      pending.push({ id: "low-balance-current", type: "low-balance", title: "Low wallet balance", message: `Balance ${formatMoney(wallet.balance)} is below ${formatMoney(threshold)}.`, date: new Date().toISOString(), read: false, view: "overview" });
    }
    if (pending.length) {
      wallet.notifications = [...pending, ...notifications].slice(0, 100);
      saveCurrentUser();
    }
    if (dueBillIds.length && !state.isGuest) apiFetch("/api/wallet/bill-reminders", { method: "POST", body: { billIds: dueBillIds }, timeoutMs: 8000 }).catch(() => {});
    renderNotificationBell();
  }

  function renderNotificationBell() {
    const wallet = state.user?.wallet;
    const list = $("#notifications-list");
    if (!wallet || !list) return;
    const notifications = Array.isArray(wallet.notifications) ? wallet.notifications : [];
    const unread = notifications.filter((item) => !item.read).length;
    const badge = $("#notification-count");
    if (badge) { badge.textContent = unread > 99 ? "99+" : String(unread); badge.hidden = unread === 0; }
    list.innerHTML = notifications.length
      ? notifications.slice(0, 20).map((item) => `<button class="notification-item ${item.read ? "is-read" : ""}" type="button" data-notification-id="${escapeHtml(item.id)}" data-notification-view="${escapeHtml(item.view || "activity")}"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.message)}</span><small>${escapeHtml(formatShortDate(item.date))}</small></button>`).join("")
      : `<p class="notification-empty">You’re all caught up.</p>`;
  }

  function openPendingPayRequest() {
    if (!state.pendingPayRequest || state.isGuest) return;
    const request = state.pendingPayRequest;
    state.pendingPayRequest = null;
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("pay"); cleanUrl.searchParams.delete("amount"); cleanUrl.searchParams.delete("note");
    window.history.replaceState({}, "", cleanUrl.toString());
    $("#transfer-form").reset();
    $("#transfer-recipient").value = request.recipient;
    if (request.amount && Number.isFinite(Number(request.amount))) $("#transfer-amount").value = request.amount;
    $("#transfer-note").value = request.note;
    clearFormError("transfer-error");
    openDialog("transfer-dialog");
  }

  /* ---------- 8. Overview ---------- */

  function savingsTotal() {
    return round2(
      state.user.wallet.goals.reduce((total, goal) => total + Number(goal.saved || 0), 0)
    );
  }

  function renderOverview() {
    const wallet = state.user.wallet;
    const savings = savingsTotal();
    const transactions = [...wallet.transactions].sort(
      (a, b) => new Date(b.date) - new Date(a.date)
    );

    animateBalanceDisplay($("#balance-display"), wallet.balance);
    const mpesaMethod = (wallet.methods || []).find((method) => method.type === "mpesa" && method.isDefault) || (wallet.methods || []).find((method) => method.type === "mpesa");
    const cardPhone = $("#monte-card-phone");
    if (cardPhone) cardPhone.textContent = mpesaMethod?.detail || "No M-Pesa number saved";
    $("#balance-note").textContent =
      `Bills budget ${formatMoney(wallet.billsBudget)} · Savings ${formatMoney(savings)}`;
    $("#balance-updated").textContent = `Updated ${new Date().toLocaleTimeString("en-KE", {
      hour: "2-digit",
      minute: "2-digit"
    })}`;

    const eye = $("#privacy-toggle");
    if (eye) {
      eye.setAttribute("aria-pressed", String(state.privacyHidden));
      eye.setAttribute("aria-label", state.privacyHidden ? "Show balances" : "Hide balances");
      eye.title = state.privacyHidden ? "Show balances" : "Hide balances";
      eye.textContent = state.privacyHidden ? "◎" : "◉";
    }

    renderQuickSendContacts(transactions);
    const currentMonth = monthKey(new Date());
    const thisMonth = transactions.filter((tx) => monthKey(new Date(tx.date)) === currentMonth);
    const cashIn = thisMonth.filter((tx) => tx.direction === "in").reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
    const cashOut = thisMonth.filter((tx) => tx.direction === "out").reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
    const cashTotal = cashIn + cashOut;
    $("#cashflow-in").textContent = formatMoney(cashIn);
    $("#cashflow-out").textContent = formatMoney(cashOut);
    $("#cashflow-total").textContent = `Money In ${formatMoney(cashIn)} · Money Out ${formatMoney(cashOut)}`;
    $("#cashflow-in-bar").style.width = `${cashTotal ? cashIn / cashTotal * 100 : 0}%`;
    $("#cashflow-out-bar").style.width = `${cashTotal ? cashOut / cashTotal * 100 : 0}%`;

    renderRecentTransactions(transactions.slice(0, 5));

    const activeBills = wallet.bills.filter((bill) => bill.active);
    const monthlyTotal = activeBills.reduce((sum, bill) => sum + Number(bill.amount), 0);
    $("#budget-preview-amount").textContent = formatMoney(wallet.billsBudget);
    $("#budget-preview-due").textContent = activeBills.length
      ? `${activeBills.length} bill${activeBills.length === 1 ? "" : "s"} scheduled · ${formatMoney(
          monthlyTotal
        )}`
      : "Add bills and let auto-pay handle them.";

    const previewStatus = $("#budget-preview-status");
    if (!activeBills.length) {
      previewStatus.textContent = "No bills";
      previewStatus.className = "status-pill muted";
    } else if (wallet.billsBudget >= monthlyTotal) {
      previewStatus.textContent = "Fully funded";
      previewStatus.className = "status-pill good";
    } else if (wallet.billsBudget > 0) {
      previewStatus.textContent = "Partly funded";
      previewStatus.className = "status-pill warn";
    } else {
      previewStatus.textContent = "Needs funds";
      previewStatus.className = "status-pill bad";
    }

    const activeGoals = wallet.goals.length;
    $("#savings-preview-amount").textContent = formatMoney(savings);
    $("#savings-preview-count").textContent = `${activeGoals} goal${
      activeGoals === 1 ? "" : "s"
    }`;
  }

  function renderRecentTransactions(transactions) {
    const container = $("#recent-transactions");
    if (!transactions.length) {
      container.innerHTML = emptyState(
        "No transactions yet",
        "Add money, receive a transfer or pay a bill and it will appear here.",
        "receipt",
        `<button class="btn btn-soft btn-small" type="button" data-open-dialog="deposit">Add money</button>`
      );
      return;
    }
    container.innerHTML = transactions.map(transactionMarkup).join("");
  }

  function renderQuickSendContacts(transactions) {
    const row = $("#quick-send-row");
    const list = $("#quick-send-contacts");
    if (!row || !list) return;
    const seen = new Set();
    const contacts = transactions.filter((tx) => {
      const transfer = tx.type === "transfer" && tx.direction === "out" && (tx.recipientEmail || tx.recipientPhone);
      const mpesa = tx.type === "withdrawal" && tx.phone;
      const key = transfer ? String(tx.recipientEmail || tx.recipientPhone).toLowerCase() : mpesa ? String(tx.phone) : "";
      if ((!transfer && !mpesa) || !key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 4);
    row.hidden = !contacts.length;
    list.innerHTML = contacts.map((tx) => {
      const isTransfer = tx.type === "transfer";
      const label = tx.recipientName || tx.recipientEmail || tx.recipientPhone || tx.phone || "Recent recipient";
      return `<button class="quick-send-contact" type="button" data-quick-send="${escapeHtml(tx.id)}"><span>${isTransfer ? "Monte User" : `${mpesaBadgeHtml("mpesa-badge-xs")} M-Pesa`}</span><strong>${escapeHtml(label)}</strong></button>`;
    }).join("");
  }

  function repeatQuickContact(transactionId) {
    const tx = state.user?.wallet?.transactions?.find((item) => item.id === transactionId);
    if (!tx || guardGuestAction("repeat a recent send")) return;
    if (tx.type === "transfer") {
      $("#transfer-form").reset();
      $("#transfer-recipient").value = tx.recipientEmail || tx.recipientPhone || "";
      $("#transfer-amount").value = String(Math.max(10, Math.round(Number(tx.amount) || 10)));
      $("#transfer-note").value = tx.note || "";
      clearFormError("transfer-error");
      openDialog("transfer-dialog");
      return;
    }
    requestWithdraw();
    $("#withdraw-amount").value = String(Math.max(10, Math.round(Number(tx.amount) || 10)));
    updateWithdrawFeePreview();
  }

  function transactionMarkup(transaction) {
    const direction = transaction.direction || "internal";
    const sign = direction === "in" ? "+" : direction === "out" ? "−" : "";
    const amountClass =
      direction === "in" ? "positive" : direction === "out" ? "negative" : "neutral";
    const iconName = transactionIcon(transaction);
    const metaOne = transaction.method || TYPE_LABELS[transaction.type] || "Wallet";
    const repeatable = transaction.type === "deposit" || (transaction.type === "transfer" && transaction.direction === "out" && transaction.recipientEmail);

    return `
      <article class="transaction-row" data-transaction-id="${escapeHtml(transaction.id)}" tabindex="0" aria-label="View details for ${escapeHtml(transaction.title)}">
        <span class="txn-icon ${direction}">${icon(iconName)}</span>
        <div class="txn-main">
          <div class="txn-heading">
            <strong>${escapeHtml(transaction.title)}</strong>
            <span class="txn-amount ${amountClass}">${sign}${formatMoney(
      transaction.amount
    )}</span>
          </div>
          <div class="txn-meta">
            <span>${escapeHtml(metaOne)}</span>
            <span>${escapeHtml(formatDateTime(transaction.date))}</span>
          </div>
        </div>
        <div class="txn-actions">${repeatable ? `<button class="txn-repeat" type="button" data-repeat-id="${escapeHtml(transaction.id)}">Repeat</button>` : ""}
        <button class="txn-receipt" type="button" data-receipt="${escapeHtml(transaction.id)}" aria-label="Open receipt for ${escapeHtml(transaction.title)}" title="View receipt">${icon("receipt")}</button></div>
      </article>
    `;
  }

  function repeatTransaction(transactionId) {
    const tx = state.user?.wallet?.transactions?.find((item) => item.id === transactionId);
    if (!tx || guardGuestAction("repeat this transaction")) return;
    if (tx.type === "deposit") {
      prepareDepositDialog();
      $("#deposit-amount").value = String(Math.max(10, Math.round(Number(tx.amount) || 10)));
      $("#deposit-note").value = tx.note || "Repeat deposit";
      updateMpesaFeeBreakdown();
      openDialog("deposit-dialog");
      return;
    }
    if (tx.type === "transfer" && tx.recipientEmail) {
      $("#transfer-form").reset();
      $("#transfer-recipient").value = tx.recipientEmail;
      $("#transfer-amount").value = String(Math.max(10, Math.round(Number(tx.amount) || 10)));
      $("#transfer-note").value = tx.note || "";
      clearFormError("transfer-error");
      openDialog("transfer-dialog");
    }
  }

  function transactionIcon(transaction) {
    if (transaction.type === "deposit") return "arrow-down";
    if (transaction.type === "withdrawal") return "arrow-up";
    if (transaction.type === "receive") return "plus";
    if (transaction.type === "transfer") return "swap";
    if (transaction.type === "bill") return "receipt";
    if (transaction.type === "budget") return "swap";
    if (transaction.type === "savings") return "lock";
    return "activity";
  }

  /* ---------- 9. Activity ---------- */

  function renderActivity() {
    if (!state.user) return;
    const wallet = state.user.wallet;
    const transactions = wallet?.transactions || [];
    const selectedMonth = state.activityMonth || monthKey();
    setIfIdle("#activity-month", selectedMonth);

    const monthTransactions = transactions.filter(
      (transaction) => monthKey(new Date(transaction.date)) === selectedMonth
    );

    const moneyIn = monthTransactions
      .filter((transaction) => transaction.direction === "in")
      .reduce((total, transaction) => total + Number(transaction.amount), 0);
    const moneyOut = monthTransactions
      .filter((transaction) => transaction.direction === "out")
      .reduce((total, transaction) => total + Number(transaction.amount), 0);
    const internal = monthTransactions
      .filter((transaction) => transaction.type === "savings" || transaction.autoSaveDepositReference)
      .reduce((total, transaction) => total + Number(transaction.amount), 0);

    const activityIn = $("#activity-in");
    const activityOut = $("#activity-out");
    const activityInternal = $("#activity-internal");
    if (activityIn) activityIn.textContent = formatMoney(moneyIn);
    if (activityOut) activityOut.textContent = formatMoney(moneyOut);
    if (activityInternal) activityInternal.textContent = formatMoney(internal);

    $$('[data-activity-filter]').forEach((button) => {
      button.classList.toggle("is-active", button.dataset.activityFilter === state.activityFilter);
    });

    state.activityFrom = $("#activity-from")?.value || state.activityFrom || "";
    state.activityTo = $("#activity-to")?.value || state.activityTo || "";
    let filtered = [...transactions].sort((a, b) => new Date(b.date) - new Date(a.date));
    filtered = filtered.filter((transaction) => {
      const date = String(transaction.date || "").slice(0, 10);
      if (state.activityFrom || state.activityTo) {
        return (!state.activityFrom || date >= state.activityFrom) && (!state.activityTo || date <= state.activityTo);
      }
      return monthKey(new Date(transaction.date)) === selectedMonth;
    });
    if (state.activityFilter !== "all") filtered = filtered.filter((transaction) => activityMatchesFilter(transaction, state.activityFilter));
    const query = String(state.activityQuery || "").trim().toLowerCase();
    if (query) filtered = filtered.filter((tx) => [tx.title, tx.reference, tx.phone, tx.recipientEmail, tx.senderEmail, tx.method, tx.note].filter(Boolean).some((value) => String(value).toLowerCase().includes(query)));
    state.activityResults = filtered;

    const container = $("#activity-list");
    if (!container) return;
    if (!filtered.length) {
      container.innerHTML = emptyState(
        "Nothing here yet",
        state.activityFilter === "all"
          ? "Your transaction history will build up as you use the wallet."
          : "Try a different filter to see other transactions.",
        "activity"
      );
      return;
    }

    container.innerHTML = filtered.map(transactionMarkup).join("");
  }

  function activityMatchesFilter(transaction, filter) {
    const type = String(transaction?.type || "").toLowerCase();
    if (filter === "in" || filter === "out") return transaction?.direction === filter;
    if (filter === "internal") return transaction?.direction === "internal" || /transfer|saving|goal/.test(type) || Boolean(transaction?.autoSaveDepositReference);
    return true;
  }

  function openTransactionDetail(transactionId) {
    const tx = state.user?.wallet?.transactions?.find((item) => item.id === transactionId);
    if (!tx) return;
    const fee = Number(tx.serviceFee || 0);
    const total = Number(tx.totalDeducted ?? tx.totalCharged ?? (tx.direction === "out" ? Number(tx.amount || 0) + fee : tx.amount || 0));
    const saved = Number(tx.autoSaveAmount || 0);
    const net = Number(tx.netAmount ?? (tx.type === "deposit" ? Math.max(0, Number(tx.amount || 0) - saved) : tx.amount || 0));
    $("#transaction-detail-content").innerHTML = `
      <span class="panel-kicker">${escapeHtml(TYPE_LABELS[tx.type] || "Transaction")}</span>
      <h2 id="transaction-detail-title">${escapeHtml(tx.title || "Transaction details")}</h2>
      <div class="detail-status">${escapeHtml(tx.status || "Completed")}</div>
      <div class="transaction-detail-lines">
        <div><span>Reference</span><strong>${escapeHtml(tx.reference || "-")}</strong></div>
        ${tx.prowlpayReference ? `<div><span>ProwlPay reference</span><strong>${escapeHtml(tx.prowlpayReference)}</strong></div>` : ""}
        <div><span>Amount</span><strong>${escapeHtml(formatMoney(tx.amount))}</strong></div>
        <div><span>Service fee</span><strong>${escapeHtml(formatMoney(fee))}</strong></div>
        <div><span>Total ${tx.direction === "out" ? "deducted" : "charged"}</span><strong>${escapeHtml(formatMoney(total))}</strong></div>
        <div><span>Net amount</span><strong>${escapeHtml(formatMoney(net))}</strong></div>
        <div><span>Payment method</span><strong>${escapeHtml(tx.method || "Monte Wallet")}${isMpesaLabel(tx.method) ? mpesaBadgeHtml("mpesa-badge-xs") : ""}</strong></div>
        ${tx.phone || tx.recipientEmail ? `<div><span>Contact</span><strong>${escapeHtml(tx.phone || tx.recipientEmail)}</strong></div>` : ""}
        <div><span>Date &amp; time</span><strong>${escapeHtml(formatDateTime(tx.date))}</strong></div>
        ${tx.note ? `<div><span>Note</span><strong>${escapeHtml(tx.note)}</strong></div>` : ""}
      </div>`;
    $("#transaction-detail-receipt").dataset.receiptId = tx.id;
    openDialog("transaction-detail-dialog");
  }

  /* ---------- 10. Bills and automatic payments ---------- */

  function billStatus(bill) {
    if (!bill.active) {
      return { label: "Paused", tone: "muted" };
    }

    const now = new Date();
    const currentKey = monthKey(now);
    if (bill.lastPaidMonth === currentKey) {
      return { label: "Paid", tone: "good" };
    }

    const dueDate = Math.min(Number(bill.dueDay), daysInMonth(now));
    if (now.getDate() >= dueDate) {
      if (now.getDate() === dueDate) return state.user.wallet.billsBudget >= bill.amount
        ? { label: "Due today", tone: "warn" }
        : { label: "Due today · Needs funds", tone: "bad" };
      return { label: `Overdue by ${now.getDate() - dueDate} day${now.getDate() - dueDate === 1 ? "" : "s"}`, tone: "bad" };
    }

    const days = dueDate - now.getDate();
    return {
        label: `Due in ${days} day${days === 1 ? "" : "s"}`,
      tone: "muted"
    };
  }

  function nextBillInfo() {
    const now = new Date();
    const currentKey = monthKey(now);
    const unpaid = state.user.wallet.bills
      .filter((bill) => bill.active && bill.lastPaidMonth !== currentKey)
      .map((bill) => ({
        bill,
        dueDay: Math.min(Number(bill.dueDay), daysInMonth(now))
      }))
      .sort((a, b) => a.dueDay - b.dueDay);

    if (!unpaid.length) return "All paid";
    const first = unpaid[0];
    if (first.dueDay <= now.getDate()) return "Due now";
    return `${ordinal(first.dueDay)} · ${formatMoney(first.bill.amount)}`;
  }

  const BILL_ACCOUNT_TYPES = {
    paybill: "Paybill",
    till: "Buy Goods Till",
    pochi: "Pochi la Biashara",
    bank: "Bank Account",
    other: "Other"
  };

  function billAccountSummary(bill) {
    const type = BILL_ACCOUNT_TYPES[bill?.accountType] || "Account";
    const number = String(bill?.accountNumber || "").trim();
    const reference = String(bill?.accountReference || "").trim();
    if (!number) return `${type} (no account number saved)`;
    return `${type}: ${number}${reference ? ` · Ref: ${reference}` : ""}`;
  }

  function billCanAutoPayRemotely(bill) {
    return (
      bill?.destinationType === "mpesa" &&
      isKenyanMpesaPhone(bill?.recipientPhone) &&
      Number.isInteger(Number(bill?.amount)) &&
      Number(bill.amount) >= 10
    );
  }

  function syncBillDestinationFields() {
    const type = $("#bill-destination-type")?.value || "mpesa";
    const isMpesa = type === "mpesa";
    const mpesaFields = $("#bill-mpesa-fields");
    const manualFields = $("#bill-manual-fields");
    const autoPay = $("#bill-auto-pay");
    const autoPayRow = $("#bill-autopay-row");
    const manualNote = $("#bill-autopay-manual-note");
    if (mpesaFields) mpesaFields.hidden = !isMpesa;
    if (manualFields) manualFields.hidden = isMpesa;
    if (autoPay) {
      autoPay.disabled = !isMpesa;
      if (!isMpesa) autoPay.checked = false;
    }
    if (autoPayRow) autoPayRow.classList.toggle("is-disabled", !isMpesa);
    if (manualNote) manualNote.hidden = isMpesa;
  }

  async function payBillNow(billId) {
    const bill = state.user?.wallet?.bills?.find((item) => item.id === billId);
    if (!bill) return;
    if (state.isGuest || !state.user) {
      guardGuestAction("pay bills with M-Pesa");
      return;
    }
    if (bill.destinationType !== "mpesa") {
      showToast("Manual bill", "This is a manual account — pay it yourself, then use “Mark paid”.", "info");
      return;
    }
    if (!isKenyanMpesaPhone(bill.recipientPhone)) {
      showToast("No valid M-Pesa number", "Edit this bill and add a valid Kenyan M-Pesa recipient number.", "error");
      return;
    }
    if (!Number.isInteger(Number(bill.amount)) || Number(bill.amount) < 10) {
      showToast("Minimum KSH. 10", "Automated bill pay needs a whole KSH. amount of at least 10.", "error");
      return;
    }
    if (isWalletFrozen()) {
      showToast("Wallet frozen", "Unfreeze your wallet in Security settings to pay bills.", "error");
      return;
    }

    const response = await apiFetch("/api/bills/pay", {
      method: "POST",
      body: { billId: bill.id },
      timeoutMs: 40_000
    });

    if (response.data?.user?.wallet) {
      state.user = response.data.user;
      saveCurrentUser();
    }

    if (response.ok && response.data?.ok) {
      renderAll();
      if (response.data.status === "completed" || response.data.alreadyPaid) {
        showToast("Bill paid", `${formatMoney(bill.amount)} was sent to ${bill.recipientPhone} via M-Pesa.`, "success");
      } else {
        showToast("Payment processing", "ProwlPay is confirming the M-Pesa transfer. The receipt will update automatically.", "info");
      }
      return;
    }

    renderBills();
    showToast("Bill payment failed", response.data?.error || "Could not pay this bill right now.", "error");
  }

  function markBillPaidTracker(billId) {
    const bill = state.user?.wallet?.bills?.find((item) => item.id === billId);
    if (!bill || bill.destinationType === "mpesa") return;
    bill.lastPaidMonth = monthKey();
    saveCurrentUser();
    renderAll();
    showToast(
      "Marked as paid",
      `${bill.name} is marked paid for this month — no money was moved. Pay the account yourself.`,
      "info"
    );
  }

  async function copyBillDetails(billId) {
    const bill = state.user?.wallet?.bills?.find((item) => item.id === billId);
    if (!bill) return;
    const text = billAccountSummary(bill);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      showToast("Account details copied", text, "success");
    } catch {
      showToast("Could not copy", "Allow clipboard access and try again.", "error");
    }
  }

  function renderBills() {
    const wallet = state.user.wallet;
    const activeBills = wallet.bills.filter((bill) => bill.active);
    const monthlyTotal = activeBills.reduce((sum, bill) => sum + Number(bill.amount), 0);

    $("#bills-budget-display").textContent = formatMoney(wallet.billsBudget);
    $("#bills-count").textContent = String(activeBills.length);
    $("#bills-monthly-total").textContent = formatMoney(monthlyTotal);
    $("#bills-next-due").textContent = nextBillInfo();

    const container = $("#bills-list");
    if (!wallet.bills.length) {
      container.innerHTML = emptyState(
        "No recurring bills yet",
        "Add electricity, internet or any monthly bill. Auto-pay uses your bills budget on the due day.",
        "calendar",
        `<button class="btn btn-soft btn-small" type="button" data-open-dialog="bill">Add your first bill</button>`
      );
      return;
    }

    container.innerHTML = wallet.bills
      .map((bill) => {
        const status = billStatus(bill);
        const isMpesa = bill.destinationType === "mpesa";
        const paidThisMonth = bill.lastPaidMonth === monthKey();
        const destinationLine = isMpesa
          ? `M-Pesa auto-pay → ${escapeHtml(bill.recipientPhone || "no number saved")}`
          : escapeHtml(billAccountSummary(bill));
        const actionButtons = isMpesa
          ? `<button class="bill-action bill-pay-btn" type="button" data-bill-pay="${escapeHtml(bill.id)}" ${bill.active ? "" : "disabled"} title="Pay now via ProwlPay B2C">Pay now</button>
             <button class="bill-action bill-autopay-toggle ${bill.autoPay === false ? "is-off" : ""}" type="button" data-bill-autopay="${escapeHtml(bill.id)}" aria-pressed="${bill.autoPay !== false}" title="Toggle auto-pay">${bill.autoPay === false ? "Auto-pay off" : "Auto-pay on"}</button>`
          : `<button class="bill-action" type="button" data-bill-copy="${escapeHtml(bill.id)}" title="Copy account details">Copy</button>
             ${paidThisMonth ? "" : `<button class="bill-action" type="button" data-bill-markpaid="${escapeHtml(bill.id)}" title="Mark as paid without moving money">Mark paid</button>`}`;
        return `
          <article class="bill-row">
            <span class="bill-icon">${icon("calendar")}</span>
            <div class="bill-info">
              <h4>${escapeHtml(bill.name)}</h4>
              <p><strong>${formatMoney(bill.amount)}</strong> · Due on the ${ordinal(
          bill.dueDay
        )} of each month</p>
              <p class="bill-destination">${destinationLine}</p>
            </div>
            <span class="status-pill ${status.tone}">${status.label}</span>
            <div class="bill-actions">
              ${actionButtons}
              <button class="bill-action" type="button" data-bill-edit="${escapeHtml(
                bill.id
              )}" title="Edit bill" aria-label="Edit ${escapeHtml(bill.name)}">
                ${icon("edit")}
              </button>
              <button class="bill-action" type="button" data-bill-toggle="${escapeHtml(
                bill.id
              )}" title="${bill.active ? "Pause" : "Resume"} bill" aria-label="${
          bill.active ? "Pause" : "Resume"
        } ${escapeHtml(bill.name)}">
                ${icon(bill.active ? "pause" : "play")}
              </button>
              <button class="bill-action danger" type="button" data-bill-delete="${escapeHtml(
                bill.id
              )}" title="Delete bill" aria-label="Delete ${escapeHtml(bill.name)}">
                ${icon("trash")}
              </button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  async function processDueBills() {
    if (!state.user) return 0;
    const wallet = state.user.wallet;
    const now = new Date();
    const currentKey = monthKey(now);
    const today = now.getDate();
    const lastDay = daysInMonth(now);
    const paidBills = [];
    const failedNotes = [];

    for (const bill of wallet.bills) {
      if (!bill.active || bill.autoPay === false || bill.lastPaidMonth === currentKey) continue;

      const dueDay = Math.min(Number(bill.dueDay), lastDay);
      if (today < dueDay) continue;

      // Real ProwlPay B2C payout — only for M-Pesa phone bills on signed-in, unfrozen accounts.
      if (!state.isGuest && bill.destinationType === "mpesa" && !isWalletFrozen()) {
        if (!billCanAutoPayRemotely(bill)) continue;
        try {
          const response = await apiFetch("/api/bills/pay", {
            method: "POST",
            body: { billId: bill.id },
            timeoutMs: 40_000
          });
          if (response.data?.user?.wallet) {
            state.user = response.data.user;
            saveCurrentUser();
          }
          if (response.ok && response.data?.ok) {
            paidBills.push(bill);
          } else {
            failedNotes.push(`${bill.name}: ${response.data?.error || "payment failed"}`);
          }
        } catch (error) {
          console.error(`Auto-pay failed for ${bill.name}:`, error);
          failedNotes.push(`${bill.name}: could not reach the payment service`);
        }
        continue;
      }

      // Guests have no backend account — keep the local budget simulation for
      // bills that have no manual destination. Manual/B2B bills never auto-pay.
      if (state.isGuest && bill.destinationType !== "manual") {
        if (wallet.billsBudget < bill.amount) continue;

        wallet.billsBudget = round2(wallet.billsBudget - bill.amount);
        bill.lastPaidMonth = currentKey;

        addTransaction(state.user, {
          type: "bill",
          direction: "out",
          title: `Bill paid • ${bill.name}`,
          amount: bill.amount,
          method: "Bills budget",
          category: "Automatic bill payment",
          note: "Paid automatically on its scheduled day."
        });

        paidBills.push(bill);
      }
    }

    if (paidBills.length) {
      saveCurrentUser();
      renderAll();
      const names = paidBills.map((bill) => bill.name).join(", ");
      showToast(
        paidBills.length === 1 ? "Bill paid automatically" : "Bills paid automatically",
        `${names} ${paidBills.length === 1 ? "was" : "were"} paid from your bills budget.`,
        "success"
      );
    }

    if (failedNotes.length) {
      showToast(
        "Bill auto-pay needs attention",
        failedNotes.slice(0, 3).join(" · "),
        "error"
      );
    }

    return paidBills.length;
  }

  /* ---------- 11. Savings ---------- */

  function renderSavings() {
    const wallet = state.user.wallet;
    const total = savingsTotal();

    $("#savings-total-display").textContent = formatMoney(total);
    $("#savings-goals-count").textContent = `${wallet.goals.length} active goal${
      wallet.goals.length === 1 ? "" : "s"
    }`;

    const container = $("#goals-list");
    if (!wallet.goals.length) {
      container.innerHTML = emptyState(
        "Start a savings goal",
        "Create a goal, then lock money into it. Savings stay separate from spending and bills.",
        "target",
        `<button class="btn btn-soft btn-small" type="button" data-open-dialog="goal">Create a goal</button>`
      );
      return;
    }

    container.innerHTML = wallet.goals
      .map((goal) => {
        const saved = Number(goal.saved || 0);
        const target = Number(goal.target || 0);
        const progress = target > 0 ? Math.min(100, (saved / target) * 100) : 0;
        const complete = saved >= target;
        const targetDate = goal.targetDate ? new Date(`${goal.targetDate}T00:00:00`) : null;
        const remaining = Math.max(0, target - saved);
        const weeksLeft = targetDate && !Number.isNaN(targetDate.getTime()) ? Math.max(1, Math.ceil((targetDate - new Date()) / (7 * 86400000))) : 0;
        const weeklySave = weeksLeft ? Math.ceil(remaining / weeksLeft * 100) / 100 : 0;
        const milestoneBadges = [25, 50, 75, 100].map((milestone) => `<span class="milestone-badge ${progress >= milestone ? "is-reached" : ""}">${milestone}%</span>`).join("");
        const daysLeft = targetDate && !Number.isNaN(targetDate.getTime()) ? Math.max(0, Math.ceil((targetDate - new Date(new Date().toDateString())) / 86400000)) : null;

        return `
          <article class="goal-card">
            <div class="goal-head">
              <span class="goal-icon">${icon(complete ? "check" : "target")}</span>
              <span class="lock-pill ${complete ? "complete" : ""}">
                ${icon(complete ? "check" : "lock")} ${complete ? "Goal reached" : "Locked"}
              </span>
            </div>
            <h3>${escapeHtml(goal.name)}</h3>
            <div class="goal-amounts">
              <strong>${formatMoney(saved)}</strong>
              <span>of ${formatMoney(target)}</span>
            </div>
            <div class="goal-progress ${complete ? "complete" : ""}">
              <span style="--progress: ${progress}%"></span>
            </div>
            <div class="goal-meta">
              <span>${Math.round(progress)}% complete</span>
              <span>${complete ? "Ready to claim" : `${formatMoney(target - saved)} to go`}</span>
            </div>
            <div class="goal-milestones" aria-label="Savings milestones">${milestoneBadges}</div>
            ${daysLeft !== null ? `<p class="goal-days-remaining">${complete ? "Goal reached" : `${daysLeft} day${daysLeft === 1 ? "" : "s"} remaining`}</p>` : ""}
            ${targetDate && !Number.isNaN(targetDate.getTime()) ? `<p class="goal-weekly-save">Save ${formatMoney(weeklySave)}/week to hit your goal on time (by ${escapeHtml(targetDate.toLocaleDateString("en-KE"))}).</p>` : ""}
            <div class="goal-actions">
              <button class="btn btn-dark btn-small" type="button" data-goal-add="${escapeHtml(goal.id)}">${icon("plus")} Top Up Goal</button>
              ${saved > 0 ? `<button class="btn btn-soft btn-small" type="button" data-goal-unlock="${escapeHtml(goal.id)}">${icon("arrow-up")} Unlock to Wallet</button>` : ""}
              <button class="btn btn-soft btn-small" type="button" data-goal-edit="${escapeHtml(goal.id)}">Edit</button>
              ${
                saved <= 0
                  ? `<button class="btn goal-delete" type="button" data-goal-delete="${escapeHtml(
                      goal.id
                    )}" title="Delete empty goal" aria-label="Delete ${escapeHtml(
                      goal.name
                    )}">${icon("trash")}</button>`
                  : ""
              }
            </div>
          </article>
        `;
      })
      .join("");
  }

  /* ---------- 11c. Chama & Groups ---------- */

  const CHAMA_FREQUENCY_LABELS = {
    weekly: "Weekly",
    monthly: "Monthly",
    one_time: "One-time Split"
  };

  const SAMPLE_CHAMA = {
    id: "sample-chama",
    name: "Friends Monthly Chama",
    contributionAmount: 500,
    frequency: "monthly",
    autoPayout: true,
    currentRound: 1,
    potBalance: 1000,
    currentRecipientName: "Brian Otieno",
    members: [
      { id: "s1", name: "You (sample)", paidThisRound: true },
      { id: "s2", name: "Brian Otieno", paidThisRound: false },
      { id: "s3", name: "Mercy Wanjiku", paidThisRound: true }
    ],
    sample: true
  };

  function chamaInviteLink(id) {
    const base = `${window.location.protocol}//${window.location.host}${window.location.pathname}`;
    return `${base}?chama=${encodeURIComponent(id)}`;
  }

  function chamaGroupCard(chama) {
    const members = Array.isArray(chama.members) ? chama.members : [];
    const paidCount = members.filter((member) => member.paidThisRound).length;
    const potTarget = round2(Number(chama.contributionAmount || 0) * members.length);
    const pot = round2(Number(chama.potBalance || 0));
    const turnIndex = Math.min(
      Math.max(0, Number(chama.current_turn_index) || 0),
      Math.max(0, members.length - 1)
    );
    const recipient = members[turnIndex] || null;
    const recipientLabel = chama.currentRecipientName || recipient?.name || "Next in line";
    const recipientPhone = recipient?.phone ? ` · ${recipient.phone}` : "";
    const paidPct = potTarget > 0 ? Math.min(100, Math.round((pot / potTarget) * 100)) : 0;

    return `
      <article class="chama-card">
        <div class="chama-card-head">
          <div>
            <h3>${escapeHtml(chama.name)}</h3>
            <p class="chama-card-sub">KSH. ${formatMoney(Number(chama.contributionAmount || 0)).replace(/[^\d.,]/g, "")} per person · ${CHAMA_FREQUENCY_LABELS[chama.frequency] || chama.frequency}${chama.autoPayout ? " · Auto-payout" : ""}</p>
          </div>
          <span class="status-pill good">Round ${Math.max(1, Number(chama.current_round) || 1)}</span>
        </div>
        <div class="chama-turn">
          <span>Current turn</span>
          <strong>${escapeHtml(recipientLabel)}${escapeHtml(recipientPhone)}</strong>
        </div>
        <div class="chama-progress">
          <div class="chama-progress-bar"><span style="width:${paidPct}%"></span></div>
          <p>${paidCount} of ${members.length} paid · ${formatMoney(pot)} / ${formatMoney(potTarget)} in pot</p>
        </div>
        <div class="chama-member-chips">
          ${members
            .map(
              (member) => `
            <span class="chama-chip ${member.paidThisRound ? "is-paid" : ""}">
              ${member.paidThisRound ? icon("check") : ""}${escapeHtml(member.name)}
            </span>`
            )
            .join("")}
        </div>
        <div class="chama-card-actions">
          <button class="bill-action" type="button" data-chama-copy="${escapeHtml(chama.id)}" title="Copy invite link">${icon("link")}</button>
          <button class="bill-action chama-whatsapp" type="button" data-chama-whatsapp="${escapeHtml(chama.id)}" title="Share on WhatsApp" aria-label="Share on WhatsApp">${icon("whatsapp")}</button>
          ${chama.sample
            ? `<button class="btn btn-soft btn-small" type="button" data-guest-cta>Create free account</button>`
            : `<button class="btn btn-primary btn-small" type="button" data-chama-payout="${escapeHtml(chama.id)}" ${pot >= 10 ? "" : "disabled"}>Send Round Payout Now</button>`}
        </div>
      </article>
    `;
  }

  function renderChamaSummary() {
    const potEl = $("#chama-pot-total");
    const countEl = $("#chama-groups-count");
    if (!potEl || !countEl) return;
    if (state.isGuest) {
      potEl.textContent = formatMoney(SAMPLE_CHAMA.potBalance);
      countEl.textContent = "1 sample";
      return;
    }
    const groups = state.chamas || [];
    const totalPot = groups.reduce((sum, chama) => sum + round2(Number(chama.pot_balance || 0)), 0);
    potEl.textContent = formatMoney(totalPot);
    countEl.textContent = `${groups.length} group${groups.length === 1 ? "" : "s"}`;
  }

  function renderChamaList() {
    const container = $("#chama-list");
    if (!container) return;
    if (state.isGuest) {
      container.innerHTML = `
        <div class="chama-sample-note">
          <strong>Preview mode</strong>
          <p>You're seeing a sample Chama. Create a free account to start a real one — contributions and payouts run on live M-Pesa via ProwlPay.</p>
        </div>
        ${chamaGroupCard(SAMPLE_CHAMA)}
      `;
      return;
    }
    const groups = state.chamas || [];
    if (!groups.length) {
      container.innerHTML = `
        <div class="empty-state">
          <span class="empty-state-icon">${icon("users")}</span>
          <h3>No Chama groups yet</h3>
          <p>Create a group, share the invite link, and let M-Pesa collect everyone's contribution each round.</p>
          <button class="btn btn-soft" type="button" data-open-dialog="chama">${icon("plus")} New Chama / Split</button>
        </div>
      `;
      return;
    }
    container.innerHTML = groups.map(chamaGroupCard).join("");
  }

  function normalizeChama(row) {
    if (!row || typeof row !== "object") return row;
    return {
      ...row,
      contributionAmount: Number(row.contributionAmount ?? row.contribution_amount) || 0,
      potBalance: Number(row.potBalance ?? row.pot_balance) || 0,
      autoPayout: row.autoPayout ?? Boolean(row.auto_payout),
      currentRound: Number(row.currentRound ?? row.current_round) || 1,
      currentTurnIndex: Number(row.currentTurnIndex ?? row.current_turn_index) || 0
    };
  }

  async function loadChamas() {
    if (state.isGuest || !state.user) {
      chamasLoadedAt = Date.now();
      return;
    }
    const response = await apiFetch("/api/chamas", { timeoutMs: 15_000 });
    if (response.ok && Array.isArray(response.data?.chamas)) {
      state.chamas = response.data.chamas.map(normalizeChama);
      chamasLoadedAt = Date.now();
      renderChamaSummary();
      renderChamaList();
    }
  }

  async function renderChamas() {
    renderChamaSummary();
    renderChamaList();
    if (!state.isGuest && Date.now() - chamasLoadedAt > 20_000) {
      await loadChamas();
    }
  }

  function openChamaDialog() {
    $("#chama-form")?.reset();
    clearFormError("chama-error");
    if (!chamaDraftMembers.length) {
      chamaDraftMembers = [
        { name: "", phone: "" },
        { name: "", phone: "" }
      ];
    }
    renderChamaMemberRows();
    openDialog("chama-dialog");
  }

  function renderChamaMemberRows() {
    const container = $("#chama-members-list");
    if (!container) return;
    container.innerHTML = chamaDraftMembers
      .map(
        (member, index) => `
        <div class="chama-member-row" data-chama-member-row="${index}">
          <span class="chama-turn-badge">#${index + 1}</span>
          <input type="text" class="chama-member-name" data-chama-member-name="${index}" maxlength="60" placeholder="Member name" value="${escapeHtml(member.name || "")}" />
          <input type="tel" class="chama-member-phone" data-chama-member-phone="${index}" inputmode="tel" placeholder="07xx M-Pesa number" value="${escapeHtml(member.phone || "")}" />
          <span class="chama-member-controls">
            <button type="button" class="bill-action" data-chama-move="${index}:-1" title="Move up" aria-label="Move member up">${icon("arrow-up")}</button>
            <button type="button" class="bill-action" data-chama-move="${index}:1" title="Move down" aria-label="Move member down">${icon("arrow-down")}</button>
            <button type="button" class="bill-action danger" data-chama-remove="${index}" title="Remove member" aria-label="Remove member">${icon("trash")}</button>
          </span>
        </div>`
      )
      .join("");
  }

  function syncChamaDraftFromDom() {
    $$("#chama-members-list [data-chama-member-name]").forEach((input) => {
      const index = Number(input.dataset.chamaMemberName);
      if (chamaDraftMembers[index]) chamaDraftMembers[index].name = input.value;
    });
    $$("#chama-members-list [data-chama-member-phone]").forEach((input) => {
      const index = Number(input.dataset.chamaMemberPhone);
      if (chamaDraftMembers[index]) chamaDraftMembers[index].phone = input.value;
    });
  }

  async function handleChamaSubmit(event) {
    event.preventDefault();
    clearFormError("chama-error");
    syncChamaDraftFromDom();

    const name = $("#chama-name").value.trim();
    const amountResult = amountFrom($("#chama-amount"));
    const frequency = $("#chama-frequency")?.value || "monthly";
    const autoPayout = $("#chama-auto-payout")?.checked === true;

    if (name.length < 2) {
      setFormError("chama-error", "Give the Chama group a name.");
      return;
    }
    if (amountResult.error || !Number.isInteger(amountResult.value) || amountResult.value < 10) {
      setFormError("chama-error", "Contribution must be a whole KSH. amount of at least 10.");
      return;
    }

    const members = chamaDraftMembers
      .map((member, index) => ({
        id: `m${index + 1}`,
        name: String(member.name || "").trim(),
        phone: String(member.phone || "").trim()
      }))
      .filter((member) => member.name || member.phone);

    if (members.length < 2) {
      setFormError("chama-error", "Add at least 2 members with names and M-Pesa numbers.");
      return;
    }
    for (const [index, member] of members.entries()) {
      if (member.name.length < 2) {
        setFormError("chama-error", `Member ${index + 1} needs a name.`);
        return;
      }
      if (!isKenyanMpesaPhone(member.phone)) {
        setFormError("chama-error", `Member ${index + 1} needs a valid Kenyan M-Pesa number.`);
        return;
      }
    }

    const submit = $("#chama-submit");
    submit.disabled = true;
    submit.textContent = "Creating…";
    try {
      const response = await apiFetch("/api/chamas", {
        method: "POST",
        body: { name, contributionAmount: amountResult.value, frequency, autoPayout, members },
        timeoutMs: 20_000
      });
      if (!response.ok || !response.data?.ok || !response.data?.chama) {
        setFormError("chama-error", response.data?.error || "Could not create the Chama group.");
        return;
      }
      state.chamas = [normalizeChama(response.data.chama), ...(state.chamas || [])];
      chamaDraftMembers = [];
      $("#chama-dialog").close();
      chamasLoadedAt = Date.now();
      renderChamaSummary();
      renderChamaList();
      showToast("Chama created", `${name} is ready — share the invite link so members can pay via M-Pesa.`, "success");
    } finally {
      submit.disabled = false;
      submit.textContent = "Create Chama";
    }
  }

  async function copyChamaInvite(chamaId) {
    const link = chamaInviteLink(chamaId);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(link);
      showToast("Invite link copied", "Share it with your Chama members.", "success");
    } catch {
      showToast("Invite link", link, "info");
    }
  }

  function shareChamaWhatsApp(chamaId) {
    const chama = (state.chamas || []).find((item) => item.id === chamaId) ||
      (chamaId === SAMPLE_CHAMA.id ? SAMPLE_CHAMA : null);
    if (!chama) return;
    const link = chamaInviteLink(chamaId);
    const amount = Number(chama.contributionAmount || chama.contribution_amount || 0);
    const text = encodeURIComponent(
      `Join my Chama "${chama.name}" on Monte Wallet! Everyone contributes KSH. ${amount} via M-Pesa each round. Pay here: ${link}`
    );
    window.open(`https://wa.me/?text=${text}`, "_blank", "noopener");
  }

  async function payoutChamaNow(chamaId) {
    const chama = (state.chamas || []).find((item) => item.id === chamaId);
    if (!chama) return;
    const pot = round2(Number(chama.pot_balance || 0));
    if (pot < 10) {
      showToast("Pot too small", "The pot needs at least KSH. 10 before a payout can be sent.", "info");
      return;
    }
    if (isWalletFrozen()) {
      showToast("Wallet frozen", "Unfreeze your wallet in Security settings to send payouts.", "error");
      return;
    }
    if (!window.confirm(`Send KSH. ${pot.toFixed(2)} from the pot to the current turn member via M-Pesa?`)) return;

    const response = await apiFetch(`/api/chamas/${encodeURIComponent(chamaId)}/payout`, {
      method: "POST",
      body: {},
      timeoutMs: 40_000
    });
    if (response.ok && response.data?.ok) {
      const updated = response.data.chama ? normalizeChama(response.data.chama) : null;
      if (updated) {
        state.chamas = (state.chamas || []).map((item) => (item.id === chamaId ? updated : item));
      }
      renderChamaSummary();
      renderChamaList();
      const payout = response.data.payout || {};
      showToast(
        "Chama payout sent",
        `${formatMoney(payout.amount || pot)} was sent to ${payout.toName || "the current turn member"} via M-Pesa.`,
        "success"
      );
      return;
    }
    showToast("Payout failed", response.data?.error || "Could not send the Chama payout.", "error");
  }

  /* ---------- Public Chama contribution page (?chama=<id>) ---------- */

  async function renderPublicChama(chamaId) {
    const publicView = $("#chama-public");
    const body = $("#chama-public-body");
    if (!publicView || !body) return;
    $("#guest-app").hidden = true;
    $("#app-shell").hidden = true;
    publicView.hidden = false;
    document.title = "Chama Contribution — Monte Wallet";

    const showError = (message, title = "Chama unavailable") => {
      body.innerHTML = `
        <div class="chama-public-error">
          <span class="dialog-icon coral">${icon("alert")}</span>
          <h2>${escapeHtml(title)}</h2>
          <p>${escapeHtml(message)}</p>
        </div>`;
    };

    const response = await apiFetch(`/api/chamas/public/${encodeURIComponent(chamaId)}`, { timeoutMs: 20_000 });
    const chama = response.data?.chama;
    if (!response.ok || !chama) {
      const notFound = response.status === 404 || (response.ok && !chama);
      showError(
        response.data?.error || "This Chama group could not be loaded. Check the link and try again.",
        notFound ? "Chama not found" : "Chama unavailable"
      );
      return;
    }

    const members = Array.isArray(chama.members) ? chama.members : [];
    const paidCount = members.filter((member) => member.paidThisRound).length;
    const potTarget = round2(Number(chama.contributionAmount || 0) * members.length);
    let selectedMemberId = members.length === 1 ? members[0].id : "";
    let pollTimer = null;

    const renderPayState = (html) => {
      const slot = $("#chama-pay-slot");
      if (slot) slot.innerHTML = html;
    };

    const pollContribution = async (reference) => {
      if (pollTimer) window.clearInterval(pollTimer);
      let attempts = 0;
      pollTimer = window.setInterval(async () => {
        attempts += 1;
        if (attempts > 36) {
          window.clearInterval(pollTimer);
          pollTimer = null;
          renderPayState(`<p class="form-hint">Still waiting for M-Pesa confirmation. Your contribution will be recorded automatically once Safaricom confirms.</p>`);
          return;
        }
        const statusRes = await apiFetch(
          `/api/chamas/public/${encodeURIComponent(chamaId)}/status/${encodeURIComponent(reference)}`,
          { timeoutMs: 15_000 }
        );
        const status = String(statusRes.data?.status || "").toLowerCase();
        if (status === "completed") {
          window.clearInterval(pollTimer);
          pollTimer = null;
          renderPayState(`
            <div class="chama-pay-success">
              <span class="dialog-icon lime">${icon("check")}</span>
              <h3>Payment received!</h3>
              <p>Your ${formatMoney(chama.contributionAmount)} contribution to <strong>${escapeHtml(chama.name)}</strong> is confirmed. Round ${chama.currentRound} progress updated.</p>
              <button class="btn btn-primary btn-full" type="button" onclick="location.reload()">Done</button>
            </div>`);
          return;
        }
        if (status === "failed") {
          window.clearInterval(pollTimer);
          pollTimer = null;
          renderPayState(`<p class="form-error">The M-Pesa payment failed or was cancelled. You can try again.</p>`);
        }
      }, 5000);
    };

    body.innerHTML = `
      <div class="chama-public-head">
        <span class="dialog-icon lime">${icon("users")}</span>
        <h2>${escapeHtml(chama.name)}</h2>
        <p>Chama contribution · Round ${Math.max(1, Number(chama.currentRound) || 1)}</p>
      </div>
      <div class="chama-public-stats">
        <div><span>Each person pays</span><strong>${formatMoney(chama.contributionAmount)}</strong></div>
        <div><span>In the pot</span><strong>${formatMoney(chama.potBalance)}</strong></div>
        <div><span>Paid this round</span><strong>${paidCount} of ${members.length}</strong></div>
      </div>
      <p class="chama-public-turn">Next to receive: <strong>${escapeHtml(chama.currentRecipientName || "TBA")}</strong></p>
      <div class="chama-member-chips">
        ${members
          .map(
            (member) => `
          <button type="button" class="chama-chip chama-pick ${member.paidThisRound ? "is-paid" : ""} ${member.id === selectedMemberId ? "is-selected" : ""}" data-public-member="${escapeHtml(member.id)}" ${member.paidThisRound ? "disabled" : ""}>
            ${member.paidThisRound ? icon("check") : ""}${escapeHtml(member.name)}${member.paidThisRound ? " · Paid" : ""}
          </button>`
          )
          .join("")}
      </div>
      <div class="chama-public-pay">
        <label class="field">
          <span>Or enter your M-Pesa number</span>
          <input type="tel" id="chama-public-phone" inputmode="tel" placeholder="07xx M-Pesa number" />
        </label>
        <div id="chama-pay-slot">
          <button class="btn btn-primary btn-full" type="button" id="chama-public-pay-btn" ${members.every((m) => m.paidThisRound) ? "disabled" : ""}>
            Pay ${formatMoney(chama.contributionAmount)} via M-Pesa
          </button>
        </div>
        <p class="form-hint">You'll get an STK Push prompt on your phone. Enter your M-Pesa PIN to confirm — no wallet login needed.</p>
      </div>`;

    const attemptPay = async () => {
      const memberId = selectedMemberId;
      const phone = String($("#chama-public-phone")?.value || "").trim();
      if (!memberId && !phone) {
        renderPayState(`<p class="form-error">Pick your name above or enter your M-Pesa number.</p>`);
        return;
      }
      const btn = $("#chama-public-pay-btn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Sending STK Push…";
      }
      const res = await apiFetch(`/api/chamas/public/${encodeURIComponent(chamaId)}/contribute`, {
        method: "POST",
        body: { memberId: memberId || undefined, phone: phone || undefined },
        timeoutMs: 30_000
      });
      if (!res.ok || !res.data?.ok || !res.data?.reference) {
        renderPayState(`<p class="form-error">${escapeHtml(res.data?.error || "Could not send the M-Pesa prompt. Try again.")}</p>
          <button class="btn btn-primary btn-full" type="button" id="chama-public-pay-btn">Pay ${formatMoney(chama.contributionAmount)} via M-Pesa</button>`);
        $("#chama-public-pay-btn")?.addEventListener("click", attemptPay);
        return;
      }
      renderPayState(`
        <div class="chama-pay-waiting">
          <p><strong>STK Push sent to ${escapeHtml(res.data.phone || phone || "your phone")}.</strong></p>
          <p>Check your phone and enter your M-Pesa PIN to complete the ${formatMoney(res.data.amount || chama.contributionAmount)} contribution.</p>
        </div>`);
      pollContribution(res.data.reference);
    };

    $("#chama-public-pay-btn")?.addEventListener("click", attemptPay);

    $$("#chama-public-body [data-public-member]").forEach((chip) => {
      chip.addEventListener("click", () => {
        selectedMemberId = chip.dataset.publicMember;
        $$("#chama-public-body [data-public-member]").forEach((el) => el.classList.toggle("is-selected", el === chip));
      });
    });
  }

  /* ---------- Public receipt page (?receipt=<ref>) ---------- */

  let publicReceiptData = null;

  function publicReceiptToTransaction(receipt) {
    return {
      type: receipt.type,
      direction: receipt.direction,
      amount: receipt.amount,
      fee: receipt.fee,
      netAmount: receipt.netAmount,
      totalCharged: receipt.total,
      title: receipt.description || receipt.typeLabel || "Transaction",
      status: receipt.status,
      reference: receipt.reference,
      date: receipt.date,
      method: receipt.method,
      note: receipt.note,
      autoSaved: receipt.autoSaved
    };
  }

  async function renderPublicReceiptPage(receiptRef) {
    const publicView = $("#receipt-public");
    const body = $("#receipt-public-body");
    if (!publicView || !body) return;
    publicReceiptData = null;
    $("#guest-app").hidden = true;
    $("#app-shell").hidden = true;
    $("#chama-public")?.setAttribute("hidden", "");
    publicView.hidden = false;
    document.body.classList.add("is-public-receipt");
    document.title = "Receipt — Monte Wallet";
    body.innerHTML = `<p class="chama-public-loading">Loading receipt…</p>`;

    const openWalletLink = `<a class="btn btn-primary btn-full" href="${escapeHtml(window.location.pathname)}">Open Monte Wallet</a>`;
    const response = await apiFetch(`/api/public/receipt/${encodeURIComponent(receiptRef)}`, { timeoutMs: 20_000 });
    const receipt = response.data?.receipt;
    if (!response.ok || !receipt) {
      body.innerHTML = `
        <div class="chama-public-error">
          <span class="dialog-icon coral">${icon("alert")}</span>
          <h2>Receipt not found</h2>
          <p>${escapeHtml(response.data?.error || "This receipt link is invalid or the transaction could not be found.")}</p>
          ${openWalletLink}
        </div>`;
      return;
    }

    publicReceiptData = { receipt, transaction: publicReceiptToTransaction(receipt) };
    const sign = receipt.direction === "in" ? "+" : receipt.direction === "out" ? "−" : "";
    const details = [
      ["Service fee", formatMoney(receipt.fee)],
      [receipt.direction === "out" ? "Total deducted" : "Total charged", formatMoney(receipt.total)],
      ["Net amount", formatMoney(receipt.netAmount)]
    ];
    if (Number(receipt.autoSaved) > 0) details.push(["Auto-Saved", formatMoney(receipt.autoSaved)]);

    body.innerHTML = `
      ${buildReceiptCardHtml({
        typeLabel: receipt.typeLabel || "Transaction",
        status: receipt.status,
        sign,
        amountText: formatMoney(receipt.amount),
        title: receipt.description || receipt.typeLabel || "Transaction",
        reference: receipt.reference || "-",
        dateText: formatDateTime(receipt.date),
        method: receipt.method,
        details,
        accountName: receipt.accountName || "",
        note: receipt.note,
        methodBadge: isMpesaLabel(receipt.method) ? mpesaBadgeHtml("mpesa-badge-sm") : ""
      })}
      <div class="receipt-public-actions">
        <button class="btn btn-dark btn-full" type="button" id="public-receipt-pdf">${icon("download")} Download PDF</button>
        <button class="btn btn-outline btn-full" type="button" id="public-receipt-print">${icon("print")} Print</button>
        ${openWalletLink}
      </div>`;

    $("#public-receipt-pdf")?.addEventListener("click", () => {
      if (!publicReceiptData) return;
      saveReceiptPdfFile(publicReceiptData.transaction, { fullName: publicReceiptData.receipt.accountName }, publicReceiptData.receipt.reference);
    });
    $("#public-receipt-print")?.addEventListener("click", () => window.print());
  }

  /* ---------- 11b. Receipts view ---------- */

  function renderReceipts() {
    const container = $("#receipts-list");
    const countHeading = $("#receipts-count-heading");
    if (!container || !state.user) return;

    const all = state.user.wallet?.transactions || [];
    const query = (state.receiptsQuery || "").trim().toLowerCase();
    let filtered = query
      ? all.filter((tx) => {
          const receipt = normalizeReceiptTransaction(tx);
          return [receipt.title, receipt.reference, receipt.method, receipt.note, receipt.amount, formatMoney(receipt.amount)]
            .filter(Boolean)
            .some((field) => String(field).toLowerCase().includes(query))
        })
      : all;
    if (state.receiptsFilter !== "all") filtered = filtered.filter((tx) => receiptMatchesFilter(tx, state.receiptsFilter));
    $$('[data-receipt-filter]').forEach((button) => button.classList.toggle("is-active", button.dataset.receiptFilter === state.receiptsFilter));

    if (countHeading) {
      countHeading.textContent = `${filtered.length} ${filtered.length === 1 ? "receipt" : "receipts"}`;
    }

    if (!filtered.length) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">${icon("receipt")}</div>
          <h3>${query ? "No matching receipts" : "No receipts yet"}</h3>
          <p>${
            query
              ? "Try a different reference number, title, or payment method."
              : "Every deposit, withdrawal, bill payment and transfer automatically creates a downloadable PDF receipt here."
          }</p>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((tx) => {
        const receipt = normalizeReceiptTransaction(tx);
        const direction = receipt.direction;
        const sign = direction === "in" ? "+" : direction === "out" ? "−" : "";
        const amountClass = direction === "in" ? "is-in" : direction === "out" ? "is-out" : "";

        return `
          <article class="receipt-card">
            <div class="receipt-card-top">
              <div class="receipt-card-summary">
                <div class="receipt-card-title">${escapeHtml(receipt.title)}</div>
                <span class="receipt-card-ref" title="${escapeHtml(receipt.reference)}">${escapeHtml(receipt.reference)}</span>
              </div>
              <span class="receipt-card-amount ${amountClass}">${sign}${formatMoney(receipt.amount)}</span>
            </div>
            <div class="receipt-card-meta">
              <span>${escapeHtml(formatDateTime(receipt.date))}</span>
              <span>${escapeHtml(receipt.method)}</span>
              <span>${escapeHtml(receipt.status)}</span>
            </div>
            <div class="receipt-card-actions">
                <button class="btn btn-soft btn-small" type="button" data-receipt-action="preview" data-receipt-key="${escapeHtml(receipt.lookupKey)}">
                ${icon("eye")} Preview
              </button>
              <button class="btn btn-dark btn-small" type="button" data-receipt-action="download" data-receipt-key="${escapeHtml(receipt.lookupKey)}">
                ${icon("download")} Download PDF
              </button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function receiptMatchesFilter(transaction, filter) {
    const search = `${transaction?.type || ""} ${transaction?.category || ""} ${transaction?.title || ""} ${transaction?.method || ""} ${transaction?.provider || ""}`.toLowerCase();
    if (filter === "deposit") return /deposit|stk|top.?up/.test(search);
    if (filter === "withdrawal") return /withdraw|withdrawal|b2c|payout/.test(search);
    if (filter === "bill") return /bill|budget/.test(search);
    if (filter === "savings") return /saving|savings|goal/.test(search);
    return true;
  }

  function normalizeReceiptTransaction(transaction = {}) {
    const raw = transaction || {};
    const type = String(raw.type || "").toLowerCase();
    const amount = receiptKes(raw.amount ?? raw.netAmount);
    const id = String(raw.id ?? "");
    const reference = String(raw.reference || id || "");
    return {
      raw,
      id,
      reference,
      lookupKey: id || reference,
      type,
      direction: raw.direction || "internal",
      amount,
      fee: receiptKes(raw.fee ?? raw.serviceFee),
      netAmount: receiptKes(raw.netAmount, amount),
      method: String(raw.method ?? "M-Pesa"),
      note: String(raw.note ?? ""),
      autoSaved: receiptKes(raw.autoSaved ?? raw.autoSaveAmount),
      title: String(raw.title || TYPE_LABELS[type] || "Wallet transaction"),
      status: String(raw.status || "Completed"),
      date: raw.date || raw.createdAt || new Date().toISOString()
    };
  }

  function findReceiptTransaction(identifier) {
    const key = String(identifier ?? "");
    if (!key || !state.user?.wallet) return null;
    return (state.user.wallet.transactions || []).find((item) =>
      String(item?.id ?? "") === key || String(item?.reference ?? "") === key
    ) || null;
  }

  function handleReceiptActionClick(button) {
    if (!button) return;
    const transaction = findReceiptTransaction(button.dataset.receiptKey);
    if (!transaction) {
      showToast("Receipt unavailable", "Refresh the receipts list and try again.", "error");
      return;
    }
    if (button.dataset.receiptAction === "preview") openReceipt(transaction.id || transaction.reference);
    else if (button.dataset.receiptAction === "download") downloadReceiptById(transaction.id || transaction.reference);
  }

  /* ---------- 12. Settings ---------- */

  function renderSettings() {
    const user = state.user;
    const wallet = user.wallet;

    setIfIdle("#profile-name", user.fullName);
    const profileEmailInput = $("#profile-email");
    if (profileEmailInput) profileEmailInput.value = user.email || "";
    const emailHint = $("#profile-email-hint");
    if (emailHint) {
      emailHint.textContent =
        String(user.authProvider || "").toLowerCase() === "google"
          ? "Originally created with Google Sign-Up · Click Change email to switch your wallet login & alert address."
          : "Used for sign-in, receipts, and Brevo security alerts.";
    }
    const changeEmailBtn = $("#open-change-email-btn");
    if (changeEmailBtn) changeEmailBtn.hidden = Boolean(state.isGuest);
    setCountryPickerValue("profile", user.country || "Kenya");
    setIfIdle("#profile-phone", user.phone || "");
    const deleteAcctBtn = $("#open-delete-account-btn");
    if (deleteAcctBtn) deleteAcctBtn.hidden = Boolean(state.isGuest);
    const verifiedBadge = $("#mpesa-verified-badge");
    if (verifiedBadge) verifiedBadge.hidden = !(wallet.mpesaVerifiedAt || wallet.transactions.some((tx) => tx.type === "deposit" && String(tx.status || "").toUpperCase() === "COMPLETED"));
    $("#profile-since").textContent = formatShortDate(user.createdAt);
    renderAvatar($("#profile-avatar"), user);
    const deletePhotoBtn = $("#delete-photo-btn");
    if (deletePhotoBtn) deletePhotoBtn.hidden = !user.avatar;
    const uploadPhotoBtn = $("#upload-photo-btn");
    if (uploadPhotoBtn) {
      uploadPhotoBtn.innerHTML = `${icon("user")} ${user.avatar ? "Change photo" : "Upload photo"}`;
    }

    setIfIdle("#currency-select", wallet.currency || "KES");
    setIfIdle("#low-balance-input", wallet.lowBalanceThreshold ?? 500);
    setIfIdle("#settings-autosave-percent", Number(wallet.autoSavePercent) || 0);
    setIfIdle("#auto-lock-minutes", String([0, 1, 5, 15].includes(Number(wallet.autoLockMinutes)) ? Number(wallet.autoLockMinutes) : 5));
    const roundUp = wallet.roundUpSavings || {};
    $("#roundup-enabled").checked = roundUp.enabled === true;
    setIfIdle("#roundup-step", String([50, 100].includes(Number(roundUp.step)) ? Number(roundUp.step) : 50));
    const goalSelect = $("#roundup-goal");
    goalSelect.innerHTML = `<option value="">Choose a goal</option>${wallet.goals.map((goal) => `<option value="${escapeHtml(goal.id)}">${escapeHtml(goal.name)}</option>`).join("")}`;
    setIfIdle("#roundup-goal", roundUp.goalId || "");
    const emailAlerts = { loginAlerts: true, depositConfirmations: true, withdrawalAlerts: true, billDueReminders: true, ...(wallet.emailAlerts || {}) };
    $$('[data-email-alert]').forEach((input) => { input.checked = emailAlerts[input.dataset.emailAlert] !== false; });
    const loginHistory = $("#login-history-list");
    if (loginHistory) {
      loginHistory.innerHTML = (wallet.loginHistory || []).length
        ? wallet.loginHistory.slice(0, 8).map((item, index) => `<article class="login-history-item"><div class="login-history-heading"><strong>${index === 0 ? "Most recent sign-in" : "Previous sign-in"}</strong><time datetime="${escapeHtml(item.timestamp || "")}">${escapeHtml(formatDateTime(item.timestamp))}</time></div><span class="login-history-device">${escapeHtml(formatSessionDevice(item.device))}</span></article>`).join("")
        : `<p class="form-hint">Sign-ins from this account will appear here.</p>`;
    }
    const logoutAll = $("#logout-all-devices");
    if (logoutAll) logoutAll.hidden = Boolean(state.isGuest);
    renderWithdrawalPolicyStatus();
    if (!wallet.referralCode) {
      wallet.referralCode = `MW${String(user.id || uid("ref")).replace(/[^a-z0-9]/gi, "").slice(-10).toUpperCase()}`;
      saveCurrentUser();
    }
    const referralUrl = new URL(window.location.href);
    referralUrl.search = ""; referralUrl.hash = ""; referralUrl.searchParams.set("ref", wallet.referralCode);
    setIfIdle("#referral-link", referralUrl.toString());
    $("#referral-count").textContent = String(Number(wallet.referralCount) || 0);
    $("#alerts-toggle").checked = Boolean(wallet.alertsEnabled);
    const themeSwitch = $("#theme-toggle-switch");
    if (themeSwitch) themeSwitch.checked = state.theme === "dark";

    renderMethods();
    updateBackendStatusUI();
  }

  async function renderWithdrawalPolicyStatus() {
    const label = $("#daily-withdrawal-status");
    if (!label) return;
    const updateLabels = (text) => {
      label.textContent = text;
      const cardLabel = $("#monte-card-withdrawal");
      if (cardLabel) cardLabel.textContent = text;
    };
    if (state.isGuest) { updateLabels("Sign in to check today’s free withdrawal."); return; }
    const quote = await apiFetch("/api/prowlpay/withdraw-fee?amount=10", { timeoutMs: 8000 });
    if (quote.ok && quote.data?.ok) {
      updateLabels(quote.data.freeDailyWithdrawal ? "1st B2C withdrawal today: Free" : "Daily free B2C withdrawal: Used");
      return;
    }
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const used = (state.user.wallet.transactions || []).some((tx) => tx.type === "withdrawal" && tx.payoutProvider === "prowlpay" && ["PROCESSING", "COMPLETED"].includes(String(tx.status || "").toUpperCase()) && new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(tx.date)) === today);
    updateLabels(used ? "Daily free B2C withdrawal: Used" : "1st B2C withdrawal today: Free (offline estimate)");
  }

  /* ---------- 11c. Security: score, 2FA, passkeys, limits & freeze ---------- */

  function securityMeta() {
    const meta = state.user?.wallet?._meta?.security;
    return meta && typeof meta === "object" ? meta : {};
  }

  function isWalletFrozen() {
    return securityMeta().frozen === true && !state.isGuest;
  }

  function passkeysList() {
    const list = securityMeta().passkeys;
    return Array.isArray(list) ? list : [];
  }

  function mpesaVerified() {
    const wallet = state.user?.wallet || {};
    return Boolean(wallet.mpesaVerifiedAt || (wallet.transactions || []).some((tx) => tx.type === "deposit" && String(tx.status || "").toUpperCase() === "COMPLETED"));
  }

  function securityProtections() {
    if (state.isGuest) {
      return [
        { label: "4-Digit PIN", active: true },
        { label: "2-Step Verification", active: false, available: true },
        { label: "Passkey", active: false, available: true },
        { label: "Verified M-Pesa", active: true }
      ];
    }
    return [
      { label: "4-Digit PIN", active: Boolean(state.user?.pinHash) },
      { label: "2-Step Verification", active: securityMeta().email2fa?.enabled === true },
      { label: "Passkey", active: passkeysList().length > 0 },
      { label: "Verified M-Pesa", active: mpesaVerified() }
    ];
  }

  function renderSecurityPanel() {
    const protections = securityProtections();
    const activeCount = protections.filter((item) => item.active).length;
    const percent = Math.round((activeCount / protections.length) * 100);
    $("#security-score-value").textContent = `${percent}%`;
    $("#security-score-bar").style.width = `${percent}%`;
    const ring = $("#security-score-card .security-score-ring");
    if (ring) ring.style.setProperty("--score", `${percent}%`);
    $("#security-protections").innerHTML = protections
      .map(
        (item) => `
        <li class="${item.active ? "is-on" : ""}">
          <span class="security-dot" aria-hidden="true"></span>
          <span>${escapeHtml(item.label)}</span>
          <em>${item.active ? "On" : item.available ? "Available" : "Off"}</em>
        </li>`
      )
      .join("");

    const twofa = securityMeta().email2fa || {};
    const twofaEnabled = !state.isGuest && twofa.enabled === true;
    const statusEl = $("#twofa-status");
    statusEl.textContent = state.isGuest ? "Preview" : twofaEnabled ? "Enabled" : "Off";
    statusEl.className = `status-pill ${twofaEnabled ? "good" : ""}`;
    const toggleBtn = $("#twofa-toggle");
    toggleBtn.textContent = state.isGuest ? "Enable 2-Step Verification" : twofaEnabled ? "Disable 2-Step Verification" : "Enable 2-Step Verification";
    $("#twofa-send-test").hidden = state.isGuest || !twofaEnabled;
    $("#twofa-test-row").hidden = state.isGuest || !twofaEnabled;

    const listEl = $("#passkeys-list");
    if (state.isGuest) {
      listEl.innerHTML = `
        <div class="passkey-item is-preview">
          <span class="passkey-icon">${icon("fingerprint")}</span>
          <div><strong>MacBook Touch ID</strong><small>Sample passkey · created 12 Mar 2025</small></div>
          <span class="status-pill muted">Preview</span>
        </div>`;
    } else {
      const passkeys = passkeysList();
      listEl.innerHTML = passkeys.length
        ? passkeys
            .map(
              (item) => `
            <div class="passkey-item">
              <span class="passkey-icon">${icon("fingerprint")}</span>
              <div><strong>${escapeHtml(item.deviceName || "Passkey")}</strong><small>Added ${escapeHtml(formatShortDate(item.createdAt))}</small></div>
              <button class="bill-action danger" type="button" data-passkey-remove="${escapeHtml(item.id)}" title="Remove passkey" aria-label="Remove passkey">${icon("trash")}</button>
            </div>`
            )
            .join("")
        : `<p class="form-hint">No passkeys yet. Add one to unlock with fingerprint, face or screen lock.</p>`;
    }
    const addBtn = $("#passkey-add");
    addBtn.hidden = false;

    const limit = securityMeta().withdrawalLimitKes;
    const limitSelect = $("#withdrawal-limit-select");
    const numericLimit = Number(limit);
    const preset = [2000, 5000, 15000].includes(numericLimit) ? String(numericLimit) : limit === null || limit === undefined ? "unlimited" : "custom";
    const customOption = preset === "custom" ? `<option value="${numericLimit}">KSH. ${numericLimit.toLocaleString("en-KE")} per day</option>` : "";
    limitSelect.innerHTML = `${customOption}<option value="2000">KSH. 2,000 per day</option><option value="5000">KSH. 5,000 per day</option><option value="15000">KSH. 15,000 per day</option><option value="unlimited">Unlimited</option>`;
    limitSelect.value = state.isGuest ? "5000" : preset === "custom" ? String(numericLimit) : preset;
    $("#withdrawal-limit-current").textContent = state.isGuest
      ? "Current limit: KSH. 5,000 per day (preview)"
      : `Current limit: ${Number.isFinite(Number(limit)) && Number(limit) > 0 ? `KSH. ${Number(limit).toLocaleString("en-KE")} per day` : "Unlimited"}`;
    limitSelect.disabled = state.isGuest;

    const frozen = !state.isGuest && securityMeta().frozen === true;
    const freezeStatus = $("#freeze-status");
    freezeStatus.textContent = state.isGuest ? "Preview" : frozen ? "Frozen" : "Active";
    freezeStatus.className = `status-pill ${state.isGuest ? "muted" : frozen ? "bad" : "good"}`;
    const freezeBtn = $("#freeze-toggle");
    freezeBtn.textContent = state.isGuest ? "Freeze wallet" : frozen ? "Unfreeze wallet" : "Freeze wallet";
    freezeBtn.className = `btn btn-small ${frozen ? "btn-dark" : "btn-danger-soft"}`;
    $("#freeze-card").classList.toggle("is-frozen", frozen);
  }

  function renderSecurity() {
    try { renderSettings(); } catch (error) { console.error("Settings render failed:", error); }
    renderSecurityPanel();
    updatePasskeyButtonVisibility();
  }

  /* ----- Security PIN confirmation dialog ----- */

  let securityPinContext = null;

  function openSecurityPinDialog({ subtitle = "Enter your 4-digit PIN to continue.", needCode = false, onConfirm }) {
    return new Promise((resolve) => {
      securityPinContext = { resolve, onConfirm, needCode };
      $("#security-pin-subtitle").textContent = subtitle;
      $("#security-pin-form").reset();
      clearFormError("security-pin-error");
      $("#security-code-row").hidden = !needCode;
      const dialog = $("#security-pin-dialog");
      if (dialog && !dialog.open) dialog.showModal();
      window.setTimeout(() => $("#security-pin-input")?.focus(), 0);
    });
  }

  async function handleSecurityPinSubmit(event) {
    event.preventDefault();
    const ctx = securityPinContext;
    if (!ctx) return;
    clearFormError("security-pin-error");
    const pin = $("#security-pin-input").value.trim();
    if (!isPin(pin)) {
      setFormError("security-pin-error", "Enter your 4-digit PIN.");
      return;
    }
    const code = ctx.needCode ? String($("#security-code-input").value || "").trim() : "";
    if (ctx.needCode && !/^\d{6}$/.test(code)) {
      setFormError("security-pin-error", "Enter the 6-digit code from your email.");
      return;
    }
    const submit = $("#security-pin-submit");
    submit.disabled = true;
    try {
      const pinHash = await hashPin(pin);
      const result = await ctx.onConfirm(pinHash, code);
      if (result === "need-code") {
        ctx.needCode = true;
        $("#security-code-row").hidden = false;
        $("#security-pin-error").hidden = false;
        $("#security-pin-error").textContent = "Two-step verification is on — enter the 6-digit code we emailed you.";
        return;
      }
      if (!result || result.ok !== true) {
        setFormError("security-pin-error", result?.error || result?.data?.error || "Could not confirm.");
        return;
      }
      securityPinContext = null;
      $("#security-pin-dialog").close();
      ctx.resolve(result.data);
    } catch (error) {
      console.error(error);
      setFormError("security-pin-error", "Something went wrong. Please try again.");
    } finally {
      submit.disabled = false;
    }
  }

  function adoptSecurityUser(user, security) {
    if (user) {
      state.user = user;
      const users = loadUsers();
      users[state.user.email.trim().toLowerCase()] = state.user;
      writeUsers(users);
    }
    if (security) {
      ensureLocalSecurityMeta(security);
    }
    renderSecurityPanel();
  }

  function ensureLocalSecurityMeta(security) {
    if (!state.user?.wallet) return;
    state.user.wallet._meta = state.user.wallet._meta || {};
    state.user.wallet._meta.security = security;
  }

  async function toggleTwoFactor() {
    if (guardGuestAction("enable two-step verification")) return;
    const enabled = securityMeta().email2fa?.enabled !== true;
    const data = await openSecurityPinDialog({
      subtitle: enabled
        ? "Enter your PIN to turn on email 2-step verification."
        : "Enter your PIN to turn off email 2-step verification.",
      onConfirm: async (pinHash) => {
        const res = await apiFetch("/api/security/2fa/toggle", { method: "POST", body: { enabled, pinHash }, timeoutMs: 15_000 });
        if (res.data?.requiresTwoFactor) return "need-code";
        return res.ok && res.data?.ok ? { ok: true, data: res.data } : { ok: false, error: res.data?.error || "Could not update two-step verification." };
      }
    });
    if (data == null) return;
    adoptSecurityUser(data.user, data.security);
    showToast(enabled ? "2-Step Verification on" : "2-Step Verification off", enabled ? "New sign-ins will need an emailed code." : "Sign-ins no longer require an emailed code.", "success");
  }

  async function sendTwoFactorTestCode() {
    if (guardGuestAction("use two-step verification")) return;
    const result = await apiFetch("/api/security/2fa/send-code", { method: "POST", body: {}, timeoutMs: 15_000 });
    if (result.ok && result.data?.ok) {
      showToast("Test code sent", "Check your email for the 6-digit code.", "success");
    } else {
      showToast("Could not send code", result.data?.error || "Please try again.", "error");
    }
  }

  async function verifyTwoFactorTestCode() {
    if (guardGuestAction("use two-step verification")) return;
    const code = $("#twofa-test-code").value.trim();
    if (!/^\d{6}$/.test(code)) {
      setFormError("twofa-error", "Enter the 6-digit code from your email.");
      return;
    }
    clearFormError("twofa-error");
    const result = await apiFetch("/api/security/2fa/verify-code", { method: "POST", body: { code }, timeoutMs: 15_000 });
    if (result.ok && result.data?.ok) {
      $("#twofa-test-code").value = "";
      showToast("Code verified", "Your email code works — you're all set.", "success");
    } else {
      setFormError("twofa-error", result.data?.error || "That code is incorrect or has expired.");
    }
  }

  /* ----- Passkeys (WebAuthn) ----- */

  function base64urlToArrayBuffer(value) {
    const base64 = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  function arrayBufferToBase64url(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function decodeWebAuthnOptions(options) {
    const decoded = { ...options };
    if (decoded.challenge) decoded.challenge = base64urlToArrayBuffer(decoded.challenge);
    if (decoded.user?.id) decoded.user = { ...decoded.user, id: base64urlToArrayBuffer(decoded.user.id) };
    for (const key of ["excludeCredentials", "allowCredentials"]) {
      if (Array.isArray(decoded[key])) {
        decoded[key] = decoded[key].map((item) => ({ ...item, id: base64urlToArrayBuffer(item.id) }));
      }
    }
    return decoded;
  }

  function serializeWebAuthnCredential(credential) {
    const response = credential.response || {};
    const serialized = {
      id: credential.id,
      rawId: arrayBufferToBase64url(credential.rawId || credential.id),
      type: credential.type || "public-key",
      response: { clientDataJSON: arrayBufferToBase64url(response.clientDataJSON) },
      clientExtensionResults: credential.getClientExtensionResults?.() || {}
    };
    if (response.attestationObject) serialized.response.attestationObject = arrayBufferToBase64url(response.attestationObject);
    if (response.authenticatorData) serialized.response.authenticatorData = arrayBufferToBase64url(response.authenticatorData);
    if (response.signature) serialized.response.signature = arrayBufferToBase64url(response.signature);
    if (response.userHandle) serialized.response.userHandle = arrayBufferToBase64url(response.userHandle);
    return serialized;
  }

  function webAuthnSupported() {
    return Boolean(window.PublicKeyCredential && navigator.credentials);
  }

  function updatePasskeyButtonVisibility() {
    const supported = webAuthnSupported();
    const loginBtn = $("#passkey-login-btn");
    const loginRow = $("#auth-passkey-row");
    if (loginRow) loginRow.hidden = !supported;
    const unlockBtn = $("#wallet-unlock-passkey");
    if (unlockBtn) unlockBtn.hidden = !supported || state.isGuest;
  }

  async function registerPasskey() {
    clearFormError("passkeys-error");
    if (guardGuestAction("add a passkey")) return;
    if (!webAuthnSupported()) {
      setFormError("passkeys-error", "This browser does not support passkeys. Try Chrome, Edge or Safari.");
      return;
    }
    const btn = $("#passkey-add");
    btn.disabled = true;
    btn.textContent = "Waiting for your device…";
    try {
      const optionsRes = await apiFetch("/api/security/passkey/register-options", {
        method: "POST",
        body: { rpId: window.location.hostname },
        timeoutMs: 15_000
      });
      if (!optionsRes.ok || !optionsRes.data?.options) {
        setFormError("passkeys-error", optionsRes.data?.error || "Could not start passkey setup.");
        return;
      }
      const publicKey = decodeWebAuthnOptions(optionsRes.data.options);
      const credential = await navigator.credentials.create({ publicKey });
      if (!credential) throw new Error("Passkey was cancelled.");
      const deviceName = (window.prompt("Name this passkey", "My passkey") || "My passkey").slice(0, 60);
      const verifyRes = await apiFetch("/api/security/passkey/register-verify", {
        method: "POST",
        body: { credential: serializeWebAuthnCredential(credential), deviceName, rpId: window.location.hostname },
        timeoutMs: 15_000
      });
      if (!verifyRes.ok || !verifyRes.data?.ok) {
        setFormError("passkeys-error", verifyRes.data?.error || "Passkey verification failed.");
        return;
      }
      adoptSecurityUser(verifyRes.data.user, verifyRes.data.security);
      showToast("Passkey added", `${deviceName} can now unlock your wallet.`, "success");
    } catch (error) {
      if (error?.name === "NotAllowedError") {
        setFormError("passkeys-error", "Passkey setup was cancelled.");
      } else {
        console.error(error);
        setFormError("passkeys-error", error?.message && !error?.name ? error.message : "Could not add the passkey. Please try again.");
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "+ Add Passkey";
    }
  }

  async function removePasskey(credentialId) {
    if (guardGuestAction("manage passkeys")) return;
    if (!window.confirm("Remove this passkey? You will need your PIN to sign in instead.")) return;
    const data = await openSecurityPinDialog({
      subtitle: "Enter your PIN to remove this passkey.",
      onConfirm: async (pinHash) => {
        const res = await apiFetch("/api/security/passkey/remove", { method: "POST", body: { credentialId, pinHash }, timeoutMs: 15_000 });
        return res.ok && res.data?.ok ? { ok: true, data: res.data } : { ok: false, error: res.data?.error || "Could not remove the passkey." };
      }
    });
    if (data == null) return;
    adoptSecurityUser(data.user, data.security);
    showToast("Passkey removed", "That device can no longer unlock your wallet.", "success");
  }

  async function signInWithPasskey(identifier) {
    const optionsRes = await apiFetch("/api/security/passkey/auth-options", {
      method: "POST",
      body: { identifier, rpId: window.location.hostname },
      timeoutMs: 15_000
    });
    if (!optionsRes.ok || !optionsRes.data?.options) {
      return { error: optionsRes.data?.error || "Passkey sign-in is not available for this account." };
    }
    const publicKey = decodeWebAuthnOptions(optionsRes.data.options);
    const credential = await navigator.credentials.get({ publicKey });
    if (!credential) return { error: "Passkey sign-in was cancelled." };
    const verifyRes = await apiFetch("/api/security/passkey/auth-verify", {
      method: "POST",
      body: { identifier, credential: serializeWebAuthnCredential(credential), rpId: window.location.hostname },
      timeoutMs: 20_000
    });
    if (!verifyRes.ok || !verifyRes.data?.ok || !verifyRes.data?.user) {
      return { error: verifyRes.data?.error || "Passkey verification failed." };
    }
    return { user: verifyRes.data.user, token: verifyRes.data.token };
  }

  async function handlePasskeyLogin() {
    clearFormError("auth-error");
    const identifier = $("#auth-email").value.trim();
    if (!identifier) {
      setFormError("auth-error", "Enter your email or phone number first, then try your passkey.");
      return;
    }
    const submit = $("#passkey-login-btn");
    submit.disabled = true;
    submit.textContent = "Waiting for your device…";
    try {
      const result = await signInWithPasskey(identifier);
      if (result.error) {
        setFormError("auth-error", result.error);
        return;
      }
      adoptRemoteUser(result.user, result.token);
      showToast("Welcome back", `Good to see you, ${firstName(result.user.fullName)}.`, "success");
    } catch (error) {
      if (error?.name === "NotAllowedError") {
        setFormError("auth-error", "Passkey sign-in was cancelled.");
      } else {
        console.error(error);
        setFormError("auth-error", "Passkey sign-in failed. Try your PIN instead.");
      }
    } finally {
      submit.disabled = false;
      submit.textContent = "Sign in with a passkey";
      updatePasskeyButtonVisibility();
    }
  }

  async function handleWalletPasskeyUnlock() {
    if (!state.user || state.isGuest) return;
    const btn = $("#wallet-unlock-passkey");
    btn.disabled = true;
    try {
      const result = await signInWithPasskey(state.user.email);
      if (result.error) {
        setFormError("wallet-unlock-error", result.error);
        return;
      }
      if (result.token) saveAuthToken(result.token);
      state.isWalletLocked = false;
      state.lastActivityAt = Date.now();
      $("#wallet-lock-dialog").close();
      $("#wallet-unlock-form").reset();
      resetWalletInactivityTimer();
      showToast("Wallet unlocked", "Passkey verified.", "success");
    } catch (error) {
      if (error?.name !== "NotAllowedError") {
        console.error(error);
        setFormError("wallet-unlock-error", "Passkey unlock failed. Use your PIN instead.");
      }
    } finally {
      btn.disabled = false;
      updatePasskeyButtonVisibility();
    }
  }

  /* ----- Withdrawal limit & freeze ----- */

  async function saveWithdrawalLimit(limitValue) {
    if (guardGuestAction("change your withdrawal limit")) return;
    const data = await openSecurityPinDialog({
      subtitle: "Enter your PIN to change the daily withdrawal limit.",
      onConfirm: async (pinHash) => {
        const res = await apiFetch("/api/security/withdrawal-limit", {
          method: "POST",
          body: { limitKes: limitValue === "unlimited" ? null : Number(limitValue), pinHash },
          timeoutMs: 15_000
        });
        return res.ok && res.data?.ok ? { ok: true, data: res.data } : { ok: false, error: res.data?.error || "Could not update the limit." };
      }
    });
    if (data == null) {
      renderSecurityPanel();
      return;
    }
    adoptSecurityUser(data.user, data.security);
    showToast("Withdrawal limit saved", data.security?.withdrawalLimitKes ? `Daily cap set to KSH. ${Number(data.security.withdrawalLimitKes).toLocaleString("en-KE")}.` : "Daily withdrawal limit removed.", "success");
  }

  async function toggleWalletFreeze() {
    if (guardGuestAction("freeze your wallet")) return;
    const frozen = securityMeta().frozen === true;
    const data = await openSecurityPinDialog({
      subtitle: frozen
        ? "Enter your PIN to unfreeze your wallet."
        : "Enter your PIN to freeze all outgoing payments.",
      onConfirm: async (pinHash, code) => {
        const res = await apiFetch("/api/security/freeze", {
          method: "POST",
          body: { frozen: !frozen, pinHash, code: code || undefined },
          timeoutMs: 15_000
        });
        if (res.data?.requiresTwoFactor) return "need-code";
        return res.ok && res.data?.ok ? { ok: true, data: res.data } : { ok: false, error: res.data?.error || "Could not update the freeze setting." };
      }
    });
    if (data == null) {
      renderSecurityPanel();
      return;
    }
    adoptSecurityUser(data.user, data.security);
    if (!frozen) {
      showToast("Wallet frozen", "Outgoing M-Pesa payments are blocked until you unfreeze.", "success");
    } else {
      showToast("Wallet unfrozen", "Outgoing payments are enabled again.", "success");
    }
  }

  /* ----- Two-factor login challenge ----- */

  let pendingTwoFactor = null;

  function openTwoFactorDialog() {
    const dialog = $("#twofa-dialog");
    $("#twofa-form")?.reset();
    clearFormError("twofa-login-error");
    if (dialog && !dialog.open) dialog.showModal();
    window.setTimeout(() => $("#twofa-code")?.focus(), 0);
  }

  async function handleTwoFactorSubmit(event) {
    event.preventDefault();
    clearFormError("twofa-login-error");
    if (!pendingTwoFactor?.twoFactorToken) return;
    const code = $("#twofa-code").value.trim();
    if (!/^\d{6}$/.test(code)) {
      setFormError("twofa-login-error", "Enter the 6-digit code from your email.");
      return;
    }
    const submit = $("#twofa-submit");
    submit.disabled = true;
    try {
      const result = await apiFetch("/api/security/2fa/verify-code", {
        method: "POST",
        body: { twoFactorToken: pendingTwoFactor.twoFactorToken, code },
        timeoutMs: 15_000
      });
      if (!result.ok || !result.data?.ok || !result.data?.user) {
        setFormError("twofa-login-error", result.data?.error || "That code is incorrect or has expired.");
        return;
      }
      const user = result.data.user;
      pendingTwoFactor = null;
      adoptRemoteUser(user, result.data.token);
      showToast("Welcome back", `Good to see you, ${firstName(user.fullName)}.`, "success");
    } catch (error) {
      console.error(error);
      setFormError("twofa-login-error", "Could not verify the code. Try again.");
    } finally {
      submit.disabled = false;
    }
  }

  async function resendTwoFactorCode() {
    if (!pendingTwoFactor?.identifier || !pendingTwoFactor?.pinHash) return;
    const loginRes = await apiFetch("/api/wallet/login", {
      method: "POST",
      body: { identifier: pendingTwoFactor.identifier, pinHash: pendingTwoFactor.pinHash },
      timeoutMs: 12_000
    });
    if (loginRes.ok && loginRes.data?.requiresTwoFactor && loginRes.data?.twoFactorToken) {
      pendingTwoFactor.twoFactorToken = loginRes.data.twoFactorToken;
      showToast("New code sent", "Check your email for the latest 6-digit code.", "success");
    } else {
      setFormError("twofa-login-error", loginRes.data?.error || "Could not resend the code.");
    }
  }

  function methodLogoSvg(type) {
    if (type === "mpesa") {
      return `<img class="method-logo mpesa-logo-img" src="assets/mpesa-logo.webp" alt="M-Pesa" />`;
    }
    return icon("wallet");
  }

  function mpesaBadgeHtml(size = "") {
    return `<span class="mpesa-badge ${size}" aria-hidden="true"><img src="assets/mpesa-logo.webp" alt="M-Pesa" /></span>`;
  }

  function isMpesaLabel(value) {
    return /m-?pesa/i.test(String(value || ""));
  }

  function maskMpesaLast4(detail = "") {
    const digits = String(detail || "").replace(/\D/g, "");
    const last4 = digits.slice(-4) || "0000";
    return `Safaricom M-Pesa •••• ${last4}`;
  }

  function renderMethods() {
    const walletMethods = Array.isArray(state.user.wallet.methods) ? state.user.wallet.methods : [];
    const methods = walletMethods.filter((method) => method?.type === "mpesa");
    let methodsChanged = methods.length !== walletMethods.length;
    if (!methods.length && isKenyanMpesaPhone(state.user.phone)) {
      methods.push(createMpesaMethod(state.user.phone));
      methodsChanged = true;
    }
    if (methods.length && !methods.some((method) => method.isDefault)) {
      methods[0].isDefault = true;
      methodsChanged = true;
    }
    if (methodsChanged) {
      state.user.wallet.methods = methods;
      const users = loadUsers();
      users[state.user.email.trim().toLowerCase()] = state.user;
      writeUsers(users);
      scheduleBackendSync();
    }

    const countBadge = $("#methods-count-badge");
    if (countBadge) {
      countBadge.textContent = `${methods.length} saved`;
    }

    const container = $("#methods-list");
    if (!container) return;

    if (!methods.length) {
      container.innerHTML = emptyState(
        "No M-Pesa number saved yet",
        "Add a Kenyan Safaricom M-Pesa number to enable live ProwlPay STK Push deposits and B2C withdrawals (min KSH. 10).",
        "credit-card",
        `<button class="btn btn-primary btn-pill btn-small" type="button" data-open-dialog="method">${icon("plus")} Add payment method</button>`
      );
      return;
    }

    container.innerHTML = methods
      .map((method) => {
        const displayLabel = method.name && method.name !== "M-Pesa" ? method.name : "Safaricom M-Pesa";
        const maskedLine = maskMpesaLast4(method.detail);
        return `
          <article class="pm-method-card ${method.isDefault ? "is-default" : ""}">
            <div class="pm-method-main">
              <span class="pm-method-logo">${methodLogoSvg(method.type)}</span>
              <div class="pm-method-copy">
                <div class="pm-method-title-row">
                  <strong>${escapeHtml(displayLabel)}</strong>
                  ${method.isDefault ? `<span class="default-badge">Default</span>` : ""}
                </div>
                <span class="pm-method-masked">${escapeHtml(maskedLine)}</span>
                <span class="pm-method-raw">${escapeHtml(method.detail)}</span>
              </div>
            </div>
            <div class="pm-method-actions">
              ${
                method.isDefault
                  ? ""
                  : `<button class="btn btn-soft btn-small pm-action-btn" type="button" data-method-default="${escapeHtml(
                      method.id
                    )}" aria-label="Set ${escapeHtml(displayLabel)} as default">Set Default</button>`
              }
              <button class="btn btn-outline btn-small btn-danger-soft pm-action-btn" type="button" data-method-delete="${escapeHtml(
                method.id
              )}" aria-label="Remove ${escapeHtml(displayLabel)}">Remove</button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  /* ---------- 13. Transaction and money actions ---------- */

  function addTransaction(user, data) {
    const transaction = {
      id: uid("tx"),
      reference: makeReference(),
      status: "Completed",
      date: new Date().toISOString(),
      ...data
    };
    transaction.amount = round2(transaction.amount);
    user.wallet.transactions.unshift(transaction);
    user.wallet.transactions = user.wallet.transactions.slice(0, 120);
    return transaction;
  }

  function requestDeposit() {
    if (!state.user.wallet.methods.length) {
      showToast(
        "Add an M-Pesa number first",
        "Save your Kenyan M-Pesa number in Payment methods to use live ProwlPay deposits.",
        "info"
      );
      switchView("payment-methods");
      const card = $("#methods-card");
      if (card) {
        card.classList.remove("attention");
        void card.offsetWidth;
        card.classList.add("attention");
      }
      openMethodDialog();
      return;
    }
    prepareDepositDialog();
    openDialog("deposit-dialog");
  }

  function prepareDepositDialog() {
    clearFormError("deposit-error");
    $("#deposit-form").reset();
    $("#deposit-status").hidden = true;
    $("#deposit-submit").disabled = false;
    $("#deposit-submit").hidden = false;
    renderPrimaryMpesaMethod("deposit-primary-method");
    ensureProwlpayConfig();
    updateMpesaFeeBreakdown();
  }

  async function ensureProwlpayConfig() {
    if (state.prowlpay.loaded) return;
    const res = await apiFetch("/api/prowlpay/config", { timeoutMs: 10_000 });
    if (res.ok && res.data?.ok) {
      if (Number.isFinite(Number(res.data.minDepositKes))) {
        state.prowlpay.minDepositKes = Number(res.data.minDepositKes);
      }
      state.prowlpay.loaded = true;
      updateMpesaFeeBreakdown();
    }
  }

  async function ensureBackendAuthToken() {
    if (getAuthToken()) return true;
    if (!state.user || state.isGuest) return false;

    const loginRes = await apiFetch("/api/wallet/login", {
      method: "POST",
      body: { email: state.user.email, identifier: state.user.email, pinHash: state.user.pinHash },
      timeoutMs: 12_000
    });
    if (loginRes.ok && loginRes.data?.token) {
      saveAuthToken(loginRes.data.token);
      return true;
    }

    if (loginRes.status === 404) {
      const signupRes = await apiFetch("/api/wallet/signup", {
        method: "POST",
        body: {
          fullName: state.user.fullName,
          email: state.user.email,
          phone: state.user.phone || "",
          country: state.user.country || "Kenya",
          authProvider: state.user.authProvider || "email",
          pinHash: state.user.pinHash,
          wallet: state.user.wallet
        },
        timeoutMs: 12_000
      });
      if (signupRes.ok && signupRes.data?.token) {
        saveAuthToken(signupRes.data.token);
        return true;
      }
    }
    return false;
  }

  function getDefaultMpesaMethod() {
    const methods = state.user?.wallet?.methods || [];
    return methods.find((item) => item?.type === "mpesa" && item.isDefault) ||
      methods.find((item) => item?.type === "mpesa") || null;
  }

  function renderPrimaryMpesaMethod(elementId) {
    const element = document.getElementById(elementId);
    const method = getDefaultMpesaMethod();
    if (element) {
      element.innerHTML = method
        ? `${mpesaBadgeHtml("mpesa-badge-xs")} Using M-Pesa · ${escapeHtml(method.name)} (${escapeHtml(method.detail)})`
        : "Add an M-Pesa number in Payment methods to continue.";
    }
  }

  function computeMpesaBreakdown(amountKes) {
    const walletAmount = round2(amountKes);
    const transferFee = walletAmount <= 100 ? 2 : walletAmount <= 500 ? 8 : walletAmount <= 1000 ? 12 : walletAmount <= 5000 ? 15 : 30;
    const serviceFee = transferFee * 2;
    const totalStkAmount = walletAmount + serviceFee;
    return { walletAmount, serviceFee, totalStkAmount };
  }

  function updateMpesaFeeBreakdown() {
    const method = getDefaultMpesaMethod();
    const isMpesa = method?.type === "mpesa";
    const card = $("#mpesa-fee-breakdown");
    const submit = $("#deposit-submit");
    const hint = $("#deposit-balance-hint");
    const minKes = state.prowlpay.minDepositKes || 10;

    if (card) card.hidden = !isMpesa;
    if (!isMpesa) {
      if (submit) submit.textContent = "Send push request";
      if (hint) hint.textContent = "Funds are credited immediately after payment confirmation.";
      return;
    }

    const raw = Number($("#deposit-amount")?.value);
    const creditEl = $("#mpesa-credit-val");
    const feeEl = $("#mpesa-fee-val");
    const totalEl = $("#mpesa-total-val");
    const noteEl = $("#mpesa-fee-note");

    if (Number.isFinite(raw) && raw >= minKes) {
      const { walletAmount, serviceFee, totalStkAmount } = computeMpesaBreakdown(raw);
      if (creditEl) creditEl.textContent = `KSH. ${walletAmount.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (feeEl) feeEl.textContent = `KSH. ${serviceFee.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (totalEl) totalEl.textContent = `KSH. ${totalStkAmount.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (noteEl) noteEl.textContent = `KSH. ${walletAmount.toLocaleString("en-KE")} to your wallet + KSH. ${serviceFee.toLocaleString("en-KE")} service fee = KSH. ${totalStkAmount.toLocaleString("en-KE")} M-Pesa prompt.`;
      if (submit) submit.textContent = `Pay KSH. ${totalStkAmount.toLocaleString("en-KE")} with M-Pesa`;
    } else {
      if (creditEl) creditEl.textContent = "KSH. 0.00";
      if (feeEl) feeEl.textContent = "KSH. 0.00";
      if (totalEl) totalEl.textContent = "KSH. 0.00";
      if (noteEl) noteEl.textContent = `Minimum M-Pesa deposit is KSH. ${minKes}. Enter an amount to see your exact breakdown.`;
      if (submit) submit.textContent = "Pay with M-Pesa";
    }

    if (hint) {
      hint.textContent = "Live M-Pesa STK Push via ProwlPay. Your balance & PDF receipt update as soon as you approve.";
    }
  }

  function requestWithdraw() {
    if (!state.user.wallet.methods.length) {
      showToast(
        "Add an M-Pesa number first",
        "Withdrawals need somewhere to send the money.",
        "info"
      );
      switchView("payment-methods");
      const card = $("#methods-card");
      if (card) {
        card.classList.remove("attention");
        void card.offsetWidth;
        card.classList.add("attention");
      }
      openMethodDialog();
      return;
    }

    $("#withdraw-form").reset();
    clearFormError("withdraw-error");
    withdrawalRequest = readWithdrawalRequest(state.user.email);
    $("#withdraw-balance-hint").textContent = `Available: ${formatMoney(
      state.user.wallet.balance
    )}`;
    renderPrimaryMpesaMethod("withdraw-primary-method");
    openDialog("withdraw-dialog");
    updateWithdrawFeePreview();
  }

  function getSelectedWithdrawMethod() {
    return getDefaultMpesaMethod();
  }

  function updateWithdrawFeePreview() {
    const preview = $("#withdraw-fee-breakdown");
    if (!preview) return;

    if (withdrawFeeTimer) {
      window.clearTimeout(withdrawFeeTimer);
      withdrawFeeTimer = null;
    }

    const requestId = ++withdrawFeeRequestId;
    const method = getSelectedWithdrawMethod();
    const amountInput = $("#withdraw-amount");
    const rawAmount = String(amountInput?.value || "").trim();
    preview.dataset.amount = "";
    preview.dataset.total = "";
    preview.dataset.freeDailyWithdrawal = "false";

    if (method?.type !== "mpesa" || !rawAmount) {
      preview.hidden = true;
      preview.textContent = "";
      return;
    }

    const amount = Number(rawAmount);
    preview.hidden = false;
    if (!Number.isInteger(amount) || amount < 10) {
      preview.textContent = "Minimum withdrawal is KSH. 10. Enter a whole KSH. amount to see your withdrawal fee.";
      return;
    }

    preview.textContent = "Calculating the exact ProwlPay fee…";
    withdrawFeeTimer = window.setTimeout(async () => {
      withdrawFeeTimer = null;
      const quote = await apiFetch(
        `/api/prowlpay/withdraw-fee?amount=${encodeURIComponent(String(amount))}`
      );
      if (requestId !== withdrawFeeRequestId) return;

      if (!quote.ok || !quote.data?.ok) {
        preview.textContent =
          quote.data?.error || "Could not load the withdrawal fee. Please try again.";
        return;
      }

      preview.dataset.amount = String(amount);
      preview.dataset.total = String(quote.data.total);
      preview.dataset.freeDailyWithdrawal = String(Boolean(quote.data.freeDailyWithdrawal));
      const feeText = quote.data.freeDailyWithdrawal
        ? `Service Fee: ${formatMoney(0)} (Free daily withdrawal)`
        : `Service Fee: ${formatMoney(quote.data.fee)}`;
      preview.textContent = `Withdrawal Amount: ${formatMoney(
        quote.data.amount
      )} · ${feeText} · Total Deducted: ${formatMoney(quote.data.total)}`;
    }, 250);
  }

  function openReceiveDialog() {
    $("#receive-form").reset();
    clearFormError("receive-error");
    openDialog("receive-dialog");
  }

  function openPaymentLinkDialog() {
    if (!state.user || guardGuestAction("request a live M-Pesa deposit")) return;
    $("#payment-link-form").reset();
    clearFormError("payment-link-error");
    $("#payment-link-result").hidden = true;
    $("#payment-link-create-actions").hidden = false;
    updatePaymentLinkFeePreview();
    openDialog("payment-link-dialog");
  }

  function openRequestMoneyDialog() {
    if (guardGuestAction("request money from another Monte user")) return;
    $("#request-money-form").reset();
    $("#request-money-result").hidden = true;
    $("#request-money-create-actions").hidden = false;
    $("#request-money-qr").replaceChildren();
    clearFormError("request-money-error");
    openDialog("request-money-dialog");
  }

  function buildRequestMoneyLink() {
    const user = state.user;
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    url.searchParams.set("pay", user.email);
    const amount = Number($("#request-money-amount").value);
    if (Number.isFinite(amount) && amount > 0) url.searchParams.set("amount", String(amount));
    const note = $("#request-money-note").value.trim();
    if (note) url.searchParams.set("note", note);
    return url.toString();
  }

  function handleRequestMoneySubmit(event) {
    event.preventDefault();
    clearFormError("request-money-error");
    const amount = $("#request-money-amount").value.trim();
    if (amount && (!Number.isInteger(Number(amount)) || Number(amount) < 10)) {
      setFormError("request-money-error", "Enter a whole KSH. amount of at least 10, or leave it blank.");
      return;
    }
    const url = buildRequestMoneyLink();
    $("#request-money-url").value = url;
    $("#request-money-result").hidden = false;
    $("#request-money-create-actions").hidden = true;
    const qr = $("#request-money-qr");
    qr.replaceChildren();
    if (window.QRCode) new window.QRCode(qr, { text: url, width: 192, height: 192, colorDark: "#10251e", colorLight: "#ffffff", correctLevel: window.QRCode.CorrectLevel?.M });
    else qr.innerHTML = `<p class="notification-empty">QR generator is loading. Copy or share your link below.</p>`;
  }

  async function copyRequestMoneyLink() {
    const url = $("#request-money-url").value;
    try { await navigator.clipboard.writeText(url); showToast("Request link copied", "Share it with the person who will send you money.", "success"); }
    catch { $("#request-money-url").select(); document.execCommand("copy"); showToast("Link ready", "Copy the selected request link.", "info"); }
  }

  function shareRequestMoneyLink() {
    const text = `Send money to my Monte Wallet${$("#request-money-note").value.trim() ? `: ${$("#request-money-note").value.trim()}` : ""}`;
    const href = `https://wa.me/?text=${encodeURIComponent(`${text} ${$("#request-money-url").value}`)}`;
    window.open(href, "_blank", "noopener,noreferrer");
  }

  function updatePaymentLinkFeePreview() {
    const amount = Number($("#payment-link-amount")?.value);
    const fee = $("#payment-link-fee");
    if (!fee) return;
    if (!Number.isInteger(amount) || amount < 10) {
      fee.textContent = "Minimum deposit request is KSH. 10. The M-Pesa service fee is added to the amount.";
      return;
    }
    const breakdown = computeMpesaBreakdown(amount);
    fee.textContent = `Wallet Credit: ${formatMoney(breakdown.walletAmount)} · Service Fee: ${formatMoney(breakdown.serviceFee)} · Total M-Pesa Prompt: ${formatMoney(breakdown.totalStkAmount)}`;
  }

  async function handlePaymentLinkSubmit(event) {
    event.preventDefault();
    clearFormError("payment-link-error");
    const amount = Number($("#payment-link-amount").value);
    if (!Number.isInteger(amount) || amount < 10) {
      setFormError("payment-link-error", "Minimum deposit request is KSH. 10. Enter a whole KSH. amount.");
      return;
    }
    const submit = $("#payment-link-submit");
    submit.disabled = true;
    submit.textContent = "Creating link...";
    try {
      if (!(await ensureBackendAuthToken())) throw new Error("Please log out and log back in before creating a payment link.");
      const response = await apiFetch("/api/prowlpay/deposit-links", {
        method: "POST",
        body: { amount, note: $("#payment-link-note").value.trim() }
      });
      if (!response.ok || !response.data?.token) throw new Error(response.data?.error || "Could not create a payment link.");
      const url = new URL("payment.html", window.location.href);
      url.search = "";
      url.hash = "";
      url.searchParams.set("link", response.data.token);
      $("#payment-link-url").value = url.toString();
      $("#payment-link-result").hidden = false;
      $("#payment-link-create-actions").hidden = true;
      $("#payment-link-fee").textContent = `Wallet Credit: ${formatMoney(response.data.amount)} · Service Fee: ${formatMoney(response.data.serviceFee)} · Total M-Pesa Prompt: ${formatMoney(response.data.totalCharged)}`;
    } catch (error) {
      setFormError("payment-link-error", error.message || "Could not create a payment link.");
    } finally {
      submit.disabled = false;
      submit.textContent = "Create payment link";
    }
  }

  async function copyPaymentLink() {
    const url = $("#payment-link-url").value;
    try {
      await navigator.clipboard.writeText(url);
      showToast("Link copied", "Send it to the person who will pay by M-Pesa.", "success");
    } catch {
      $("#payment-link-url").select();
      document.execCommand("copy");
      showToast("Link ready", "Copy the selected link and send it to your payer.", "info");
    }
  }

  async function sharePaymentLink() {
    const url = $("#payment-link-url").value;
    if (navigator.share) {
      try {
        await navigator.share({ title: "Monte Wallet M-Pesa deposit", text: "Use this link to deposit to my Monte Wallet by M-Pesa.", url });
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    await copyPaymentLink();
  }

  function openAllocateDialog() {
    if (state.user.wallet.balance <= 0) {
      showToast("No available balance", "Add money before funding your bills budget.", "info");
      return;
    }
    $("#allocate-form").reset();
    clearFormError("allocate-error");
    $("#allocate-balance-hint").textContent = `Available: ${formatMoney(
      state.user.wallet.balance
    )}`;
    openDialog("allocate-dialog");
  }

  function openBillDialog(billId = "") {
    $("#bill-form").reset();
    clearFormError("bill-error");
    $("#bill-id").value = "";
    setBillDueDay("");

    if (billId) {
      const bill = state.user.wallet.bills.find((item) => item.id === billId);
      if (!bill) return;
      $("#bill-dialog-title").textContent = "Edit bill";
      $("#bill-submit").textContent = "Update bill";
      $("#bill-id").value = bill.id;
      $("#bill-name").value = bill.name;
      $("#bill-amount").value = bill.amount;
      $("#bill-category").value = bill.category || "other";
      $("#bill-destination-type").value = bill.destinationType === "manual" ? "manual" : "mpesa";
      $("#bill-recipient-phone").value = bill.recipientPhone || "";
      $("#bill-account-type").value = bill.accountType || "paybill";
      $("#bill-account-number").value = bill.accountNumber || "";
      $("#bill-account-reference").value = bill.accountReference || "";
      $("#bill-auto-pay").checked = bill.autoPay !== false && bill.destinationType !== "manual";
      setBillDueDay(bill.dueDay);
    } else {
      $("#bill-destination-type").value = "mpesa";
      $("#bill-auto-pay").checked = true;
      $("#bill-dialog-title").textContent = "Add a recurring bill";
      $("#bill-submit").textContent = "Save bill";
    }
    syncBillDestinationFields();

    openDialog("bill-dialog");
  }

  function applyBillPreset(key) {
    const presets = {
      kplc: { name: "KPLC Tokens", category: "electricity" },
      fiber: { name: "Safaricom Home Fiber", category: "internet" },
      zuku: { name: "Zuku / Faiba", category: "internet" },
      water: { name: "Nairobi Water", category: "water" },
      rent: { name: "Rent", category: "rent" }
    };
    const preset = presets[key];
    if (!preset) return;
    $("#bill-name").value = preset.name;
    $("#bill-category").value = preset.category;
    $("#bill-name").focus();
  }

  function setBillDueDay(rawDay) {
    const day = Number(rawDay);
    const selected = Number.isInteger(day) && day >= 1 && day <= 31 ? String(day) : "";
    const value = $("#bill-due-day");
    if (value) value.value = selected;
    const label = $("#bill-due-day-label");
    if (label) label.textContent = selected || "None";
    $$("[data-bill-day]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.billDay === selected));
    });
  }

  function openGoalDialog(goalId = "") {
    $("#goal-form").reset();
    clearFormError("goal-error");
    const goal = goalId ? state.user.wallet.goals.find((item) => item.id === goalId) : null;
    $("#goal-edit-id").value = goal?.id || "";
    $("#goal-name").value = goal?.name || "";
    $("#goal-target").value = goal?.target ?? "";
    $("#goal-target-date").value = goal?.targetDate || "";
    $("#goal-target-date").min = new Date().toISOString().slice(0, 10);
    $("#goal-title").textContent = goal ? "Edit savings goal" : "Create a savings goal";
    $("#goal-submit").textContent = goal ? "Save changes" : "Create goal";
    openDialog("goal-dialog");
  }

  function openGoalUnlockDialog(goalId) {
    const goal = state.user?.wallet?.goals?.find((item) => item.id === goalId);
    if (!goal || Number(goal.saved) <= 0) return;
    $("#goal-unlock-form").reset();
    clearFormError("goal-unlock-error");
    $("#goal-unlock-id").value = goal.id;
    $("#goal-unlock-amount").max = String(goal.saved);
    $("#goal-unlock-amount").value = Number(goal.saved).toFixed(2);
    $("#goal-unlock-name").textContent = `${goal.name} · ${formatMoney(goal.saved)} available to unlock`;
    openDialog("goal-unlock-dialog");
  }

  function openContributeDialog(goalId) {
    const goal = state.user.wallet.goals.find((item) => item.id === goalId);
    if (!goal) return;

    const remaining = round2(Number(goal.target) - Number(goal.saved || 0));
    if (remaining <= 0) {
      showToast("Goal already complete", "Move the funds to your wallet instead.", "info");
      return;
    }

    $("#contribute-form").reset();
    clearFormError("contribute-error");
    $("#contribute-goal-id").value = goal.id;
    $("#contribute-goal-name").textContent = goal.name;
    $("#contribute-remaining").textContent = `Remaining to target: ${formatMoney(remaining)}`;
    openDialog("contribute-dialog");
  }

  function openMethodDialog() {
    $("#method-form").reset();
    clearFormError("method-error");
    openDialog("method-dialog");
  }

  /* ---------- 14. Form handlers ---------- */

  function bindStaticEvents() {
    // Bind delegated navigation and entry actions before any per-form setup so
    // a missing optional control cannot leave the landing page inert.
    document.addEventListener("click", handleDelegatedClick);
    const authForm = $("#auth-form");
    const profileForm = $("#profile-form");
    const pinForm = $("#pin-form");
    const preferencesForm = $("#preferences-form");
    const depositForm = $("#deposit-form");
    const withdrawForm = $("#withdraw-form");
    const receiveForm = $("#receive-form");
    const paymentLinkForm = $("#payment-link-form");
    const allocateForm = $("#allocate-form");
    const billForm = $("#bill-form");
    const goalForm = $("#goal-form");
    const contributeForm = $("#contribute-form");
    const methodForm = $("#method-form");
    const transferForm = $("#transfer-form");
    const requestMoneyForm = $("#request-money-form");
    const goalUnlockForm = $("#goal-unlock-form");
    const virtualCardPinForm = $("#virtual-card-pin-form");

    authForm?.addEventListener("submit", handleAuthSubmit);
    profileForm?.addEventListener("submit", handleProfileSubmit);
    pinForm?.addEventListener("submit", handlePinSubmit);
    preferencesForm?.addEventListener("submit", handlePreferencesSubmit);
    depositForm?.addEventListener("submit", handleDepositSubmit);
    withdrawForm?.addEventListener("submit", handleWithdrawSubmit);
    receiveForm?.addEventListener("submit", handleReceiveSubmit);
    paymentLinkForm?.addEventListener("submit", handlePaymentLinkSubmit);
    allocateForm?.addEventListener("submit", handleAllocateSubmit);
    billForm?.addEventListener("submit", handleBillSubmit);
    $("#chama-form")?.addEventListener("submit", handleChamaSubmit);
    $("#chama-add-member")?.addEventListener("click", () => {
      syncChamaDraftFromDom();
      if (chamaDraftMembers.length < 20) {
        chamaDraftMembers.push({ name: "", phone: "" });
        renderChamaMemberRows();
      }
    });
    goalForm?.addEventListener("submit", handleGoalSubmit);
    contributeForm?.addEventListener("submit", handleContributeSubmit);
    methodForm?.addEventListener("submit", handleMethodSubmit);
    transferForm?.addEventListener("submit", handleTransferSubmit);
    requestMoneyForm?.addEventListener("submit", handleRequestMoneySubmit);
    goalUnlockForm?.addEventListener("submit", handleGoalUnlockSubmit);
    virtualCardPinForm?.addEventListener("submit", handleVirtualCardPinSubmit);
    $("#virtual-card-flip")?.addEventListener("click", () => setVirtualCardFace(!$("#virtual-card-shell")?.classList.contains("is-flipped")));
    $("#virtual-card-reveal")?.addEventListener("click", toggleVirtualCardReveal);
    $("#virtual-card-freeze")?.addEventListener("click", toggleVirtualCardFreeze);
    $("#virtual-card-download-png")?.addEventListener("click", () => downloadVirtualCard("png"));
    $("#virtual-card-download-pdf")?.addEventListener("click", () => downloadVirtualCard("pdf"));
    $("#virtual-card-dialog")?.addEventListener("close", () => {
      state.virtualCardRevealed = false;
      state.pendingVirtualCardCopy = "";
      setVirtualCardFace(false);
      renderVirtualCard();
    });
    $("#virtual-card-dialog")?.addEventListener("cancel", (event) => {
      event.preventDefault();
      $("#virtual-card-dialog")?.close();
    });
    $("#virtual-card-dialog")?.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        $("#virtual-card-dialog")?.close();
      }
    });
    $("#virtual-card-pin-dialog")?.addEventListener("close", () => {
      $("#virtual-card-pin-form")?.reset();
      clearFormError("virtual-card-pin-error");
    });
    $("#auth-autosave-select")?.addEventListener("change", (event) => {
      $("#auth-autosave-custom-row").hidden = event.target.value !== "custom";
    });
    $("#activity-month")?.addEventListener("change", (event) => {
      state.activityMonth = event.target.value || monthKey();
      renderActivity();
    });
    $("#activity-from")?.addEventListener("change", (event) => { state.activityFrom = event.target.value; renderActivity(); });
    $("#activity-to")?.addEventListener("change", (event) => { state.activityTo = event.target.value; renderActivity(); });
    $("#activity-search")?.addEventListener("input", (event) => { state.activityQuery = event.target.value; renderActivity(); });
    document.addEventListener("keydown", (event) => {
      const row = event.target.closest?.("#activity-list .transaction-row[data-transaction-id]");
      if (row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); openTransactionDetail(row.dataset.transactionId); }
    });
    $("#privacy-toggle")?.addEventListener("click", () => { state.privacyHidden = !state.privacyHidden; renderAll(); });
    const monteCard = $("#monte-card");
    monteCard?.addEventListener("pointermove", (event) => {
      if (monteCard.classList.contains("is-flipped")) return;
      const rect = monteCard.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
      const tilt = event.pointerType === "touch" ? 3 : 7;
      monteCard.style.setProperty("--tilt-x", `${(0.5 - y) * tilt}deg`);
      monteCard.style.setProperty("--tilt-y", `${(x - 0.5) * tilt}deg`);
      monteCard.style.setProperty("--glare-x", `${Math.round(x * 100)}%`);
      monteCard.style.setProperty("--glare-y", `${Math.round(y * 100)}%`);
    }, { passive: true });
    monteCard?.addEventListener("pointerleave", () => {
      monteCard.style.setProperty("--tilt-x", "0deg");
      monteCard.style.setProperty("--tilt-y", "0deg");
      monteCard.style.setProperty("--glare-x", "50%");
      monteCard.style.setProperty("--glare-y", "35%");
    }, { passive: true });
    $$('[data-card-flip]').forEach((button) => button.addEventListener("click", () => {
      const flipped = !monteCard?.classList.contains("is-flipped");
      monteCard?.classList.toggle("is-flipped", flipped);
      $("#monte-card-front")?.setAttribute("aria-hidden", String(flipped));
      $("#monte-card-back")?.setAttribute("aria-hidden", String(!flipped));
      if ($("#monte-card-front")) $("#monte-card-front").inert = flipped;
      if ($("#monte-card-back")) $("#monte-card-back").inert = !flipped;
      $$('[data-card-flip]').forEach((control) => control.setAttribute("aria-pressed", String(flipped)));
      window.requestAnimationFrame(() => $(flipped ? "#monte-card-flip-back" : "#monte-card-flip-front")?.focus());
    }));
    $("#bill-preset")?.addEventListener("change", (event) => applyBillPreset(event.target.value));
    $("#bill-destination-type")?.addEventListener("change", syncBillDestinationFields);
    $("#notification-toggle")?.addEventListener("click", () => {
      const popover = $("#notification-popover");
      popover.hidden = !popover.hidden;
      $("#notification-toggle").setAttribute("aria-expanded", String(!popover.hidden));
    });
    $("#notifications-mark-read")?.addEventListener("click", () => {
      if (!state.user || state.isGuest) return;
      state.user.wallet.notifications = (state.user.wallet.notifications || []).map((item) => ({ ...item, read: true }));
      saveCurrentUser(); renderNotificationBell();
    });
    $("#request-money-copy")?.addEventListener("click", copyRequestMoneyLink);
    $("#request-money-share")?.addEventListener("click", shareRequestMoneyLink);
    $("#referral-copy")?.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText($("#referral-link").value); showToast("Referral link copied", "Send it to a friend.", "success"); }
      catch { $("#referral-link").select(); document.execCommand("copy"); showToast("Referral link ready", "Copy the selected invite link.", "info"); }
    });
    $("#referral-share")?.addEventListener("click", () => {
      window.open(`https://wa.me/?text=${encodeURIComponent(`Join me on Monte Wallet: ${$("#referral-link").value}`)}`, "_blank", "noopener,noreferrer");
    });
    $("#wallet-unlock-form")?.addEventListener("submit", handleWalletUnlock);
    $("#wallet-unlock-passkey")?.addEventListener("click", handleWalletPasskeyUnlock);
    $("#logout-all-devices")?.addEventListener("click", logoutAllDevices);

    $("#twofa-toggle")?.addEventListener("click", toggleTwoFactor);
    $("#twofa-send-test")?.addEventListener("click", sendTwoFactorTestCode);
    $("#twofa-test-verify")?.addEventListener("click", verifyTwoFactorTestCode);
    $("#twofa-form")?.addEventListener("submit", handleTwoFactorSubmit);
    $("#twofa-resend")?.addEventListener("click", resendTwoFactorCode);
    $("#passkey-add")?.addEventListener("click", registerPasskey);
    $("#withdrawal-limit-select")?.addEventListener("change", (event) => saveWithdrawalLimit(event.target.value));
    $("#freeze-toggle")?.addEventListener("click", toggleWalletFreeze);
    $("#security-pin-form")?.addEventListener("submit", handleSecurityPinSubmit);
    $("#passkey-login-btn")?.addEventListener("click", handlePasskeyLogin);
    $("#security-pin-dialog")?.addEventListener("close", () => {
      if (securityPinContext) {
        const ctx = securityPinContext;
        securityPinContext = null;
        ctx.resolve(null);
      }
    });

    $("#deposit-amount")?.addEventListener("input", updateMpesaFeeBreakdown);
    $("#payment-link-amount")?.addEventListener("input", updatePaymentLinkFeePreview);
    $("#payment-link-copy")?.addEventListener("click", copyPaymentLink);
    $("#payment-link-share")?.addEventListener("click", sharePaymentLink);
    $("#withdraw-amount")?.addEventListener("input", updateWithdrawFeePreview);
    $("#add-method-btn")?.addEventListener("click", openMethodDialog);
    $("#top-receive-btn")?.addEventListener("click", openReceiveDialog);

    $("#download-receipt")?.addEventListener("click", downloadReceipt);
    $("#print-receipt")?.addEventListener("click", () => window.print());
    $("#share-receipt")?.addEventListener("click", shareCurrentReceipt);
    $("#transaction-detail-receipt")?.addEventListener("click", (event) => {
      const id = event.currentTarget.dataset.receiptId;
      $("#transaction-detail-dialog")?.close();
      openReceipt(id);
    });

    $("#google-signup-btn")?.addEventListener("click", startGoogleSignup);

    $$("[data-theme-toggle]").forEach((btn) => {
      btn.addEventListener("click", toggleTheme);
    });
    $("#theme-toggle-switch")?.addEventListener("change", (event) => {
      applyTheme(event.target.checked ? "dark" : "light");
    });

    $("#profile-photo-input")?.addEventListener("change", handlePhotoUpload);
    $("#open-change-email-btn")?.addEventListener("click", openChangeEmailDialog);
    $("#change-email-form")?.addEventListener("submit", handleChangeEmailSubmit);
    $("#change-email-send-otp")?.addEventListener("click", handleSendChangeEmailOtp);

    $("#help-faq-search")?.addEventListener("input", filterHelpFaqs);
    $$("[data-help-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$("[data-help-cat]").forEach((item) => item.classList.toggle("is-active", item === btn));
        state.helpCategory = btn.dataset.helpCat || "all";
        filterHelpFaqs();
      });
    });
    $("#help-support-form")?.addEventListener("submit", handleSupportSubmit);

    $("#forgot-pin-link")?.addEventListener("click", openForgotPinDialog);
    $("#forgot-pin-request-form")?.addEventListener("submit", handleForgotPinRequest);
    $("#forgot-pin-reset-form")?.addEventListener("submit", handleForgotPinReset);
    $("#verify-signup-form")?.addEventListener("submit", handleVerifySignupSubmit);
    $("#resend-verification-btn")?.addEventListener("click", handleResendVerification);
    $("#back-to-signup-btn")?.addEventListener("click", () => {
      state.pendingSignup = null;
      $("#verify-signup-form").hidden = true;
      $("#auth-form").hidden = false;
      setAuthMode("signup");
    });
    $("#open-delete-account-btn")?.addEventListener("click", openDeleteAccountDialog);
    $("#delete-account-form")?.addEventListener("submit", handleDeleteAccountSubmit);

    $("#receipts-search")?.addEventListener("input", (event) => {
      state.receiptsQuery = event.target.value || "";
      renderReceipts();
    });

    // Auth tabs.
    $$(".auth-tab").forEach((tab) => {
      tab.addEventListener("click", () => setAuthMode(tab.dataset.authMode));
    });

    // If the deposit dialog is closed while the fake push is "pending",
    // cancel the timer so a surprise deposit cannot appear later.
    $("#deposit-dialog")?.addEventListener("close", () => {
      if (!state.depositTimer) return;
      window.clearTimeout(state.depositTimer);
      state.depositTimer = null;
      $("#deposit-submit").disabled = false;
      $("#deposit-submit").textContent = "Send push request";
      $("#deposit-status").hidden = true;
    });

    // Clicking the dark backdrop closes custom-positioned dialogs.
    $$("dialog").forEach((dialog) => {
      dialog.addEventListener("click", (event) => {
        if (dialog.id === "wallet-lock-dialog") return;
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside =
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom;
        if (!inside) dialog.close();
      });
    });

    // One click listener handles all data-* buttons, including dynamic rows.
    ["click", "keydown", "touchstart", "mousemove"].forEach((eventName) => {
      document.addEventListener(eventName, trackWalletActivity, { passive: eventName !== "keydown" });
    });
    $("#wallet-lock-dialog")?.addEventListener("cancel", (event) => event.preventDefault());
  }

  function handleDelegatedClick(event) {
    if (typeof event.target?.closest !== "function") return;
    const guestTrigger = event.target.closest("[data-open-guest]");
    if (guestTrigger) { openGuestDashboard(); return; }

    const virtualCardTrigger = event.target.closest("[data-open-virtual-card]");
    if (virtualCardTrigger) { openVirtualCardDialog(); return; }
    const virtualCardCopy = event.target.closest("[data-copy-virtual-card]");
    if (virtualCardCopy) { copyVirtualCardDetail(virtualCardCopy.dataset.copyVirtualCard); return; }

    const authTrigger = event.target.closest("[data-open-auth]");
    if (authTrigger) {
      openAuth(authTrigger.dataset.openAuth);
      return;
    }

    const transactionRow = event.target.closest(".transaction-row[data-transaction-id]");
    if (transactionRow && !event.target.closest("button, a, input")) {
      openTransactionDetail(transactionRow.dataset.transactionId);
      return;
    }

    const quickSend = event.target.closest("[data-quick-send]");
    if (quickSend) { repeatQuickContact(quickSend.dataset.quickSend); return; }

    const viewTrigger = event.target.closest("[data-view]");
    if (viewTrigger) {
      event.preventDefault();
      switchView(viewTrigger.dataset.view);
      return;
    }

    const closeTrigger = event.target.closest("[data-close-dialog]");
    if (closeTrigger) {
      closeTrigger.closest("dialog")?.close();
      return;
    }

    const dialogTrigger = event.target.closest("[data-open-dialog]");
    if (dialogTrigger) {
      openActionDialog(dialogTrigger.dataset.openDialog);
      return;
    }

    if (event.target.closest("[data-logout]")) {
      logout();
      return;
    }

    const filterButton = event.target.closest("[data-activity-filter]");
    if (filterButton) {
      state.activityFilter = filterButton.dataset.activityFilter;
      renderActivity();
      return;
    }

    const activityAction = event.target.closest("[data-activity-action]");
    if (activityAction) {
      if (activityAction.dataset.activityAction === "statement") downloadMonthlyStatement();
      else if (activityAction.dataset.activityAction === "csv") exportActivityCsv();
      return;
    }

    const receiptFilterButton = event.target.closest("[data-receipt-filter]");
    if (receiptFilterButton) {
      state.receiptsFilter = receiptFilterButton.dataset.receiptFilter || "all";
      renderReceipts();
      return;
    }

    const receiptAction = event.target.closest("[data-receipt-action]");
    if (receiptAction) {
      handleReceiptActionClick(receiptAction);
      return;
    }

    const profileAction = event.target.closest("[data-profile-action]");
    if (profileAction) {
      if (profileAction.dataset.profileAction === "change-photo") {
        if (!guardGuestAction("upload a profile photo")) $("#profile-photo-input")?.click();
      } else if (profileAction.dataset.profileAction === "delete-photo") {
        if (!guardGuestAction("remove a profile photo")) handlePhotoDelete();
      } else if (profileAction.dataset.profileAction === "lock-now") {
        openWalletLockScreen();
      }
      return;
    }

    const notificationButton = event.target.closest("[data-notification-id]");
    if (notificationButton) {
      const notice = (state.user?.wallet.notifications || []).find((item) => item.id === notificationButton.dataset.notificationId);
      if (notice) notice.read = true;
      saveCurrentUser();
      $("#notification-popover").hidden = true;
      $("#notification-toggle").setAttribute("aria-expanded", "false");
      renderNotificationBell();
      switchView(notificationButton.dataset.notificationView || notice?.view || "activity");
      return;
    }

    const repeatButton = event.target.closest("[data-repeat-id]");
    if (repeatButton) { repeatTransaction(repeatButton.dataset.repeatId); return; }

    const receiptButton = event.target.closest("[data-open-receipt], [data-receipt]");
    if (receiptButton) {
      openReceipt(receiptButton.dataset.openReceipt || receiptButton.dataset.receipt);
      return;
    }

    const billDayButton = event.target.closest("[data-bill-day]");
    if (billDayButton) {
      setBillDueDay(billDayButton.dataset.billDay);
      return;
    }

    const billEdit = event.target.closest("[data-bill-edit]");
    if (billEdit) {
      openBillDialog(billEdit.dataset.billEdit);
      return;
    }

    const billToggle = event.target.closest("[data-bill-toggle]");
    if (billToggle) {
      toggleBill(billToggle.dataset.billToggle);
      return;
    }

    const billAutoPay = event.target.closest("[data-bill-autopay]");
    if (billAutoPay) { toggleBillAutoPay(billAutoPay.dataset.billAutopay); return; }

    const billPay = event.target.closest("[data-bill-pay]");
    if (billPay) { payBillNow(billPay.dataset.billPay); return; }

    const billMarkPaid = event.target.closest("[data-bill-markpaid]");
    if (billMarkPaid) { markBillPaidTracker(billMarkPaid.dataset.billMarkpaid); return; }

    const billCopy = event.target.closest("[data-bill-copy]");
    if (billCopy) { copyBillDetails(billCopy.dataset.billCopy); return; }

    const chamaCopy = event.target.closest("[data-chama-copy]");
    if (chamaCopy) { copyChamaInvite(chamaCopy.dataset.chamaCopy); return; }

    const chamaWhatsapp = event.target.closest("[data-chama-whatsapp]");
    if (chamaWhatsapp) { shareChamaWhatsApp(chamaWhatsapp.dataset.chamaWhatsapp); return; }

    const chamaPayout = event.target.closest("[data-chama-payout]");
    if (chamaPayout) { payoutChamaNow(chamaPayout.dataset.chamaPayout); return; }

    const chamaMove = event.target.closest("[data-chama-move]");
    if (chamaMove) {
      syncChamaDraftFromDom();
      const [rawIndex, rawDir] = String(chamaMove.dataset.chamaMove).split(":");
      const index = Number(rawIndex);
      const direction = Number(rawDir);
      const target = index + direction;
      if (index >= 0 && target >= 0 && target < chamaDraftMembers.length) {
        [chamaDraftMembers[index], chamaDraftMembers[target]] = [chamaDraftMembers[target], chamaDraftMembers[index]];
        renderChamaMemberRows();
      }
      return;
    }

    const chamaRemove = event.target.closest("[data-chama-remove]");
    if (chamaRemove) {
      syncChamaDraftFromDom();
      const index = Number(chamaRemove.dataset.chamaRemove);
      if (chamaDraftMembers.length > 2) {
        chamaDraftMembers.splice(index, 1);
        renderChamaMemberRows();
      }
      return;
    }

    const passkeyRemove = event.target.closest("[data-passkey-remove]");
    if (passkeyRemove) { removePasskey(passkeyRemove.dataset.passkeyRemove); return; }

    const guestCta = event.target.closest("[data-guest-cta]");
    if (guestCta) { guardGuestAction("create Chama groups"); return; }

    const billDelete = event.target.closest("[data-bill-delete]");
    if (billDelete) {
      deleteBill(billDelete.dataset.billDelete);
      return;
    }

    const goalAdd = event.target.closest("[data-goal-add]");
    if (goalAdd) {
      openContributeDialog(goalAdd.dataset.goalAdd);
      return;
    }

    const goalClaim = event.target.closest("[data-goal-claim]");
    if (goalClaim) {
      claimGoal(goalClaim.dataset.goalClaim);
      return;
    }

    const goalEdit = event.target.closest("[data-goal-edit]");
    if (goalEdit) { openGoalDialog(goalEdit.dataset.goalEdit); return; }
    const goalUnlock = event.target.closest("[data-goal-unlock]");
    if (goalUnlock) { openGoalUnlockDialog(goalUnlock.dataset.goalUnlock); return; }

    const goalDelete = event.target.closest("[data-goal-delete]");
    if (goalDelete) {
      deleteGoal(goalDelete.dataset.goalDelete);
      return;
    }

    const methodDefault = event.target.closest("[data-method-default]");
    if (methodDefault) {
      setDefaultMethod(methodDefault.dataset.methodDefault);
      return;
    }

    const methodDelete = event.target.closest("[data-method-delete]");
    if (methodDelete) {
      deleteMethod(methodDelete.dataset.methodDelete);
    }
  }

  function openActionDialog(name) {
    if (!state.user) return;
    if (guardGuestAction("manage real wallet actions")) return;

    if (name === "deposit") {
      requestDeposit();
      return;
    }
    if (name === "withdraw") {
      requestWithdraw();
      return;
    }
    if (name === "transfer") {
      $("#transfer-form").reset();
      clearFormError("transfer-error");
      openDialog("transfer-dialog");
      return;
    }
    if (name === "request-money") {
      openRequestMoneyDialog();
      return;
    }
    if (name === "receive") {
      openReceiveDialog();
      return;
    }
    if (name === "request-deposit") {
      openPaymentLinkDialog();
      return;
    }
    if (name === "allocate") {
      openAllocateDialog();
      return;
    }
    if (name === "bill") {
      openBillDialog();
      return;
    }
    if (name === "chama") {
      openChamaDialog();
      return;
    }
    if (name === "goal") {
      openGoalDialog();
      return;
    }
    if (name === "method") {
      openMethodDialog();
    }
  }

  function openDialog(dialogId) {
    const dialog = document.getElementById(dialogId);
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();

    window.requestAnimationFrame(() => {
      const fields = $$(
        "input:not([type='hidden']):not([type='radio']), select, textarea",
        dialog
      );
      const firstVisibleField = fields.find(
        (field) => field.offsetParent !== null && !field.disabled
      );
      firstVisibleField?.focus();
    });
  }

  /* ---------- 15. Authentication ---------- */

  function openAuth(mode = "login") {
    $("#auth-form").reset();
    $("#verify-signup-form")?.reset();
    $("#auth-form").hidden = false;
    if ($("#verify-signup-form")) $("#verify-signup-form").hidden = true;
    state.pendingSignup = null;
    if (mode !== "signup") {
      state.googleSignup = null;
    }
    $("#auth-email").readOnly = false;
    setAuthMode(mode);
    clearFormError("auth-error");
    clearFormError("verify-signup-error");
    $("#auth-submit").disabled = false;
    openDialog("auth-dialog");
    updatePasskeyButtonVisibility();
  }

  function setAuthMode(mode) {
    state.authMode = mode === "signup" ? "signup" : "login";
    const isSignup = state.authMode === "signup";
    const isGooglePending = Boolean(isSignup && state.googleSignup);

    if (!isSignup) {
      state.googleSignup = null;
      $("#auth-email").readOnly = false;
    }

    $$(".auth-tab").forEach((tab) => {
      const active = tab.dataset.authMode === state.authMode;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    });

    $("#google-signup-wrap").hidden = !isSignup || isGooglePending;
    $("#google-signup-banner").hidden = !isGooglePending;
    $("#auth-name-row").hidden = !isSignup;
    $("#auth-country-phone-row").hidden = !isSignup;
    $("#auth-autosave-row").hidden = !isSignup;
    $("#auth-autosave-custom-row").hidden = !isSignup || $("#auth-autosave-select")?.value !== "custom";
    const forgotRow = $("#auth-forgot-row");
    if (forgotRow) forgotRow.hidden = isSignup;
    const emailLabel = $("#auth-email-label");
    if (emailLabel) emailLabel.textContent = isSignup ? "Email address" : "Email or phone number";
    const emailInput = $("#auth-email");
    if (emailInput) {
      emailInput.type = isSignup ? "email" : "text";
      emailInput.placeholder = isSignup ? "you@gmail.com" : "you@gmail.com or 0712 345 678";
    }
    if (isSignup) {
      setCountryPickerValue("auth", $("#auth-country")?.value || "Kenya");
    }
    $("#auth-pin").autocomplete = isSignup ? "new-password" : "current-password";
    $("#auth-title").textContent = isGooglePending
      ? "Complete your account."
      : isSignup
      ? "Create your wallet."
      : "Welcome back.";
    $("#auth-subtitle").textContent = isGooglePending
      ? "Choose your 4-digit PIN, phone number and country to finish setup."
      : isSignup
      ? "Sign up with Google or email. Your wallet starts cleanly at KSH. 0.00."
      : "Log in with your email or phone number and 4-digit PIN.";
    $("#auth-submit").textContent = isSignup ? "Create my wallet" : "Log in";
    $("#auth-pin-hint").textContent = isSignup
      ? "You will use this 4-digit PIN to log in and approve withdrawals."
      : "Enter the 4-digit PIN you chose when creating your wallet.";
    clearFormError("auth-error");
  }

  async function handleAuthSubmit(event) {
    event.preventDefault();
    clearFormError("auth-error");

    const isSignup = state.authMode === "signup";
    const name = $("#auth-name").value.trim();
    const rawIdentifier = $("#auth-email").value.trim();
    const email = rawIdentifier.toLowerCase();
    const country = $("#auth-country")?.value || "Kenya";
    const phone = $("#auth-phone")?.value.trim() || "";
    const pin = $("#auth-pin").value.trim();
    const submit = $("#auth-submit");

    if (isSignup) {
      if (name.length < 2) {
        setFormError("auth-error", "Please enter your full name.");
        return;
      }
      const emailErr = validateEmailStrict(email);
      if (emailErr) {
        setFormError("auth-error", emailErr);
        return;
      }
      const phoneErr = validatePhoneStrict(phone, country);
      if (phoneErr) {
        setFormError("auth-error", phoneErr);
        return;
      }
    } else if (!rawIdentifier || rawIdentifier.length < 5) {
      setFormError("auth-error", "Enter your email address or phone number.");
      return;
    }

    if (!isPin(pin)) {
      setFormError("auth-error", "Your PIN must be exactly 4 digits.");
      return;
    }

    submit.disabled = true;
    submit.textContent = isSignup ? "Validating & creating..." : "Checking PIN...";

    try {
      const users = loadUsers();

      if (isSignup) {
        if (users[email]) {
          setFormError("auth-error", "An account with this email already exists. Try logging in.");
          return;
        }
        if (findLocalUserByIdentifier(users, phone)) {
          setFormError("auth-error", "An account with this phone number already exists. Try logging in.");
          return;
        }

        const validation = await apiFetch("/api/auth/validate-signup", {
          method: "POST",
          body: { email, phone, country },
          timeoutMs: 8_000
        });
        if (validation.status === 400 && validation.data?.error) {
          setFormError("auth-error", validation.data.error);
          return;
        }

        const pinHash = await hashPin(pin);
        const authProvider = state.googleSignup ? "google" : "email";
        const autoSaveSelect = $("#auth-autosave-select")?.value || "0";
        const autoSavePercent = autoSaveSelect === "custom"
          ? Number($("#auth-autosave-custom")?.value || 0)
          : Number(autoSaveSelect);
        if (!Number.isInteger(autoSavePercent) || autoSavePercent < 0 || autoSavePercent > 50) {
          setFormError("auth-error", "Auto-Save must be between 0% and 50%.");
          return;
        }
        const newUserDraft = createUser({
          fullName: name,
          email,
          phone,
          country,
          authProvider,
          pinHash,
          autoSavePercent
        });
        if (state.referralCode) newUserDraft.wallet.referredBy = state.referralCode.toUpperCase();

        // Email signups verify their email via 6-digit Brevo code before activating
        if (authProvider !== "google") {
          const sendRes = await apiFetch("/api/wallet/send-verification", {
            method: "POST",
            body: { email, fullName: name },
            timeoutMs: 12_000
          });
          if (sendRes.status === 409) {
            setFormError(
              "auth-error",
              sendRes.data?.error || "An account with this email already exists. Try logging in."
            );
            return;
          }
          if (sendRes.status === 429 && sendRes.data?.error) {
            setFormError("auth-error", sendRes.data.error);
            return;
          }

          let localFallbackCode = null;
          let noticeText = "";
          if (sendRes.ok && sendRes.data?.ok) {
            noticeText = sendRes.data.emailSent
              ? `We sent a 6-digit verification code to ${sendRes.data.maskedEmail}. Check your inbox (and spam folder).`
              : `Enter verification code ${sendRes.data.verificationCode} to verify ${email} and activate your wallet.`;
            localFallbackCode = sendRes.data.verificationCode || null;
          } else {
            localFallbackCode = String(Math.floor(100000 + Math.random() * 900000));
            noticeText = `Backend offline — use verification code ${localFallbackCode} to verify ${email} on this device.`;
          }

          state.pendingSignup = {
            fullName: name,
            email,
            phone,
            country,
            authProvider,
            pinHash,
            wallet: newUserDraft.wallet,
            referralCode: state.referralCode,
            remote: Boolean(sendRes.ok && sendRes.data?.ok),
            localCode: localFallbackCode
          };

          $("#auth-form").hidden = true;
          $("#google-signup-wrap").hidden = true;
          $("#google-signup-banner").hidden = true;
          $("#verify-signup-form").hidden = false;
          $("#verify-signup-code").value = "";
          clearFormError("verify-signup-error");
          $("#verify-signup-notice").textContent = noticeText;
          startResendCooldown(30);
          $("#verify-signup-code")?.focus();
          return;
        }

        // Google sign-up already has a verified Google email
        let user = newUserDraft;
        const remoteSignup = await apiFetch("/api/wallet/signup", {
          method: "POST",
          body: {
            fullName: name,
            email,
            phone,
            country,
            authProvider,
            pinHash,
            wallet: user.wallet,
            referralCode: state.referralCode
          },
          timeoutMs: 8_000
        });
        if (remoteSignup.status === 409) {
          setFormError(
            "auth-error",
            remoteSignup.data?.error || "An account with this email already exists. Try logging in."
          );
          return;
        }
        if (remoteSignup.ok && remoteSignup.data?.user) {
          user = remoteSignup.data.user;
          if (remoteSignup.data.token) saveAuthToken(remoteSignup.data.token);
        }

        apiFetch("/api/emails/welcome", {
          method: "POST",
          body: { email, name },
          timeoutMs: 8_000
        });

        state.googleSignup = null;
        state.isGuest = false;
        $("#auth-email").readOnly = false;
        users[email] = user;
        writeUsers(users);
        state.user = user;
        saveSession(email);
        $("#auth-dialog").close();
        showApp();
        showToast("Wallet created", `Welcome to Monte Wallet, ${firstName(name)}.`, "success");
      } else {
        const pinHash = await hashPin(pin);

        const remoteLogin = await apiFetch("/api/wallet/login", {
          method: "POST",
          body: { identifier: rawIdentifier, email: rawIdentifier.includes("@") ? email : "", pinHash },
          timeoutMs: 8_000
        });
        if (remoteLogin.data?.requiresTwoFactor && remoteLogin.data?.twoFactorToken) {
          pendingTwoFactor = {
            twoFactorToken: remoteLogin.data.twoFactorToken,
            identifier: rawIdentifier,
            pinHash
          };
          openTwoFactorDialog();
          return;
        }
        if (remoteLogin.ok && remoteLogin.data?.user) {
          adoptRemoteUser(remoteLogin.data.user, remoteLogin.data.token);
          showToast("Welcome back", `Good to see you, ${firstName(remoteLogin.data.user.fullName)}.`, "success");
          return;
        }
        if (remoteLogin.status === 401 || remoteLogin.status === 403) {
          setFormError(
            "auth-error",
            remoteLogin.data?.error || "That PIN is not correct. Please try again."
          );
          return;
        }

        const existing = findLocalUserByIdentifier(users, rawIdentifier);
        if (!existing) {
          setFormError("auth-error", "No wallet found for that email or phone number. Create an account first.");
          return;
        }

        if (pinHash !== existing.pinHash) {
          setFormError("auth-error", "That PIN is not correct. Please try again.");
          return;
        }

        state.isGuest = false;
        state.user = existing;
        saveSession(existing.email.toLowerCase());
        $("#auth-dialog").close();
        showApp();
        showToast("Welcome back", `Good to see you, ${firstName(existing.fullName)}.`, "success");
      }
    } catch (error) {
      console.error(error);
      setFormError("auth-error", "Something went wrong. Please try again.");
    } finally {
      submit.disabled = false;
      submit.textContent = state.authMode === "signup" ? "Create my wallet" : "Log in";
    }
  }

  function createUser({
    fullName,
    email,
    phone = "",
    country = "Kenya",
    authProvider = "email",
    passwordHash = "",
    pinHash,
    autoSavePercent = 0
  }) {
    return {
      id: uid("user"),
      fullName,
      email,
      phone,
      country,
      authProvider,
      passwordHash,
      pinHash,
      createdAt: new Date().toISOString(),
      wallet: {
        balance: 0,
        referralCode: `MW${String(uid("ref")).replace(/[^a-z0-9]/gi, "").slice(-10).toUpperCase()}`,
        referredBy: "",
        referralCount: 0,
        notifications: [],
        autoSavePercent: Math.max(0, Math.min(50, Number(autoSavePercent) || 0)),
        autoLockMinutes: 5,
        roundUpSavings: { enabled: false, step: 50, goalId: "" },
        emailAlerts: { loginAlerts: true, depositConfirmations: true, withdrawalAlerts: true, billDueReminders: true },
        loginHistory: [],
        sessionVersion: 0,
        billsBudget: 0,
        currency: "KES",
        lowBalanceThreshold: 500,
        alertsEnabled: true,
        methods: isKenyanMpesaPhone(phone) ? [createMpesaMethod(phone)] : [],
        bills: [],
        goals: [],
        transactions: []
      }
    };
  }

  function adoptRemoteUser(remoteUser, token) {
    if (token) saveAuthToken(token);
    const users = loadUsers();
    const remoteKey = remoteUser.email.toLowerCase();
    users[remoteKey] = remoteUser;
    writeUsers(users);
    state.isGuest = false;
    state.user = remoteUser;
    saveSession(remoteKey);
    $("#auth-dialog")?.close();
    $("#twofa-dialog")?.close();
    showApp();
  }

  function logout() {
    if (state.isGuest) {
      state.isGuest = false;
      state.user = null;
      showGuest();
      return;
    }
    if (!window.confirm("Log out of Monte Wallet? Your wallet stays saved on this device.")) {
      return;
    }
    clearSession();
    state.user = null;
    showGuest();
    showToast("Logged out", "Your wallet is saved for next time.", "info");
  }

  async function logoutAllDevices() {
    if (!state.user || state.isGuest) return guardGuestAction("manage signed-in sessions");
    if (!window.confirm("Log out of Monte Wallet on every device? You will need your PIN to sign in again.")) return;
    const result = await apiFetch("/api/wallet/logout-all", { method: "POST", body: {}, timeoutMs: 12000 });
    if (!result.ok || !result.data?.ok) {
      showToast("Could not log out other devices", result.data?.error || "Reconnect and try again.", "error");
      return;
    }
    clearSession();
    state.user = null;
    showGuest();
    showToast("All devices logged out", "Sign in again to continue.", "success");
  }

  /* ---------- 15b. Forgot PIN & Permanent Account Deletion ---------- */

  function startResendCooldown(seconds = 30) {
    const btn = $("#resend-verification-btn");
    if (!btn) return;
    if (state.resendCooldownTimer) window.clearInterval(state.resendCooldownTimer);
    let remaining = seconds;
    btn.disabled = true;
    btn.textContent = `Resend in ${remaining}s`;
    state.resendCooldownTimer = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        window.clearInterval(state.resendCooldownTimer);
        state.resendCooldownTimer = null;
        btn.disabled = false;
        btn.textContent = "Resend code";
      } else {
        btn.textContent = `Resend in ${remaining}s`;
      }
    }, 1000);
  }

  async function handleResendVerification() {
    const pending = state.pendingSignup;
    if (!pending) return;
    clearFormError("verify-signup-error");

    const btn = $("#resend-verification-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Sending...";
    }

    const res = await apiFetch("/api/wallet/send-verification", {
      method: "POST",
      body: { email: pending.email, fullName: pending.fullName },
      timeoutMs: 12_000
    });

    if (res.ok && res.data?.ok) {
      pending.remote = true;
      pending.localCode = res.data.verificationCode || null;
      $("#verify-signup-notice").textContent = res.data.emailSent
        ? `A fresh 6-digit verification code was sent to ${res.data.maskedEmail}.`
        : `New verification code: ${res.data.verificationCode}`;
      showToast("Code resent", "Check your email for the new 6-digit code.", "success");
      startResendCooldown(30);
    } else if (res.status === 429 && res.data?.error) {
      setFormError("verify-signup-error", res.data.error);
      startResendCooldown(15);
    } else {
      pending.remote = false;
      pending.localCode = String(Math.floor(100000 + Math.random() * 900000));
      $("#verify-signup-notice").textContent = `New local verification code: ${pending.localCode}`;
      startResendCooldown(30);
    }
  }

  async function handleVerifySignupSubmit(event) {
    event.preventDefault();
    clearFormError("verify-signup-error");
    const pending = state.pendingSignup;
    if (!pending) return;

    const code = $("#verify-signup-code").value.trim();
    if (!/^\d{6}$/.test(code)) {
      setFormError("verify-signup-error", "Enter the 6-digit verification code.");
      return;
    }

    const submit = $("#verify-signup-submit");
    submit.disabled = true;
    submit.textContent = "Verifying...";

    try {
      let user = createUser({
        fullName: pending.fullName,
        email: pending.email,
        phone: pending.phone,
        country: pending.country,
        authProvider: pending.authProvider,
        pinHash: pending.pinHash,
        autoSavePercent: Number(pending.wallet?.autoSavePercent || 0)
      });

      if (pending.remote) {
        const res = await apiFetch("/api/wallet/verify-signup", {
          method: "POST",
          body: {
            email: pending.email,
            code,
            fullName: pending.fullName,
            phone: pending.phone,
            country: pending.country,
            authProvider: pending.authProvider,
            pinHash: pending.pinHash,
            wallet: pending.wallet,
            referralCode: pending.referralCode
          },
          timeoutMs: 12_000
        });
        if (!res.ok) {
          setFormError(
            "verify-signup-error",
            res.data?.error || "Invalid or expired verification code."
          );
          return;
        }
        if (res.data?.user) user = res.data.user;
        if (res.data?.token) saveAuthToken(res.data.token);
      } else if (code !== pending.localCode) {
        setFormError("verify-signup-error", "That verification code is not correct.");
        return;
      }

      const users = loadUsers();
      if (!pending.remote && pending.referralCode) {
        const referrer = Object.values(users).find((item) => String(item.wallet?.referralCode || "").toUpperCase() === pending.referralCode.toUpperCase());
        if (referrer && referrer.email !== pending.email) {
          referrer.wallet.referralCount = Math.max(0, Number(referrer.wallet.referralCount) || 0) + 1;
          users[referrer.email.toLowerCase()] = referrer;
          user.wallet.referredBy = pending.referralCode.toUpperCase();
        }
      }
      users[pending.email] = user;
      writeUsers(users);
      state.pendingSignup = null;
      state.googleSignup = null;
      state.isGuest = false;
      state.user = user;
      saveSession(pending.email);
      $("#verify-signup-form").hidden = true;
      $("#auth-form").hidden = false;
      $("#auth-dialog").close();
      showApp();
      showToast(
        "Email verified & wallet created",
        `Welcome to Monte Wallet, ${firstName(user.fullName)}.`,
        "success"
      );
    } finally {
      submit.disabled = false;
      submit.textContent = "Verify & create wallet";
    }
  }

  function openForgotPinDialog() {
    const authDialog = $("#auth-dialog");
    if (authDialog?.open) authDialog.close();
    state.forgotPinSession = null;
    $("#forgot-pin-request-form").reset();
    $("#forgot-pin-reset-form").reset();
    $("#forgot-pin-request-form").hidden = false;
    $("#forgot-pin-reset-form").hidden = true;
    clearFormError("forgot-request-error");
    clearFormError("forgot-reset-error");
    const prefill = $("#auth-email")?.value?.trim();
    if (prefill) $("#forgot-identifier").value = prefill;
    openDialog("forgot-pin-dialog");
  }

  async function handleForgotPinRequest(event) {
    event.preventDefault();
    clearFormError("forgot-request-error");

    const identifier = $("#forgot-identifier").value.trim();
    if (!identifier || identifier.length < 5) {
      setFormError("forgot-request-error", "Enter your email address or phone number.");
      return;
    }

    const submit = $("#forgot-request-submit");
    submit.disabled = true;
    submit.textContent = "Sending code...";

    try {
      const res = await apiFetch("/api/wallet/forgot-pin", {
        method: "POST",
        body: { identifier },
        timeoutMs: 10_000
      });

      if (res.ok && res.data?.ok) {
        state.forgotPinSession = {
          identifier,
          localCode: res.data.resetCode || null,
          remote: true
        };
        $("#forgot-code-notice").textContent = res.data.emailSent
          ? `We sent a 6-digit reset code to ${res.data.maskedEmail}. Enter it below with your new 4-digit PIN.`
          : `Use verification code ${res.data.resetCode} to reset your 4-digit PIN now.`;
        $("#forgot-pin-request-form").hidden = true;
        $("#forgot-pin-reset-form").hidden = false;
        $("#forgot-code")?.focus();
        return;
      }

      if (res.status === 404) {
        setFormError("forgot-request-error", res.data?.error || "No wallet found for that email or phone number.");
        return;
      }

      const users = loadUsers();
      const localUser = findLocalUserByIdentifier(users, identifier);
      if (!localUser) {
        setFormError("forgot-request-error", "No wallet found for that email or phone number.");
        return;
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      state.forgotPinSession = {
        identifier,
        email: localUser.email,
        localCode: code,
        remote: false
      };
      $("#forgot-code-notice").textContent = `Use verification code ${code} to reset your 4-digit PIN on this device.`;
      $("#forgot-pin-request-form").hidden = true;
      $("#forgot-pin-reset-form").hidden = false;
      $("#forgot-code")?.focus();
    } finally {
      submit.disabled = false;
      submit.textContent = "Send reset code";
    }
  }

  async function handleForgotPinReset(event) {
    event.preventDefault();
    clearFormError("forgot-reset-error");

    const session = state.forgotPinSession;
    if (!session) return;

    const code = $("#forgot-code").value.trim();
    const newPin = $("#forgot-new-pin").value.trim();
    const confirmPin = $("#forgot-confirm-pin").value.trim();

    if (!/^\d{6}$/.test(code)) {
      setFormError("forgot-reset-error", "Enter the 6-digit reset code.");
      return;
    }
    if (!isPin(newPin)) {
      setFormError("forgot-reset-error", "Your new PIN must be exactly 4 digits.");
      return;
    }
    if (newPin !== confirmPin) {
      setFormError("forgot-reset-error", "The two PINs do not match.");
      return;
    }

    const submit = $("#forgot-reset-submit");
    submit.disabled = true;
    submit.textContent = "Updating PIN...";

    try {
      const newPinHash = await hashPin(newPin);
      if (session.remote) {
        const res = await apiFetch("/api/wallet/reset-pin", {
          method: "POST",
          body: { identifier: session.identifier, code, newPinHash },
          timeoutMs: 10_000
        });
        if (!res.ok) {
          setFormError("forgot-reset-error", res.data?.error || "Invalid or expired reset code.");
          return;
        }
        if (res.data?.user) {
          const users = loadUsers();
          users[res.data.user.email.toLowerCase()] = res.data.user;
          writeUsers(users);
        }
      } else {
        if (code !== session.localCode) {
          setFormError("forgot-reset-error", "That reset code is not correct.");
          return;
        }
        const users = loadUsers();
        const key = session.email.toLowerCase();
        if (users[key]) {
          users[key].pinHash = newPinHash;
          writeUsers(users);
        }
      }

      state.forgotPinSession = null;
      $("#forgot-pin-dialog").close();
      showToast("PIN reset complete", "You can now log in with your new 4-digit PIN.", "success");
      openAuth("login");
    } finally {
      submit.disabled = false;
      submit.textContent = "Update PIN";
    }
  }

  function openDeleteAccountDialog() {
    if (guardGuestAction("delete an account")) return;
    $("#delete-account-form").reset();
    clearFormError("delete-account-error");
    openDialog("delete-account-dialog");
  }

  async function handleDeleteAccountSubmit(event) {
    event.preventDefault();
    clearFormError("delete-account-error");
    if (!state.user || state.isGuest) return;

    const pin = $("#delete-account-pin").value.trim();
    if (!isPin(pin)) {
      setFormError("delete-account-error", "Enter your 4-digit PIN to confirm deletion.");
      return;
    }

    const submit = $("#delete-account-submit");
    submit.disabled = true;
    submit.textContent = "Deleting...";

    try {
      const pinHash = await hashPin(pin);
      if (pinHash !== state.user.pinHash) {
        setFormError("delete-account-error", "Incorrect 4-digit PIN. Account was not deleted.");
        return;
      }

      const res = await apiFetch("/api/wallet/account", {
        method: "DELETE",
        body: { pinHash },
        timeoutMs: 10_000
      });
      if (res.status === 401) {
        setFormError("delete-account-error", res.data?.error || "Incorrect PIN.");
        return;
      }

      const users = loadUsers();
      delete users[state.user.email.toLowerCase()];
      writeUsers(users);
      clearSession();
      state.user = null;
      $("#delete-account-dialog").close();
      showGuest();
      showToast("Account deleted", "Your Monte Wallet account has been permanently removed.", "info");
    } finally {
      submit.disabled = false;
      submit.textContent = "Delete permanently";
    }
  }

  /* ---------- 16. Deposit ---------- */

  async function handleDepositSubmit(event) {
    event.preventDefault();
    clearFormError("deposit-error");

    const method = getDefaultMpesaMethod();
    if (!method) {
      setFormError("deposit-error", "Add an M-Pesa number in Payment methods first.");
      return;
    }

    const amountResult = amountFrom($("#deposit-amount"));
    if (amountResult.error) {
      setFormError("deposit-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    const note = $("#deposit-note").value.trim();
    const submit = $("#deposit-submit");
    const status = $("#deposit-status");

    const resetDepositUi = () => {
      submit.disabled = false;
      submit.textContent = "Send push request";
      status.hidden = true;
    };

    submit.disabled = true;
    submit.textContent = "Sending push...";
    status.hidden = false;

    if (method.type === "mpesa") {
      const minKes = state.prowlpay.minDepositKes || 10;
      if (amount < minKes) {
        resetDepositUi();
        setFormError("deposit-error", `Minimum M-Pesa deposit is KSH. ${minKes}.`);
        return;
      }
      if (!Number.isInteger(amount)) {
        resetDepositUi();
        setFormError("deposit-error", "Enter a whole KSH. amount for an M-Pesa deposit.");
        return;
      }

      const statusTitle = $("#deposit-status-title");
      const statusText = $("#deposit-status-text");
      if (statusTitle) statusTitle.textContent = "Sending M-Pesa STK Push";
      if (statusText) {
        statusText.textContent = `Connecting to M-Pesa for ${method.detail}...`;
      }

      const hasAuth = await ensureBackendAuthToken();
      if (!hasAuth) {
        resetDepositUi();
        setFormError("deposit-error", "Please log out and log back in to authenticate live M-Pesa deposits.");
        return;
      }

      const stkRes = await apiFetch("/api/prowlpay/stk-push", {
        method: "POST",
        body: {
          phone: method.detail,
          amount,
          note,
          methodName: method.name
        },
        timeoutMs: 20_000
      });

      if (!stkRes.ok || !stkRes.data?.reference) {
        resetDepositUi();
        setFormError(
          "deposit-error",
          stkRes.data?.error || "Could not send M-Pesa STK Push. Please check your number and try again."
        );
        return;
      }

      const ref = stkRes.data.reference;
      const totalCharged = stkRes.data.totalCharged || computeMpesaBreakdown(amount).totalStkAmount;
      const walletCredit = stkRes.data.walletAmount || amount;

      submit.textContent = "Waiting for M-Pesa PIN...";
      if (statusTitle) statusTitle.textContent = "Check your phone and enter your M-Pesa PIN";
      if (statusText) {
        statusText.textContent = `M-Pesa prompt for KSH. ${Number(totalCharged).toLocaleString(
          "en-KE"
        )} sent to ${method.detail} (Wallet credit: KSH. ${Number(walletCredit).toLocaleString("en-KE")}).`;
      }

      let attempts = 0;
      const pollStatus = async () => {
        attempts += 1;
        if (!state.user || !$("#deposit-dialog").open) {
          state.depositTimer = null;
          resetDepositUi();
          return;
        }

        const poll = await apiFetch(
          `/api/prowlpay/status/${encodeURIComponent(ref)}`,
          { timeoutMs: 12_000 }
        );
        const paymentStatus = String(poll.data?.status || "pending").toLowerCase();

        if (paymentStatus === "completed") {
          state.depositTimer = null;
          if (poll.data?.user) {
            state.user = poll.data.user;
            const users = loadUsers();
            users[state.user.email.trim().toLowerCase()] = state.user;
            writeUsers(users);
          }
          $("#deposit-dialog").close();
          renderAll();
          resetDepositUi();
          const receipt = poll.data?.mpesaReceipt || poll.data?.transaction?.reference || ref;
          showToast(
            "M-Pesa deposit complete",
            `${formatMoney(walletCredit)} credited to your wallet. Ref ${receipt}.`,
            "success"
          );
          return;
        }

        if (paymentStatus === "failed") {
          state.depositTimer = null;
          resetDepositUi();
          setFormError(
            "deposit-error",
            poll.data?.reason || "M-Pesa payment was cancelled or failed. Please try again."
          );
          return;
        }

        if (attempts >= 30) {
          state.depositTimer = null;
          resetDepositUi();
          setFormError(
            "deposit-error",
            "Still waiting for M-Pesa confirmation. If you approved it, refresh in a moment to see your updated balance."
          );
          return;
        }

        state.depositTimer = window.setTimeout(pollStatus, 3000);
      };

      state.depositTimer = window.setTimeout(pollStatus, 3000);
      return;
    }

  }

  /* ---------- 17. Withdraw ---------- */

  async function handleTransferSubmit(event) {
    event.preventDefault();
    clearFormError("transfer-error");
    const recipientIdentifier = $("#transfer-recipient").value.trim();
    const amount = Number($("#transfer-amount").value);
    const pin = $("#transfer-pin").value.trim();
    if (!recipientIdentifier) return setFormError("transfer-error", "Enter the recipient email or phone number.");
    if (!Number.isInteger(amount) || amount < 10) return setFormError("transfer-error", "Minimum Monte transfer is KSH. 10.");
    if (!isPin(pin)) return setFormError("transfer-error", "Enter your 4-digit transaction PIN.");
    const submit = $("#transfer-submit");
    submit.disabled = true;
    submit.textContent = "Sending...";
    try {
      const fingerprint = JSON.stringify([recipientIdentifier.toLowerCase(), amount, $("#transfer-note").value.trim()]);
      transferRequest ||= readTransferRequest(state.user.email);
      if (!transferRequest || transferRequest.fingerprint !== fingerprint) {
        transferRequest = { fingerprint, key: uid("transfer") };
        writeTransferRequest(state.user.email, transferRequest);
      }
      const response = await apiFetch("/api/wallet/transfer", {
        method: "POST",
        body: {
          recipientIdentifier,
          amount,
          pinHash: await hashPin(pin),
          note: $("#transfer-note").value.trim(),
          requestId: transferRequest.key
        },
        timeoutMs: 25_000
      });
      if (!response.ok || !response.data?.user) {
        setFormError("transfer-error", response.data?.error || "Could not send the transfer. Please try again.");
        return;
      }
      state.user = response.data.user;
      transferRequest = null;
      clearTransferRequest(state.user.email);
      const users = loadUsers();
      users[state.user.email.trim().toLowerCase()] = state.user;
      writeUsers(users);
      $("#transfer-dialog").close();
      renderAll();
      showToast("Money sent", `${formatMoney(amount)} was sent successfully. Ref ${response.data.transaction?.reference || ""}.`, "success");
    } catch (error) {
      console.error(error);
      setFormError("transfer-error", "Could not send the transfer. Please try again.");
    } finally {
      submit.disabled = false;
      submit.textContent = "Send money";
    }
  }

  async function handleWithdrawSubmit(event) {
    event.preventDefault();
    clearFormError("withdraw-error");

    const method = getSelectedWithdrawMethod();
    if (!method) {
      setFormError("withdraw-error", "Choose where the money should go.");
      return;
    }
    if (method.type !== "mpesa") {
      setFormError("withdraw-error", "Live withdrawals are currently available only to M-Pesa.");
      return;
    }

    const amountResult = amountFrom($("#withdraw-amount"));
    if (amountResult.error) {
      setFormError("withdraw-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    if (!Number.isInteger(amount) || amount < 10) {
      setFormError("withdraw-error", "Minimum withdrawal is KSH. 10. Enter a whole KSH. amount.");
      return;
    }

    const feePreview = $("#withdraw-fee-breakdown");
    const total = Number(feePreview?.dataset.total);
    if (feePreview?.dataset.amount !== String(amount) || !Number.isFinite(total)) {
      updateWithdrawFeePreview();
      setFormError("withdraw-error", "Wait for the exact withdrawal fee to load before confirming.");
      return;
    }
    if (total > state.user.wallet.balance) {
      setFormError("withdraw-error", "The amount plus the ProwlPay fee exceeds your available balance.");
      return;
    }

    if (isWalletFrozen()) {
      setFormError("withdraw-error", "This wallet is frozen. Unfreeze it in Security settings to withdraw.");
      return;
    }

    const pin = $("#withdraw-pin").value.trim();
    if (!isPin(pin)) {
      setFormError("withdraw-error", "Enter your 4-digit transaction PIN.");
      return;
    }

    const submit = $("#withdraw-submit");
    submit.disabled = true;
    submit.textContent = "Checking PIN...";

    try {
      const pinHash = await hashPin(pin);
      const note = $("#withdraw-note").value.trim();
      const fingerprint = JSON.stringify([amount, method.detail, note]);
      if (!withdrawalRequest || withdrawalRequest.fingerprint !== fingerprint) {
        withdrawalRequest = {
          fingerprint,
          key: uid("withdraw")
        };
        writeWithdrawalRequest(state.user.email, withdrawalRequest);
      }

      submit.textContent = "Sending withdrawal...";
      const response = await apiFetch("/api/prowlpay/withdraw", {
        method: "POST",
        headers: { "Idempotency-Key": withdrawalRequest.key },
        body: {
          amount,
          phone: method.detail,
          note,
          pinHash
        },
        timeoutMs: 40_000
      });

      if (response.data?.user?.wallet) {
        state.user = response.data.user;
        const users = loadUsers();
        users[state.user.email.trim().toLowerCase()] = state.user;
        writeUsers(users);
      }

      if (!response.ok || !response.data?.ok) {
        if (response.data?.transaction?.status === "Failed") {
          withdrawalRequest = null;
          clearWithdrawalRequest(state.user.email);
          renderAll();
          $("#withdraw-dialog").close();
          showToast(
            "Withdrawal rejected",
            `${response.data.error || "ProwlPay rejected the transfer. Your wallet was refunded."} Ref ${response.data.transaction.reference}.`,
            "error"
          );
          return;
        }
        setFormError(
          "withdraw-error",
          response.data?.error ||
            (response.networkError
              ? "The request could not be confirmed. Retry this same withdrawal to safely check its status."
              : "Could not submit the withdrawal. Please try again.")
        );
        return;
      }

      withdrawalRequest = null;
      clearWithdrawalRequest(state.user.email);
      $("#withdraw-dialog").close();
      renderAll();
      const transaction = response.data.transaction;
      const reference = transaction?.reference || "";
      if (response.data.status === "completed") {
        showToast(
          "Withdrawal complete",
          `${formatMoney(amount)} was sent to ${method.name}. Ref ${reference}.`,
          "success"
        );
      } else {
        showToast(
          "Withdrawal processing",
          `ProwlPay is confirming the M-Pesa transfer. Your receipt will update automatically. Ref ${reference}.`,
          "info"
        );
        if (reference) pollWithdrawalStatus(reference);
      }
    } catch (error) {
      console.error(error);
      setFormError("withdraw-error", "Could not submit the withdrawal. Please try again.");
    } finally {
      submit.disabled = false;
      submit.textContent = "Confirm withdrawal";
    }
  }

  async function pollWithdrawalStatus(reference, attempt = 0) {
    if (!reference || withdrawalPolls.has(reference)) return;
    withdrawalPolls.add(reference);

    const check = async (count) => {
      if (count >= 30) {
        withdrawalPolls.delete(reference);
        return;
      }

      const response = await apiFetch(
        `/api/prowlpay/withdraw/${encodeURIComponent(reference)}/status`,
        { timeoutMs: 20_000 }
      );
      if (response.data?.user?.wallet) {
        state.user = response.data.user;
        const users = loadUsers();
        users[state.user.email.trim().toLowerCase()] = state.user;
        writeUsers(users);
        renderAll();
      }

      const status = String(
        response.data?.status || response.data?.transaction?.status || ""
      ).toLowerCase();
      if (status === "completed" || status === "failed") {
        withdrawalPolls.delete(reference);
        if (status === "completed") {
          showToast("Withdrawal complete", `M-Pesa confirmed the transfer. Ref ${reference}.`, "success");
        } else {
          showToast("Withdrawal failed", `The transfer failed and the wallet was refunded. Ref ${reference}.`, "error");
        }
        return;
      }

      if (!response.ok && response.status !== 502 && response.status !== 0) {
        withdrawalPolls.delete(reference);
        showToast(
          "Withdrawal status unavailable",
          response.data?.error || "Check the withdrawal receipt again later.",
          "error"
        );
        return;
      }

      window.setTimeout(() => check(count + 1), 3000);
    };

    await check(attempt);
  }

  /* ---------- 18. Receive ---------- */

  function handleReceiveSubmit(event) {
    event.preventDefault();
    clearFormError("receive-error");
    if (!state.isGuest) {
      setFormError(
        "receive-error",
        "Incoming transfers are not connected to a live provider yet. No funds were added."
      );
      return;
    }

    const source = $("#receive-source").value;
    const sender = $("#receive-sender").value.trim();
    if (sender.length < 2) {
      setFormError("receive-error", "Enter the name of the sender or platform.");
      return;
    }

    const amountResult = amountFrom($("#receive-amount"));
    if (amountResult.error) {
      setFormError("receive-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    const note = $("#receive-note").value.trim();
    state.user.wallet.balance = round2(state.user.wallet.balance + amount);

    const transaction = addTransaction(state.user, {
      type: "receive",
      direction: "in",
      title: `Money received from ${sender}`,
      amount,
      method: source,
      category: "Money received",
      note: note || `Incoming transfer from ${source}`
    });

    saveCurrentUser();
    $("#receive-dialog").close();
    renderAll();
    showToast(
      "Money received",
      `${formatMoney(amount)} from ${sender} is now in your wallet. Ref ${transaction.reference}.`,
      "success"
    );
  }

  /* ---------- 19. Bills budget ---------- */

  function handleAllocateSubmit(event) {
    event.preventDefault();
    clearFormError("allocate-error");

    const amountResult = amountFrom($("#allocate-amount"));
    if (amountResult.error) {
      setFormError("allocate-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    if (amount > state.user.wallet.balance) {
      setFormError("allocate-error", "That is more than your available balance.");
      return;
    }

    state.user.wallet.balance = round2(state.user.wallet.balance - amount);
    state.user.wallet.billsBudget = round2(state.user.wallet.billsBudget + amount);

    addTransaction(state.user, {
      type: "budget",
      direction: "internal",
      title: "Moved to bills budget",
      amount,
      method: "Bills budget",
      category: "Bills budget transfer",
      note: "Set aside for scheduled bills."
    });

    saveCurrentUser();
    $("#allocate-dialog").close();
    renderAll();
    showToast("Bills budget funded", `${formatMoney(amount)} is now set aside for bills.`, "success");
    processDueBills();
  }

  function handleBillSubmit(event) {
    event.preventDefault();
    clearFormError("bill-error");

    const billId = $("#bill-id").value;
    const name = $("#bill-name").value.trim();
    const category = $("#bill-category").value || "other";
    const destinationType = $("#bill-destination-type")?.value === "manual" ? "manual" : "mpesa";
    const recipientPhone = String($("#bill-recipient-phone")?.value || "").trim();
    const accountType = $("#bill-account-type")?.value || "paybill";
    const accountNumber = String($("#bill-account-number")?.value || "").trim();
    const accountReference = String($("#bill-account-reference")?.value || "").trim();
    const autoPay = destinationType === "mpesa" ? $("#bill-auto-pay").checked : false;
    const amountResult = amountFrom($("#bill-amount"));
    const dueDay = Number($("#bill-due-day").value);

    if (name.length < 2) {
      setFormError("bill-error", "Give the bill a name, such as Electricity.");
      return;
    }
    if (amountResult.error) {
      setFormError("bill-error", amountResult.error);
      return;
    }
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
      setFormError("bill-error", "The due day must be a whole number from 1 to 31.");
      return;
    }

    const destination =
      destinationType === "mpesa"
        ? { destinationType, recipientPhone }
        : { destinationType, accountType, accountNumber, accountReference };

    if (destinationType === "mpesa") {
      if (recipientPhone && !isKenyanMpesaPhone(recipientPhone)) {
        setFormError("bill-error", "Enter a valid Kenyan M-Pesa number (e.g. 0712 345 678).");
        return;
      }
      if (autoPay) {
        if (!recipientPhone) {
          setFormError("bill-error", "Auto-Pay needs a recipient M-Pesa phone number.");
          return;
        }
        if (!Number.isInteger(amountResult.value) || amountResult.value < 10) {
          setFormError("bill-error", "Auto-Pay via ProwlPay B2C needs a whole KSH. amount of at least 10.");
          return;
        }
      }
    } else if (!accountNumber) {
      setFormError("bill-error", "Enter the Paybill, Till, Pochi or account number for this bill.");
      return;
    }

    if (billId) {
      const bill = state.user.wallet.bills.find((item) => item.id === billId);
      if (!bill) return;
      bill.name = name;
      bill.amount = amountResult.value;
      bill.dueDay = dueDay;
      bill.category = category;
      bill.autoPay = autoPay;
      if (destinationType === "mpesa") {
        delete bill.accountType;
        delete bill.accountNumber;
        delete bill.accountReference;
      } else {
        delete bill.recipientPhone;
      }
      Object.assign(bill, destination);
      showToast("Bill updated", `${name} was saved.`, "success");
    } else {
      state.user.wallet.bills.push({
        id: uid("bill"),
        name,
        amount: amountResult.value,
        dueDay,
        category,
        autoPay,
        active: true,
        lastPaidMonth: "",
        ...destination
      });
      showToast("Bill added", `${name} will be checked every month.`, "success");
    }

    saveCurrentUser();
    $("#bill-dialog").close();
    renderAll();
    processDueBills();
  }

  function toggleBill(billId) {
    const bill = state.user.wallet.bills.find((item) => item.id === billId);
    if (!bill) return;
    bill.active = !bill.active;
    saveCurrentUser();
    renderAll();
    showToast(
      bill.active ? "Bill resumed" : "Bill paused",
      `${bill.name} is now ${bill.active ? "active" : "paused"}.`,
      "info"
    );
  }

  function toggleBillAutoPay(billId) {
    const bill = state.user?.wallet?.bills?.find((item) => item.id === billId);
    if (!bill) return;
    if (bill.destinationType === "manual") {
      showToast("Manual bill", "ProwlPay can only auto-pay M-Pesa phone numbers. This bill is a manual tracker.", "info");
      return;
    }
    bill.autoPay = bill.autoPay === false;
    saveCurrentUser();
    renderBills();
    showToast(bill.autoPay ? "Auto-pay enabled" : "Auto-pay paused", `${bill.name} ${bill.autoPay ? "will" : "will not"} be paid automatically.`, "info");
  }

  function deleteBill(billId) {
    const bill = state.user.wallet.bills.find((item) => item.id === billId);
    if (!bill) return;
    if (!window.confirm(`Delete “${bill.name}”? The bills budget will stay in your wallet.`)) {
      return;
    }
    state.user.wallet.bills = state.user.wallet.bills.filter((item) => item.id !== billId);
    saveCurrentUser();
    renderAll();
    showToast("Bill deleted", `${bill.name} was removed.`, "info");
  }

  /* ---------- 20. Goals ---------- */

  function handleGoalSubmit(event) {
    event.preventDefault();
    clearFormError("goal-error");

    const name = $("#goal-name").value.trim();
    const targetResult = amountFrom($("#goal-target"));

    if (name.length < 2) {
      setFormError("goal-error", "Give your goal a name.");
      return;
    }
    if (targetResult.error) {
      setFormError("goal-error", targetResult.error);
      return;
    }

    const editingId = $("#goal-edit-id").value;
    const existingGoal = editingId ? state.user.wallet.goals.find((item) => item.id === editingId) : null;
    if (existingGoal && targetResult.value < Number(existingGoal.saved || 0)) {
      setFormError("goal-error", "The target cannot be lower than the amount already saved.");
      return;
    }
    if (existingGoal) {
      existingGoal.name = name;
      existingGoal.target = targetResult.value;
      existingGoal.targetDate = $("#goal-target-date").value || "";
    } else {
      state.user.wallet.goals.push({
        id: uid("goal"), name, target: targetResult.value, saved: 0,
        targetDate: $("#goal-target-date").value || "", createdAt: new Date().toISOString()
      });
    }

    saveCurrentUser();
    $("#goal-dialog").close();
    renderAll();
    showToast(existingGoal ? "Savings goal updated" : "Savings goal created", existingGoal ? `${name} changes were saved.` : `${name} is ready for its first contribution.`, "success");
  }

  async function handleGoalUnlockSubmit(event) {
    event.preventDefault();
    clearFormError("goal-unlock-error");
    const amount = Number($("#goal-unlock-amount").value);
    const pin = $("#goal-unlock-pin").value.trim();
    if (!Number.isFinite(amount) || amount <= 0) return setFormError("goal-unlock-error", "Enter an amount greater than zero.");
    if (!isPin(pin)) return setFormError("goal-unlock-error", "Enter your 4-digit PIN.");
    const submit = $("#goal-unlock-form button[type='submit']");
    submit.disabled = true;
    try {
      if (!(await ensureBackendAuthToken())) throw new Error("Please log out and log in again to verify your PIN securely.");
      const pinHash = await hashPin(pin);
      const response = await apiFetch("/api/wallet/goals/unlock", { method: "POST", body: { goalId: $("#goal-unlock-id").value, amount, pinHash }, timeoutMs: 12000 });
      if (!response.ok || !response.data?.user) throw new Error(response.data?.error || "Could not unlock savings.");
      state.user = response.data.user;
      const users = loadUsers(); users[state.user.email.toLowerCase()] = state.user; writeUsers(users);
      $("#goal-unlock-dialog").close(); renderAll();
      showToast("Savings unlocked", `${formatMoney(amount)} was moved to your wallet.`, "success");
    } catch (error) {
      setFormError("goal-unlock-error", error.message || "Could not unlock savings.");
    } finally { submit.disabled = false; }
  }

  function handleContributeSubmit(event) {
    event.preventDefault();
    clearFormError("contribute-error");

    const goalId = $("#contribute-goal-id").value;
    const goal = state.user.wallet.goals.find((item) => item.id === goalId);
    if (!goal) return;

    const remaining = round2(Number(goal.target) - Number(goal.saved || 0));
    const amountResult = amountFrom($("#contribute-amount"));
    if (amountResult.error) {
      setFormError("contribute-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    if (amount > state.user.wallet.balance) {
      setFormError("contribute-error", "That is more than your available balance.");
      return;
    }
    if (amount > remaining) {
      setFormError(
        "contribute-error",
        `You only need ${formatMoney(remaining)} to complete this goal.`
      );
      return;
    }

    state.user.wallet.balance = round2(state.user.wallet.balance - amount);
    goal.saved = round2(Number(goal.saved || 0) + amount);

    addTransaction(state.user, {
      type: "savings",
      direction: "internal",
      title: `Savings • ${goal.name}`,
      amount,
      method: "Locked savings",
      category: "Savings transfer",
      note: "Locked inside a savings goal."
    });

    const completed = goal.saved >= goal.target;
    saveCurrentUser();
    $("#contribute-dialog").close();
    renderAll();
    showToast(
      completed ? "Goal reached!" : "Savings locked",
      completed
        ? `${goal.name} can now be moved back to your wallet.`
        : `${formatMoney(amount)} was added to ${goal.name}.`,
      "success"
    );
  }

  function claimGoal(goalId) {
    const goal = state.user.wallet.goals.find((item) => item.id === goalId);
    if (!goal) return;
    if (Number(goal.saved) < Number(goal.target)) return;

    if (
      !window.confirm(
        `Move ${formatMoney(goal.saved)} from “${goal.name}” back to your available balance?`
      )
    ) {
      return;
    }

    const amount = round2(goal.saved);
    state.user.wallet.balance = round2(state.user.wallet.balance + amount);
    state.user.wallet.goals = state.user.wallet.goals.filter((item) => item.id !== goalId);

    addTransaction(state.user, {
      type: "savings",
      direction: "internal",
      title: `Savings goal unlocked • ${goal.name}`,
      amount,
      method: "Savings goal",
      category: "Savings transfer",
      note: "Completed goal moved back to the available balance."
    });

    saveCurrentUser();
    renderAll();
    showToast("Savings unlocked", `${formatMoney(amount)} is back in your wallet.`, "success");
  }

  function deleteGoal(goalId) {
    const goal = state.user.wallet.goals.find((item) => item.id === goalId);
    if (!goal) return;
    if (Number(goal.saved) > 0) {
      showToast("Goal is locked", "Empty goals can be deleted. Move savings first.", "info");
      return;
    }
    if (!window.confirm(`Delete the empty goal “${goal.name}”?`)) return;

    state.user.wallet.goals = state.user.wallet.goals.filter((item) => item.id !== goalId);
    saveCurrentUser();
    renderAll();
    showToast("Goal deleted", `${goal.name} was removed.`, "info");
  }

  /* ---------- 21. Payment methods ---------- */

  function handleMethodSubmit(event) {
    event.preventDefault();
    clearFormError("method-error");

    const meta = METHOD_META.mpesa;
    const detail = $("#method-detail").value.trim();
    const nickname = $("#method-nickname").value.trim();
    const makeDefault = $("#method-default").checked;

    if (detail.length < 4) {
      setFormError("method-error", `Enter a valid ${meta.detailLabel.toLowerCase()}.`);
      return;
    }
    if (!/^[+\d\s()-]{7,20}$/.test(detail) || !isKenyanMpesaPhone(detail)) {
      setFormError("method-error", "Enter a valid M-Pesa phone number.");
      return;
    }
    const methods = state.user.wallet.methods;
    const shouldDefault = makeDefault || methods.length === 0;

    if (shouldDefault) {
      methods.forEach((method) => {
        method.isDefault = false;
      });
    }

    methods.push({
      id: uid("method"),
      type: "mpesa",
      name: nickname || meta.label,
      detail,
      isDefault: shouldDefault
    });

    saveCurrentUser();
    $("#method-dialog").close();
    renderAll();
    showToast("Payment method saved", `${nickname || meta.label} is ready to use.`, "success");
  }

  function setDefaultMethod(methodId) {
    state.user.wallet.methods.forEach((method) => {
      method.isDefault = method.id === methodId;
    });
    saveCurrentUser();
    renderAll();
    showToast("Default updated", "This method will be selected first.", "success");
  }

  function deleteMethod(methodId) {
    const method = state.user.wallet.methods.find((item) => item.id === methodId);
    if (!method) return;
    if (!window.confirm(`Remove ${method.name} from your payment methods?`)) return;

    state.user.wallet.methods = state.user.wallet.methods.filter(
      (item) => item.id !== methodId
    );
    if (state.user.wallet.methods.length && !state.user.wallet.methods.some((item) => item.isDefault)) {
      state.user.wallet.methods[0].isDefault = true;
    }

    saveCurrentUser();
    renderAll();
    showToast("Payment method removed", `${method.name} was disconnected.`, "info");
  }

  /* ---------- 22. Profile, PIN and preferences ---------- */

  function handlePhotoUpload(event) {
    const file = event.target?.files?.[0];
    if (!file || !state.user) return;
    if (!file.type.startsWith("image/")) {
      showToast("Invalid file", "Please choose an image file (PNG, JPG, or WebP).", "error");
      event.target.value = "";
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 192;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

        state.user.avatar = canvas.toDataURL("image/jpeg", 0.82);
        saveCurrentUser();
        renderAll();
        showToast("Profile photo updated", "Your new profile picture has been saved.", "success");
      };
      img.onerror = () => {
        showToast("Upload failed", "Could not read that image. Try another photo.", "error");
      };
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
    event.target.value = "";
  }

  function handlePhotoDelete() {
    if (!state.user || !state.user.avatar) return;
    state.user.avatar = "";
    saveCurrentUser();
    renderAll();
    showToast("Profile photo removed", "Your avatar was reset to your initials.", "info");
  }

  function handleProfileSubmit(event) {
    event.preventDefault();
    clearFormError("profile-error");
    if (guardGuestAction("save profile changes")) return;

    const name = $("#profile-name").value.trim();
    const email = state.user.email.trim().toLowerCase();
    const country = $("#profile-country")?.value || "Kenya";
    const phone = $("#profile-phone")?.value.trim() || "";

    if (name.length < 2) {
      setFormError("profile-error", "Please enter your full name.");
      return;
    }
    if (phone) {
      const phoneErr = validatePhoneStrict(phone, country);
      if (phoneErr) {
        setFormError("profile-error", phoneErr);
        return;
      }
    }

    const users = loadUsers();
    state.user.fullName = name;
    state.user.country = country;
    state.user.phone = phone;
    users[email] = state.user;
    writeUsers(users);

    scheduleBackendSync();
    renderAll();
    showToast("Profile saved", "Your account details were updated.", "success");
  }

  /* ---------- 22b. Change Email & Help Center ---------- */

  let changeEmailOtpTimer = null;

  function openChangeEmailDialog() {
    if (guardGuestAction("change your email address")) return;
    if (!state.user) return;

    const form = $("#change-email-form");
    form?.reset();
    clearFormError("change-email-error");

    const currentInput = $("#change-email-current");
    if (currentInput) currentInput.value = state.user.email || "";

    const isGoogle = String(state.user.authProvider || "").toLowerCase() === "google";
    const googleNote = $("#change-email-google-note");
    if (googleNote) googleNote.hidden = !isGoogle;

    const twoFaOn = securityMeta().email2fa?.enabled === true;
    const otpRow = $("#change-email-otp-row");
    if (otpRow) otpRow.hidden = !twoFaOn;

    const submit = $("#change-email-submit");
    if (submit) {
      submit.disabled = false;
      submit.textContent = "Update email";
    }

    openDialog("change-email-dialog");
  }

  async function handleSendChangeEmailOtp() {
    if (!state.user || state.isGuest) return;
    clearFormError("change-email-error");
    const btn = $("#change-email-send-otp");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Sending...";
    }

    const res = await apiFetch("/api/security/2fa/send-code", {
      method: "POST",
      timeoutMs: 12_000
    });

    if (!res.ok) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Send code";
      }
      setFormError("change-email-error", res.data?.error || "Could not send 2FA code right now.");
      return;
    }

    showToast("Security code sent", `Check ${state.user.email} for your 6-digit verification code.`, "info");
    if (changeEmailOtpTimer) window.clearInterval(changeEmailOtpTimer);
    let left = 30;
    if (btn) btn.textContent = `Resend (${left}s)`;
    changeEmailOtpTimer = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        window.clearInterval(changeEmailOtpTimer);
        changeEmailOtpTimer = null;
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Resend code";
        }
      } else if (btn) {
        btn.textContent = `Resend (${left}s)`;
      }
    }, 1000);
  }

  async function handleChangeEmailSubmit(event) {
    event.preventDefault();
    clearFormError("change-email-error");
    if (guardGuestAction("change your email address")) return;
    if (!state.user) return;

    const oldEmail = state.user.email.trim().toLowerCase();
    const newEmail = ($("#change-email-new")?.value || "").trim().toLowerCase();
    const pin = ($("#change-email-pin")?.value || "").trim();
    const otpCode = ($("#change-email-otp")?.value || "").trim();
    const twoFaOn = securityMeta().email2fa?.enabled === true;

    const emailErr = validateEmailStrict(newEmail);
    if (emailErr) {
      setFormError("change-email-error", emailErr);
      return;
    }
    if (newEmail === oldEmail) {
      setFormError("change-email-error", "Please enter a new email address different from your current one.");
      return;
    }
    if (!isPin(pin)) {
      setFormError("change-email-error", "Enter your current 4-digit PIN to authorize this change.");
      return;
    }
    if (twoFaOn && !/^\d{6}$/.test(otpCode)) {
      setFormError("change-email-error", "Enter the 6-digit 2-Step Verification code from your current email.");
      return;
    }

    const users = loadUsers();
    const conflict = users[newEmail];
    if (conflict && conflict.id !== state.user.id) {
      setFormError("change-email-error", "Another wallet on this device already uses that email.");
      return;
    }

    const submit = $("#change-email-submit");
    if (submit) {
      submit.disabled = true;
      submit.textContent = "Updating...";
    }

    try {
      const pinHash = await hashPin(pin);
      if (state.user.pinHash && pinHash !== state.user.pinHash) {
        setFormError("change-email-error", "Your 4-digit PIN is not correct.");
        return;
      }

      const res = await apiFetch("/api/wallet/change-email", {
        method: "POST",
        body: { newEmail, pinHash, ...(twoFaOn ? { otpCode } : {}) },
        timeoutMs: 14_000
      });

      if (!res.ok && !res.networkError) {
        if (res.data?.requireOtp) {
          const otpRow = $("#change-email-otp-row");
          if (otpRow) otpRow.hidden = false;
        }
        setFormError("change-email-error", res.data?.error || "Could not update email address.");
        return;
      }

      // If a active Supabase OAuth user token is cached in browser storage, trigger updateUser too
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i) || "";
          if (k.startsWith("sb-") && k.endsWith("-auth-token")) {
            const parsed = JSON.parse(localStorage.getItem(k) || "{}");
            const sbToken = parsed?.access_token;
            if (sbToken) {
              await fetch(`${SUPABASE_URL}/auth/v1/user`, {
                method: "PUT",
                headers: {
                  apikey: SUPABASE_PUBLISHABLE_KEY,
                  Authorization: `Bearer ${sbToken}`,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({ email: newEmail })
              }).catch(() => {});
            }
          }
        }
      } catch {}

      if (res.ok && res.data?.user) {
        state.user = res.data.user;
        if (res.data.token) saveAuthToken(res.data.token);
      } else {
        state.user.email = newEmail;
      }

      delete users[oldEmail];
      users[newEmail] = state.user;
      writeUsers(users);
      saveSession(newEmail);

      $("#change-email-dialog")?.close();
      renderAll();
      showToast(
        "Email updated",
        res.data?.message || `Your Monte Wallet email is now ${newEmail}.`,
        "success"
      );
    } finally {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Update email";
      }
    }
  }

  function renderHelp() {
    filterHelpFaqs();
  }

  function filterHelpFaqs() {
    const query = ($("#help-faq-search")?.value || "").trim().toLowerCase();
    const cat = state.helpCategory || "all";
    const items = $$("#help-faq-list .faq-item");
    let visible = 0;

    items.forEach((item) => {
      const itemCat = item.dataset.faqCat || "all";
      const catMatch = cat === "all" || itemCat === cat;
      const textMatch = !query || item.textContent.toLowerCase().includes(query);
      const show = catMatch && textMatch;
      item.hidden = !show;
      if (show) {
        visible += 1;
        if (query) item.open = true;
      }
    });

    const emptyNote = $("#help-faq-empty");
    if (emptyNote) emptyNote.hidden = visible > 0;
  }

  async function handleSupportSubmit(event) {
    event.preventDefault();
    clearFormError("help-support-error");

    const category = $("#help-support-category")?.value || "General";
    const reference = ($("#help-support-ref")?.value || "").trim();
    const message = ($("#help-support-message")?.value || "").trim();

    if (message.length < 8) {
      setFormError("help-support-error", "Please enter at least a short sentence describing how we can help.");
      return;
    }

    const submit = $("#help-support-submit");
    if (submit) {
      submit.disabled = true;
      submit.textContent = "Sending...";
    }

    try {
      const email = state.isGuest || !state.user?.email ? "samuelnzunga405@gmail.com" : state.user.email;
      const name = state.user?.fullName || "Monte Wallet User";
      const res = await apiFetch("/api/support/ticket", {
        method: "POST",
        body: { email, name, category, reference, message },
        timeoutMs: 12_000
      });

      if (res.ok && res.data?.ok) {
        $("#help-support-form")?.reset();
        showToast(
          "Support request sent",
          `Ticket ${res.data.ticketId || "received"} logged — we'll reply to ${email}.`,
          "success"
        );
        return;
      }

      // Graceful mailto fallback if offline or Brevo unavailable
      const subject = encodeURIComponent(`Monte Wallet Support: ${category}${reference ? ` (${reference})` : ""}`);
      const body = encodeURIComponent(`Account: ${name} (${email})\nReference: ${reference || "—"}\n\n${message}`);
      window.open(`mailto:samuelnzunga405@gmail.com?subject=${subject}&body=${body}`, "_blank", "noopener");
      $("#help-support-form")?.reset();
      showToast("Opened email draft", "Your message is ready to send in your email app.", "info");
    } finally {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Send message";
      }
    }
  }

  async function handlePinSubmit(event) {
    event.preventDefault();
    clearFormError("pin-error");
    if (guardGuestAction("update your transaction PIN")) return;

    const currentPin = $("#current-pin").value.trim();
    const newPin = $("#new-pin").value.trim();
    const confirmPin = $("#confirm-pin").value.trim();
    const submit = $("#pin-form button[type='submit']");

    if (!isPin(currentPin)) {
      setFormError("pin-error", "Enter your current 4-digit PIN.");
      return;
    }
    if (!isPin(newPin)) {
      setFormError("pin-error", "Your new PIN must be exactly 4 digits.");
      return;
    }
    if (newPin !== confirmPin) {
      setFormError("pin-error", "The new PINs do not match.");
      return;
    }

    submit.disabled = true;
    submit.textContent = "Updating...";

    try {
      const currentHash = await hashPin(currentPin);
      if (currentHash !== state.user.pinHash) {
        setFormError("pin-error", "Your current PIN is not correct.");
        return;
      }

      state.user.pinHash = await hashPin(newPin);
      saveCurrentUser();
      $("#pin-form").reset();
      showToast("PIN updated", "Use your new PIN for future withdrawals.", "success");
    } catch (error) {
      console.error(error);
      setFormError("pin-error", "Could not update the PIN. Please try again.");
    } finally {
      submit.disabled = false;
      submit.textContent = "Update PIN";
    }
  }

  function handlePreferencesSubmit(event) {
    event.preventDefault();
    clearFormError("prefs-error");

    const currency = $("#currency-select").value;
    const threshold = Number($("#low-balance-input").value);
    const autoSavePercent = Number($("#settings-autosave-percent").value);
    const alertsEnabled = $("#alerts-toggle").checked;
    const autoLockMinutes = Number($("#auto-lock-minutes").value);
    const roundUpEnabled = $("#roundup-enabled").checked;
    const roundUpStep = Number($("#roundup-step").value);
    const roundUpGoalId = $("#roundup-goal").value;

    if (!CURRENCIES[currency]) {
      setFormError("prefs-error", "Choose a supported currency display.");
      return;
    }
    if (!Number.isFinite(threshold) || threshold < 0) {
      setFormError("prefs-error", "Enter a low-balance threshold of zero or more.");
      return;
    }
    if (!Number.isInteger(autoSavePercent) || autoSavePercent < 0 || autoSavePercent > 50) {
      setFormError("prefs-error", "Auto-Save percentage must be a whole number from 0 to 50.");
      return;
    }
    if (![0, 1, 5, 15].includes(autoLockMinutes)) return setFormError("prefs-error", "Choose a supported auto-lock time.");
    if (roundUpEnabled && !roundUpGoalId) return setFormError("prefs-error", "Choose a savings goal for Round-Up Auto-Save.");
    if (roundUpEnabled && !state.user.wallet.goals.some((goal) => goal.id === roundUpGoalId)) return setFormError("prefs-error", "Choose an existing savings goal for Round-Up Auto-Save.");

    state.user.wallet.currency = currency;
    state.user.wallet.lowBalanceThreshold = round2(threshold);
    state.user.wallet.alertsEnabled = alertsEnabled;
    state.user.wallet.autoSavePercent = autoSavePercent;
    state.user.wallet.autoLockMinutes = autoLockMinutes;
    state.user.wallet.roundUpSavings = { enabled: roundUpEnabled, step: [50, 100].includes(roundUpStep) ? roundUpStep : 50, goalId: roundUpGoalId };
    state.user.wallet.emailAlerts = Object.fromEntries($$('[data-email-alert]').map((input) => [input.dataset.emailAlert, input.checked]));

    saveCurrentUser();
    renderAll();
    showToast("Settings saved", "Your wallet preferences were updated.", "success");
  }

  /* ---------- 23. Receipts ---------- */

  function receiptKes(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function receiptStatusTone(status) {
    const value = String(status || "").toLowerCase();
    if (/fail|reject|cancel|declin/.test(value)) return "failed";
    if (/pend|process|wait|initiated|pending/.test(value)) return "pending";
    return "completed";
  }

  function receiptStatusLabel(status) {
    const value = String(status || "Completed").trim();
    return value ? value.charAt(0).toUpperCase() + value.slice(1).toLowerCase() : "Completed";
  }

  function buildReceiptCardHtml({
    typeLabel,
    status,
    sign,
    amountText,
    title,
    reference,
    dateText,
    method,
    details = [],
    accountName = "",
    accountSub = "",
    note = "",
    methodBadge = "",
    generatedAt = ""
  }) {
    const tone = receiptStatusTone(status);
    const badgeIcon = tone === "completed" ? icon("check") : tone === "failed" ? icon("alert") : "";
    const rows = [
      ["Description", title],
      ["Reference", reference],
      ["Date & Time", dateText],
      ["Payment method", method, methodBadge],
      ...details,
      ...(accountName ? [["Account", accountSub ? `${accountName} · ${accountSub}` : accountName]] : []),
      ...(note ? [["Note", note]] : [])
    ];
    return `
      <article class="receipt-paper">
        <header class="receipt-head">
          <img class="receipt-logo" src="logo-icon.png" alt="Monte Wallet" />
          <div class="receipt-head-text">
            <strong>Monte Wallet</strong>
            <span>Official Transaction Receipt</span>
          </div>
          <span class="receipt-badge is-${tone}">${badgeIcon}${escapeHtml(receiptStatusLabel(status))}</span>
        </header>
        <div class="receipt-hero">
          <span class="receipt-pill">${escapeHtml(typeLabel || "Transaction")}</span>
          <strong class="receipt-hero-amount ${tone === "failed" ? "is-negative" : ""}">${escapeHtml(sign)}${escapeHtml(amountText)}</strong>
        </div>
        <div class="receipt-details">
          ${rows
            .map(
              ([label, value, badge]) => `
            <div class="receipt-line"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}${badge || ""}</strong></div>`
            )
            .join("")}
        </div>
        <footer class="receipt-footer">
          Monte Wallet official transaction receipt.<br />
          Generated ${escapeHtml(generatedAt || formatDateTime(new Date().toISOString()))}.
        </footer>
      </article>`;
  }

  function openReceipt(transactionId) {
    const transaction = findReceiptTransaction(transactionId);
    if (!transaction) return;
    const receipt = normalizeReceiptTransaction(transaction);
    const transactions = state.user?.wallet?.transactions || [];
    const type = receipt.type;
    const amount = receipt.amount;
    const fee = receipt.fee;
    const autoSave = (type.includes("deposit") || type === "stk" || type.includes("topup")) && transaction.prowlpayReference
      ? transactions.find((item) => item.autoSaveDepositReference === transaction.prowlpayReference)
      : null;
    const autoSaveAmount = receiptKes(transaction.autoSaved ?? transaction.autoSaveAmount ?? autoSave?.amount, receipt.autoSaved);
    const autoSavePercent = receiptKes(transaction.autoSavePercent ?? autoSave?.autoSavePercent);
    const netAmount = receipt.netAmount;
    const total = receiptKes(transaction.totalDeducted ?? transaction.totalCharged, transaction.direction === "out" ? amount + fee : amount);
    const title = receipt.title;
    const reference = receipt.reference || "-";

    state.selectedReceiptId = receipt.lookupKey;
    const direction = receipt.direction;
    const sign = direction === "in" ? "+" : direction === "out" ? "−" : "";

    $("#receipt-content").innerHTML = buildReceiptCardHtml({
      typeLabel: TYPE_LABELS[type] || title,
      status: receipt.status,
      sign,
      amountText: formatMoney(amount),
      title,
      reference,
      dateText: formatDateTime(receipt.date),
      method: receipt.method,
      details: [
        ["Service fee", formatMoney(fee)],
        [transaction.direction === "out" ? "Total deducted" : "Total charged", formatMoney(total)],
        ["Net amount", formatMoney(netAmount)],
        ...((type.includes("deposit") || type === "stk" || type.includes("topup"))
          ? [
              [`Auto-Saved (${autoSavePercent}%)`, formatMoney(autoSaveAmount)],
              ["Available from deposit", formatMoney(Math.max(0, amount - autoSaveAmount))]
            ]
          : [])
      ],
      accountName: state.user?.fullName || "Wallet holder",
      accountSub: state.user?.email || "",
      note: receipt.note,
      methodBadge: isMpesaLabel(receipt.method) ? mpesaBadgeHtml("mpesa-badge-sm") : ""
    });

    openDialog("receipt-dialog");
  }

  function receiptShareUrl(transaction) {
    const ref = String(transaction?.reference || transaction?.id || "").trim();
    if (!ref) return "";
    return `${window.location.origin}${window.location.pathname}?receipt=${encodeURIComponent(ref)}`;
  }

  async function shareCurrentReceipt() {
    const tx = findReceiptTransaction(state.selectedReceiptId);
    if (!tx) return;
    const receipt = normalizeReceiptTransaction(tx);
    const amount = receipt.amount;
    const sign = receipt.direction === "in" ? "+" : receipt.direction === "out" ? "−" : "";
    const url = receiptShareUrl(tx);
    const text = `Monte Wallet Receipt (${sign}${formatMoney(amount)} · ${receiptStatusLabel(receipt.status)}): ${url}`;
    const markCopied = () => {
      const shareButton = $("#share-receipt");
      if (shareButton) {
        const original = shareButton.dataset.originalText || shareButton.textContent;
        shareButton.dataset.originalText = original;
        shareButton.textContent = "✓ Copied!";
        window.clearTimeout(shareButton._copiedTimer);
        shareButton._copiedTimer = window.setTimeout(() => { shareButton.textContent = original; }, 2000);
      }
    };
    try {
      if (navigator.share && url) {
        await navigator.share({ title: "Monte Wallet Receipt", text, url });
        return;
      }
    } catch (error) {
      if (error?.name === "AbortError") return;
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard is unavailable");
      await navigator.clipboard.writeText(text);
      markCopied();
      showToast("Receipt link copied!", "Ready to paste in WhatsApp or any chat.", "success");
      return;
    } catch {
      // fall through to WhatsApp
    }
    if (url) {
      try {
        window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
        showToast("Opening WhatsApp", "Your receipt link is ready to share.", "success");
        return;
      } catch { /* ignore */ }
    }
    showToast("Could not share receipt", "Allow clipboard access or download the PDF instead.", "error");
  }

  /* ---------- Monte Virtual Card preview ---------- */

  function virtualCardDetails() {
    const method = getDefaultMpesaMethod();
    const phone = method?.detail || state.user?.phone || "No M-Pesa number linked";
    const expiryDate = new Date();
    expiryDate.setFullYear(expiryDate.getFullYear() + 3);
    const expiry = `${String(expiryDate.getMonth() + 1).padStart(2, "0")}/${String(expiryDate.getFullYear() % 100).padStart(2, "0")}`;
    return {
      holder: state.isGuest ? "Guest Explorer" : (state.user?.fullName || "Monte Wallet User"),
      phone,
      number: state.virtualCardRevealed ? "0000 0000 0000 4829" : "•••• •••• •••• 4829",
      expiry: state.virtualCardRevealed ? expiry : "••/••",
      cvv: state.virtualCardRevealed ? "000" : "•••",
      expiryFull: expiry,
      frozen: Boolean(state.virtualCardFrozen)
    };
  }

  function virtualCardStorageKey() {
    return `monte-wallet-virtual-card-frozen:${state.user?.id || state.user?.email || "guest"}`;
  }

  function renderVirtualCard() {
    const details = virtualCardDetails();
    if (!$("#virtual-card-shell")) return;
    $("#virtual-card-holder").textContent = details.holder;
    $("#virtual-card-number").textContent = details.number;
    $("#virtual-card-expiry").textContent = details.expiry;
    $("#virtual-card-cvv").textContent = details.cvv;
    $("#virtual-card-funding").textContent = details.phone;
    $("#virtual-card-status").textContent = details.frozen ? "Frozen" : "Active";
    $("#virtual-card-front-state").hidden = !details.frozen;
    $("#virtual-card-shell").classList.toggle("is-frozen", details.frozen);
    const reveal = $("#virtual-card-reveal");
    reveal.textContent = state.virtualCardRevealed ? "Hide details" : "Show details";
    reveal.setAttribute("aria-pressed", String(state.virtualCardRevealed));
    const freeze = $("#virtual-card-freeze");
    freeze.textContent = details.frozen ? "Unfreeze Card" : "Freeze Card";
    freeze.setAttribute("aria-pressed", String(details.frozen));
  }

  function openVirtualCardDialog() {
    state.virtualCardRevealed = false;
    state.pendingVirtualCardCopy = "";
    try { state.virtualCardFrozen = localStorage.getItem(virtualCardStorageKey()) === "true"; } catch { /* Storage may be disabled. */ }
    setVirtualCardFace(false);
    renderVirtualCard();
    openDialog("virtual-card-dialog");
  }

  function setVirtualCardFace(flipped) {
    const shell = $("#virtual-card-shell");
    if (!shell) return;
    shell.classList.toggle("is-flipped", flipped);
    $("#virtual-card-front")?.setAttribute("aria-hidden", String(flipped));
    $("#virtual-card-back")?.setAttribute("aria-hidden", String(!flipped));
    if ($("#virtual-card-front")) $("#virtual-card-front").inert = flipped;
    if ($("#virtual-card-back")) $("#virtual-card-back").inert = !flipped;
    const button = $("#virtual-card-flip");
    if (button) { button.textContent = flipped ? "Show front" : "Flip card"; button.setAttribute("aria-pressed", String(flipped)); }
  }

  function toggleVirtualCardReveal() {
    if (isWalletFrozen()) {
      showToast("Wallet frozen", "Unfreeze your wallet in Security settings to reveal card details.", "error");
      return;
    }
    if (state.virtualCardRevealed) {
      state.virtualCardRevealed = false;
      renderVirtualCard();
      return;
    }
    if (state.isGuest || !state.user?.pinHash) {
      state.virtualCardRevealed = true;
      renderVirtualCard();
      return;
    }
    clearFormError("virtual-card-pin-error");
    $("#virtual-card-pin-form")?.reset();
    openDialog("virtual-card-pin-dialog");
  }

  async function handleVirtualCardPinSubmit(event) {
    event.preventDefault();
    clearFormError("virtual-card-pin-error");
    const pin = $("#virtual-card-pin")?.value.trim() || "";
    if (!isPin(pin)) { setFormError("virtual-card-pin-error", "Enter your 4-digit PIN."); return; }
    const submit = $("#virtual-card-pin-submit");
    submit.disabled = true;
    try {
      const pinHash = await hashPin(pin);
      await ensureBackendAuthToken();
      const result = await apiFetch("/api/wallet/verify-pin", { method: "POST", body: { pinHash }, timeoutMs: 8000 });
      const verified = result.ok && result.data?.ok;
      const localFallback = result.networkError && pinHash === state.user?.pinHash;
      if (!verified && !localFallback) { setFormError("virtual-card-pin-error", result.data?.error || "That PIN is not correct."); return; }
      state.virtualCardRevealed = true;
      renderVirtualCard();
      $("#virtual-card-pin-dialog")?.close();
      const pending = state.pendingVirtualCardCopy;
      state.pendingVirtualCardCopy = "";
      if (pending) await copyVirtualCardDetail(pending);
    } catch (error) {
      console.error("Virtual card PIN verification failed:", error);
      setFormError("virtual-card-pin-error", "Could not verify your PIN. Try again.");
    } finally { submit.disabled = false; }
  }

  function toggleVirtualCardFreeze() {
    state.virtualCardFrozen = !state.virtualCardFrozen;
    try { localStorage.setItem(virtualCardStorageKey(), String(state.virtualCardFrozen)); } catch { /* Visual preview still updates for this session. */ }
    renderVirtualCard();
    showToast(state.virtualCardFrozen ? "Preview card frozen" : "Preview card active", "This preview state does not control live payments.", "success");
  }

  async function copyVirtualCardDetail(kind) {
    if (isWalletFrozen()) {
      showToast("Wallet frozen", "Unfreeze your wallet in Security settings to reveal card details.", "error");
      return;
    }
    if (!state.virtualCardRevealed) {
      state.pendingVirtualCardCopy = kind;
      if (state.isGuest || !state.user?.pinHash) {
        state.virtualCardRevealed = true;
        renderVirtualCard();
        state.pendingVirtualCardCopy = "";
        return copyVirtualCardDetail(kind);
      }
      else { clearFormError("virtual-card-pin-error"); $("#virtual-card-pin-form")?.reset(); openDialog("virtual-card-pin-dialog"); }
      return;
    }
    const details = virtualCardDetails();
    const value = kind === "number" ? details.number : kind === "expiry" ? details.expiryFull : kind === "cvv" ? "000" : "";
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else {
        const input = document.createElement("textarea"); input.value = value; input.style.position = "fixed"; input.style.opacity = "0"; document.body.append(input); input.select();
        const copied = document.execCommand("copy"); input.remove(); if (!copied) throw new Error("Clipboard unavailable");
      }
      showToast("Copied!", `${kind === "number" ? "Card number" : kind === "expiry" ? "Expiry" : "CVV"} copied. Preview only; not valid for live checkouts.`, "success");
    } catch { showToast("Could not copy", "Allow clipboard access and try again.", "error"); }
  }

  function drawVirtualCardCanvas() {
    const canvas = document.createElement("canvas");
    canvas.width = 1200; canvas.height = 1660;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is unavailable");
    const details = virtualCardDetails();
    const roundedRect = (x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
    const drawCard = (y, back = false) => {
      const gradient = ctx.createLinearGradient(40, y, 1120, y + 690);
      gradient.addColorStop(0, details.frozen ? "#283b35" : "#0b5d43"); gradient.addColorStop(.55, "#071b18"); gradient.addColorStop(1, "#112b26");
      roundedRect(40, y, 1120, 700, 46); ctx.fillStyle = gradient; ctx.fill();
      ctx.save(); roundedRect(40, y, 1120, 700, 46); ctx.clip();
      ctx.strokeStyle = "rgba(255,255,255,.14)"; ctx.lineWidth = 2; ctx.strokeRect(42, y + 2, 1116, 696);
      ctx.fillStyle = "rgba(255,255,255,.05)"; ctx.beginPath(); ctx.ellipse(340, y + 10, 560, 250, -.18, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      const logo = $("#virtual-card-logo");
      if (!back && logo?.complete && logo.naturalWidth) ctx.drawImage(logo, 100, y + 48, 52, 52);
      ctx.fillStyle = "#e9f2ed"; ctx.font = "bold 36px Arial"; ctx.fillText("MONTE WALLET", 164, y + 92);
      ctx.fillStyle = "#b9d56a"; ctx.font = "bold 22px Arial"; ctx.fillText("PREVIEW CARD · NOT FOR LIVE PAYMENTS", 100, y + 132);
      if (!back) {
        roundedRect(106, y + 210, 100, 76, 14); ctx.fillStyle = "#d7bd72"; ctx.fill();
        ctx.strokeStyle = "rgba(32,46,35,.55)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(156, y + 211); ctx.lineTo(156, y + 285); ctx.moveTo(106, y + 248); ctx.lineTo(206, y + 248); ctx.stroke();
        ctx.fillStyle = "#f1f5ee"; ctx.font = "44px monospace"; ctx.fillText(details.number, 100, y + 414);
        ctx.fillStyle = "#aabdb3"; ctx.font = "18px Arial"; ctx.fillText("CARDHOLDER NAME", 100, y + 520); ctx.fillText("EXPIRY", 850, y + 520);
        ctx.fillStyle = "#fff"; ctx.font = "bold 28px Arial"; ctx.fillText(details.holder.slice(0, 28), 100, y + 568); ctx.fillText(details.expiry, 850, y + 568);
      } else {
        ctx.fillStyle = "#020807"; ctx.fillRect(40, y + 158, 1120, 116);
        ctx.fillStyle = "#e5e8e2"; ctx.fillRect(108, y + 324, 770, 90); ctx.fillStyle = "#435148"; ctx.font = "italic 22px Arial"; ctx.fillText("MONTE PREVIEW", 136, y + 380);
        ctx.fillStyle = "#b6c8be"; ctx.font = "18px Arial"; ctx.fillText("CVV", 920, y + 324); ctx.fillStyle = "#fff"; ctx.font = "bold 32px monospace"; ctx.fillText(details.cvv, 920, y + 372);
        ctx.fillStyle = "#b6c8be"; ctx.font = "18px Arial"; ctx.fillText("M-PESA FUNDING SOURCE", 108, y + 510); ctx.fillText("CARD STATUS", 760, y + 510);
        ctx.fillStyle = "#fff"; ctx.font = "bold 25px Arial"; ctx.fillText(details.phone.slice(0, 30), 108, y + 554); ctx.fillText(details.frozen ? "FROZEN" : "ACTIVE", 760, y + 554);
      }
      if (details.frozen) { ctx.fillStyle = "#ffc95b"; ctx.font = "bold 28px Arial"; ctx.fillText("FROZEN", 930, y + 90); }
    };
    ctx.fillStyle = "#f3f6f2"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#123b2e"; ctx.font = "bold 32px Arial"; ctx.fillText("MONTE VIRTUAL CARD · PREVIEW ONLY", 50, 58);
    drawCard(100, false); drawCard(860, true);
    ctx.fillStyle = "#53645c"; ctx.font = "20px Arial"; ctx.fillText(`Created ${new Date().toLocaleDateString()}`, 52, 1610);
    return canvas;
  }

  function makeImagePdfBlob(canvas) {
    const data = canvas.toDataURL("image/jpeg", .92).split(",")[1];
    const jpeg = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const encoder = new TextEncoder();
    const chunks = [];
    const pushText = (text) => chunks.push(encoder.encode(text));
    const objects = [];
    objects.push("<< /Type /Catalog /Pages 2 0 R >>");
    objects.push("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>");
    objects.push(null);
    const content = "q 595 0 0 842 0 0 cm /Im0 Do Q";
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    let offset = encoder.encode("%PDF-1.4\n").length; pushText("%PDF-1.4\n");
    const offsets = [0];
    for (let i = 0; i < objects.length; i++) {
      offsets.push(offset);
      if (i === 3) {
        const prefix = encoder.encode(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
        const suffix = encoder.encode("\nendstream\nendobj\n"); chunks.push(prefix, jpeg, suffix); offset += prefix.length + jpeg.length + suffix.length;
      } else {
        const bytes = encoder.encode(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`); chunks.push(bytes); offset += bytes.length;
      }
    }
    const xrefOffset = offset;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    offsets.slice(1).forEach((item) => { xref += `${String(item).padStart(10, "0")} 00000 n \n`; });
    xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
    pushText(xref);
    return new Blob(chunks, { type: "application/pdf" });
  }

  function downloadVirtualCard(type) {
    try {
      const canvas = drawVirtualCardCanvas();
      const blob = type === "pdf" ? makeImagePdfBlob(canvas) : null;
      const url = blob ? URL.createObjectURL(blob) : canvas.toDataURL("image/png");
      const link = document.createElement("a"); link.href = url; link.download = type === "pdf" ? "monte-virtual-card.pdf" : "monte-virtual-card.png";
      document.body.append(link); link.click(); link.remove();
      if (blob) window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast("Virtual card downloaded", `Your preview card ${type.toUpperCase()} is ready.`, "success");
    } catch (error) {
      console.error("Virtual card export failed:", error);
      showToast("Download unavailable", "Your browser could not create this preview file. Try another browser.", "error");
    }
  }

  function sanitizePdfText(value) {
    return String(value ?? "")
      .replace(/[^\x20-\x7E]/g, " ")
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");
  }

  function buildReceiptPdfBlob(transaction = {}, user = {}) {
    transaction = transaction || {};
    user = user || {};
    const receipt = normalizeReceiptTransaction(transaction);
    const transactionType = receipt.type;
    const direction = receipt.direction;
    const sign = direction === "in" ? "+" : direction === "out" ? "-" : "";
    const amount = receipt.amount;
    const fee = receipt.fee;
    let autoSaved = receipt.autoSaved;
    const totalDeducted = receiptKes(transaction.totalDeducted ?? transaction.totalCharged, direction === "out" ? amount + fee : amount);
    const title = receipt.title;
    const reference = receipt.reference || "-";
    const paymentMethod = receipt.method;
    const note = receipt.note;
    const transactionDate = receipt.date;
    const amountText = `${sign}${formatMoney(amount)}`;

    const ops = [];
    // Dark green header banner
    ops.push("0.051 0.231 0.180 rg 0 742 595 100 re f");
    // Gold accent stripe
    ops.push("0.914 0.722 0.239 rg 0 738 595 4 re f");
    // Header text
    ops.push("BT /F2 22 Tf 1 1 1 rg 48 796 Td (MONTE WALLET) Tj ET");
    ops.push("BT /F1 11 Tf 0.85 0.95 0.88 rg 48 774 Td (OFFICIAL TRANSACTION RECEIPT) Tj ET");
    ops.push(
      `BT /F2 11 Tf 0.79 0.95 0.42 rg 420 796 Td (${sanitizePdfText(
        String(transaction.status || "COMPLETED").toUpperCase()
      )}) Tj ET`
    );

    // Amount highlight box
    ops.push("0.95 0.97 0.96 rg 48 636 499 76 re f");
    ops.push("0.82 0.88 0.85 RG 1 w 48 636 499 76 re S");
    ops.push(
      `BT /F1 10 Tf 0.35 0.45 0.41 rg 66 690 Td (${sanitizePdfText(
        TYPE_LABELS[transactionType] || "Wallet transaction"
      )}) Tj ET`
    );
    ops.push(`BT /F2 24 Tf 0.07 0.14 0.12 rg 66 656 Td (${sanitizePdfText(amountText)}) Tj ET`);

    // Details rows
    const autoSave = (transactionType.includes("deposit") || transactionType === "stk" || transactionType.includes("topup")) && transaction.prowlpayReference
      ? (user.wallet?.transactions || []).find((item) => item.autoSaveDepositReference === transaction.prowlpayReference)
      : null;
    autoSaved = receiptKes(transaction.autoSaved ?? transaction.autoSaveAmount ?? autoSave?.amount, receipt.autoSaved);
    const netAmount = receipt.netAmount;
    const rows = [
      ["Description", title],
      ["Reference", reference],
      ["Date & Time", formatDateTime(transactionDate)],
      ["Payment Method", paymentMethod],
      ["Status", transaction.status || "Completed"],
      ["Account Holder", user.fullName || "-"],
      ["Email", user.email || "-"],
      ["Phone", user.phone || "-"],
      ["Country", user.country || "Kenya"],
      ["Service Fee", formatMoney(fee)],
      [direction === "out" ? "Total Deducted" : "Total Charged", formatMoney(totalDeducted)],
      ["Net Amount", formatMoney(netAmount)],
      ...((transactionType.includes("deposit") || transactionType === "stk" || transactionType.includes("topup"))
        ? [[`Auto-Saved (${receiptKes(transaction.autoSavePercent ?? autoSave?.autoSavePercent)}%)`, formatMoney(receiptKes(transaction.autoSaved ?? transaction.autoSaveAmount ?? autoSave?.amount))], ["Available from Deposit", formatMoney(Math.max(0, amount - autoSaved))]]
        : []),
      ["Note", note || "-"]
    ];

    let y = 594;
    for (const [label, val] of rows) {
      ops.push(`BT /F1 10 Tf 0.42 0.49 0.46 rg 48 ${y} Td (${sanitizePdfText(label)}) Tj ET`);
      ops.push(`BT /F2 10.5 Tf 0.08 0.14 0.12 rg 185 ${y} Td (${sanitizePdfText(val).slice(0, 68)}) Tj ET`);
      ops.push(`0.90 0.91 0.89 RG 0.5 w 48 ${y - 12} m 547 ${y - 12} l S`);
      y -= 34;
    }

    // Footer
    ops.push(
      `BT /F1 9 Tf 0.45 0.50 0.48 rg 48 110 Td (${sanitizePdfText(
        `Generated by Monte Wallet on ${formatDateTime(new Date().toISOString())}`
      )}) Tj ET`
    );
    ops.push(
      "BT /F1 9 Tf 0.45 0.50 0.48 rg 48 94 Td (https://monte-gg.github.io/monte-wallet-/) Tj ET"
    );

    const stream = ops.join("\n");
    const objects = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
      "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
      "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
      `6 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`
    ];

    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    for (const obj of objects) {
      offsets.push(pdf.length);
      pdf += obj;
    }
    const xrefPos = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i += 1) {
      pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;

    return new Blob([pdf], { type: "application/pdf" });
  }

  function buildMonthlyStatementPdfBlob(user, month) {
    const [year, monthNumber] = month.split("-").map(Number);
    const label = new Date(year, monthNumber - 1, 1).toLocaleDateString("en-KE", { month: "long", year: "numeric" });
    const transactions = [...(user.wallet.transactions || [])]
      .filter((tx) => monthKey(new Date(tx.date)) === month)
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    const totalIn = transactions.filter((tx) => tx.direction === "in").reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
    const totalOut = transactions.filter((tx) => tx.direction === "out").reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
    const totalSaved = transactions.filter((tx) => tx.type === "savings").reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
    const pages = [];
    const pageSize = 20;
    const chunks = [];
    for (let i = 0; i < transactions.length; i += pageSize) chunks.push(transactions.slice(i, i + pageSize));
    if (!chunks.length) chunks.push([]);
    chunks.forEach((rows, pageIndex) => {
      const ops = ["0.051 0.231 0.180 rg 0 742 595 100 re f", "0.79 0.95 0.42 rg 0 738 595 4 re f",
        "BT /F2 22 Tf 1 1 1 rg 48 796 Td (MONTE WALLET) Tj ET",
        `BT /F1 11 Tf 0.85 0.95 0.88 rg 48 774 Td (MONTHLY STATEMENT - ${sanitizePdfText(label).toUpperCase()}) Tj ET`,
        `BT /F2 12 Tf 0.08 0.14 0.12 rg 48 704 Td (${sanitizePdfText(user.fullName || "Wallet holder")}) Tj ET`,
        `BT /F1 10 Tf 0.35 0.45 0.41 rg 48 686 Td (${sanitizePdfText(user.email || "")}) Tj ET`];
      if (pageIndex === 0) {
        ops.push("0.95 0.97 0.96 rg 48 616 499 52 re f", "0.82 0.88 0.85 RG 1 w 48 616 499 52 re S",
          `BT /F2 10 Tf 0.07 0.14 0.12 rg 62 646 Td (TOTAL IN: KSH. ${totalIn.toFixed(2)}) Tj ET`,
          `BT /F2 10 Tf 0.07 0.14 0.12 rg 230 646 Td (TOTAL OUT: KSH. ${totalOut.toFixed(2)}) Tj ET`,
          `BT /F2 10 Tf 0.07 0.14 0.12 rg 395 646 Td (SAVED: KSH. ${totalSaved.toFixed(2)}) Tj ET`);
      }
      let y = pageIndex === 0 ? 588 : 650;
      ops.push(`BT /F2 9 Tf 0.35 0.45 0.41 rg 48 ${y} Td (DATE / REFERENCE) Tj ET`, `BT /F2 9 Tf 0.35 0.45 0.41 rg 280 ${y} Td (DETAIL) Tj ET`, `BT /F2 9 Tf 0.35 0.45 0.41 rg 500 ${y} Td (KSH.) Tj ET`);
      y -= 22;
      for (const tx of rows) {
        const signed = tx.direction === "in" ? "+" : tx.direction === "out" ? "-" : "";
        const date = new Date(tx.date).toLocaleDateString("en-KE");
        ops.push(`BT /F1 8 Tf 0.08 0.14 0.12 rg 48 ${y} Td (${sanitizePdfText(`${date} ${tx.reference || ""}`).slice(0, 34)}) Tj ET`);
        ops.push(`BT /F1 8 Tf 0.08 0.14 0.12 rg 280 ${y} Td (${sanitizePdfText(tx.title || TYPE_LABELS[tx.type] || "Transaction").slice(0, 32)}) Tj ET`);
        ops.push(`BT /F1 8 Tf 0.08 0.14 0.12 rg 500 ${y} Td (${signed}${Number(tx.amount || 0).toFixed(2)}) Tj ET`);
        ops.push(`0.90 0.91 0.89 RG 0.4 w 48 ${y - 7} m 547 ${y - 7} l S`);
        y -= 27;
      }
      ops.push(`BT /F1 8 Tf 0.45 0.50 0.48 rg 48 40 Td (Page ${pageIndex + 1} of ${chunks.length} - Generated by Monte Wallet) Tj ET`);
      pages.push(ops.join("\n"));
    });
    const objects = ["1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "", "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n", "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n"];
    const kids = [];
    pages.forEach((stream, index) => {
      const pageId = 5 + index * 2;
      const contentId = pageId + 1;
      kids.push(`${pageId} 0 R`);
      objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`);
      objects.push(`${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`);
    });
    objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages.length} >>\nendobj\n`;
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    objects.forEach((obj) => { offsets.push(pdf.length); pdf += obj; });
    const xrefPos = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i += 1) pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
    return new Blob([pdf], { type: "application/pdf" });
  }

  function exportActivityCsv() {
    if (!state.user) { showToast("CSV unavailable", "Open a wallet to export activity.", "info"); return; }
    const rows = state.activityResults || [];
    if (!rows.length) { showToast("No matching activity", "Adjust the month, filter, or search before exporting.", "info"); return; }
    const columns = ["Date", "Title", "Type", "Direction", "Amount (KSH.)", "Fee (KSH.)", "Status", "Reference", "Method", "Phone", "Email", "Note"];
    const csvCell = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const lines = [columns, ...rows.map((tx) => [tx.date, tx.title, TYPE_LABELS[tx.type] || tx.type, tx.direction, Number(tx.amount || 0).toFixed(2), Number(tx.serviceFee || 0).toFixed(2), tx.status, tx.reference, tx.method, tx.phone, tx.recipientEmail || tx.senderEmail || "", tx.note])];
    try {
      const blob = new Blob([`\ufeff${lines.map((row) => row.map(csvCell).join(",")).join("\r\n")}`], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a"); link.href = url; link.download = `monte-wallet-activity-${state.activityMonth || monthKey()}.csv`;
      document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("CSV exported", `${rows.length} transaction${rows.length === 1 ? "" : "s"} downloaded.`, "success");
    } catch (error) { console.error("Activity CSV export failed", error); showToast("CSV could not be exported", "Please try again.", "error"); }
  }

  function downloadMonthlyStatement() {
    if (!state.user) {
      showToast("Statement unavailable", "Open a wallet to download a monthly statement.", "info");
      return;
    }
    const month = /^\d{4}-\d{2}$/.test($("#activity-month")?.value || "")
      ? $("#activity-month").value
      : monthKey();
    const transactions = state.user.wallet?.transactions || [];
    if (!transactions.some((tx) => monthKey(new Date(tx.date)) === month)) {
      showToast("No activity this month", `There are no transactions to include in the ${month} statement.`, "info");
      return;
    }
    let url;
    try {
      const blob = buildMonthlyStatementPdfBlob(state.user, month);
      url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `monte-wallet-statement-${month}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Statement downloaded", `Your ${month} statement is ready as a PDF.`, "success");
    } catch (error) {
      if (url) URL.revokeObjectURL(url);
      console.error("Monthly statement export failed", error);
      showToast("Statement could not be downloaded", "Please try again.", "error");
    }
  }

  function saveReceiptPdfFile(transaction, user, fileRef) {
    let url = "";
    try {
      const blob = buildReceiptPdfBlob(transaction, user);
      url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      const reference = String(fileRef || transaction.reference || transaction.id || "transaction").replace(/[^a-z0-9._-]/gi, "_").slice(0, 100);
      link.download = `monte-receipt-${reference}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("PDF receipt downloaded", `Saved monte-receipt-${reference}.pdf`, "success");
    } catch (error) {
      if (url) URL.revokeObjectURL(url);
      console.error("Receipt PDF export failed:", error);
      showToast("Receipt could not be downloaded", "Please try again.", "error");
    }
  }

  function downloadReceiptById(transactionId) {
    if (!state.user) return;
    const transaction = findReceiptTransaction(transactionId);
    if (!transaction) { showToast("Receipt unavailable", "Refresh the receipts list and try again.", "error"); return; }
    saveReceiptPdfFile(transaction, state.user, transaction.reference || transaction.id);
  }

  function downloadReceipt() {
    if (!state.selectedReceiptId) return;
    downloadReceiptById(state.selectedReceiptId);
  }

  /* ---------- 24. Toasts ---------- */

  function showToast(title, message = "", type = "success", duration = 3600) {
    const region = $("#toast-region");
    if (!region) return;

    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    const iconName =
      type === "error" ? "alert" : type === "info" ? "bell" : "check";

    toast.innerHTML = `
      <span class="toast-icon">${icon(iconName)}</span>
      <div>
        <strong>${escapeHtml(title)}</strong>
        ${message ? `<p>${escapeHtml(message)}</p>` : ""}
      </div>
    `;

    region.appendChild(toast);
    if (typeof region.showPopover === "function") {
      try {
        // Re-insert into the top layer so toasts always render above open dialogs.
        if (region.dataset.popoverShown === "true" && typeof region.hidePopover === "function") {
          try { region.hidePopover(); } catch { /* already hidden */ }
        }
        region.showPopover();
        region.dataset.popoverShown = "true";
      } catch { /* Fall back to the fixed toast layer. */ }
    }
    window.setTimeout(() => {
      toast.classList.add("is-leaving");
      window.setTimeout(() => {
        toast.remove();
        if (!region.children.length && typeof region.hidePopover === "function" && region.dataset.popoverShown === "true") {
          try { region.hidePopover(); delete region.dataset.popoverShown; } catch { /* The toast is already gone. */ }
        }
      }, 200);
    }, duration);
    return toast;
  }
})();


