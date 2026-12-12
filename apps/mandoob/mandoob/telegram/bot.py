"""Telegram bot: menus for reps and managers, guided forms, alerts and a daily summary.

Telegram reaches the site in one of two ways (Mandoob Settings > Update Mode):
  Polling  a scheduler tick every minute starts a short long-poll job (getUpdates). Works on
           a LAN or VPN with no public address (the Pi). Replies take a few seconds.
  Webhook  Telegram POSTs to /api/method/mandoob.telegram.bot.webhook. Needs public HTTPS.

Linking: a user sends /start, the bot answers with a 6-digit code, the user enters it in the
van app (Settings) or in Desk (Mandoob Settings > Link My Telegram). A manager can also set
the user on the Mandoob Telegram Chat record.

Who sees what: a user with a Mandoob Profile gets the rep menu; Sales Manager or System
Manager gets the manager menu (both if both).
"""

import html
import json
import random
import time

import frappe
import requests
from frappe import _
from frappe.utils import add_to_date, cint, flt, get_url, getdate, now_datetime, nowdate

TIMEOUT = 15
MANAGER_ROLES = {"Sales Manager", "System Manager"}
STOCK_ROLES = {"Stock Manager", "Stock User"}  # storekeepers: van load / unload requests
CASH_ROLES = {"Accounts Manager", "Accounts User", "System Manager"}  # confirm cash handovers

# Menu labels (reply keyboard). The text the user taps comes back as a message.
M_STOCK = "📦 مخزون سيارتي"
M_MY_SALES = "💰 مبيعاتي اليوم"
M_BALANCE = "👤 رصيد عميل"
M_LOAD = "🚚 طلب تحميل"
M_SUMMARY = "📊 ملخص اليوم"
M_PROBLEMS = "⚠️ مشاكل المزامنة"
M_VANS = "🚛 مخزون السيارات"
M_HELP = "❓ مساعدة"
M_CANCEL = "✖️ إلغاء"


# --- Telegram API ------------------------------------------------------------------------------


def settings():
	return frappe.get_single("Mandoob Settings")


def bot_token(s=None):
	s = s or settings()
	return s.get_password("telegram_bot_token", raise_exception=False)


def tg(method, timeout=TIMEOUT, token=None, **params):
	token = token or bot_token()
	if not token:
		frappe.throw(_("Telegram bot token is not set in Mandoob Settings"))
	r = requests.post(f"https://api.telegram.org/bot{token}/{method}", json=params, timeout=timeout)
	data = r.json()
	if not data.get("ok"):
		raise frappe.ValidationError(f"Telegram {method}: {data.get('description')}")
	return data.get("result")


def send(chat_id, text, keyboard=None, inline=None):
	params = {"chat_id": chat_id, "text": text[:4000], "parse_mode": "HTML", "disable_web_page_preview": True}
	if inline is not None:
		params["reply_markup"] = {"inline_keyboard": inline}
	elif keyboard is not None:
		params["reply_markup"] = {"keyboard": keyboard, "resize_keyboard": True, "is_persistent": True}
	try:
		return tg("sendMessage", **params)
	except Exception:
		frappe.log_error(title="Mandoob Telegram send failed")


def e(s):
	return html.escape(str(s or ""))


def money(v):
	return f"{flt(v):,.2f}".rstrip("0").rstrip(".")


# --- updates -----------------------------------------------------------------------------------


def tick():
	"""Scheduler (every minute): start a polling job if the bot runs in polling mode."""
	s = settings()
	if not (s.telegram_enabled and s.telegram_mode == "Polling" and bot_token(s)):
		return
	frappe.enqueue(
		"mandoob.telegram.bot.poll", queue="long", timeout=120, job_id="mandoob_telegram_poll", deduplicate=True
	)


