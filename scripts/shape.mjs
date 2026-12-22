// Prints the structure of saved --json replies: field names and types, not your data.
// Values are shown only for amounts, limits, currencies, types and statuses.
// Usage: node scripts/shape.mjs search.json menu.json quote.json > shapes.txt
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const NUMBERS = /price|amount|fee|total|payable|subtotal|discount|minimum|maximum|^min|^max|quantity|per_page/i;
// Not "state": in an address that is where the user lives.
const WORDS = /^(currency|status|type|vendor_type|method|payment_method)$/;

function shape(values, key, indent) {
  const present = values.filter((v) => v !== undefined);
  const kinds = [...new Set(present.map((v) => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v)))];
  const examples = [...new Set(present.filter((v) => (typeof v === "number" && NUMBERS.test(key)) || (typeof v === "string" && WORDS.test(key) && /^[a-z_-]{1,24}$/i.test(v))))].slice(0, 3);
  let line = `${indent}${key}: ${kinds.join(" | ")}${examples.length ? `  e.g. ${examples.join(", ")}` : ""}${present.length < values.length ? "  (not always there)" : ""}\n`;
  const items = present.filter(Array.isArray).flat();
  const objects = [...present.filter((v) => v && typeof v === "object" && !Array.isArray(v)), ...items.filter((v) => v && typeof v === "object")];
  if (items.length && !objects.length) line += `${indent}  each: ${[...new Set(items.map((v) => typeof v))].join(" | ")}\n`;
  for (const k of new Set(objects.flatMap(Object.keys))) {
    // Keys that are themselves data (IDs, dates) would leak values, so only plain names are printed.
    line += /^[a-z][a-z0-9_]*$/i.test(k) ? shape(objects.map((o) => o[k]), k, `${indent}  `) : `${indent}  (key not shown): ${typeof objects.find((o) => k in o)[k]}\n`;
  }
  return line;
}

for (const file of process.argv.slice(2)) {
  let reply;
  try {
    // Windows PowerShell 5.1 writes `>` files as UTF-16 with a byte-order mark.
    const bytes = readFileSync(file);
    const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString("utf16le") : bytes.toString("utf8").replace(/^\uFEFF/, "");
    if (!text.trim()) throw new Error("it is empty, so the chowdeck command that wrote it failed; fix that error and run it again");
    reply = JSON.parse(text);
  } catch (e) {
    // JSON.parse errors can quote the file, so don't repeat them.
    console.error(`${file}: skipped, ${e instanceof SyntaxError ? "it is not valid JSON" : e.message}`);
    process.exitCode = 1;
    continue;
  }
  console.log(shape([reply], basename(file), ""));
}
