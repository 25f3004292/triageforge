"""Billing worker: builds one invoice per queued customer and logs the result."""
import json
import logging
import sys

from app.billing import build_invoice

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [billing] %(message)s")
log = logging.getLogger("billing")


def run(path):
    with open(path, encoding="utf-8") as f:
        queue = json.load(f)
    for invoice in queue:
        try:
            result = build_invoice(invoice)
            log.info("invoice built customer=%s total=%.2f", result["customer"], result["total"])
        except Exception:
            log.exception("invoice failed customer=%s", invoice.get("customer"))


if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "queue.json")