def poll(seconds=55):
	"""Long-poll Telegram for about a minute; the next tick starts the next round."""
	deadline = time.monotonic() + seconds
	while time.monotonic() < deadline - 5:
		offset = cint(frappe.db.get_single_value("Mandoob Settings", "telegram_update_offset"))
		wait = max(1, min(25, int(deadline - time.monotonic() - 5)))
		try:
			updates = _get_updates(offset, wait)
		except Exception:
			frappe.log_error(title="Mandoob Telegram poll failed")
			return
		for u in updates:
			try:
				handle_update(u)
				frappe.db.commit()
			except Exception:
				frappe.db.rollback()
				frappe.log_error(title="Mandoob Telegram update failed", message=json.dumps(u, ensure_ascii=False))
			frappe.db.set_single_value("Mandoob Settings", "telegram_update_offset", u["update_id"] + 1)
			frappe.db.commit()


def _get_updates(offset, wait):
	token = bot_token()
	r = requests.post(
		f"https://api.telegram.org/bot{token}/getUpdates",
		json={"offset": offset, "timeout": wait, "allowed_updates": ["message", "callback_query"]},
		timeout=wait + 10,
	)
	data = r.json()
	if not data.get("ok"):
		raise frappe.ValidationError(data.get("description"))
	return data["result"]


@frappe.whitelist(allow_guest=True, methods=["POST"])
def webhook():
	s = settings()
	if not (s.telegram_enabled and s.telegram_mode == "Webhook"):
		raise frappe.PermissionError
	if frappe.get_request_header("X-Telegram-Bot-Api-Secret-Token") != s.telegram_webhook_secret:
		raise frappe.PermissionError
	update = json.loads(frappe.request.data or b"{}")
	frappe.set_user("Administrator")
	handle_update(update)
	return "ok"


def handle_update(u):
	if "callback_query" in u:
		q = u["callback_query"]
		chat = get_chat(q["message"]["chat"]["id"], q.get("from"))
		try:
			tg("answerCallbackQuery", callback_query_id=q["id"])
		except Exception:
			pass
		if chat.user and chat.enabled:
			on_callback(chat, q.get("data") or "")
		return
	msg = u.get("message")
	if not msg or msg.get("chat", {}).get("type") != "private":
		return
	chat = get_chat(msg["chat"]["id"], msg.get("from"))
	text = (msg.get("text") or "").strip()
	if not chat.user or not chat.enabled:
		return send_link_code(chat)
	on_message(chat, text)


def get_chat(chat_id, sender=None):
	chat_id = str(chat_id)
	if frappe.db.exists("Mandoob Telegram Chat", chat_id):
		return frappe.get_doc("Mandoob Telegram Chat", chat_id)
	name = " ".join(filter(None, [(sender or {}).get("first_name"), (sender or {}).get("last_name")]))
	if (sender or {}).get("username"):
		name = f"{name} (@{sender['username']})".strip()
	chat = frappe.get_doc({"doctype": "Mandoob Telegram Chat", "chat_id": chat_id, "telegram_name": name or chat_id})
	chat.insert(ignore_permissions=True)
	return chat


def send_link_code(chat):
	code = f"{random.SystemRandom().randint(0, 999999):06d}"
	chat.db_set({"link_code": code, "code_expires": add_to_date(now_datetime(), minutes=30)})
	send(
		chat.chat_id,
		"أهلًا بك 👋\n"
		f"رمز الربط: <code>{code}</code>\n\n"
		"أدخل هذا الرمز في تطبيق المندوب: الإعدادات ← ربط تيليجرام.\n"
		"المدير: من النظام افتح Mandoob Settings ← Link My Telegram.\n"
		"الرمز صالح 30 دقيقة.",
	)


