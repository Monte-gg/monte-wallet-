/* =========================================================
   MONTE WALLET — APP.JS
   A beginner-friendly, front-end-only wallet demo.

   BIG IDEA:
   1. Users are saved inside localStorage as one object.
   2. The logged-in email is saved as the "session".
   3. Every change calls saveCurrentUser() and renderAll().
   ========================================================= */

(() => {
  "use strict";

  /* ---------- 1. Constants ---------- */

  const API_BASE_URL = (
    window.MONTE_WALLET_API_URL || "https://monte-wallet-api.onrender.com"
  ).replace(/\/+$/, "");

  window.MONTE_WALLET_API_URL = API_BASE_URL;

  const STORAGE = {
    users: "monteWallet.users.v1",
    session: "monteWallet.session.v1",
    token: "monteWallet.token.v1"
  };

  const DEMO_EMAIL = "demo@monte.app";

  const CURRENCIES = {
    KES: { rate: 1, label: "KES" },
    USD: { rate: 0.0077, label: "USD" },
    EUR: { rate: 0.0071, label: "EUR" },
    GBP: { rate: 0.0061, label: "GBP" }
  };

  const METHOD_META = {
    mpesa: {
      label: "M-Pesa",
      icon: "phone",
      detailLabel: "M-Pesa phone number",
      placeholder: "e.g. 0712 345 678"
    },
    paypal: {
      label: "PayPal",
      icon: "mail",
      detailLabel: "PayPal email address",
      placeholder: "e.g. you@example.com"
    },
    bank: {
      label: "Bank account",
      icon: "bank",
      detailLabel: "Bank account number",
      placeholder: "e.g. 0123456789"
    },
    crypto: {
      label: "Crypto wallet",
      icon: "crypto",
      detailLabel: "Wallet address",
      placeholder: "e.g. 0x1234abcd..."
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
    settings: {
      eyebrow: "Settings",
      title: "Account & settings",
      subtitle: "Profile, security, payment methods and wallet preferences."
    }
  };

  const TYPE_LABELS = {
    deposit: "Deposit",
    withdrawal: "Withdrawal",
    receive: "Money received",
    bill: "Bill payment",
    budget: "Bills budget transfer",
    savings: "Savings transfer"
  };

  /* ---------- 2. App state ---------- */

  const state = {
    user: null,
    activeView: "overview",
    authMode: "login",
    activityFilter: "all",
    selectedReceiptId: null,
    depositTimer: null,
    syncTimer: null,
    backend: {
      url: API_BASE_URL,
      online: false,
      checking: false,
      service: null,
      database: null,
      lastChecked: null
    }
  };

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

  function formatMoney(amount) {
    const currencyCode = state.user?.wallet?.currency || "KES";
    const currency = CURRENCIES[currencyCode] || CURRENCIES.KES;
    const converted = Number(amount || 0) * currency.rate;
    return new Intl.NumberFormat("en-KE", {
      style: "currency",
      currency: currencyCode,
      currencyDisplay: "code",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(converted);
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
      return { error: "Enter at least KES 0.01." };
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

  function saveCurrentUser() {
    if (!state.user) return;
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
    if (!state.user || state.user.email.toLowerCase() === DEMO_EMAIL) return;
    if (state.syncTimer) {
      window.clearTimeout(state.syncTimer);
    }
    state.syncTimer = window.setTimeout(async () => {
      state.syncTimer = null;
      if (!state.user || state.user.email.toLowerCase() === DEMO_EMAIL) return;
      const syncRes = await apiFetch("/api/wallet/sync", {
        method: "PUT",
        body: {
          email: state.user.email,
          fullName: state.user.fullName,
          pinHash: state.user.pinHash,
          wallet: state.user.wallet
        },
        timeoutMs: 10_000
      });
      if (syncRes.ok && syncRes.data?.token) {
        saveAuthToken(syncRes.data.token);
      }
    }, 800);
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

  /* ---------- 5. App start-up ---------- */

  document.addEventListener("DOMContentLoaded", init);

  function init() {
    bindStaticEvents();
    restoreSession();
    checkBackendHealth();

    // Check once a minute in case a bill becomes due while the app is open.
    window.setInterval(() => {
      if (state.user) processDueBills();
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
    state.user = null;
    closeAllDialogs();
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
    state.activeView = "overview";
    switchView("overview", { scroll: false });
    renderAll();
    processDueBills();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function closeAllDialogs() {
    $$("dialog[open]").forEach((dialog) => dialog.close());
    if (state.depositTimer) {
      window.clearTimeout(state.depositTimer);
      state.depositTimer = null;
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

    if (view === "settings") renderSettings();
    if (view === "activity") renderActivity();
    if (view === "bills") renderBills();
    if (view === "savings") renderSavings();
    if (view === "overview") renderOverview();

    if (options.scroll !== false) {
      window.scrollTo({ top: 0, behavior: "smooth" });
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
    renderChrome();
    renderOverview();
    renderActivity();
    renderBills();
    renderSavings();
    renderSettings();
    renderLowBalance();
    renderTopbar();
  }

  function renderChrome() {
    const user = state.user;
    const mark = initials(user.fullName);
    const currency = user.wallet.currency || "KES";

    $("#side-avatar").textContent = mark;
    $("#top-avatar").textContent = mark;
    $("#side-user-name").textContent = user.fullName;
    $("#side-user-email").textContent = user.email;
    $("#currency-chip").textContent = currency;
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

    $("#balance-display").textContent = formatMoney(wallet.balance);
    $("#balance-note").textContent =
      `Bills budget ${formatMoney(wallet.billsBudget)} · Savings ${formatMoney(savings)}`;
    $("#balance-updated").textContent = `Updated ${new Date().toLocaleTimeString("en-KE", {
      hour: "2-digit",
      minute: "2-digit"
    })}`;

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

  function transactionMarkup(transaction) {
    const direction = transaction.direction || "internal";
    const sign = direction === "in" ? "+" : direction === "out" ? "−" : "";
    const amountClass =
      direction === "in" ? "positive" : direction === "out" ? "negative" : "neutral";
    const iconName = transactionIcon(transaction);
    const metaOne = transaction.method || TYPE_LABELS[transaction.type] || "Wallet";

    return `
      <article class="transaction-row">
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
        <button class="txn-receipt" type="button" data-receipt="${escapeHtml(
          transaction.id
        )}" aria-label="Open receipt for ${escapeHtml(transaction.title)}" title="View receipt">
          ${icon("receipt")}
        </button>
      </article>
    `;
  }

  function transactionIcon(transaction) {
    if (transaction.type === "deposit") return "arrow-down";
    if (transaction.type === "withdrawal") return "arrow-up";
    if (transaction.type === "receive") return "plus";
    if (transaction.type === "bill") return "receipt";
    if (transaction.type === "budget") return "swap";
    if (transaction.type === "savings") return "lock";
    return "activity";
  }

  /* ---------- 9. Activity ---------- */

  function renderActivity() {
    const wallet = state.user.wallet;
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const monthTransactions = wallet.transactions.filter(
      (transaction) => new Date(transaction.date) >= startOfMonth
    );

    const moneyIn = monthTransactions
      .filter((transaction) => transaction.direction === "in")
      .reduce((total, transaction) => total + Number(transaction.amount), 0);
    const moneyOut = monthTransactions
      .filter((transaction) => transaction.direction === "out")
      .reduce((total, transaction) => total + Number(transaction.amount), 0);
    const internal = monthTransactions
      .filter((transaction) => transaction.direction === "internal")
      .reduce((total, transaction) => total + Number(transaction.amount), 0);

    $("#activity-in").textContent = formatMoney(moneyIn);
    $("#activity-out").textContent = formatMoney(moneyOut);
    $("#activity-internal").textContent = formatMoney(internal);

    $$(".filter-tab").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.activityFilter === state.activityFilter);
    });

    let filtered = [...wallet.transactions].sort((a, b) => new Date(b.date) - new Date(a.date));
    if (state.activityFilter !== "all") {
      filtered = filtered.filter(
        (transaction) => transaction.direction === state.activityFilter
      );
    }

    const container = $("#activity-list");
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

  /* ---------- 10. Bills and automatic payments ---------- */

  function billStatus(bill) {
    if (!bill.active) {
      return { label: "Paused", tone: "muted" };
    }

    const now = new Date();
    const currentKey = monthKey(now);
    if (bill.lastPaidMonth === currentKey) {
      return { label: "Paid this month", tone: "good" };
    }

    const dueDate = Math.min(Number(bill.dueDay), daysInMonth(now));
    if (now.getDate() >= dueDate) {
      if (state.user.wallet.billsBudget >= bill.amount) {
        return { label: "Due now", tone: "warn" };
      }
      return { label: "Needs budget", tone: "bad" };
    }

    const days = dueDate - now.getDate();
    return {
      label: days === 1 ? "Due tomorrow" : `Due in ${days} days`,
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
        return `
          <article class="bill-row">
            <span class="bill-icon">${icon("calendar")}</span>
            <div class="bill-info">
              <h4>${escapeHtml(bill.name)}</h4>
              <p><strong>${formatMoney(bill.amount)}</strong> · Due on the ${ordinal(
          bill.dueDay
        )} of each month</p>
            </div>
            <span class="status-pill ${status.tone}">${status.label}</span>
            <div class="bill-actions">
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

  function processDueBills() {
    if (!state.user) return 0;
    const wallet = state.user.wallet;
    const now = new Date();
    const currentKey = monthKey(now);
    const today = now.getDate();
    const lastDay = daysInMonth(now);
    const paidBills = [];

    wallet.bills.forEach((bill) => {
      if (!bill.active || bill.lastPaidMonth === currentKey) return;

      const dueDay = Math.min(Number(bill.dueDay), lastDay);
      if (today < dueDay) return;
      if (wallet.billsBudget < bill.amount) return;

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
    });

    if (paidBills.length) {
      saveCurrentUser();
      renderAll();
      const names = paidBills.map((bill) => bill.name).join(", ");
      showToast(
        paidBills.length === 1 ? "Bill paid automatically" : "Bills paid automatically",
        `${names} ${paidBills.length === 1 ? "was" : "were"} covered by your bills budget.`,
        "success"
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
            <div class="goal-actions">
              ${
                complete
                  ? `<button class="btn btn-primary btn-small" type="button" data-goal-claim="${escapeHtml(
                      goal.id
                    )}">${icon("check")} Move to wallet</button>`
                  : `<button class="btn btn-dark btn-small" type="button" data-goal-add="${escapeHtml(
                      goal.id
                    )}">${icon("plus")} Add money</button>`
              }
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

  /* ---------- 12. Settings ---------- */

  function renderSettings() {
    const user = state.user;
    const wallet = user.wallet;

    setIfIdle("#profile-name", user.fullName);
    setIfIdle("#profile-email", user.email);
    $("#profile-since").textContent = formatShortDate(user.createdAt);
    $("#profile-avatar").textContent = initials(user.fullName);

    setIfIdle("#currency-select", wallet.currency || "KES");
    setIfIdle("#low-balance-input", wallet.lowBalanceThreshold ?? 500);
    $("#alerts-toggle").checked = Boolean(wallet.alertsEnabled);

    renderMethods();
    updateBackendStatusUI();
  }

  function renderMethods() {
    const methods = state.user.wallet.methods;
    const container = $("#methods-list");

    if (!methods.length) {
      container.innerHTML = emptyState(
        "No payment methods connected",
        "Add M-Pesa, PayPal, a bank account or a crypto wallet to send and receive money.",
        "phone",
        `<button class="btn btn-soft btn-small" type="button" data-open-dialog="method">Add a method</button>`
      );
      return;
    }

    container.innerHTML = methods
      .map((method) => {
        const meta = METHOD_META[method.type] || METHOD_META.mpesa;
        return `
          <div class="method-row">
            <span class="method-row-icon">${icon(meta.icon)}</span>
            <div class="method-row-copy">
              <strong>${escapeHtml(method.name)}${
          method.isDefault ? `<span class="default-badge">Default</span>` : ""
        }</strong>
              <span>${escapeHtml(method.detail)}</span>
            </div>
            ${
              method.isDefault
                ? ""
                : `<button class="method-action" type="button" data-method-default="${escapeHtml(
                    method.id
                  )}" title="Make default" aria-label="Make ${escapeHtml(
                    method.name
                  )} the default method">${icon("star")}</button>`
            }
            <button class="method-action danger" type="button" data-method-delete="${escapeHtml(
              method.id
            )}" title="Delete method" aria-label="Delete ${escapeHtml(method.name)}">
              ${icon("trash")}
            </button>
          </div>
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

  function prepareMethodPicker(containerId, methods) {
    const container = document.getElementById(containerId);
    const defaultMethod = methods.find((method) => method.isDefault) || methods[0];

    container.innerHTML = methods
      .map((method) => {
        const meta = METHOD_META[method.type] || METHOD_META.mpesa;
        return `
          <label class="method-option">
            <input type="radio" name="${containerId}-choice" value="${escapeHtml(
          method.id
        )}" ${method.id === defaultMethod?.id ? "checked" : ""} />
            <span class="method-option-icon">${icon(meta.icon)}</span>
            <span class="method-option-copy">
              <strong>${escapeHtml(method.name)}</strong>
              <small>${escapeHtml(method.detail)}</small>
            </span>
            <span class="method-option-check">${icon("check")}</span>
          </label>
        `;
      })
      .join("");
  }

  function requestDeposit() {
    if (!state.user.wallet.methods.length) {
      showToast(
        "Add a payment method first",
        "Use the payment methods card to connect M-Pesa, PayPal, a bank or crypto wallet.",
        "info"
      );
      switchView("settings");
      const card = $("#methods-card");
      card.classList.remove("attention");
      void card.offsetWidth;
      card.classList.add("attention");
      openMethodDialog();
      return;
    }
    prepareDepositDialog();
    openDialog("deposit-dialog");
  }

  function prepareDepositDialog() {
    const methods = state.user.wallet.methods;
    clearFormError("deposit-error");
    $("#deposit-form").reset();
    $("#deposit-status").hidden = true;
    $("#deposit-submit").disabled = false;
    $("#deposit-submit").textContent = "Send push request";
    prepareMethodPicker("deposit-methods", methods);
    $("#deposit-balance-hint").textContent = "Funds are added instantly after the simulated prompt.";
  }

  function requestWithdraw() {
    if (!state.user.wallet.methods.length) {
      showToast(
        "Add a payment method first",
        "Withdrawals need somewhere to send the money.",
        "info"
      );
      switchView("settings");
      const card = $("#methods-card");
      card.classList.remove("attention");
      void card.offsetWidth;
      card.classList.add("attention");
      openMethodDialog();
      return;
    }

    prepareMethodPicker("withdraw-methods", state.user.wallet.methods);
    $("#withdraw-form").reset();
    clearFormError("withdraw-error");
    $("#withdraw-balance-hint").textContent = `Available: ${formatMoney(
      state.user.wallet.balance
    )}`;
    openDialog("withdraw-dialog");
  }

  function openReceiveDialog() {
    $("#receive-form").reset();
    clearFormError("receive-error");
    openDialog("receive-dialog");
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

    if (billId) {
      const bill = state.user.wallet.bills.find((item) => item.id === billId);
      if (!bill) return;
      $("#bill-dialog-title").textContent = "Edit bill";
      $("#bill-submit").textContent = "Update bill";
      $("#bill-id").value = bill.id;
      $("#bill-name").value = bill.name;
      $("#bill-amount").value = bill.amount;
      $("#bill-due-day").value = bill.dueDay;
    } else {
      $("#bill-dialog-title").textContent = "Add a recurring bill";
      $("#bill-submit").textContent = "Save bill";
    }

    openDialog("bill-dialog");
  }

  function openGoalDialog() {
    $("#goal-form").reset();
    clearFormError("goal-error");
    openDialog("goal-dialog");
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
    updateMethodFieldHelp();
    openDialog("method-dialog");
  }

  /* ---------- 14. Form handlers ---------- */

  function bindStaticEvents() {
    const authForm = $("#auth-form");
    const profileForm = $("#profile-form");
    const pinForm = $("#pin-form");
    const preferencesForm = $("#preferences-form");
    const depositForm = $("#deposit-form");
    const withdrawForm = $("#withdraw-form");
    const receiveForm = $("#receive-form");
    const allocateForm = $("#allocate-form");
    const billForm = $("#bill-form");
    const goalForm = $("#goal-form");
    const contributeForm = $("#contribute-form");
    const methodForm = $("#method-form");

    authForm.addEventListener("submit", handleAuthSubmit);
    profileForm.addEventListener("submit", handleProfileSubmit);
    pinForm.addEventListener("submit", handlePinSubmit);
    preferencesForm.addEventListener("submit", handlePreferencesSubmit);
    depositForm.addEventListener("submit", handleDepositSubmit);
    withdrawForm.addEventListener("submit", handleWithdrawSubmit);
    receiveForm.addEventListener("submit", handleReceiveSubmit);
    allocateForm.addEventListener("submit", handleAllocateSubmit);
    billForm.addEventListener("submit", handleBillSubmit);
    goalForm.addEventListener("submit", handleGoalSubmit);
    contributeForm.addEventListener("submit", handleContributeSubmit);
    methodForm.addEventListener("submit", handleMethodSubmit);

    $("#method-type").addEventListener("change", updateMethodFieldHelp);
    $("#add-method-btn").addEventListener("click", openMethodDialog);
    $("#top-receive-btn").addEventListener("click", openReceiveDialog);

    $("#download-receipt").addEventListener("click", downloadReceipt);
    $("#print-receipt").addEventListener("click", () => window.print());

    $("#demo-login-btn").addEventListener("click", () => demoLogin());
    $("#landing-demo-btn").addEventListener("click", () => demoLogin());

    // Auth tabs.
    $$(".auth-tab").forEach((tab) => {
      tab.addEventListener("click", () => setAuthMode(tab.dataset.authMode));
    });

    // If the deposit dialog is closed while the fake push is "pending",
    // cancel the timer so a surprise deposit cannot appear later.
    $("#deposit-dialog").addEventListener("close", () => {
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
    document.addEventListener("click", handleDelegatedClick);
  }

  function handleDelegatedClick(event) {
    const authTrigger = event.target.closest("[data-open-auth]");
    if (authTrigger) {
      openAuth(authTrigger.dataset.openAuth);
      return;
    }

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

    const receiptButton = event.target.closest("[data-receipt]");
    if (receiptButton) {
      openReceipt(receiptButton.dataset.receipt);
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

    if (name === "deposit") {
      requestDeposit();
      return;
    }
    if (name === "withdraw") {
      requestWithdraw();
      return;
    }
    if (name === "receive") {
      openReceiveDialog();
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
    setAuthMode(mode);
    $("#auth-form").reset();
    clearFormError("auth-error");
    $("#auth-submit").disabled = false;
    openDialog("auth-dialog");
  }

  function setAuthMode(mode) {
    state.authMode = mode === "signup" ? "signup" : "login";
    const isSignup = state.authMode === "signup";

    $$(".auth-tab").forEach((tab) => {
      const active = tab.dataset.authMode === state.authMode;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    });

    $("#auth-name-row").hidden = !isSignup;
    $("#auth-title").textContent = isSignup ? "Create your wallet." : "Welcome back.";
    $("#auth-subtitle").textContent = isSignup
      ? "A name, an email and a 4-digit PIN. That is all you need."
      : "Log in to pick up where you left off.";
    $("#auth-submit").textContent = isSignup ? "Create my wallet" : "Log in";
    $("#auth-pin-hint").textContent = isSignup
      ? "You will use this PIN to approve withdrawals and change settings."
      : "The PIN you chose when you created your wallet.";
    clearFormError("auth-error");
  }

  async function handleAuthSubmit(event) {
    event.preventDefault();
    clearFormError("auth-error");

    const isSignup = state.authMode === "signup";
    const name = $("#auth-name").value.trim();
    const email = $("#auth-email").value.trim().toLowerCase();
    const pin = $("#auth-pin").value.trim();
    const submit = $("#auth-submit");

    if (isSignup && name.length < 2) {
      setFormError("auth-error", "Please enter your full name.");
      return;
    }
    if (!isEmail(email)) {
      setFormError("auth-error", "Please enter a valid email address.");
      return;
    }
    if (!isPin(pin)) {
      setFormError("auth-error", "Your transaction PIN must be exactly 4 digits.");
      return;
    }

    submit.disabled = true;
    submit.textContent = isSignup ? "Creating wallet..." : "Checking PIN...";

    try {
      const users = loadUsers();
      const existing = users[email];

      if (isSignup) {
        if (existing) {
          setFormError("auth-error", "An account with this email already exists. Try logging in.");
          return;
        }

        const validation = await apiFetch("/api/auth/validate-signup", {
          method: "POST",
          body: { email },
          timeoutMs: 8_000
        });
        if (validation.status === 400 && validation.data?.field === "email" && validation.data?.error) {
          setFormError("auth-error", validation.data.error);
          return;
        }

        const pinHash = await hashPin(pin);
        let user = createUser({
          fullName: name,
          email,
          pinHash
        });

        const remoteSignup = await apiFetch("/api/wallet/signup", {
          method: "POST",
          body: {
            fullName: name,
            email,
            pinHash,
            wallet: user.wallet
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

        // Non-blocking welcome email via the configured Render backend
        apiFetch("/api/emails/welcome", {
          method: "POST",
          body: { email, name },
          timeoutMs: 8_000
        });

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
          body: { email, pinHash },
          timeoutMs: 8_000
        });
        if (remoteLogin.ok && remoteLogin.data?.user) {
          const remoteUser = remoteLogin.data.user;
          if (remoteLogin.data.token) saveAuthToken(remoteLogin.data.token);
          users[email] = remoteUser;
          writeUsers(users);
          state.user = remoteUser;
          saveSession(email);
          $("#auth-dialog").close();
          showApp();
          showToast("Welcome back", `Good to see you, ${firstName(remoteUser.fullName)}.`, "success");
          return;
        }
        if (remoteLogin.status === 401 || remoteLogin.status === 403) {
          setFormError(
            "auth-error",
            remoteLogin.data?.error || "That PIN is not correct. Please try again."
          );
          return;
        }

        if (!existing) {
          setFormError("auth-error", "No wallet found for that email. Create an account first.");
          return;
        }

        if (pinHash !== existing.pinHash) {
          setFormError("auth-error", "That PIN is not correct. Please try again.");
          return;
        }

        state.user = existing;
        saveSession(email);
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

  function createUser({ fullName, email, pinHash }) {
    return {
      id: uid("user"),
      fullName,
      email,
      pinHash,
      createdAt: new Date().toISOString(),
      wallet: {
        balance: 0,
        billsBudget: 0,
        currency: "KES",
        lowBalanceThreshold: 500,
        alertsEnabled: true,
        methods: [],
        bills: [],
        goals: [],
        transactions: []
      }
    };
  }

  async function demoLogin() {
    const buttons = [$("#demo-login-btn"), $("#landing-demo-btn")].filter(Boolean);
    buttons.forEach((button) => {
      button.disabled = true;
    });

    try {
      const users = loadUsers();
      let user = users[DEMO_EMAIL];

      if (!user) {
        user = await buildDemoUser();
        users[DEMO_EMAIL] = user;
        writeUsers(users);
      }

      state.user = user;
      saveSession(DEMO_EMAIL);
      $("#auth-dialog").close();
      showApp();
      showToast("Demo account ready", "You are exploring Monte Wallet with sample money.", "success");
    } catch (error) {
      console.error(error);
      showToast("Could not open demo", "Please refresh the page and try again.", "error");
    } finally {
      buttons.forEach((button) => {
        button.disabled = false;
      });
    }
  }

  async function buildDemoUser() {
    const now = new Date();
    const dateDaysAgo = (days, hour = 10) =>
      new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - days,
        hour,
        25
      ).toISOString();
    const currentKey = monthKey(now);

    return {
      id: uid("user"),
      fullName: "Alex Monte",
      email: DEMO_EMAIL,
      pinHash: await hashPin("1234"),
      createdAt: dateDaysAgo(64),
      wallet: {
        balance: 27500,
        billsBudget: 5300,
        currency: "KES",
        lowBalanceThreshold: 500,
        alertsEnabled: true,
        methods: [
          {
            id: uid("method"),
            type: "mpesa",
            name: "M-Pesa",
            detail: "0712 345 678",
            isDefault: true
          },
          {
            id: uid("method"),
            type: "paypal",
            name: "PayPal",
            detail: "alex@monte.app",
            isDefault: false
          }
        ],
        bills: [
          {
            id: uid("bill"),
            name: "KPLC electricity",
            amount: 1200,
            dueDay: 5,
            active: true,
            lastPaidMonth: currentKey
          },
          {
            id: uid("bill"),
            name: "Home internet",
            amount: 3500,
            dueDay: 18,
            active: true,
            lastPaidMonth: ""
          },
          {
            id: uid("bill"),
            name: "Streaming subscription",
            amount: 1100,
            dueDay: 25,
            active: true,
            lastPaidMonth: ""
          }
        ],
        goals: [
          {
            id: uid("goal"),
            name: "Emergency fund",
            target: 30000,
            saved: 2000,
            createdAt: dateDaysAgo(30)
          },
          {
            id: uid("goal"),
            name: "New laptop",
            target: 80000,
            saved: 0,
            createdAt: dateDaysAgo(12)
          }
        ],
        transactions: [
          {
            id: uid("tx"),
            reference: "MW-DEMO-2001",
            type: "receive",
            direction: "in",
            title: "Money received from Loggy3",
            amount: 4500,
            method: "Loggy3",
            category: "Money received",
            note: "Design gig payout",
            status: "Completed",
            date: dateDaysAgo(1, 15)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2002",
            type: "budget",
            direction: "internal",
            title: "Moved to bills budget",
            amount: 6500,
            method: "Bills budget",
            category: "Bills budget transfer",
            note: "Monthly bills funding",
            status: "Completed",
            date: dateDaysAgo(2, 9)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2003",
            type: "deposit",
            direction: "in",
            title: "Deposit from M-Pesa",
            amount: 20000,
            method: "M-Pesa",
            category: "Deposit",
            note: "Freelance savings top-up",
            status: "Completed",
            date: dateDaysAgo(3, 11)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2004",
            type: "savings",
            direction: "internal",
            title: "Savings • Emergency fund",
            amount: 2000,
            method: "Locked savings",
            category: "Savings transfer",
            note: "Monthly savings",
            status: "Completed",
            date: dateDaysAgo(4, 18)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2005",
            type: "bill",
            direction: "out",
            title: "Bill paid • KPLC electricity",
            amount: 1200,
            method: "Bills budget",
            category: "Automatic bill payment",
            note: "Paid automatically on its scheduled day.",
            status: "Completed",
            date: dateDaysAgo(5, 8)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2006",
            type: "withdrawal",
            direction: "out",
            title: "Withdrawal to M-Pesa",
            amount: 3000,
            method: "M-Pesa",
            category: "Withdrawal",
            note: "Transport and shopping",
            status: "Completed",
            date: dateDaysAgo(6, 13)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2007",
            type: "receive",
            direction: "in",
            title: "Money received from Brian",
            amount: 2500,
            method: "Friend",
            category: "Money received",
            note: "Shared lunch refund",
            status: "Completed",
            date: dateDaysAgo(8, 16)
          },
          {
            id: uid("tx"),
            reference: "MW-DEMO-2008",
            type: "deposit",
            direction: "in",
            title: "Deposit from PayPal",
            amount: 12000,
            method: "PayPal",
            category: "Deposit",
            note: "Client payment",
            status: "Completed",
            date: dateDaysAgo(10, 12)
          }
        ]
      }
    };
  }

  function logout() {
    if (!window.confirm("Log out of Monte Wallet? Your wallet stays saved on this device.")) {
      return;
    }
    clearSession();
    state.user = null;
    showGuest();
    showToast("Logged out", "Your wallet is saved for next time.", "info");
  }

  /* ---------- 16. Deposit ---------- */

  async function handleDepositSubmit(event) {
    event.preventDefault();
    clearFormError("deposit-error");

    const methodId = $("input[name='deposit-methods-choice']:checked")?.value;
    const method = state.user.wallet.methods.find((item) => item.id === methodId);
    if (!method) {
      setFormError("deposit-error", "Choose a payment method first.");
      return;
    }

    const amountResult = amountFrom($("#deposit-amount"));
    if (amountResult.error) {
      setFormError("deposit-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    const note = $("#deposit-note").value.trim();
    const meta = METHOD_META[method.type] || METHOD_META.mpesa;
    const submit = $("#deposit-submit");
    const status = $("#deposit-status");

    const resetDepositUi = () => {
      submit.disabled = false;
      submit.textContent = "Send push request";
      status.hidden = true;
    };

    const completeDeposit = (depositNote, externalReference = "") => {
      if (!state.user) return;
      state.user.wallet.balance = round2(state.user.wallet.balance + amount);
      const transaction = addTransaction(state.user, {
        type: "deposit",
        direction: "in",
        title: `Deposit from ${meta.label}`,
        amount,
        method: method.name,
        category: "Deposit",
        note: depositNote,
        ...(externalReference ? { reference: externalReference } : {})
      });

      saveCurrentUser();
      $("#deposit-dialog").close();
      renderAll();
      showToast(
        "Deposit complete",
        `${formatMoney(amount)} was added from ${method.name}. Ref ${transaction.reference}.`,
        "success"
      );
      resetDepositUi();
    };

    submit.disabled = true;
    submit.textContent = "Sending push...";
    status.hidden = false;

    if (method.type === "mpesa") {
      $("#deposit-status-text").textContent =
        `Sending M-Pesa push request to ${method.detail} via backend...`;

      const stkRes = await apiFetch("/api/wallet/deposit/stk-push", {
        method: "POST",
        body: {
          phone: method.detail,
          amount,
          note,
          email: state.user.email
        },
        timeoutMs: 15_000
      });

      if (stkRes.ok && (stkRes.data?.providerReference || stkRes.data?.reference)) {
        const ref = stkRes.data.providerReference || stkRes.data.reference;
        submit.textContent = "Waiting for M-Pesa PIN...";
        $("#deposit-status-text").textContent =
          `M-Pesa prompt sent to ${method.detail}. Enter your M-Pesa PIN on your phone to approve.`;

        let attempts = 0;
        const pollStatus = async () => {
          attempts += 1;
          if (!state.user || !$("#deposit-dialog").open) {
            state.depositTimer = null;
            resetDepositUi();
            return;
          }

          const poll = await apiFetch(
            `/api/wallet/deposit/status/${encodeURIComponent(ref)}`,
            { timeoutMs: 10_000 }
          );
          const paymentStatus = String(poll.data?.status || "PENDING").toUpperCase();

          if (paymentStatus === "PAID" || paymentStatus === "COMPLETED" || paymentStatus === "SUCCESS") {
            state.depositTimer = null;
            const receipt = poll.data?.mpesaReceipt || ref;
            completeDeposit(note || `M-Pesa STK Push (${receipt})`, receipt);
            return;
          }

          if (paymentStatus === "FAILED" || paymentStatus === "CANCELLED") {
            state.depositTimer = null;
            resetDepositUi();
            setFormError(
              "deposit-error",
              poll.data?.reason || "M-Pesa payment was cancelled or failed. Please try again."
            );
            return;
          }

          if (attempts >= 20) {
            state.depositTimer = null;
            resetDepositUi();
            setFormError(
              "deposit-error",
              "Still waiting for M-Pesa confirmation. Check your phone or try again."
            );
            return;
          }

          state.depositTimer = window.setTimeout(pollStatus, 3000);
        };

        state.depositTimer = window.setTimeout(pollStatus, 3000);
        return;
      }

      if (stkRes.status === 400 && stkRes.data?.error) {
        resetDepositUi();
        setFormError("deposit-error", stkRes.data.error);
        return;
      }
    }

    submit.textContent = "Waiting for approval...";
    $("#deposit-status-text").textContent =
      `Push sent to ${method.name} (${method.detail}). Waiting for approval...`;

    state.depositTimer = window.setTimeout(() => {
      state.depositTimer = null;
      completeDeposit(note || "Push payment deposit");
    }, 1500);
  }

  /* ---------- 17. Withdraw ---------- */

  async function handleWithdrawSubmit(event) {
    event.preventDefault();
    clearFormError("withdraw-error");

    const methodId = $("input[name='withdraw-methods-choice']:checked")?.value;
    const method = state.user.wallet.methods.find((item) => item.id === methodId);
    if (!method) {
      setFormError("withdraw-error", "Choose where the money should go.");
      return;
    }

    const amountResult = amountFrom($("#withdraw-amount"));
    if (amountResult.error) {
      setFormError("withdraw-error", amountResult.error);
      return;
    }

    const amount = amountResult.value;
    if (amount > state.user.wallet.balance) {
      setFormError("withdraw-error", "That is more than your available balance.");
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
      if (pinHash !== state.user.pinHash) {
        setFormError("withdraw-error", "Incorrect transaction PIN. Money was not moved.");
        return;
      }

      const note = $("#withdraw-note").value.trim();
      const meta = METHOD_META[method.type] || METHOD_META.mpesa;
      state.user.wallet.balance = round2(state.user.wallet.balance - amount);

      const transaction = addTransaction(state.user, {
        type: "withdrawal",
        direction: "out",
        title: `Withdrawal to ${meta.label}`,
        amount,
        method: method.name,
        category: "Withdrawal",
        note: note || "Withdrawal from Monte Wallet"
      });

      saveCurrentUser();
      $("#withdraw-dialog").close();
      renderAll();
      showToast(
        "Withdrawal complete",
        `${formatMoney(amount)} is on its way to ${method.name}. Ref ${transaction.reference}.`,
        "success"
      );
    } catch (error) {
      console.error(error);
      setFormError("withdraw-error", "Could not check the PIN. Please try again.");
    } finally {
      submit.disabled = false;
      submit.textContent = "Confirm withdrawal";
    }
  }

  /* ---------- 18. Receive ---------- */

  function handleReceiveSubmit(event) {
    event.preventDefault();
    clearFormError("receive-error");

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

    if (billId) {
      const bill = state.user.wallet.bills.find((item) => item.id === billId);
      if (!bill) return;
      bill.name = name;
      bill.amount = amountResult.value;
      bill.dueDay = dueDay;
      showToast("Bill updated", `${name} was saved.`, "success");
    } else {
      state.user.wallet.bills.push({
        id: uid("bill"),
        name,
        amount: amountResult.value,
        dueDay,
        active: true,
        lastPaidMonth: ""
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

    state.user.wallet.goals.push({
      id: uid("goal"),
      name,
      target: targetResult.value,
      saved: 0,
      createdAt: new Date().toISOString()
    });

    saveCurrentUser();
    $("#goal-dialog").close();
    renderAll();
    showToast("Savings goal created", `${name} is ready for its first contribution.`, "success");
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

  function updateMethodFieldHelp() {
    const type = $("#method-type").value;
    const meta = METHOD_META[type] || METHOD_META.mpesa;
    $("#method-detail-label").textContent = meta.detailLabel;
    $("#method-detail").placeholder = meta.placeholder;
  }

  function handleMethodSubmit(event) {
    event.preventDefault();
    clearFormError("method-error");

    const type = $("#method-type").value;
    const meta = METHOD_META[type];
    const detail = $("#method-detail").value.trim();
    const nickname = $("#method-nickname").value.trim();
    const makeDefault = $("#method-default").checked;

    if (!meta) {
      setFormError("method-error", "Choose a valid payment type.");
      return;
    }
    if (detail.length < 4) {
      setFormError("method-error", `Enter a valid ${meta.detailLabel.toLowerCase()}.`);
      return;
    }
    if (type === "paypal" && !isEmail(detail)) {
      setFormError("method-error", "Enter a valid PayPal email address.");
      return;
    }
    if (type === "mpesa" && !/^[+\d\s()-]{7,20}$/.test(detail)) {
      setFormError("method-error", "Enter a valid M-Pesa phone number.");
      return;
    }
    if (type === "crypto" && detail.length < 20) {
      setFormError("method-error", "A crypto wallet address is usually longer than 20 characters.");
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
      type,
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

  function handleProfileSubmit(event) {
    event.preventDefault();
    clearFormError("profile-error");

    const name = $("#profile-name").value.trim();
    const email = $("#profile-email").value.trim().toLowerCase();

    if (name.length < 2) {
      setFormError("profile-error", "Please enter your full name.");
      return;
    }
    if (!isEmail(email)) {
      setFormError("profile-error", "Please enter a valid email address.");
      return;
    }

    const users = loadUsers();
    const oldEmail = state.user.email.toLowerCase();
    const otherUser = users[email];

    if (otherUser && otherUser.id !== state.user.id) {
      setFormError("profile-error", "Another wallet already uses that email.");
      return;
    }

    state.user.fullName = name;
    state.user.email = email;

    if (oldEmail !== email) {
      delete users[oldEmail];
      users[email] = state.user;
      writeUsers(users);
      saveSession(email);
    } else {
      users[email] = state.user;
      writeUsers(users);
    }

    scheduleBackendSync();
    renderAll();
    showToast("Profile saved", "Your account details were updated.", "success");
  }

  async function handlePinSubmit(event) {
    event.preventDefault();
    clearFormError("pin-error");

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
    const alertsEnabled = $("#alerts-toggle").checked;

    if (!CURRENCIES[currency]) {
      setFormError("prefs-error", "Choose a supported currency display.");
      return;
    }
    if (!Number.isFinite(threshold) || threshold < 0) {
      setFormError("prefs-error", "Enter a low-balance threshold of zero or more.");
      return;
    }

    state.user.wallet.currency = currency;
    state.user.wallet.lowBalanceThreshold = round2(threshold);
    state.user.wallet.alertsEnabled = alertsEnabled;

    saveCurrentUser();
    renderAll();
    showToast("Settings saved", "Your wallet preferences were updated.", "success");
  }

  /* ---------- 23. Receipts ---------- */

  function openReceipt(transactionId) {
    const transaction = state.user.wallet.transactions.find(
      (item) => item.id === transactionId
    );
    if (!transaction) return;

    state.selectedReceiptId = transaction.id;
    const direction = transaction.direction || "internal";
    const sign = direction === "in" ? "+" : direction === "out" ? "−" : "";

    $("#receipt-content").innerHTML = `
      <h2 id="receipt-title">Transaction receipt</h2>
      <div class="receipt-status"><span>${icon("check")} ${escapeHtml(
      transaction.status || "Completed"
    )}</span></div>
      <div class="receipt-amount">
        <p>${escapeHtml(TYPE_LABELS[transaction.type] || "Wallet transaction")}</p>
        <strong>${sign}${formatMoney(transaction.amount)}</strong>
      </div>
      <div class="receipt-details">
        <div class="receipt-line"><span>Description</span><strong>${escapeHtml(
          transaction.title
        )}</strong></div>
        <div class="receipt-line"><span>Reference</span><strong>${escapeHtml(
          transaction.reference
        )}</strong></div>
        <div class="receipt-line"><span>Date</span><strong>${escapeHtml(
          formatDateTime(transaction.date)
        )}</strong></div>
        <div class="receipt-line"><span>Payment method</span><strong>${escapeHtml(
          transaction.method || "Monte Wallet"
        )}</strong></div>
        <div class="receipt-line"><span>Account</span><strong>${escapeHtml(
          state.user.fullName
        )}<br />${escapeHtml(state.user.email)}</strong></div>
        ${
          transaction.note
            ? `<div class="receipt-line"><span>Note</span><strong>${escapeHtml(
                transaction.note
              )}</strong></div>`
            : ""
        }
      </div>
      <p class="receipt-footer">
        Monte Wallet demo receipt · No real money was moved.<br />
        Generated ${escapeHtml(formatDateTime(new Date().toISOString()))}.
      </p>
    `;

    openDialog("receipt-dialog");
  }

  function downloadReceipt() {
    const transaction = state.user.wallet.transactions.find(
      (item) => item.id === state.selectedReceiptId
    );
    if (!transaction) return;

    const text = [
      "========================================",
      "            MONTE WALLET",
      "          TRANSACTION RECEIPT",
      "========================================",
      "",
      `Description : ${transaction.title}`,
      `Amount      : ${formatMoney(transaction.amount)}`,
      `Status      : ${transaction.status || "Completed"}`,
      `Reference   : ${transaction.reference}`,
      `Date        : ${formatDateTime(transaction.date)}`,
      `Method      : ${transaction.method || "Monte Wallet"}`,
      `Account     : ${state.user.fullName} (${state.user.email})`,
      `Note        : ${transaction.note || "—"}`,
      "",
      "----------------------------------------",
      "Demo receipt. No real money was moved.",
      "========================================"
    ].join("\n");

    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `monte-receipt-${transaction.reference}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Receipt downloaded", "A text copy was saved to your downloads.", "success");
  }

  /* ---------- 24. Toasts ---------- */

  function showToast(title, message = "", type = "success") {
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
    window.setTimeout(() => {
      toast.classList.add("is-leaving");
      window.setTimeout(() => toast.remove(), 200);
    }, 3600);
  }
})();
