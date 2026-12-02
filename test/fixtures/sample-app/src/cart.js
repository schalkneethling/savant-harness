export const BULK_THRESHOLD = 10;

export function lineTotal(price, qty) {
  if (qty >= BULK_THRESHOLD) {
    return price * qty * 0.9;
  }
  return price * qty;
}
