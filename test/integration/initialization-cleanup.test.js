const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("jupyter-cells initialization cleanup", () => {
  let pack;

  beforeEach(async () => {
    if (lumine.packages.getLoadedPackage("jupyter-cells"))
      await lumine.packages.unloadPackage("jupyter-cells", { serialize: false });
    pack = lumine.packages.loadPackage("jupyter-cells");
    pack.initializeForExternalUse("initialization cleanup spec");
    assert.equal(pack.mainActivationStarted, false);
  });

  afterEach(async () => {
    if (lumine.packages.getLoadedPackage("jupyter-cells"))
      await lumine.packages.unloadPackage("jupyter-cells", { serialize: false });
  });

  it("deactivates before activation and can activate afterwards", async () => {
    const scope = pack.lifecycleContext.subscriptions;
    await assert.doesNotReject(pack.deactivate());
    assert.equal(scope.disposed, true);
    const active = await lumine.packages.activatePackage("jupyter-cells");
    assert.equal(active.mainActivated, true);
    assert.equal(active.lifecycleContext.subscriptions.disposed, false);
  });

  it("unloads an initialized main before activation", async () => {
    const scope = pack.lifecycleContext.subscriptions;
    await assert.doesNotReject(
      lumine.packages.unloadPackage("jupyter-cells", { serialize: false }),
    );
    assert.equal(scope.disposed, true);
    assert.equal(lumine.packages.getLoadedPackage("jupyter-cells"), undefined);
  });
});
