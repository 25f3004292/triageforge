"""Monthly invoice amounts for the billing worker."""

PLAN_PRICES = {"starter": 9.0, "team": 29.0, "business": 99.0}


def prorated_amount(plan, days_used, days_in_period):
    """Price of a plan for the days of the period the customer used it."""
    price = PLAN_PRICES[plan]
    return round(price * days_used / days_in_period, 2)


def per_seat_amount(invoice):
    """Invoice total split over the seats that were active in the period."""
    total = prorated_amount(invoice["plan"], invoice["days_used"], invoice["days_in_period"])
    active = [s for s in invoice["seats"] if s.get("active")]
    return round(total / len(active), 2)


def build_invoice(invoice):
    return {
        "customer": invoice["customer"],
        "total": prorated_amount(invoice["plan"], invoice["days_used"], invoice["days_in_period"]),
        "per_seat": per_seat_amount(invoice),
    }
