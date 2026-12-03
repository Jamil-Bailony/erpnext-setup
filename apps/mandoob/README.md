# Mandoob (مندوب): van sales for ERPNext

Offline-first Arabic app for sales reps who sell from a van: sell, collect cash, add customers
and log visits with no internet, then sync to ERPNext. Managers settle cash per rep per day
and follow everything from Desk or Telegram.

## Pieces

| Part | Where | What |
|---|---|---|
| Rep app | `/mandoob` (`www/mandoob.*`, `public/pwa/`) | Installable web app (PWA), IndexedDB storage, service worker for offline start |
| API | `mandoob/api/v1.py` | `session_info`, `register_device`, `bootstrap`, `sync_ops`, `link_telegram` |
| Sync | `mandoob/sync.py` | Idempotent processing of device operations into Sales Invoice, Payment Entry, Customer, Mandoob Visit |
| Setup | DocTypes `Mandoob Profile`, `Mandoob Device`, `Mandoob Settings` | Rep -> van warehouse, price list, cash account, route (territory) |
| Control | `Mandoob Sync Log` (Retry button), report `Mandoob Daily Settlement` | What did not enter ERPNext and why; cash to hand over |
| Telegram | `mandoob/telegram/bot.py`, `Mandoob Telegram Chat` | Menus for reps/managers, balance lookup, van load request with approval, alerts, daily summary |

## Setting up a rep

1. Warehouse for the van (e.g. `Van 1 - ABC`), under the company.
2. User for the rep (Website User is enough: the rep never needs Desk), with a password.
3. **Mandoob Profile**: user, company, van warehouse, load-from warehouse, price list, cash
   mode of payment (with an account for the company), optional territory (route) and sales person.
4. Load the van: Profile > Van > Load Van (a Material Transfer from the main warehouse).
5. The rep opens `https://<site>/mandoob` on the phone, logs in once while online, and installs
   the app (browser menu > Add to Home screen).

## Offline rules

- Every operation has a UUID made on the device; the server names its Sync Log by it, so
  resending never duplicates.
- Receipt numbers are made on the device: `<device prefix>-000123`. The server tracks the
  highest number per device so a reinstalled app continues after it.
- Van stock and customer balances on the phone = last server snapshot + every operation not
  yet confirmed.
- The app refuses to sell more than the van holds. If ERPNext still refuses (stock moved in
  the meantime), the operation becomes a **Conflict**: kept on the phone, retried at each sync,
  shown to managers (Desk + Telegram). Fix the cause, press Retry or wait for the next sync.
- After `Max Days Without Sync` (default 7) the app blocks new sales until it syncs.

## Requirements

- HTTPS (or `localhost`) for the service worker, i.e. for the app to open with no internet.
  Over plain HTTP on a LAN IP it still works while the page stays open, but cannot start offline.
- Rep sessions: set System Settings > Session Expiry long enough for the longest trip offline
  (e.g. `720:00`); an expired session only needs a new login, nothing recorded is lost.

## Not in this version

Returns, discounts/promotions, taxes on van invoices, multiple currencies on one device,
Bluetooth printer driver (printing goes through the phone's print dialog), native Android app.
