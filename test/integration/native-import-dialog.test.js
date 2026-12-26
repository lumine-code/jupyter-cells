const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Notebook import file selection", () => {
  let root, directory, files, previousEditors, importNotebook, cancelled;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    cancelled = false;
    files = [];
    t.mock.method(lumine.window, "showOpenDialog", async () => ({
      canceled: cancelled,
      filePaths: cancelled ? [] : files,
    }));
    // Exercise the current DOM File shape without opening a real OS chooser.
    // Electron removed File.path; file dialog results provide native paths.
    t.mock.method(HTMLInputElement.prototype, "click", function () {
      if (this.type !== "file") return;
      if (cancelled) {
        this.dispatchEvent(new Event("cancel"));
        return;
      }
      const transfer = new window.DataTransfer();
      for (const filePath of files) {
        const file = new window.File([fs.readFileSync(filePath)], path.basename(filePath), {
          type: "application/json",
        });
        assert.equal(file.path, undefined);
        transfer.items.add(file);
      }
      this.files = transfer.files;
      this.dispatchEvent(new Event("change"));
    });
    root = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(root, "notebook-dialog-")));
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    const pack = await lumine.packages.activatePackage("jupyter-cells");
    importNotebook = t.mock.method(
      require(path.join(pack.path, "lib/import-notebook")),
      "importNotebook",
    );
    lumine.config.set("jupyter-cells.importNotebookResults", false);
    previousEditors = new Set(lumine.workspace.getTextEditors());
  });

  afterEach(async () => {
    for (const editor of lumine.workspace.getTextEditors())
      if (!previousEditors.has(editor)) editor.destroy();
    if (lumine.packages.isPackageLoaded("jupyter-cells")) {
      await lumine.packages.deactivatePackage("jupyter-cells");
      await lumine.packages.unloadPackage("jupyter-cells");
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(directory) !== root ||
      !path.basename(directory).startsWith("notebook-dialog-")
    )
      throw new Error("Unsafe notebook chooser fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function notebook(name, source, extension = ".ipynb") {
    const filePath = path.join(directory, name + extension);
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        cells: [{ cell_type: "code", source, metadata: {}, outputs: [], execution_count: null }],
        metadata: { language_info: { name: "python" } },
        nbformat: 4,
        nbformat_minor: 0,
      }),
    );
    files.push(filePath);
  }

  async function dispatchImport() {
    lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-cells:import-notebook");
    await assert.doesNotReject(importNotebook.mock.calls.at(-1).result);
    return lumine.workspace.getTextEditors().filter((editor) => !previousEditors.has(editor));
  }

  it("imports the selected native path despite the absent DOM File.path property", async () => {
    notebook("one", "answer = 42\n");
    const editors = await dispatchImport();
    assert.equal(editors.length, 1);
    if (editors[0]) assert.ok(editors[0].getText().includes("answer = 42\n"));
  });

  it("finishes every selected notebook before the import command settles", async () => {
    notebook("one", "first = 1\n");
    notebook("two", "second = 2\n");
    const editors = await dispatchImport();
    assert.equal(editors.length, 2);
    assert.ok(
      editors
        .map((editor) => editor.getText())
        .join("\n")
        .includes("first = 1\n"),
    );
    assert.ok(
      editors
        .map((editor) => editor.getText())
        .join("\n")
        .includes("second = 2\n"),
    );
  });

  it("imports a selected notebook with an uppercase file extension", async () => {
    notebook("uppercase", "answer = 42\n", ".IPYNB");
    const editors = await dispatchImport();
    assert.equal(editors.length, 1);
    if (editors[0]) assert.ok(editors[0].getText().includes("answer = 42\n"));
  });

  it("leaves the workspace unchanged when file selection is cancelled", async () => {
    cancelled = true;
    assert.deepEqual(await dispatchImport(), []);
  });
});
