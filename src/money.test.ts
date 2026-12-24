import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMoney, knownCurrency, minorFactor, toMinor } from "./money.js";

test("naira and cedis have 100 minor units; CFA francs have none", () => {
  assert.equal(minorFactor("NGN"), 100);
  assert.equal(minorFactor("ghs"), 100);
  assert.equal(minorFactor("XAF"), 1);
  assert.equal(minorFactor("xof"), 1);
});

test("an unknown currency is treated as having 100 minor units", () => {
  assert.equal(minorFactor("USD"), 100);
  assert.equal(toMinor(2, "USD"), 200);
});

test("amounts typed in major units round to whole minor units", () => {
  assert.equal(toMinor(19.99, "NGN"), 1999);
  assert.equal(toMinor(0.1 + 0.2, "NGN"), 30);
  assert.equal(toMinor(1, "NGN"), 100);
  assert.equal(toMinor(0, "NGN"), 0);
  assert.equal(toMinor(1500.4, "XAF"), 1500);
});

test("money shows a symbol when there is one and decimals only when needed", () => {
  assert.equal(formatMoney(0, "NGN"), "₦0");
  assert.equal(formatMoney(55000, "NGN"), "₦550");
  assert.equal(formatMoney(912250, "NGN"), "₦9,122.50");
  assert.equal(formatMoney(250000, "ghs"), "GH₵2,500");
  assert.equal(formatMoney(1234567, "XAF"), "XAF 1,234,567");
  assert.equal(formatMoney(12345, "usd"), "USD 123.45");
});

test("only currencies whose minor units are known count as known, in either case", () => {
  for (const known of ["NGN", "ngn", "GHS", "XAF", "XOF"]) assert.equal(knownCurrency(known), true, known);
  for (const unknown of ["USD", "", "NG", "NGNX"]) assert.equal(knownCurrency(unknown), false, unknown);
});
