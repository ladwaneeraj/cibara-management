/* ─────────────────────────────────────────────────────────────────────────
 * Frontend mirror of services/permissions.py.
 *
 * Frontend permission checks are UX-only — they hide buttons and routes
 * the user can't use. The actual security boundary is the Flask backend
 * (see @requires_permission) and Firestore Security Rules.
 *
 * Keep this file IN SYNC with services/permissions.py. If you add a new
 * key, add it in both places.
 * ──────────────────────────────────────────────────────────────────── */

(function (global) {
  "use strict";

  const ROLE_ADMIN = "admin";
  const ROLE_MANAGER = "manager";
  const ROLE_HOUSEKEEPING = "housekeeping";

  const ROLES = Object.freeze([ROLE_ADMIN, ROLE_MANAGER, ROLE_HOUSEKEEPING]);

  // Role → permissions. "*" is a wildcard for admin.
  const ROLE_PERMISSIONS = Object.freeze({
    [ROLE_ADMIN]: Object.freeze(["*"]),
    [ROLE_MANAGER]: Object.freeze([
      "app.access",
      "booking.create",
      "booking.update",
      "booking.cancel",
      "room.view",
      "room.checkin",
      "room.checkout",
      "room.update",
      // Room shifting, including cross-category upgrades/downgrades that
      // re-rate the stay (owner decision, Sep 2026).
      "room.transfer",
      "room.transfer.cross_category",
      "room.cleaning.view",
      "room.cleaning.complete",
      "room.inspection.approve",
      "register.view",
      // Correct guest name / mobile on a bill (non-financial only). Amounts
      // and taxes stay admin-only.
      "bill.guest.edit",
      // B2B GST recipient details (GSTIN / legal name) on a bill — managers
      // invoice company guests at the desk. Credit notes / cancel stay admin.
      "bill.gst.edit",
      // Open/close online bookings on the website (Bookings toolbar toggle).
      // Full settings access stays admin-only.
      "booking.online.toggle",
      // Deep-check maintenance — manager inspects and marks fixed;
      // verify / checklist edit / delete stay admin-only.
      "maintenance.view",
      "maintenance.inspect",
      "maintenance.issue.fix",
      // Staff — manager marks daily attendance and can settle salaries /
      // hand out advances FROM COUNTER CASH ONLY (staff.pay.account =
      // bank/UPI payouts stays admin-only). Adding/editing staff, wages
      // and reversing payments stay admin-only via staff.manage.
      "staff.view",
      "staff.attendance.mark",
      "staff.payroll.view",
      "staff.salary.pay",
      "staff.advance.give",
      // Guest portal: act on room-service requests. Portal settings and the
      // QR print stay admin-only.
      "guest_request.handle",
      // Guest ID documents (Aadhaar): capture and view. Download original,
      // remove and restore stay admin-only (wildcard).
      "customer_doc.capture",
      "customer_doc.view",
      // Collect a pending balance from a returning guest. Granting the
      // credit (settle_later.use) and writing it off (settlement.manage)
      // stay admin-only.
      "settlement.collect",
      // End-of-day cash closure + shift handover, and selling counter stock
      // (water). Recording a cash takeaway (cash.takeaway) and editing stock /
      // price (inventory.manage) stay admin-only.
      "cash.closure",
      "inventory.sell",
      // Browse expense history across any date range — dedicated
      // expenses-only view (routes/reports.py /expenses/browse). The one
      // deliberate exception to the manager's 3-day visibility window;
      // every other total stays clamped.
      "expense.view",
      // Manager does NOT get: settings.view, discount.apply,
      // settlement.manage, transaction.history.full, payment.edit,
      // data.export, customer.manage, booking.revert, bill.cancel,
      // settlement.manage,
      // revenue.view,
      // analytics.view, laundry.price.edit, settle_later.use,
      // logs.view, user.manage, quick_actions.use,
      // expense.presets.manage,
      // expense.manage,
      // gst.lock.manage (GST month locking — admin-only),
      // maintenance.issue.verify, maintenance.checklist.manage,
      // maintenance.manage (deep-check admin ops — admin-only).
    ]),
    [ROLE_HOUSEKEEPING]: Object.freeze([
      "app.access",
      "room.cleaning.view",
      "room.cleaning.complete",
      "guest_request.handle",
    ]),
  });

  function roleHasPermission(role, permission) {
    if (!role) return false;
    const grants = ROLE_PERMISSIONS[role];
    if (!grants) return false;
    if (grants.indexOf("*") !== -1) return true;
    return grants.indexOf(permission) !== -1;
  }

  global.CibaraPermissions = Object.freeze({
    ROLES,
    ROLE_ADMIN,
    ROLE_MANAGER,
    ROLE_HOUSEKEEPING,
    ROLE_PERMISSIONS,
    roleHasPermission,
  });
})(window);
