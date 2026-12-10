# Monte Wallet

A beginner-friendly personal wallet built with **HTML, CSS and JavaScript**. Demo wallet actions are cached in `localStorage`; live M-Pesa deposits and withdrawals are handled by the dedicated backend when configured.

> **Money movement:** ProwlPay-enabled M-Pesa deposits and withdrawals move real money. Live withdrawals are limited to available funds backed by confirmed ProwlPay M-Pesa deposits. Bank/crypto demo deposits and simulated incoming transfers are not cashable.

---

## 1. How to run it

1. Open **VS Code**.
2. Choose **File → Open Folder** and open this `monte-wallet` folder.
3. Install the **Live Server** extension if you do not have it.
4. Right-click `index.html` → **Open with Live Server**.
5. Your browser opens the app (normally at `http://127.0.0.1:5500`).

### Demo account

On the landing page, click **Try the demo** (or **Explore the demo account** in the login dialog).

- Email: `demo@monte.app`
- Transaction PIN: `1234`

You can also create a brand-new wallet from the landing page.

> **Important:** `localStorage` belongs to one browser and one address. If you switch from `127.0.0.1:5500` to `localhost:5500`, you will see a different empty wallet. That is normal browser behaviour, not a bug.

---

## 2. Files in this project

| File | What it does |
| --- | --- |
| `index.html` | All page structure: landing page, dashboard, forms and dialogs. |
| `style.css` | Colours, layout, mobile design, animations and print styles. |
| `app.js` | Wallet logic, authentication, localStorage, bills, savings and receipts. |
| `README.md` | This guide. |

The code is split into numbered sections inside each file. Start at **section 1** of `app.js` and read downward.

---

## 3. Build order (if you are typing it manually)

Do not try to type all three files at once. Build in this order and test after each step.

### Step 1 — HTML skeleton
Create `index.html` with the `<head>`, icon sprite, guest landing container and an empty `app-shell`.

**Test:** the page opens with no console errors.

### Step 2 — Landing page
Add the header, hero section, feature cards, “how it works” section and footer.

**Test:** resize the window. The hero should stack on small screens.

### Step 3 — Auth dialog
Add the login / create-account dialog with name, email and 4-digit PIN fields.

**Test:** the tabs switch between **Log in** and **Create account**.

### Step 4 — Dashboard shell
Add the sidebar, top bar, low-balance banner and the five views:
Overview, Activity, Bills, Savings, Settings.

**Test:** the navigation switches views.

### Step 5 — Dialogs
Add the deposit, withdrawal, receive, budget, bill, goal, contribution, payment-method and receipt dialogs.

**Test:** every close button and the Escape key close a dialog.

### Step 6 — Design pass
Add `style.css` section by section: tokens → buttons/forms → landing → app shell → cards → responsive → print.

**Test:** the bottom navigation appears below 960px, and dialogs fit on a phone-sized screen.

### Step 7 — localStorage
In `app.js`, create `loadUsers()`, `writeUsers()`, `saveSession()` and `restoreSession()`.

**Test:** create an account, refresh the page, and you should still be logged in.

### Step 8 — Authentication
Add SHA-256 PIN hashing, sign-up, login, logout and the demo account.

**Test:** wrong PIN shows a red error; correct PIN opens the dashboard.

### Step 9 — Money actions
Add deposit, withdrawal, receive and bills-budget transfers. Update the balance, create a transaction and save the user after each action.

**Test:** in the demo account, test the simulated deposit and withdrawal locally. Live account withdrawals require confirmed ProwlPay M-Pesa funds.

### Step 10 — Bills and auto-pay
Add recurring bills and call `processDueBills()` when the app starts and every 60 seconds.

**Test:** create a bill with today as the due day, make sure the bills budget is large enough, and save. It should pay itself.

### Step 11 — Savings and settings
Add locked goals, contributions, claiming completed goals, profile changes, PIN changes, payment methods and appearance preferences.

