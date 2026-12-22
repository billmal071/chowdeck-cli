// Chowdeck amounts are integers in the currency's minor units (NGN 100000 = ₦1,000).

const MINOR_PER_MAJOR: Record<string, number> = { NGN: 100, GHS: 100, XAF: 1, XOF: 1 };
const SYMBOL: Record<string, string> = { NGN: "₦", GHS: "GH₵" };

export const minorFactor = (currency: string): number => MINOR_PER_MAJOR[currency.toUpperCase()] ?? 100;

export function toMinor(major: number, currency: string): number {
  return Math.round(major * minorFactor(currency));
}

export function formatMoney(minor: number, currency: string): string {
  const factor = minorFactor(currency);
  const major = minor / factor;
  const digits = factor === 1 || minor % factor === 0 ? 0 : 2;
  const text = major.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const symbol = SYMBOL[currency.toUpperCase()];
  return symbol ? `${symbol}${text}` : `${currency.toUpperCase()} ${text}`;
}
