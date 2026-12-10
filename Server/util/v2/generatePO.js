// PO PDF generator, v2: height-based pagination.
//
// v1 put a fixed number of items on every page (7) and padded short pages with
// empty 60px rows. Real row heights vary a lot (one long description can fill a
// page), so pages overflowed: blank "Continued to Next Page" sheets, items and
// the footer landing on sheets without the PO header, etc.
//
// v2 renders the document once in "measure mode", reads the real height of the
// header, every item row, the carry-forward note, the "continued" line and the
// footer from Chrome's layout, then fills each A4 page until it is full.
// Uses templates/v2/poTemplate.ejs.

const fs = require("fs");
const path = require("path");
const ejs = require("ejs");
const Decimal = require("decimal.js");
const puppeteer = require("puppeteer");
const numberToWords = require("../numberToWords"); // INR words

// ---- page geometry (CSS px at 96dpi) -------------------------------------
const MM_TO_PX = 96 / 25.4;
const A4_HEIGHT_PX = 297 * MM_TO_PX; // ~1122.5
const A4_WIDTH_PX = 210 * MM_TO_PX; // ~793.7
const CONTAINER_PADDING_TOP_PX = 10; // .container { padding-top: 10px }
// Headroom for sub-pixel rounding and collapsed borders between blocks.
const SAFETY_MARGIN_PX = 16;
const PAGE_CONTENT_HEIGHT_PX =
  A4_HEIGHT_PX - CONTAINER_PADDING_TOP_PX - SAFETY_MARGIN_PX;

const CURRENCY_META = {
  INR: { locale: "en-IN", symbol: "₹", fractionDigits: 2 },
  USD: { locale: "en-US", symbol: "$", fractionDigits: 2 },
  EUR: { locale: "de-DE", symbol: "€", fractionDigits: 2 },
  GBP: { locale: "en-GB", symbol: "£", fractionDigits: 2 },
  AED: { locale: "en-AE", symbol: "د.إ", fractionDigits: 2 },
};

function getCurrencyMeta(code = "INR") {
  return (
    CURRENCY_META[code] || { locale: "en-US", symbol: code, fractionDigits: 2 }
  );
}

function amountToWords(amount, currencyCode = "INR") {
  const rounded = Math.round(Number(amount || 0) * 100) / 100;
  try {
    return numberToWords(rounded, currencyCode);
  } catch {
    return `${rounded} ${currencyCode}`;
  }
}

function getGSTLabel(po) {
  const gstType = (po.gstType || "").toString();
  if (gstType.includes("ITEMWISE") || gstType.includes("EXEMPTED")) return "";
  if (gstType.startsWith("IGST_")) return `IGST @ ${gstType.split("_")[1]}%`;
  if (gstType.startsWith("LGST_")) {
    const rate = gstType.split("_")[1];
    return `CGST @ ${rate / 2}% + SGST @ ${rate / 2}%`;
  }
  return "";
}

function fixNum(val, d = 4) {
  return new Decimal(val ?? "0") // STRING OR DECIMAL
    .toDecimalPlaces(d, Decimal.ROUND_DOWN)
    .toNumber();
}

function addNum(a, b, d = 4) {
  return new Decimal(a ?? "0")
    .plus(new Decimal(b ?? "0"))
    .toDecimalPlaces(d, Decimal.ROUND_DOWN)
    .toNumber();
}