def link_chat(code, user):
	code = (code or "").strip()
	name = frappe.db.get_value(
		"Mandoob Telegram Chat", {"link_code": code, "code_expires": (">", now_datetime())}, "name"
	)
	if not code or not name:
		frappe.throw(_("Invalid or expired code. Send /start to the bot for a new one."))
	chat = frappe.get_doc("Mandoob Telegram Chat", name)
	chat.flags.ignore_permissions = True
	chat.update({"user": user, "link_code": None, "code_expires": None, "linked_on": now_datetime(), "enabled": 1, "state": None})
	chat.save()
	send(chat.chat_id, f"تم ربط حسابك ✅ {e(frappe.utils.get_fullname(user))}", keyboard=menu(user))
	return {"message": _("Telegram linked")}


# --- who is who --------------------------------------------------------------------------------


def rep_profile(user):
	name = frappe.db.get_value("Mandoob Profile", {"user": user, "enabled": 1})
	return frappe.get_doc("Mandoob Profile", name) if name else None


def is_manager(user):
	return bool(MANAGER_ROLES & set(frappe.get_roles(user)))


def menu(user):
	rows = []
	if rep_profile(user):
		rows += [[M_STOCK, M_MY_SALES], [M_BALANCE, M_LOAD]]
	if is_manager(user):
		rows += [[M_SUMMARY, M_PROBLEMS], [M_VANS] + ([] if rep_profile(user) else [M_BALANCE])]
	rows.append([M_HELP])
	return rows


def manager_chats():
	return role_chats(MANAGER_ROLES)


def role_chats(roles):
	chats = frappe.get_all("Mandoob Telegram Chat", filters={"enabled": 1, "user": ("is", "set")}, fields=["chat_id", "user"])
	return [c for c in chats if roles & set(frappe.get_roles(c.user))]


def user_chats(user):
	return frappe.get_all("Mandoob Telegram Chat", filters={"user": user, "enabled": 1}, pluck="chat_id") if user else []


# --- conversation ------------------------------------------------------------------------------


def get_state(chat):
	try:
		return json.loads(chat.state or "{}")
	except ValueError:
		return {}


def set_state(chat, state):
	chat.db_set("state", json.dumps(state, ensure_ascii=False) if state else None)


def on_message(chat, text):
	user = chat.user
	state = get_state(chat)
	if text in ("/start", "/menu", M_HELP, M_CANCEL, "/cancel"):
		set_state(chat, None)
		return send(chat.chat_id, help_text(user), keyboard=menu(user))
	if text == M_STOCK and rep_profile(user):
		return send(chat.chat_id, van_stock_text(rep_profile(user)))
	if text == M_MY_SALES and rep_profile(user):
		return send(chat.chat_id, day_text(nowdate(), user))
	if text == M_BALANCE:
		set_state(chat, {"flow": "balance"})
		return send(chat.chat_id, "اكتب جزءًا من اسم العميل:", keyboard=[[M_CANCEL]])
	if text == M_LOAD and rep_profile(user):
		set_state(chat, {"flow": "load", "lines": []})
		return send(chat.chat_id, "🚚 طلب تحميل للسيارة\nاكتب اسم الصنف (أو جزءًا منه):", keyboard=[[M_CANCEL]])
	if text == M_SUMMARY and is_manager(user):
		return send(chat.chat_id, day_text(nowdate()))
	if text == M_PROBLEMS and is_manager(user):
		return send(chat.chat_id, problems_text())
	if text == M_VANS and is_manager(user):
		profiles = frappe.get_all("Mandoob Profile", filters={"enabled": 1}, fields=["name", "full_name"])
		return send(chat.chat_id, "اختر المندوب:", inline=[[{"text": p.full_name or p.name, "callback_data": f"vs:{p.name}"[:64]}] for p in profiles])

	flow = state.get("flow")
	if flow == "balance":
		return search_customers(chat, text)
	if flow == "load":
		return load_flow_text(chat, state, text)
	send(chat.chat_id, "اختر من القائمة 👇", keyboard=menu(user))


