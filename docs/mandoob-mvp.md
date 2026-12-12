# Mandoob (مندوب): van sales MVP

Status: v0.4 on branch `feat/mandoob-van-sales`, tested on the PC dev bench only. Not deployed.
The Arabic guide ([mandoob-mvp.ar.md](mandoob-mvp.ar.md)) is the current, complete one; this file keeps the
original brief.

v0.2 adds: rep types (van sales, order taking, delivery) with permissions; weekly route; catalog
with images, variants and van/warehouse stock; cart with line and invoice discounts (limited per
rep); orders (Sales Order for the warehouse, assigned to a delivery rep) and deliveries (invoice
from the order); returns against the customer's invoices at the price sold (credit note);
payment methods per rep (cash into the rep's own cash account, bank transfer, Sham Cash with
reference); customer statement (offline + full from the server); WhatsApp to the customer's
number and receipt/statement as an image; shop location on the customer; install prompt;
settlement report split into cash and transfers.

v0.3 adds: a home screen grouped by permission (the delivery rep's main button is "deliver", no
sale tile unless allowed); the rep edits his own weekly route; van load requests (for tomorrow,
filled from today's sales) and unloads, both submitted Material Requests the storekeeper turns
into a transfer; cash custody: each rep's own cash account is what he holds, expenses (Journal
Entry with receipt photo, types and limits in Mandoob Settings), cash refunds on returns (Payment
Entry from his box) and cash handovers (draft Internal Transfer the cashier submits, also from a
Telegram button); orders with a delivery date and an optional advance (Payment Entry against the
Sales Order, used up by the delivery invoice), "my orders" with the order's stage, and a Desk
button that loads an order into the delivery rep's van; every rep linked to a Sales Person with a
commission rate (ERPNext computes incentives; the settlement report shows them); the reference
field only for transfers; the whole Desk side translated to Arabic (`translations/ar.csv`) and a
"Mandoob" workspace with counters.

v0.4 adds: the route belongs to the rep (read-only in Desk); "sort by nearest" on the phone
(nearest neighbour + 2-opt, start at my position or the first shop, open or back to start, no
internet needed), distance and time estimates (straight line x 1.3, speed and minutes per stop in
Mandoob Settings), a Leaflet route map (Frappe's Leaflet, tiles URL in settings) and a "next shop"
Google Maps directions link; every operation carries the phone's position (watchPosition while the
app is visible, last fix up to 2 minutes old), stored on the Mandoob Sync Log and checked against
the shop (At Shop, Far From Shop, Weak Signal, Shop Has No Location, No Location, Remote for phone
orders and transfers), optional "require location"; a Desk "Rep Map" page (operations, actual path,
planned route, far operations linked to their shop, set the shop's location from an operation) and
location columns in the settlement. Map choices and the deferred list (OSRM, background tracking,
mock-location detection, smart routes) are in the Arabic guide, section 6. Launch checklist:
section 12. Test users: section 9.

## 1. The problem we sell against

Distributors in Syria (food, drinks, cleaning, stationery, bakeries, water) run reps in vans.
Today:

- Invoices are on paper or in a phone notebook; the office re-types them at night.
- Internet and power drop on the route, so online apps stop working exactly when they are needed.
- Nobody knows a shop's real balance on the spot; reps sell on credit to shops already over the limit.
- End-of-day cash settlement takes hours and money goes missing between "sold" and "handed over".
- The owner learns what happened tomorrow, if at all.

## 2. What the MVP does

| For | What |
|---|---|
| Rep (phone, Arabic, works with no internet) | Sell from the van (search or barcode/camera), cash or credit or part; collect old debts; add a new shop; log a visit with no sale and GPS; see van stock and each shop's balance; print or WhatsApp the receipt |
| Manager (ERPNext Desk) | Rep profile (van warehouse, prices, route); load/unload van; daily settlement per rep (sales, cash to hand over, credit, visits); list of anything that did not enter the books, with Retry; block a lost phone |
| Owner/manager (Telegram) | Today's summary per rep, alert when a sale could not post, van stock of any rep, customer balance, approve a rep's van-load request with one button; automatic daily summary at a set hour |
| Rep (Telegram) | My van stock, my sales today, a customer's balance, request a van load (guided form) |

Everything lands in ERPNext as real documents: Sales Invoice (stock out of the van), Payment
Entry (cash), Customer, Material Request; accounting and stock reports work as usual.

### Built to be trusted offline

- Every action is saved on the phone first, with its own receipt number (`M001-000123`).
- Sending twice never duplicates (each action has a unique id the server remembers).
- The phone shows stock and balances including what has not synced yet.
- If the books refuse something (e.g. the van was short in the system), nothing is lost: it
  stays on the phone, retries at every sync, and the manager is told why.
- A phone that has not synced for 7 days (configurable) stops selling until it syncs.

## 3. Why we win

- Works offline, which Frappe's tools and most local apps do not, where Syria needs it most.
- Arabic first, from the rep's screen to the manager's report and the bot.
- Full ERP behind it (stock, accounts, credit limits), not a standalone order app.
- Telegram is already on every phone; managers get control without opening a system.
- Runs on cheap Android phones from the browser (install to home screen); no app store needed.

## 4. Pricing proposal (to test with the first customers)

| | Price |
|---|---|
| Setup (items, prices, customers, route, 1 training session) | $150 one time |
| Per rep device | $6 / month (annual: 10 months) |
| Telegram bot + daily summary | included |
| Hosting | inside the platform plan (Distribution plan includes 5 devices) |

A distributor with 4 reps pays $150 + $24/month. One prevented cash loss pays for a year.

Pitch (Arabic): «مندوبك يبيع ويحصّل حتى بدون إنترنت، وكل فاتورة تدخل حسابات شركتك تلقائيًا.
تعرف رصيد كل محل وأنت في مكتبك أو من تيليجرام، وتنتهي التسوية اليومية بدقائق بدل ساعات.»

## 5. Pilot plan

One distributor, 1-2 reps, 2 weeks, on the hosted platform (not the factory Pi).

Success means:
- zero lost or duplicated invoices (count paper vs system for the first 3 days);
- daily settlement under 15 minutes;
- reps use it every day without calling us;
- sync problems under 2% of operations, each one understood.

## 6. How to test it now (PC)

Dev server: `./dev start -d`, then open http://mandoob.localhost:8001 (it serves this site; to go
back to your usual site: `./dev bench use erp.localhost` and restart).

