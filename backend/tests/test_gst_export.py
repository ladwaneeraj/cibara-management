"""GST purchase-register / ITC CSV export (`GET /expenses/gst_export`).

The export is the "easy filing" half of the modern-expenses work: a CA gets a
plain purchase register of inward supplies with the ITC split out, straight
from the desk. These tests pin the two things that must not drift — only
GST-bearing rows are exported, and CGST+SGST reconciles to the booked tax.
"""
import csv
import io

from tests.conftest import DB


def _seed_expense(doc_id, **fields):
    base = {"date": "2026-12-10", "amount": 0, "expense_type": "transaction"}
    base.update(fields)
    DB.collection("expenses").document(doc_id).set(base)


def _parse_csv(text):
    return list(csv.reader(io.StringIO(text)))


def test_gst_export_totals_match(client, admin):
    _seed_expense("g1", date="2026-12-05", has_gst=True,
                  vendor_name="Bisleri Water Supply", vendor_gstin="29ABCDE1234F1Z5",
                  taxable_amount=1000.0, gst_rate=18.0, gst_amount=180.0,
                  amount=1180, invoice_number="BIS/01")
    _seed_expense("g2", date="2026-12-15", has_gst=True,
                  vendor_name="Office Supplies", vendor_gstin="29ZZZZZ9999Z1Z9",
                  taxable_amount=500.0, gst_rate=12.0, gst_amount=60.0,
                  amount=560, invoice_number="OS/02")
    _seed_expense("n1", date="2026-12-12", has_gst=False,
                  vendor_name="Tea stall", amount=200)

    r = client.get("/expenses/gst_export?from=2026-12-01&to=2026-12-31", headers=admin)
    assert r.status_code == 200, r.text
    assert "text/csv" in r.headers["content-type"]
    assert "attachment" in r.headers.get("content-disposition", "")

    rows = _parse_csv(r.text)
    header, data = rows[0], rows[1:]
    assert len(data) == 2, data          # only the 2 GST rows, not the tea stall

    idx = {name: i for i, name in enumerate(header)}
    expected_gst = {"Bisleri Water Supply": 180.0, "Office Supplies": 60.0}
    for row in data:
        vendor = row[idx["vendor"]]
        assert vendor in expected_gst, vendor
        cgst = float(row[idx["cgst"]])
        sgst = float(row[idx["sgst"]])
        taxable = float(row[idx["taxable_amount"]])
        total = float(row[idx["total"]])
        # CGST+SGST reconciles to the booked tax, split equally (KA-29 intra-state)
        assert round(cgst + sgst, 2) == round(expected_gst[vendor], 2)
        assert round(cgst, 2) == round(sgst, 2)
        # total is the gross invoice value
        assert round(total, 2) == round(taxable + cgst + sgst, 2)


def test_gst_export_empty_range_is_header_only(client, admin):
    r = client.get("/expenses/gst_export?from=2020-01-01&to=2020-01-31", headers=admin)
    assert r.status_code == 200, r.text
    rows = _parse_csv(r.text)
    assert len(rows) == 1          # header only — never a 500 on an empty range
