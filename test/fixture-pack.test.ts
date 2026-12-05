import assert from "node:assert/strict";
import test from "node:test";
import { assertFixtureCovers } from "./support/pack.js";

test("a text the fixture pack was not cut for is refused rather than judged against missing entries", () => {
  assert.throws(() => assertFixtureCovers(["鬱蒼とした森"]), /not cut for \["鬱蒼とした森"\]/);
});