| Who | Login |
|---|---|
| Manager (Desk) | Administrator / admin |
| Rep (app at http://mandoob.localhost:8001/mandoob) | rep1@mandoob.test / Rep1-Test-2026 |

Demo data: company متجر تجريبي, van «سيارة 1 - TST» loaded with 6 items, route «خط الميدان» with
5 shops; «بقالة الأمل» owes 90.

Scenarios:
1. Rep: sell to a shop, part cash. Check the receipt, then in Desk the Sales Invoice and Payment
   Entry (filter "Van Receipt No.").
2. Offline: in Chrome DevTools (F12 > Network > Offline) or by stopping the server
   (`./dev stop`), reload `/mandoob`: it still opens. Make a sale, add a new shop and sell to
   it, collect from «بقالة الأمل», log a visit. The top bar shows how many wait.
   Back online (`./dev start -d`): they sync by themselves within a minute, or press مزامنة.
3. Conflict: sell more of an item than the van has in Desk (e.g. lower van stock with a
   Material Transfer while the phone is offline, then sell). The sale shows "يحتاج مراجعة";
   Desk > Mandoob Sync Log shows why; load the stock and press Retry.
4. Settlement: Desk > report "Mandoob Daily Settlement".
5. Manager: Mandoob Profile > Van > Load Van / Van Stock / Daily Settlement.
6. Telegram (needs a bot from @BotFather): Mandoob Settings > enable, paste token, mode
   Polling. Send /start to the bot, enter the code in the app (الإعدادات > ربط تيليجرام) for
   the rep, and in Mandoob Settings > Link My Telegram for the manager.

On a real phone: the app must be on HTTPS (or localhost) to open with no internet. On the LAN
over plain HTTP it works while open but cannot start offline. For a phone test on the LAN, in
Chrome on the phone open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add
`http://<PC IP>:8001`, restart Chrome.

Automated checks used during development (rerunnable on the demo site):
`development/scratch/test_mandoob_sync.py`, `test_mandoob_telegram.py` (via `./dev run`), and a
headless Chrome offline test (outside the repo).

## 7. Before any deployment

- **HTTPS** for the site that reps use (domain + certificate). Required for offline start.
- `deploy.sh deploy` installs every app in the image on the site. Deploying this branch to the
  Pi would install mandoob on the factory site. Decide first: separate site/stack for van
  sales customers (platform), or deliberately on erp.local.
- Rep users can be Website Users (no Desk). Set System Settings > Session Expiry to cover the
  longest offline trip (the demo uses 720 hours).
- Telegram Polling uses one long-queue worker about a minute every minute while enabled.
  On a shared small server prefer Webhook (needs public HTTPS).

## 8. Next (v0.2, after the pilot feedback)

1. Returns and exchanges from the van; cancel an invoice with manager approval.
2. Discounts with limits per rep; promotions (buy X get Y).
3. Android app wrapper for Bluetooth thermal printers and reliable storage.
4. USD/SYP: price lists in USD, receipts in both.
5. Route days and a map of visits; shops not visited this week.
6. End-of-day van count (stock reconciliation) from the phone.
7. Customer statement on request through Telegram/WhatsApp.
8. Photos (shop front, signed delivery).

## 9. Risks

| Risk | Answer |
|---|---|
| Phone browser clears data | Ask for persistent storage (done); Android wrapper in v0.2; sync often |
| Lost/stolen phone | Block the device in Desk; nothing on it after the next sync attempt |
| Wrong van stock in the system | Conflicts never lose the sale; settlement shows problems before cash count |
| Rep forgets to sync for days | Max days without sync blocks selling |
| Server update while phones are offline | API is versioned (v1); old apps keep syncing |
