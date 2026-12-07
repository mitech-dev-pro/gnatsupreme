import assert from "node:assert/strict";
import test from "node:test";
import { environmentSchema } from "./env.js";

const aliases = environmentSchema.shape.FRONTEND_ORIGIN_ALIASES;

test("FRONTEND_ORIGIN_ALIASES is optional and unset/blank parses to undefined", () => {
  assert.equal(aliases.parse(undefined), undefined);
  assert.equal(aliases.parse(""), undefined);
});

test("FRONTEND_ORIGIN_ALIASES splits, trims, and drops empty entries", () => {
  assert.deepEqual(aliases.parse("https://gnatsupreme.com"), ["https://gnatsupreme.com"]);
  assert.deepEqual(aliases.parse(" https://gnatsupreme.com , https://other.example.com ,, "), [
    "https://gnatsupreme.com",
    "https://other.example.com",
  ]);
});

test("FRONTEND_ORIGIN_ALIASES rejects a non-URL entry", () => {
  assert.throws(() => aliases.parse("not-a-url"));
  assert.throws(() => aliases.parse("https://good.example.com,not-a-url"));
});