**Test:** a goal cannot be deleted while it contains money.

### Step 12 — Receipts and polish
Add the receipt dialog, text download, print styles, toasts and validation messages.

**Test:** open any transaction → **Download** creates a `.txt` receipt.

---

## 4. What is included

### Guest landing
- Feature overview
- Log in and create-account buttons
- Demo-account shortcut
- Responsive layout

### Accounts
- Full name, email and 4-digit PIN sign-up
- Login and logout
- Saved session and wallet data
- Profile name/email updates
- PIN update with current-PIN check

### Wallet
- Available balance in KES (display can be switched to USD, EUR or GBP)
- Deposit using M-Pesa, bank or crypto
- ProwlPay M-Pesa STK deposits are credited only after provider confirmation
- ProwlPay B2C M-Pesa withdrawals with a live fee quote, server-side PIN verification, atomic reservation/refund and receipt status polling
- Bank/crypto deposits and incoming transfers are demo-only; they cannot fund live withdrawals
- Full transaction history and filters

### Bills
- Separate bills budget
- Recurring bills with amount and due day
- Automatic payment when the due day arrives and the budget can cover it
- Pause, edit and delete bills
- Short months are handled by paying on the last day

### Savings
- Locked goals with target and progress
- Contributions are removed from the available balance
- Completed goals can be claimed back to the wallet
- Goals with money cannot be deleted

### Safety and receipts
- Low-balance threshold and warning banner
- Alert on/off preference
- Downloadable text receipt
- Printable receipt layout

---

## 5. How the data is stored

There are two localStorage keys:

```js
"monteWallet.users.v1"   // every account, keyed by email
"monteWallet.session.v1" // the email of the logged-in account
```

Every account looks roughly like this:

```js
{
  id: "user_...",
  fullName: "Alex Monte",
  email: "demo@monte.app",
  pinHash: "…",
  createdAt: "2026-…",
  wallet: {
    balance: 27500,
    billsBudget: 5300,
    currency: "KES",
    lowBalanceThreshold: 500,
    alertsEnabled: true,
    methods: [],
    bills: [],
    goals: [],
    transactions: []
  }
}
```

Whenever money or settings change, the app calls:

```js
saveCurrentUser();
renderAll();
```

`saveCurrentUser()` writes the account back to localStorage. `renderAll()` redraws the screen from the saved data.

---

## 6. Beginner fixes — highlighted

> ### Fix 1: Nothing happens when I click a button
> Open the browser console (`F12` → Console). The usual cause is a JavaScript error or a mismatched ID. The HTML `id` must match the selector in `app.js` exactly.

> ### Fix 2: My account disappears after refresh
> Use the same address every time. `localhost:5500` and `127.0.0.1:5500` are different storage areas. Also check that you did not clear site data or use a private window.

> ### Fix 3: The balance updates but the list does not
> You changed the data but forgot to call `renderAll()`. In this project every successful action calls `saveCurrentUser()` and then `renderAll()`.

> ### Fix 4: Auto-pay is not running
> Three things must be true: the bill is active, today is on/after the due day, and the **bills budget** is large enough. Available balance does not count — only the bills budget does.

> ### Fix 5: The low-balance banner never appears
> The banner only appears when alerts are enabled, the threshold is greater than zero, and the balance is **below** the threshold. A balance equal to the threshold is not below it.

> ### Fix 6: A new account cannot deposit
> That is intentional. A new account has no connected payment method. Add M-Pesa, bank or crypto in **Settings → Payment methods**, then try again.

> ### Fix 7: The PIN is rejected after changing it
> The PIN is hashed with `crypto.subtle`. The comparison happens asynchronously, so the button briefly shows “Checking PIN…”. Do not refresh in the middle of that check.

> ### Fix 8: The receipt prints the whole app
> Keep the print CSS at the bottom of `style.css`. It hides everything except `#receipt-dialog` when the browser is printing.