function formatNumberOnly(val, currencyCode, decimals) {
  const meta = getCurrencyMeta(currencyCode);

  const str = new Decimal(val || 0)
    .toDecimalPlaces(decimals, Decimal.ROUND_DOWN)
    .toFixed(decimals);

  return Number(str).toLocaleString(meta.locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function formatWithDecimals(val, currencyCode, decimals) {
  const meta = getCurrencyMeta(currencyCode);

  const str = new Decimal(val || 0)
    .toDecimalPlaces(decimals, Decimal.ROUND_DOWN)
    .toFixed(decimals);

  return `${meta.symbol} ${Number(str).toLocaleString(meta.locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function roundGrandTotal(value) {
  const amount = new Decimal(value).toDecimalPlaces(4, Decimal.ROUND_DOWN);
  const integerPart = amount.floor();
  const decimalPart = amount.minus(integerPart);

  if (decimalPart.greaterThanOrEqualTo(new Decimal(0.5))) {
    return integerPart.plus(1).toDecimalPlaces(4, Decimal.ROUND_DOWN);
  }

  return integerPart.toDecimalPlaces(4, Decimal.ROUND_DOWN);
}

/**
 * Split rows into pages using measured heights.
 *
 * Every page = header [+ carry-forward note on pages after the first]
 *            + table head + rows + ("continued" line | footer on the last page).
 *
 * - Rows are added while they fit with room left for the "continued" line.
 * - A row too tall for an empty page goes alone on its page and is marked
 *   allowBreak, so Chrome may split it across sheets instead of overflowing.
 * - If the footer does not fit under the last rows, it gets its own last page
 *   (with the PO header and carry-forward total, but no item table). After an
 *   oversized last row, the footer follows the row's spilled part if it fits.
 *
 * @param {object[]} rows
 * @param {{header:number, prevTotal:number, thead:number, continued:number,
 *          footer:number, rows:number[]}} m  measured heights in px
 * @param {number} pageHeight usable content height of one page in px
 * @returns {object[][]} pages; the last one may be [] (footer-only page)
 */
function paginateByHeight(rows, m, pageHeight = PAGE_CONTENT_HEIGHT_PX) {
  const pages = [];
  let current = [];
  let used = 0;

  // Room for rows on the page currently being filled.
  const capacity = () =>
    pageHeight - m.header - (pages.length > 0 ? m.prevTotal : 0) - m.thead;

  const flush = () => {
    pages.push(current);
    current = [];
    used = 0;
  };

  rows.forEach((row, i) => {
    const h = m.rows[i] || 0;

    if (current.length > 0 && used + h + m.continued > capacity()) flush();

    // Copy so the caller's row objects are not mutated.
    const placed = { ...row };
    if (current.length === 0 && h + m.continued > capacity()) {
      placed.allowBreak = true; // taller than a whole page
    }
    current.push(placed);
    used += h;
  });

  // The last page shows the footer instead of the "continued" line.
  if (current.length > 0) {
    const overflow = used - capacity();
    let footerFits;
    if (overflow > 0) {
      // An oversized row spills onto the next sheet, where Chrome repeats only
      // the table head. The footer can follow the spilled part if both fit on
      // that sheet (with headroom: Chrome splits rows at line boundaries).
      const SPLIT_HEADROOM_PX = 40;
      footerFits =
        overflow + m.thead + m.footer <= pageHeight - SPLIT_HEADROOM_PX;
    } else {
      footerFits = used + m.footer <= capacity();
    }
    if (!footerFits) flush(); // footer goes to its own page, with the header
  }
  pages.push(current); // last page: remaining rows (possibly none) + footer

  return pages;
}

async function measureLayout(page, html) {
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(() => document.fonts && document.fonts.ready);

  return page.evaluate(() => {
    const h = (el) => (el ? el.getBoundingClientRect().height : 0);
    const one = (key) => h(document.querySelector(`[data-measure="${key}"]`));
    return {
      header: one("header"),
      prevTotal: one("prev-total"),
      thead: one("thead"),
      continued: one("continued"),
      footer: one("footer"),
      rows: Array.from(document.querySelectorAll('[data-measure="row"]')).map(
        h
      ),
    };
  });
}

async function generatePOBuffer(po, items = []) {
  const tplPath = path.join(__dirname, "../../templates/v2/poTemplate.ejs");
  const tpl = fs.readFileSync(tplPath, "utf8");

  const currencyCode = po.currency?.toString() || "INR";
  const meta = getCurrencyMeta(currencyCode);
  const exchangeRate = Number(po.exchangeRate || 1);

  const gstType = (po.gstType || "").toUpperCase();
  const isItemWise = gstType.includes("ITEMWISE");
  const isExempted = gstType.includes("EXEMPTED");
  const isIGST = gstType.startsWith("IGST_");
  const isLGST = gstType.startsWith("LGST_");

  let totalQty = 0;
  let subtotalCurrency = 0;
  let totalOtherChargesCurrency = 0;

  // Prepare item rows
  const preparedRows = (items || []).map((it, i) => {
    const qty = fixNum(it.quantity, 4);
    const rate = fixNum(it.rate, 4);
    const lineAmount = fixNum(
      po.currency === "INR" ? it.total : it.amountInForeign,
      4
    );

    totalQty = addNum(totalQty, qty, 4);
    subtotalCurrency = addNum(subtotalCurrency, lineAmount, 4);

    let gstRate = 0;
    let gstAmount = 0;
    let finalAmount = lineAmount;

    if (isItemWise) {
      gstRate = Number(it.gstRate || 0);
      gstAmount = fixNum(new Decimal(lineAmount).mul(gstRate).div(100), 4);

      finalAmount = addNum(finalAmount, gstAmount, 4);
    }

    return {
      sno: it.serial_no ?? i + 1,
      itemName: it.itemName || "",
      modelNumber: it.modelNumber || "",
      itemDetail: it.itemDetail ? String(it.itemDetail) : "",
      hsn: it.hsnCode || "",
      qty,
      unit: it.unit || "Nos",
      rateRaw: rate,
      rate: formatNumberOnly(rate, currencyCode, 4),
      lineAmountRaw: lineAmount,
      lineAmount: formatNumberOnly(lineAmount, currencyCode, 4),
      gstRate: isItemWise ? `${gstRate}%` : "",
      gstAmountRaw: gstAmount,
      gstAmount: isItemWise ? formatNumberOnly(gstAmount, currencyCode, 4) : "",
      amountRaw: finalAmount,
      amount: formatNumberOnly(finalAmount, currencyCode, 4),
    };
  });

  // Other charges
  const otherCharges = po.otherCharges || [];
  for (const ch of otherCharges) {
    const amt = ch?.amount ?? ch?.value ?? "0";
    totalOtherChargesCurrency = addNum(totalOtherChargesCurrency, amt, 4);
  }

  const subTotalCurrency = subtotalCurrency;

  let totalCGST = 0,
    totalSGST = 0,
    totalIGST = 0,
    totalGST = 0,
    grandTotalCurrency = 0;

  if (isItemWise) {
    totalGST = preparedRows.reduce(
      (acc, r) => addNum(acc, r.gstAmountRaw || 0, 4),
      0
    );

    const itemsTotal = preparedRows.reduce(
      (acc, r) => addNum(acc, r.amountRaw || 0, 4),
      0
    );
    grandTotalCurrency = addNum(itemsTotal, totalOtherChargesCurrency, 4);
  } else if (isExempted) {
    totalGST = 0;
    grandTotalCurrency = fixNum(
      subTotalCurrency + totalOtherChargesCurrency,
      4
    );
  } else {
    const taxableAmount = fixNum(
      subTotalCurrency + totalOtherChargesCurrency,
      4
    );

    const rate = Number(po.gstRate || gstType.split("_")[1] || 0);

    if (isIGST) {
      totalIGST = fixNum(new Decimal(taxableAmount).mul(rate).div(100), 4);
      totalGST = totalIGST;
      grandTotalCurrency = addNum(taxableAmount, totalGST, 4);
    } else if (isLGST) {
      totalCGST = fixNum((taxableAmount * rate) / 2 / 100, 4);
      totalSGST = fixNum((taxableAmount * rate) / 2 / 100, 4);
      totalGST = fixNum(totalCGST + totalSGST, 4);
      grandTotalCurrency = fixNum(taxableAmount + totalGST, 4);
    } else {
      totalGST = 0;
      grandTotalCurrency = taxableAmount;
    }
  }
  grandTotalCurrency = roundGrandTotal(grandTotalCurrency).toNumber();
  const gstLabel = getGSTLabel(po);
  const grandTotalInWords = amountToWords(grandTotalCurrency, currencyCode);

  // Formatted totals
  const grandTotalFormatted = formatWithDecimals(
    grandTotalCurrency,
    currencyCode,
    4
  );

  const totalOtherChargesFormatted = formatNumberOnly(
    totalOtherChargesCurrency,
    currencyCode,
    4
  );
  const totalGSTFormatted = formatNumberOnly(totalGST, currencyCode, 4);
  const cgstFormatted = formatNumberOnly(totalCGST, currencyCode, 4);
  const sgstFormatted = formatNumberOnly(totalSGST, currencyCode, 4);
  const igstFormatted = formatNumberOnly(totalIGST, currencyCode, 4);

  const baseData = {
    companyName: po.company?.name,
    companySub: po.company?.subtitle,
    companyAddress: po.company?.address,
    companyGST: po.company?.gstNumber,
    vendorName: po.vendor?.name,
    vendorAddress: po.vendor?.address,
    vendorGST: po.vendor?.gstNumber,
    vendorEmail: po.vendor?.email,
    vendorContactPerson: po.vendor?.contactPerson,
    vendorPhone: po.vendor?.contactNumber,
    poNumber: po.poNumber,
    poDate: new Date(po.createdAt).toLocaleDateString("en-IN"),
    paymentTerms: po.paymentTerms,
    deliveryTerms: po.deliveryTerms,
    contactPerson: po.contactPerson,
    cellNo: po.cellNo,
    warranty: po.warranty,
    gstType,
    gstRate: po.gstRate,
    rows: preparedRows,
    totalQty,
    subTotalCurrency,
    totalOtherChargesCurrency,
    totalOtherCharges: totalOtherChargesFormatted,
    totalGSTCurrency: totalGST,
    totalGST: totalGSTFormatted,
    cgst: cgstFormatted,
    sgst: sgstFormatted,
    igst: igstFormatted,
    grandTotalCurrency,
    grandTotal: grandTotalFormatted,
    grandTotalInWords,
    currencyCode,
    currencySymbol: meta.symbol,
    currencyLocale: meta.locale,
    exchangeRate,
    subTotalCurrencyRaw: subTotalCurrency,
    grandTotalCurrencyRaw: grandTotalCurrency,
    otherCharges: otherCharges.map((c) => ({
      ...c,
      amountRaw: Number(c.amount || c.value || 0),
      amount: formatNumberOnly(
        Number(c.amount || c.value || 0),
        currencyCode,
        4
      ),
    })),
    gstLabel,
  };

  const browser = await puppeteer.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
    ],
  });

  try {
    const page = await browser.newPage();
    // Lay out at A4 width with print styles, exactly as page.pdf() will.
    await page.setViewport({
      width: Math.round(A4_WIDTH_PX),
      height: Math.round(A4_HEIGHT_PX),
    });
    await page.emulateMediaType("print");

    // Pass 1: measure every block with all rows on one page.
    const measureHtml = ejs.render(tpl, {
      ...baseData,
      pages: [preparedRows],
      measureMode: true,
    });
    const measured = await measureLayout(page, measureHtml);

    // Pass 2: paginate by height and render the real document.
    const pages = paginateByHeight(preparedRows, measured);
    const html = ejs.render(tpl, { ...baseData, pages, measureMode: false });

    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(() => document.fonts && document.fonts.ready);
    return await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: 0, bottom: 0, left: 0, right: 0 },
      preferCSSPageSize: true,
    });
  } finally {
    await browser.close();
  }
}

module.exports = generatePOBuffer;
module.exports.paginateByHeight = paginateByHeight;
