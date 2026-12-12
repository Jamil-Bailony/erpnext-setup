// Mandoob: offline-first sales rep app for ERPNext (van sales, order taking, delivery).
//
// Online once: the rep logs in, the device registers, and bootstrap downloads items (stock,
// prices, images), customers (balances, locations, recent invoices), the route and open
// deliveries into IndexedDB. After that every action works offline: it is saved as an
// operation with a receipt number made on the device, and sent in order when online. The
// server is idempotent per operation, so resending never duplicates. See core.js.

import { APP_VERSION, P, S, call, load, pendingCount, refreshData, sessionInfo, setupDevice, syncNow } from "./core.js";
import { db } from "./db.js";
import { esc, go, startLocation, stopLocation, toast } from "./util.js";
import * as V from "./views.js";

const $app = document.getElementById("app");

S.hooks.status = () => {
	V.renderStatus();
	if (["#/outbox", "#/settings"].includes(location.hash)) route();
};
S.hooks.refreshed = () => {
	if (["", "#/", "#/route", "#/deliveries", "#/day", "#/money", "#/my-orders"].includes(location.hash.split("?")[0])) route();
};

// First run: one setup at a time (route() can be called again meanwhile, e.g. by the
// install prompt event).
let settingUp = null;
function setup() {
	settingUp = settingUp || doSetup().finally(() => (settingUp = null));
	return settingUp;
}

async function doSetup() {
	$app.innerHTML = `<div class="center"><div class="spinner"></div><p>جارٍ تحميل بياناتك…</p></div>`;
	try {
		if (!(await setupDevice())) return renderNoProfile();
		go("#/");
		route();
	} catch (e) {
		if (S.needLogin) return renderLogin();
		$app.innerHTML = `<div class="center"><p class="error">${esc(e.message)}</p>
			<p>يحتاج التشغيل الأول إلى اتصال بالإنترنت.</p><button class="btn" data-action="retry-setup">إعادة المحاولة</button></div>`;
	}
}

function renderLogin() {
	$app.innerHTML = `<div class="center"><img src="/assets/mandoob/pwa/icon-192.png" width="72" height="72" alt="">
		<h2>مندوب</h2><p>سجّل الدخول بحسابك للمتابعة.</p>
		<a class="btn primary" href="/login?redirect-to=/mandoob">تسجيل الدخول</a>
		${pendingCount() ? `<p class="muted">لديك ${pendingCount()} عملية محفوظة على الجهاز، سترسل بعد تسجيل الدخول.</p>` : ""}</div>`;
}

function renderNoProfile() {
	$app.innerHTML = `<div class="center"><h2>مندوب</h2>
		<p>لا يوجد ملف مندوب مفعّل للمستخدم ${esc(S.user)}.</p>
		<p class="muted">اطلب من المدير إنشاء "Mandoob Profile" لحسابك ثم أعد المحاولة.</p>
		<button class="btn" data-action="retry-setup">إعادة المحاولة</button></div>`;
}

const ROUTES = {
	"": V.viewHome,
	route: (p) => V.viewRoute(p),
	"route-edit": (_, a) => V.viewRouteEdit(a[0]),
	load: () => V.viewLoad(),
	unload: () => V.viewUnload(),
	money: () => V.viewMoney(),
	expense: () => V.viewExpense(),
	"my-orders": () => V.viewMyOrders(),
	customers: (p) => V.viewCustomers(p),
	customer: (_, a) => V.viewCustomer(a[0]),
	"edit-customer": (_, a) => V.viewEditCustomer(a[0]),
	"new-customer": (p) => V.viewNewCustomer(p),
	cart: (_, a) => {
		const mode = a[0] === "invoice" && !P().allow_van_sales ? "order" : a[0];
		return V.viewCart(mode, a[1]);
	},
	catalog: () => V.viewCatalog(),
	stock: (p) => V.viewStock(p),
	collect: (_, a) => V.viewCollect(a[0]),
	statement: (_, a) => V.viewStatement(a[0]),
	return: (_, a) => V.viewReturn(a[0]),
	visit: (_, a) => V.viewVisit(a[0]),
	deliveries: () => V.viewDeliveries(),
	delivery: (_, a) => V.viewDelivery(a[0]),
	day: () => V.viewDay(),
	history: () => V.viewHistory(),
	outbox: () => V.viewOutbox(),
	receipt: (_, a) => V.viewReceipt(a[0]),
	settings: () => V.viewSettings(),
};

