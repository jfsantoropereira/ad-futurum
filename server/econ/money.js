// The world seam and the wire protocol express money in joules. The books
// use integer millijoules, including for comparisons and settlement.
export const millis = (J) => Math.round(J * 1000);
export const joules = (mJ) => mJ / 1000;
export const money = (J) => Number.isFinite(J) && Number.isSafeInteger(millis(J)) && joules(millis(J)) === J;
export const addMoney = (left, right) => joules(millis(left) + millis(right));
export const quotePrice = (sent_mJ, price) => joules(Number(BigInt(sent_mJ) * BigInt(price) / 1000n));
export const priceIncrease = (before, sent, price) => addMoney(quotePrice(before + sent, price), -quotePrice(before, price));

export function showMoney(row, fields) {
  const view = { ...row };
  for (const field of fields) if (row[field] !== undefined && row[field] !== null) {
    const exact = field === 'J' ? 'mJ' : field.replace(/_J(?=_|$)/, '_mJ');
    view[exact] ??= millis(row[field]);
    view[field] = Math.floor(joules(view[exact]));
  }
  return view;
}