def on_callback(chat, data):
	user = chat.user
	kind, _sep, arg = data.partition(":")
	if kind == "bal":
		return send(chat.chat_id, customer_text(arg))
	if kind == "vs" and is_manager(user) and frappe.db.exists("Mandoob Profile", arg):
		return send(chat.chat_id, van_stock_text(frappe.get_doc("Mandoob Profile", arg)))
	if kind == "li":
		return load_pick_item(chat, arg)
	if kind == "lsend":
		return load_submit(chat)
	if kind == "ladd":
		state = get_state(chat)
		state["step"] = "item"
		set_state(chat, state)
		return send(chat.chat_id, "اكتب اسم الصنف التالي:")
	if kind == "lcancel":
		set_state(chat, None)
		return send(chat.chat_id, "تم الإلغاء.", keyboard=menu(user))
	if kind in ("mrok", "mrno") and is_manager(user):
		return decide_load(chat, arg, approve=kind == "mrok")
	if kind == "hok" and CASH_ROLES & set(frappe.get_roles(user)):
		return confirm_handover(chat, arg)


def help_text(user):
	lines = [f"مرحبًا {e(frappe.utils.get_fullname(user))}", ""]
	if rep_profile(user):
		lines += [
			f"{M_STOCK}: كميات سيارتك الآن",
			f"{M_MY_SALES}: فواتيرك وتحصيلك اليوم",
			f"{M_BALANCE}: رصيد أي عميل",
			f"{M_LOAD}: اطلب بضاعة من المستودع لتحميل السيارة",
		]
	if is_manager(user):
		lines += [
			f"{M_SUMMARY}: مبيعات ونقد كل مندوب اليوم",
			f"{M_PROBLEMS}: عمليات لم تدخل النظام",
			f"{M_VANS}: مخزون سيارة أي مندوب",
			"يصلك ملخص يومي وتنبيه عند أي مشكلة مزامنة.",
		]
	return "\n".join(lines)


# --- answers -----------------------------------------------------------------------------------


def van_stock_text(profile):
	rows = frappe.get_all(
		"Bin",
		filters={"warehouse": profile.warehouse, "actual_qty": ("!=", 0)},
		fields=["item_code", "actual_qty", "stock_uom"],
		order_by="actual_qty desc",
		limit=60,
	)
	if not rows:
		return f"🚚 {e(profile.warehouse)}\nالسيارة فارغة."
	names = dict(frappe.get_all("Item", filters={"name": ("in", [r.item_code for r in rows])}, fields=["name", "item_name"], as_list=True))
	body = "\n".join(f"• {e(names.get(r.item_code, r.item_code))}: <b>{money(r.actual_qty)}</b> {e(r.stock_uom)}" for r in rows)
	return f"🚚 <b>{e(profile.full_name or profile.user)}</b> — {e(profile.warehouse)}\n{body}"


def day_rows(date, user=None):
	cond = {"docstatus": 1, "posting_date": date, "mandoob_user": user or ("is", "set")}
	out = {}
	for si in frappe.get_all("Sales Invoice", filters=cond, fields=["mandoob_user", "grand_total"]):
		r = out.setdefault(si.mandoob_user, frappe._dict(invoices=0, sales=0.0, cash=0.0, problems=0))
		r.invoices += 1
		r.sales += flt(si.grand_total)
	for pe in frappe.get_all("Payment Entry", filters=cond, fields=["mandoob_user", "paid_amount"]):
		r = out.setdefault(pe.mandoob_user, frappe._dict(invoices=0, sales=0.0, cash=0.0, problems=0))
		r.cash += flt(pe.paid_amount)
	lcond = {"status": ("in", ["Conflict", "Failed"]), "client_time": ("between", [f"{date} 00:00:00", f"{date} 23:59:59"])}
	if user:
		lcond["user"] = user
	for log in frappe.get_all("Mandoob Sync Log", filters=lcond, fields=["user"]):
		out.setdefault(log.user, frappe._dict(invoices=0, sales=0.0, cash=0.0, problems=0)).problems += 1
	return out