async function route() {
	if (!S.boot) return setup();
	if (S.needLogin) return renderLogin();
	if (!document.hidden) startLocation();
	const [path, query] = (location.hash.slice(1) || "/").split("?");
	const [name = "", ...args] = path.split("/").filter(Boolean).map(decodeURIComponent);
	const view = ROUTES[name] || V.viewHome;
	try {
		await view(new URLSearchParams(query || ""), args);
	} catch (e) {
		console.error(e);
		toast(`خطأ في الشاشة: ${e.message}`, "warn");
	}
}

// Buttons shared by several screens.
document.addEventListener("click", async (e) => {
	const el = e.target.closest("[data-action]");
	if (!el) return;
	const a = el.dataset.action;
	if (a === "sync") return syncNow();
	if (a === "retry-setup") return setup();
	if (a === "print") return window.print();
	if (a === "install") {
		if (!S.installEvt) return;
		S.installEvt.prompt();
		const choice = await S.installEvt.userChoice.catch(() => null);
		S.installEvt = null;
		if (choice?.outcome === "accepted") toast("تم تثبيت التطبيق", "ok");
		return route();
	}
	if (a === "refresh") {
		try {
			await sessionInfo();
			await refreshData();
			toast("تم التحديث", "ok");
			route();
		} catch (err) {
			toast(err.message, "warn");
		}
		return;
	}
	if (a === "tg-link") {
		const code = document.getElementById("tgcode").value.trim();
		if (!code) return;
		try {
			await sessionInfo();
			const r = await call("link_telegram", { code });
			toast(r?.message || "تم الربط", "ok");
		} catch (err) {
			toast(err.message, "warn");
		}
		return;
	}
	if (a === "logout") {
		if (pendingCount()) return toast("أرسل كل العمليات أولًا (مزامنة)", "warn");
		if (!confirm("تسجيل الخروج وحذف بيانات هذا الجهاز؟")) return;
		await db.wipe();
		location.href = "/?cmd=web_logout";
	}
});

window.addEventListener("hashchange", route);
window.addEventListener("online", () => syncNow({ quiet: true }));
window.addEventListener("offline", () => V.renderStatus());
setInterval(() => {
	if (pendingCount() && navigator.onLine) syncNow({ quiet: true });
}, 60000);

// Install as an app (Android Chrome fires this on HTTPS once the app qualifies).
window.addEventListener("beforeinstallprompt", (e) => {
	e.preventDefault();
	S.installEvt = e;
	if (S.boot && ["", "#/", "#/settings"].includes(location.hash)) route();
});
window.addEventListener("appinstalled", () => {
	S.installEvt = null;
	toast("تم تثبيت «مندوب» على الهاتف", "ok");
});

if ("serviceWorker" in navigator && window.isSecureContext) {
	navigator.serviceWorker.register(`/mandoob-sw.js?v=${APP_VERSION}`, { scope: "/mandoob" }).catch((e) => console.warn("SW", e));
}

// A refused save (e.g. location required and off) shows its reason instead of failing silently.
window.addEventListener("unhandledrejection", (e) => {
	if (e.reason?.message) toast(e.reason.message, "warn");
});

// Keep the position fresh while the app is on screen; stop when hidden to save battery.
document.addEventListener("visibilitychange", () => {
	if (!S.boot) return;
	if (document.hidden) stopLocation();
	else startLocation();
});

(async () => {
	await load();
	await route();
	if (S.boot) syncNow({ quiet: true });
})();
