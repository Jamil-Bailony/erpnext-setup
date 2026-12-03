"""Serving the offline app: version hash of its files and the service worker at the site root."""

import hashlib
from functools import lru_cache
from pathlib import Path

import frappe
from frappe.website.page_renderers.base_renderer import BaseRenderer
from werkzeug.wrappers import Response

PWA_DIR = Path(__file__).parent / "public" / "pwa"
SW_PATH = "mandoob-sw.js"


def _hash_files() -> str:
	h = hashlib.sha256()
	for f in sorted(PWA_DIR.iterdir()):
		if f.is_file():
			h.update(f.name.encode())
			h.update(f.read_bytes())
	return h.hexdigest()[:12]


@lru_cache(maxsize=1)
def _cached_version() -> str:
	return _hash_files()


def asset_version() -> str:
	"""Changes whenever any app file changes. Cached per process, except in developer mode."""
	return _hash_files() if frappe.conf.developer_mode else _cached_version()


class ServiceWorkerPage(BaseRenderer):
	"""/mandoob-sw.js with a Service-Worker-Allowed header for the /mandoob scope."""

	def can_render(self):
		return self.path == SW_PATH

	def render(self):
		body = (PWA_DIR / "sw.js").read_text().replace("__VERSION__", asset_version())
		return Response(
			body,
			status=200,
			mimetype="text/javascript",
			headers={"Service-Worker-Allowed": "/mandoob", "Cache-Control": "no-cache"},
		)
