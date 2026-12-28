const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

it("publishes cell commands and lenses without loading execution or the legacy scanner", async (t) => {
  const root = path.resolve(__dirname, "../..");
  if (lumine.packages.isPackageLoaded("jupyter-cells")) {
    await lumine.packages.unloadPackage("jupyter-cells");
  }
  const load = t.mock.method(require("node:module"), "_load");
  const requested = (name) => load.mock.calls.some(({ arguments: args }) => args[0] === name);
  const pack = await lumine.packages.activatePackage(root);
  assert.equal(typeof pack.mainModule.provideCodeLens().codeLenses, "function");
  await lumine.packages.unloadPackage("jupyter-cells");
  for (const id of ["./legacy-cells", "./run-cells", "./command-request"]) {
    assert.equal(requested(id), false, id);
  }
  await lumine.packages.activatePackage("language-python");
  const current = (await lumine.packages.activatePackage(root)).mainModule;
  const editor = await lumine.workspace.open("startup.py");
  const execute = t.mock.fn();
  const connection = current.consumeJupyterExecution({ execute });
  try {
    lumine.config.set("jupyter-cells.codeLenses", true);
    editor.setText("# %%\nvalue = 1");
    await editor.whenGrammarSettled();
    const lenses = await current.provideCodeLens().codeLenses(editor);
    assert.equal(requested("./run-cells"), false);
    assert.equal(requested("./command-request"), false);
    await lenses.find((lens) => lens.title === "Run Cell").execute();
    assert.equal(execute.mock.callCount(), 1);
    assert.equal(execute.mock.calls[0].arguments[0].blocks[0].code, "value = 1");
  } finally {
    connection.dispose();
    editor.destroy();
    await lumine.packages.unloadPackage("jupyter-cells");
  }
});