def day_text(date, user=None):
	rows = day_rows(date, user)
	title = f"📊 <b>{e(date)}</b>"
	if not rows:
		return f"{title}\nلا توجد مبيعات بعد."
	parts = [title]
	tot_sales = tot_cash = 0
	for u, r in rows.items():
		tot_sales += r.sales
		tot_cash += r.cash
		parts.append(
			f"\n<b>{e(frappe.utils.get_fullname(u))}</b>\n"
			f"فواتير: {r.invoices} · مبيعات: {money(r.sales)}\n"
			f"نقد مستلم: {money(r.cash)}" + (f"\n⚠️ مشاكل مزامنة: {r.problems}" if r.problems else "")
		)
	if not user and len(rows) > 1:
		parts.append(f"\n<b>الإجمالي</b>: مبيعات {money(tot_sales)} · نقد {money(tot_cash)}")
	return "\n".join(parts)


def problems_text():
	logs = frappe.get_all(
		"Mandoob Sync Log",
		filters={"status": ("in", ["Conflict", "Failed"])},
		fields=["name", "user", "receipt_no", "op_type", "error", "status"],
		order_by="modified desc",
		limit=10,
	)
	if not logs:
		return "✅ لا توجد مشاكل مزامنة."
	lines = ["⚠️ <b>عمليات لم تدخل النظام</b>"]
	for log in logs:
		url = get_url(f"/app/mandoob-sync-log/{log.name}")
		err = (log.error or "").splitlines()[0][:150] if log.status == "Conflict" else "خطأ في النظام"
		lines.append(f"\n• {e(log.receipt_no)} ({e(log.op_type)}) — {e(frappe.utils.get_fullname(log.user))}\n{e(err)}\n<a href=\"{e(url)}\">فتح</a>")
	return "\n".join(lines)


def search_customers(chat, text):
	if len(text) < 2:
		return send(chat.chat_id, "اكتب حرفين على الأقل.")
	filters = {"disabled": 0, "customer_name": ("like", f"%{text}%")}
	profile = rep_profile(chat.user)
	if profile and profile.territory and not is_manager(chat.user):
		from frappe.utils.nestedset import get_descendants_of

		filters["territory"] = ("in", [profile.territory, *get_descendants_of("Territory", profile.territory)])
	rows = frappe.get_all("Customer", filters=filters, fields=["name", "customer_name"], limit=8)
	if not rows:
		return send(chat.chat_id, "لم أجد عميلًا بهذا الاسم. جرّب اسمًا آخر.")
	send(chat.chat_id, "اختر العميل:", inline=[[{"text": r.customer_name, "callback_data": f"bal:{r.name}"[:64]}] for r in rows])


def customer_text(customer):
	if not frappe.db.exists("Customer", customer):
		return "العميل غير موجود."
	c = frappe.db.get_value("Customer", customer, ["customer_name", "mobile_no"], as_dict=True)
	gl = frappe.qb.DocType("GL Entry")
	bal = (
		frappe.qb.from_(gl)
		.select(frappe.query_builder.functions.Sum(gl.debit - gl.credit))
		.where((gl.party_type == "Customer") & (gl.party == customer) & (gl.is_cancelled == 0))
		.run()[0][0]
	)
	invs = frappe.get_all(
		"Sales Invoice",
		filters={"customer": customer, "docstatus": 1},
		fields=["posting_date", "grand_total", "outstanding_amount", "mandoob_receipt_no", "name"],
		order_by="posting_date desc, creation desc",
		limit=3,
	)
	lines = [f"👤 <b>{e(c.customer_name)}</b>", f"الرصيد المستحق: <b>{money(bal)}</b>"]
	if c.mobile_no:
		lines.append(f"📞 {e(c.mobile_no)}")
	if invs:
		lines.append("\nآخر الفواتير:")
		lines += [f"• {e(i.posting_date)} — {money(i.grand_total)} (متبقٍ {money(i.outstanding_amount)})" for i in invs]
	return "\n".join(lines)


# --- guided form: van load request (rep) -> approval (manager) -----------------------------------


