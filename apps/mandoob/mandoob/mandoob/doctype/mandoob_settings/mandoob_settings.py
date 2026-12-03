# Copyright (c) 2026, Jamil Bailony

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import get_url


class MandoobSettings(Document):
	def validate(self):
		if self.max_offline_days is not None and self.max_offline_days < 1:
			frappe.throw(_("Max Days Without Sync must be at least 1"))
		if not self.telegram_enabled:
			return
		from mandoob.telegram.bot import tg

		# A newly typed token is in the field; an unchanged one shows as asterisks.
		token = self.telegram_bot_token
		if not token or set(token) == {"*"}:
			token = self.get_password("telegram_bot_token", raise_exception=False)
		if not token:
			frappe.throw(_("Enter the Bot Token from @BotFather"))
		me = tg("getMe", token=token)
		self.telegram_bot_username = me.get("username")
		if self.telegram_mode == "Webhook":
			self.telegram_webhook_secret = self.telegram_webhook_secret or frappe.generate_hash(length=32)
			tg(
				"setWebhook",
				token=token,
				url=get_url("/api/method/mandoob.telegram.bot.webhook"),
				secret_token=self.telegram_webhook_secret,
				allowed_updates=["message", "callback_query"],
			)
		else:
			tg("deleteWebhook", token=token)
