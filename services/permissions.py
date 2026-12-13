"""
Single source of truth for the role → permission map.

The frontend mirrors this file in  static/permissions.js  — keep them
in sync. A frontend-only check is UX; the backend check (via the
@requires_permission decorator) is the actual security boundary.

Roles
─────
admin         Full access. Wildcard "*".
manager       Day-to-day operations: bookings, rooms, customers, basic
              billing. Cannot view analytics, apply discounts, edit
              payments, revert checkouts, change settings, edit laundry
              prices, use settle-later, view full transaction history,
              or view masked revenue figures. Cannot manage users.
housekeeping  Sees only the Rooms tab, only rooms tagged for cleaning,
              only the "Mark as Clean" action.
"""

from __future__ import annotations

from typing import FrozenSet, Iterable

# ─── Role identifiers ─────────────────────────────────────────────────────
ROLE_ADMIN = "admin"
ROLE_MANAGER = "manager"
ROLE_HOUSEKEEPING = "housekeeping"

ROLES = frozenset({ROLE_ADMIN, ROLE_MANAGER, ROLE_HOUSEKEEPING})


# ─── Permission keys ──────────────────────────────────────────────────────
# Convention: <module>.<action>.  Keep them flat — no hierarchies — so the
# map stays grep-able. A new key here MUST be mirrored in
# static/permissions.js.
PERMISSIONS = frozenset(
    {
        # App access
        "app.access",
        # Analytics / reports / revenue
        "analytics.view",
        "revenue.view",
        # Discounts / payments
        "discount.apply",
        "payment.edit",
        # Refunding money to a guest (manual refund or checkout overpay).
        # Split out of payment.edit so money-OUT is a distinct permission that
        # the Phase 2 step-up re-auth gate keys on, and so it can be delegated
        # separately later. Admin-only (absent from ROLE_MANAGER below).
        "payment.refund",
        # Bill — GST recipient details (B2B GSTIN/legal name) editing
        # and Section 34 credit-note issuance. Admin-only by default.
        "bill.gst.edit",
        "credit_note.issue",
        # Cancel a finalised bill (e.g. a duplicate room entry). The invoice
        # number is kept and reported as cancelled in GSTR-1 Table 13; refused
        # once the month is GST-locked (credit note instead). Admin-only.
        "bill.cancel",
        # Bill — correct the guest name / mobile on an existing bill
        # (non-financial fields only; does not touch amounts or tax heads).
        # Granted to manager as well as admin. Every edit is audit-logged.
        "bill.guest.edit",
        # GST month locking — freeze a filed month against bill mutations
        # (see services/gst_lock_service.py). Admin-only (wildcard).
        "gst.lock.manage",
        # Bookings
        "booking.create",
        "booking.update",
        "booking.cancel",
        "booking.revert",
        # Flip the public website's online-booking store on/off
        # (settings/web_config.online_bookings_enabled). A narrow carve-out so
        # the manager on duty can open/close online bookings without the full
        # settings.update admin grant. Granted to manager + admin.
        "booking.online.toggle",
        # Rooms — general
        "room.view",
        "room.checkin",
        "room.checkout",
        "room.update",
        "room.transfer",
        # Cross-category transfer (upgrade/downgrade — re-rates the stay).
        # Granted to admin (wildcard) and manager.
        "room.transfer.cross_category",
        # Rooms — housekeeping
        "room.cleaning.view",
        "room.cleaning.complete",
        # Two-stage cleaning: housekeeping marks "ready_to_inspect"
        # then admin / manager approves "ready for check-in".
        "room.inspection.approve",
        # Settings & config
        "settings.view",
        "settings.update",
        "laundry.price.edit",
        # Laundry data locking — freeze past months/dates in the laundry
        # grid against edits. Admin-only (wildcard).
        "laundry.lock.manage",
        # Settle-later / OTA settlements
        "settle_later.use",
        # Collecting a settle-later balance (money coming IN, at the desk,
        # fully audited). Granted to manager: they meet the guest who owes
        # it at their next check-in. Granting the credit in the first place
        # (settle_later.use) and writing one off (settlement.manage) stay
        # admin-only.
        "settlement.collect",
        "settlement.manage",
        # Writing OFF a pending balance (goodwill / bad debt — money the lodge
        # will never collect). Split out of settlement.manage so the write-off
        # (money-OUT) is distinct from the rest of settlement administration and
        # the Phase 2 step-up re-auth gate keys on it. Admin-only.
        "settlement.writeoff",
        # Transaction / register
        "transaction.history.full",
        "register.view",
        # Logs & user management
        "logs.view",
        "user.manage",
        # Exports & customer records & quick-actions UI
        "data.export",
        "customer.manage",
        # Guest ID documents (Aadhaar). Capture and view: admin + manager.
        # Download of the original file, remove and restore: admin-only
        # (wildcard). Every view, download, remove and restore is audited.
        "customer_doc.capture",
        "customer_doc.view",
        "customer_doc.download",
        "customer_doc.remove",
        "quick_actions.use",
        # End-of-day cash closure + shift handover (desk task: admin + manager).
        # Recording who took the day's cash home is money LEAVING custody, so
        # it is split out and kept admin-only, like staff.pay.account.
        "cash.closure",
        "cash.takeaway",
        # Counter stock (Water 2L/1L, …). Selling is a desk task (admin +
        # manager); editing items / price / restock is admin-only.
        "inventory.sell",
        "inventory.manage",
        # Expense presets — admin-curated quick-pick tiles per category.
        # Read is open to every authenticated user (so operators can render
        # tiles in the expense modal); editing requires this permission.
        "expense.presets.manage",
        # Editing / deleting an existing expense. Distinct from "creating"
        # an expense (everyone with write
        # access to the transaction tab can create). Admin-only by default.
        "expense.manage",
        # Browse expense history across ANY date range (routes/reports.py
        # /expenses/browse). Granted to manager as a narrow carve-out from
        # the normal MANAGER_VISIBLE_DAYS window (services/role_filters.py)
        # — that route returns expense line items + expense totals ONLY,
        # never revenue/cash/UPI/room-count figures, so it's safe to unlock
        # the date range for it specifically.
        "expense.view",
        # Marketing spend. Admin-only: it is absent from ROLE_MANAGER below,
        # so admin's "*" wildcard is the only thing that grants it. Made a
        # permission rather than a role check so it can be handed to a
        # manager later without touching any call site. Enforced in
        # routes/reports.py :: add_expense — the option being missing from
        # the dropdown is convenience, not the control. Changing an existing
        # expense's category is already covered by expense.manage.
        "expense.marketing",
        # Deep-check maintenance (routes/maintenance.py). Manager runs
        # inspections and logs fixes; admin additionally verifies fixes,
        # edits the checklist template and deletes/alters records.
        "maintenance.view",
        "maintenance.inspect",
        "maintenance.issue.fix",
        "maintenance.issue.verify",      # admin-only (wildcard)
        "maintenance.checklist.manage",  # admin-only (wildcard)
        "maintenance.manage",            # admin-only (wildcard) — destructive ops
        # Staff attendance & payroll (routes/staff.py). Manager marks the
        # daily attendance; everything that touches money — wages,
        # advances, salary payouts and their ₹ figures — is admin-only.
        "staff.view",                    # staff list + attendance (no ₹)
        "staff.attendance.mark",         # mark full / half / absent
        "staff.attendance.amend",        # admin-only (wildcard) — CHANGE a
                                         # mark after the day it was entered.
                                         # Managers may still back-fill a day
                                         # nobody marked; they just can't
                                         # rewrite settled history.
        "staff.manage",                  # admin-only — add/edit staff, wages,
                                         # and REVERSING advances/salaries
        "staff.payroll.view",            # see ₹ figures (manager + admin)
        "staff.advance.give",            # record advances (manager + admin)
        # Guest portal (QR room service). Acknowledging / completing a
        # guest's request goes to manager and housekeeping (housekeeping only
        # ever sees its own team's requests: firestore.rules + routes/guest.py).
        # Switching the portal on, Wi-Fi and reception details, and printing
        # the QR stay admin-only (wildcard).
        "guest_request.handle",
        "guest_portal.manage",
        "staff.salary.pay",              # pay salaries (manager + admin)
        "staff.pay.account",             # admin-only — pay from bank/UPI;
                                         # managers pay from counter cash only
    }
)