def load_flow_text(chat, state, text):
	if state.get("step") == "qty":
		try:
			qty = flt(text.replace(",", "."))
		except Exception:
			qty = 0
		if qty <= 0:
			return send(chat.chat_id, "أدخل كمية صحيحة (رقم أكبر من صفر):")
		state["lines"].append({"item_code": state.pop("item"), "qty": qty})
		state["step"] = "more"
		set_state(chat, state)
		return send(
			chat.chat_id,
			load_summary(state) + "\n\nماذا بعد؟",
			inline=[
				[{"text": "➕ صنف آخر", "callback_data": "ladd"}, {"text": "✅ إرسال الطلب", "callback_data": "lsend"}],
				[{"text": "✖️ إلغاء", "callback_data": "lcancel"}],
			],
		)
	# step "item" (default): search items
	if len(text) < 2:
		return send(chat.chat_id, "اكتب حرفين على الأقل من اسم الصنف.")
	rows = frappe.get_all(
		"Item",
		filters={"disabled": 0, "is_stock_item": 1, "item_name": ("like", f"%{text}%")},
		fields=["name", "item_name"],
		limit=8,
	)
	if not rows:
		return send(chat.chat_id, "لم أجد صنفًا بهذا الاسم. جرّب مرة أخرى:")
	send(chat.chat_id, "اختر الصنف:", inline=[[{"text": r.item_name, "callback_data": f"li:{r.name}"[:64]}] for r in rows])


def load_pick_item(chat, item_code):
	state = get_state(chat)
	if state.get("flow") != "load" or not frappe.db.exists("Item", item_code):
		return
	state.update({"step": "qty", "item": item_code})
	set_state(chat, state)
	name = frappe.db.get_value("Item", item_code, "item_name")
	send(chat.chat_id, f"كم الكمية من <b>{e(name)}</b>؟")


def load_summary(state):
	names = dict(
		frappe.get_all("Item", filters={"name": ("in", [l["item_code"] for l in state["lines"]] or [""])}, fields=["name", "item_name"], as_list=True)
	)
	return "🚚 الطلب:\n" + "\n".join(f"• {e(names.get(l['item_code']))}: {money(l['qty'])}" for l in state["lines"])


def load_submit(chat):
	from mandoob.sync import create_stock_request

	state = get_state(chat)
	profile = rep_profile(chat.user)
	if state.get("flow") != "load" or not state.get("lines") or not profile:
		return send(chat.chat_id, "لا يوجد طلب.", keyboard=menu(chat.user))
	try:
		mr = create_stock_request(profile, "Load", state["lines"], add_to_date(nowdate(), days=1))
	except frappe.ValidationError as err:
		return send(chat.chat_id, f"تعذر إرسال الطلب: {e(str(err))}", keyboard=menu(chat.user))
	set_state(chat, None)
	send(chat.chat_id, f"تم إرسال طلب التحميل {e(mr.name)} للمستودع ✅", keyboard=menu(chat.user))


def decide_load(chat, mr_name, approve):
	if not frappe.db.exists("Material Request", mr_name):
		return send(chat.chat_id, "الطلب غير موجود.")
	mr = frappe.get_doc("Material Request", mr_name)
	if mr.docstatus != 0:
		return send(chat.chat_id, f"تم البت في الطلب {e(mr_name)} سابقًا.")
	rep = frappe.db.get_value("Mandoob Profile", {"warehouse": mr.set_warehouse}, "user")
	mr.flags.ignore_permissions = True
	if approve:
		mr.submit()
		msg_rep = f"✅ تمت الموافقة على طلب التحميل {e(mr_name)}. راجع المستودع للتحميل."
		msg_mgr = f"تمت الموافقة على {e(mr_name)}. أنشئ التحويل من النظام: Material Request ← Create ← Material Transfer."
	else:
		mr.add_comment("Comment", _("Rejected from Telegram by {0}").format(chat.user))
		frappe.db.set_value("Material Request", mr_name, "status", "Stopped")
		msg_rep = f"❌ رُفض طلب التحميل {e(mr_name)}."
		msg_mgr = f"تم رفض {e(mr_name)}."
	send(chat.chat_id, msg_mgr)
	for c in frappe.get_all("Mandoob Telegram Chat", filters={"user": rep, "enabled": 1}, pluck="chat_id"):
		send(c, msg_rep)


