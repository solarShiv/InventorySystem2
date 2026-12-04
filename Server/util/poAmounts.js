const Decimal = require("decimal.js");

/**
 * Pulls the GST percentage out of a GSTType enum value.
 *   "LGST_18" -> 18,  "IGST_EXEMPTED" -> 0,  "LGST_ITEMWISE" -> 0
 */
const getGSTPercent = (type) => {
  if (!type) return new Decimal(0);
  if (type.includes("EXEMPTED")) return new Decimal(0);

  const match = type.match(/_(\d+(\.\d+)?)/);
  return match ? new Decimal(match[1]) : new Decimal(0);
};

/**
 * Grand totals are stored as whole units: .5 and above rounds up, the rest down.
 */
const roundGrandTotal = (value) => {
  const amount = new Decimal(value).toDecimalPlaces(4, Decimal.ROUND_DOWN);
  const integerPart = amount.floor();
  const decimalPart = amount.minus(integerPart);

  if (decimalPart.greaterThanOrEqualTo(new Decimal(0.5))) {
    return integerPart.plus(1).toDecimalPlaces(4, Decimal.ROUND_DOWN);
  }

  return integerPart.toDecimalPlaces(4, Decimal.ROUND_DOWN);
};

module.exports = { getGSTPercent, roundGrandTotal };
