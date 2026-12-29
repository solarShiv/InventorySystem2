/**
 * One-time copy of the old single-invoice columns of po_import_detail into
 * po_import_invoice.
 *
 * For every import details (BOE) record of an IMPORT PO, one invoice row is
 * created per item received against that BOE. All rows of a BOE share its
 * invoice number, invoice date and description; quantity is the quantity of
 * that item received (good + damaged).
 *
 * Nothing is updated or deleted: old columns stay as they are. Records that
 * already have invoices are left out, so the script can be run again safely.
 *
 * Run from Server/:
 *   node helpers/migrateData/migratePoImportInvoice.js           preview only
 *   node helpers/migrateData/migratePoImportInvoice.js --apply   save the rows
 */
require("dotenv").config();
const Decimal = require("decimal.js");
const prisma = require("../../config/prismaClient");

const APPLY = process.argv.includes("--apply");

const itemKey = (source, id) => `${source}:${id}`;

/** Returns `{ rows }` to create for a BOE record, or `{ skip: reason }`. */
const planInvoices = (detail) => {
  const { purchase_order: po } = detail;

  // Receipts saved before BOE linking existed have no po_import_detail_id.
  // They can only be attributed safely when the PO has a single BOE.
  const unlinked = po.receipts.filter((r) => !r.po_import_detail_id);
  const onlyBoe = po._count.poImportDetails === 1;
  const receipts = po.receipts.filter(
    (r) =>
      r.po_import_detail_id === detail.id || (onlyBoe && !r.po_import_detail_id),
  );
  if (unlinked.length && !onlyBoe) {
    return { skip: "PO has several BOEs and receipts not linked to any BOE" };
  }

  const units = new Map(
    po.items.map((item) => [itemKey(item.itemSource, item.itemId), item.unit]),
  );
  const received = new Map();
  for (const receipt of receipts) {
    const quantity = new Decimal(receipt.receivedQty ?? 0);
    if (quantity.lte(0)) continue;
    if (!receipt.itemId || !receipt.itemSource) {
      return { skip: "a receipt has no item id or source" };
    }
    const key = itemKey(receipt.itemSource, receipt.itemId);
    const entry = received.get(key) ?? {
      item_id: receipt.itemId,
      source: receipt.itemSource,
      quantity: new Decimal(0),
    };
    entry.quantity = entry.quantity.plus(quantity);
    received.set(key, entry);
  }
  if (!received.size) return { skip: "nothing received yet" };

  return {
    rows: [...received.entries()].map(([key, entry]) => ({
      po_import_detail_id: detail.id,
      commercial_invoice_no: detail.commercial_invoice_no,
      commercial_invoice_date: detail.commercial_invoice_date,
      commodity_description: detail.commodity_discription,
      item_id: entry.item_id,
      source: entry.source,
      quantity: entry.quantity.toFixed(),
      unit: units.get(key) ?? detail.unit,
    })),
  };
};

async function run() {
  const details = await prisma.po_import_detail.findMany({
    where: {
      purchase_order: { type: "IMPORT" },
      po_invoices: { none: {} },
      OR: [
        { commercial_invoice_no: { not: null } },
        { commercial_invoice_date: { not: null } },
        { commodity_discription: { not: null } },
      ],
    },
    include: {
      purchase_order: {
        select: {
          poNumber: true,
          items: { select: { itemId: true, itemSource: true, unit: true } },
          // Debit note receipts replace damaged goods already counted.
          receipts: {
            where: { debitNoteId: null },
            select: {
              itemId: true,
              itemSource: true,
              receivedQty: true,
              po_import_detail_id: true,
            },
          },
          _count: { select: { poImportDetails: true } },
        },
      },
    },
    orderBy: { created_at: "asc" },
  });

  const rows = [];
  let skipped = 0;
  for (const detail of details) {
    const label = `PO ${detail.purchase_order.poNumber} | BOE ${detail.boe_no}`;
    const plan = planInvoices(detail);
    if (plan.skip) {
      skipped += 1;
      console.log(`SKIP ${label}: ${plan.skip}`);
      continue;
    }

    rows.push(...plan.rows);
    console.log(`OK   ${label}: invoice ${detail.commercial_invoice_no ?? "-"}`);
    for (const row of plan.rows) {
      console.log(`       ${row.source}:${row.item_id}  ${row.quantity} ${row.unit ?? ""}`);
    }
    const total = plan.rows.reduce((sum, row) => sum.plus(row.quantity), new Decimal(0));
    if (detail.quantity !== null && !total.eq(detail.quantity)) {
      console.log(`       NOTE: old quantity ${detail.quantity}, received ${total}`);
    }
  }

  console.log(
    `\nBOE records: ${details.length}, skipped: ${skipped}, invoice rows: ${rows.length}`,
  );
  if (!APPLY) {
    console.log("Preview only, nothing saved. Run again with --apply to save.");
    return;
  }
  if (rows.length) {
    // A single insert: either every row is saved or none is.
    const { count } = await prisma.po_import_invoice.createMany({ data: rows });
    console.log(`Rows saved: ${count}`);
  }
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