# --- notifications ---------------------------------------------------------------------------------


def _enabled():
	s = settings()
	return s.telegram_enabled and bot_token(s)


def notify_sync_problem(doc, method=None):
	"""Tell managers when an operation from a device could not enter ERPNext (once per problem)."""
	if doc.status not in ("Conflict", "Failed"):
		return
	before = doc.get_doc_before_save()
	if before and before.status == doc.status:
		return
	if not _enabled():
		return
	frappe.enqueue(
		"mandoob.telegram.bot.send_sync_problem", queue="short", log_name=doc.name, enqueue_after_commit=True
	)


def send_sync_problem(log_name):
	log = frappe.get_doc("Mandoob Sync Log", log_name)
	err = (log.error or "").splitlines()[0][:200] if log.status == "Conflict" else "خطأ في النظام"
	text = (
		f"⚠️ <b>عملية لم تدخل النظام</b>\n"
		f"المندوب: {e(frappe.utils.get_fullname(log.user))}\n"
		f"الإيصال: {e(log.receipt_no)} ({e(log.op_type)})\n{e(err)}\n"
		f"<a href=\"{e(get_url(f'/app/mandoob-sync-log/{log.name}'))}\">فتح وإعادة المحاولة</a>"
	)
	for m in manager_chats():
		send(m.chat_id, text)


def notify_new_order(doc, method=None):
	"""Tell managers and the assigned delivery rep about an order taken in the van app."""
	if not doc.get("mandoob_user") or not _enabled():
		return
	frappe.enqueue("mandoob.telegram.bot.send_new_order", queue="short", so_name=doc.name, enqueue_after_commit=True)


def send_new_order(so_name):
	so = frappe.get_doc("Sales Order", so_name)
	lines = "\n".join(f"• {e(i.item_name)}: {money(i.qty)}" for i in so.items[:15])
	text = (
		f"🛒 <b>طلبية جديدة</b> {e(so.name)}\n"
		f"العميل: {e(so.customer_name)}\nمن: {e(frappe.utils.get_fullname(so.mandoob_user))}\n"
		f"التسليم: {e(so.delivery_date)} · الإجمالي: {money(so.grand_total)}\n{lines}"
	)
	chats = {m.chat_id for m in manager_chats()}
	chats |= set(user_chats(so.mandoob_delivery_user))
	for c in chats:
		send(c, text)


def send_daily_summaries():
	"""Hourly: once a day after the configured hour, send managers the day's summary."""
	s = settings()
	if not (s.telegram_enabled and bot_token(s)):
		return
	now = now_datetime()
	if now.hour < cint(s.daily_summary_hour) or (s.last_summary_date and getdate(s.last_summary_date) == getdate(now)):
		return
	text = day_text(nowdate())
	for m in manager_chats():
		send(m.chat_id, text)
	frappe.db.set_single_value("Mandoob Settings", "last_summary_date", nowdate())


# --- van requests, expenses, cash, orders ------------------------------------------------------------


def _later(method, **kw):
	if _enabled():
		frappe.enqueue(f"mandoob.telegram.bot.{method}", queue="short", enqueue_after_commit=True, **kw)


def notify_stock_request(mr):
	_later("send_stock_request", mr_name=mr.name)