> ### Fix 9: Layout breaks on a phone
> Check that the viewport meta tag is present in `<head>`:
> ```html
> <meta name="viewport" content="width=device-width, initial-scale=1.0" />
> ```

> ### Fix 10: Amounts look strange after switching currency
> Balances are always stored in KES. USD, EUR and GBP are **display-only** demo conversions. Forms still accept KES.

---

## 7. Suggested manual test checklist

1. Create a new account.
2. Try to deposit before adding a method — the app should open payment methods.
3. Add an M-Pesa number and make it default.
4. Use a demo account for simulated deposits. A configured live STK prompt charges real money.
5. Try a withdrawal with the wrong PIN — money must not move.
6. For a live withdrawal test, first complete a confirmed ProwlPay M-Pesa deposit, then verify the M-Pesa number, amount and fee before confirming.
7. Receive KES 1,000 from Loggy3.
8. Move KES 1,500 into the bills budget.
9. Add a bill due today for KES 1,000. It should auto-pay from the budget.
10. Create a savings goal and contribute to it.
11. Set the low-balance threshold above the current balance and confirm the warning banner.
12. Open a transaction and download its receipt.
13. Refresh the page — the wallet should still be there.
14. Log out and log back in with the same email and PIN.

---

## 8. Security note

This project is a learning wallet, not a bank or a regulated financial institution.

- The PIN is hashed with SHA-256 before storage, but a 4-digit PIN is still easy to guess by brute force.
- Demo wallet data is cached in localStorage and can be changed by someone with access to that browser profile.
- Payment methods are not independently verified by Monte Wallet.
- ProwlPay-enabled M-Pesa deposits and B2C withdrawals are real, irreversible money movement once accepted by the provider. Confirm the recipient, amount and fee before approval.
- Live withdrawals require a server-side ProwlPay key with the `initiate:payout` scope, a funded ProwlPay B2C wallet, and Supabase service-role access for the protected wallet and deposit RPCs.
- Only deposits confirmed and marked payout-eligible by the protected RPC count toward cashable funds; legacy deposit rows default to ineligible until audited. The server caps browser-synced balances and preserves payout receipts. Public Supabase access to wallet/deposit tables is revoked by the schema migration.

Do not use the demo account or simulated wallet actions as a source of funds.

---

## 9. Deploying the Dedicated Render Backend

Monte Wallet includes its own standalone Node/Express backend in `backend/` and a one-click Render Blueprint in `render.yaml`:

1. Go to [Render Dashboard](https://dashboard.render.com) → **New** → **Blueprint**.
2. Connect the `Monte-gg/monte-wallet-` repository.
3. Render automatically reads `render.yaml` and deploys `monte-wallet-api` (`https://monte-wallet-api.onrender.com`).
4. Configure environment variables on Render:
   - `PROWLPAY_API_KEY` — live ProwlPay key with the `initiate:payout` scope; its B2C wallet must be funded.
   - `PROWLPAY_BASE_URL` — normally `https://api.prowlpay.co.ke/v1`.
   - `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` — required for protected wallet/deposit access and atomic wallet RPCs. Never put the service-role key in the frontend.
   - Apply the latest `backend/supabase_schema.sql` in Supabase SQL Editor before deploying live money movement. It restricts public wallet/deposit access and installs the server-only credit, sync, reserve and refund functions. Existing deposit rows are not payout-eligible until audited.
   - `BREVO_API_KEY` + `BREVO_SENDER_EMAIL` — sends welcome emails on signup.

If your Render service gets a different URL (e.g. `monte-wallet-api-xxxx.onrender.com`), update `API_BASE_URL` at the top of `app.js`.

---

## 10. Good next steps

- Replace `localStorage` with a backend.
- Add real authentication and server-side PIN verification.
- Add transfer requests between two Monte Wallet users.
- Add transaction search, date grouping and CSV export.
- Add budget categories and spending reports.
- Add push/email notifications for due bills and low balances.
- Add a service worker so the demo works offline.

Enjoy building — and remember to test one small step at a time.
