import assert from "node:assert/strict";
import { test } from "node:test";
import { lineTotal } from "./cart.js";

test("no discount below the threshold", () => {
  assert.equal(lineTotal(5, 1), 5);
});

test("discount well above the threshold", () => {
  assert.equal(lineTotal(2, 50), 90);
});