def send_stock_request(mr_name):
	mr = frappe.get_doc("Material Request", mr_name)
	load = mr.mandoob_kind == "Load"
	head = "🚚 <b>طلب تحميل سيارة</b>" if load else "↩️ <b>تفريغ سيارة إلى المستودع</b>"
	lines = "\n".join(f"• {e(i.item_name)}: {money(i.qty)}" for i in mr.items[:25])
	text = (
		f"{head} {e(mr.name)}\nالمندوب: {e(frappe.utils.get_fullname(mr.mandoob_user))}\n"
		+ (f"مطلوب ليوم: {e(mr.schedule_date)}\n" if load else "استلم البضاعة وعدّها ثم أنشئ التحويل.\n")
		+ (f"ملاحظة: {e(mr.mandoob_notes)}\n" if mr.mandoob_notes else "")
		+ f"{lines}\n<a href=\"{e(get_url(f'/app/material-request/{mr.name}'))}\">فتح الطلب ← إنشاء ← تحويل مواد</a>"
	)
	for c in {x.chat_id for x in role_chats(STOCK_ROLES | MANAGER_ROLES)}:
		send(c, text)


def notify_expense(je_name, user, expense_type, amount):
	_later("send_expense", je_name=je_name, user=user, expense_type=expense_type, amount=amount)


def send_expense(je_name, user, expense_type, amount):
	text = (
		f"⛽ <b>مصروف مندوب</b>\n{e(frappe.utils.get_fullname(user))}: {e(expense_type)} {money(amount)}\n"
		f"<a href=\"{e(get_url(f'/app/journal-entry/{je_name}'))}\">فتح القيد</a>"
	)
	for m in manager_chats():
		send(m.chat_id, text)


def notify_handover(pe_name):
	_later("send_handover", pe_name=pe_name)


def send_handover(pe_name):
	pe = frappe.get_doc("Payment Entry", pe_name)
	text = (
		f"💵 <b>تسليم نقد</b> {money(pe.paid_amount)}\nمن: {e(frappe.utils.get_fullname(pe.mandoob_user))}\n"
		f"اضغط «تأكيد الاستلام» بعد عدّ المبلغ."
	)
	for c in {x.chat_id for x in role_chats(CASH_ROLES)}:
		send(c, text, inline=[[{"text": "✅ تأكيد الاستلام", "callback_data": f"hok:{pe.name}"[:64]}]])


def confirm_handover(chat, pe_name):
	if not frappe.db.exists("Payment Entry", pe_name):
		return send(chat.chat_id, "السند غير موجود.")
	pe = frappe.get_doc("Payment Entry", pe_name)
	if pe.docstatus != 0:
		return send(chat.chat_id, f"تم تأكيد {e(pe_name)} سابقًا.")
	pe.flags.ignore_permissions = True
	pe.add_comment("Comment", _("Received, confirmed from Telegram by {0}").format(chat.user))
	pe.submit()
	send(chat.chat_id, f"تم تأكيد استلام {money(pe.paid_amount)} ✅")
	for c in user_chats(pe.mandoob_user):
		send(c, f"✅ تم تأكيد استلام {money(pe.paid_amount)} منك.")


def notify_order_change(doc, method=None):
	"""Tell the delivery rep when an order is assigned to him or loaded into his van."""
	before = doc.get_doc_before_save()
	if not before or not doc.mandoob_delivery_user:
		return
	if before.mandoob_delivery_user != doc.mandoob_delivery_user:
		_later("send_order_note", so_name=doc.name, what="assigned")
	elif before.mandoob_stage != doc.mandoob_stage and doc.mandoob_stage == "Loaded":
		_later("send_order_note", so_name=doc.name, what="loaded")


def send_order_note(so_name, what):
	so = frappe.get_doc("Sales Order", so_name)
	head = "📦 <b>طلبية أُسندت إليك</b>" if what == "assigned" else "🚚 <b>طلبية محمّلة في سيارتك</b>"
	text = f"{head} {e(so.name)}\nالعميل: {e(so.customer_name)}\nالتسليم: {e(so.delivery_date)} · {money(so.grand_total)}"
	for c in user_chats(so.mandoob_delivery_user):
		send(c, text)
