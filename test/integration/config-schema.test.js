const { test } = require("node:test");
const assert = require("node:assert/strict");

test("jupyter-cells exposes settings only through its manifest", () => {
  assert.equal(require("../../lib/main").config, undefined);
});