# ─── Role → permissions map ───────────────────────────────────────────────
# "*" is the wildcard — granted to admin only.
ROLE_PERMISSIONS: dict[str, FrozenSet[str]] = {
    ROLE_ADMIN: frozenset({"*"}),
    ROLE_MANAGER: frozenset(
        {
            "app.access",
            "booking.create",
            "booking.update",
            "booking.cancel",
            "room.view",
            "room.checkin",
            "room.checkout",
            "room.update",
            # Room shifting, including cross-category upgrades/downgrades
            # that re-rate the stay (owner decision, Sep 2026).
            "room.transfer",
            "room.transfer.cross_category",
            "room.cleaning.view",
            "room.cleaning.complete",
            "room.inspection.approve",
            "register.view",
            # Correct guest name / mobile on a bill (non-financial). Amounts
            # and taxes remain admin-only.
            "bill.guest.edit",
            # B2B GST recipient details (GSTIN / legal name) on a bill — owner
            # decision: the manager on duty invoices company guests at the desk.
            # Credit notes and bill cancellation stay admin-only.
            "bill.gst.edit",
            # Open/close online bookings on the public website (the Bookings
            # toolbar toggle). Full settings access stays admin-only.
            "booking.online.toggle",
            # Deep-check maintenance — manager inspects rooms and marks
            # issues fixed; verification, checklist editing and deletion
            # stay admin-only.
            "maintenance.view",
            "maintenance.inspect",
            "maintenance.issue.fix",
            # Staff — the manager on duty marks daily attendance and can
            # settle salaries / hand out advances FROM COUNTER CASH ONLY
            # (staff.pay.account, i.e. bank/UPI payouts, stays admin-only —
            # money leaving the operator's custody). Adding/
            # editing staff, wages, and reversing payments stay admin-only
            # via staff.manage.
            "staff.view",
            "staff.attendance.mark",
            "staff.payroll.view",
            "staff.salary.pay",
            "staff.advance.give",
            "guest_request.handle",
            # Guest ID documents: capture at check-in / checkout and view.
            # Download original, remove and restore stay admin-only.
            "customer_doc.capture",
            "customer_doc.view",
            # Collect a pending balance from a returning guest (the check-in
            # banner and the Pending Payments list).
            "settlement.collect",
            # End-of-day cash closure + shift handover, and selling counter
            # stock (water). Recording a cash takeaway and editing stock/price
            # stay admin-only (cash.takeaway / inventory.manage).
            "cash.closure",
            "inventory.sell",
            # Browse expense history across any date range (dedicated
            # expenses-only view — see routes/reports.py /expenses/browse).
            # This is the one deliberate exception to MANAGER_VISIBLE_DAYS:
            # every other manager-visible total stays clamped to the last
            # 3 days.
            "expense.view",
            # Manager DOES NOT get: settings.view, discount.apply,
            # settlement.manage, transaction.history.full, payment.edit,
            # data.export, customer.manage, booking.revert, bill.cancel,
            # settlement.manage (writing a balance off),
            # revenue.view,
            # analytics.view, laundry.price.edit, settle_later.use,
            # logs.view, user.manage.
        }
    ),
    ROLE_HOUSEKEEPING: frozenset(
        {
            "app.access",
            "room.cleaning.view",
            "room.cleaning.complete",
            "guest_request.handle",
        }
    ),
}


def role_has_permission(role: str, permission: str) -> bool:
    """True if the role grants the permission. Wildcard "*" matches anything."""
    if not role or role not in ROLE_PERMISSIONS:
        return False
    grants = ROLE_PERMISSIONS[role]
    return "*" in grants or permission in grants


def assert_known_permission(permission: str) -> None:
    """Sanity check used in tests / startup — never in hot paths."""
    if permission not in PERMISSIONS and permission != "*":
        raise ValueError(f"unknown permission: {permission!r}")


def permissions_for_role(role: str) -> Iterable[str]:
    """Return the explicit permission set (expands "*" to the full set)."""
    grants = ROLE_PERMISSIONS.get(role, frozenset())
    if "*" in grants:
        return PERMISSIONS
    return grants
