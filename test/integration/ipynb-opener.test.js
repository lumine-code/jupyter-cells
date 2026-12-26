const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("the notebook import file opener", () => {
  const notebookPath = path.join(__dirname, "notebook.ipynb");
  let viewer;

  beforeEach(async () => {
    await lumine.packages.activatePackage("jupyter-cells");
  });

  afterEach(() => {
    viewer?.dispose();
    viewer = undefined;
  });

  const choiceFor = (filePath = notebookPath) =>
    lumine.workspace.getAvailablePathOpeners(filePath).find(({ id }) => id === "jupyter-cells");

  function registerViewer(t, isDefaultEligible = () => true) {
    viewer = lumine.workspace.addPathOpener({
      id: "test-notebook-viewer",
      label: "Test Notebook Viewer",
      defaultRole: "notebook-viewer",
      canOpen: (uri) => uri === notebookPath,
      isDefaultEligible,
      open: t.mock.fn(),
    });
  }

  it("stays available while automatic import is off", () => {
    lumine.config.set("jupyter-cells.importNotebookURI", false);
    assert.partialDeepStrictEqual(choiceFor(), {
      label: "Import Notebook as Source",
      isDefault: false,
    });
    assert.deepEqual(choiceFor().destinations, ["current", "new-window", "detached-window"]);
  });

  it("sends the import choice to the new project window without importing here", async (t) => {
    const start = t.mock.method(lumine.applicationDelegate, "open", () => {});
    const load = t.mock.method(require("../../lib/import-notebook"), "_loadNotebook", () => {});
    await lumine.workspace.openPathInNewWindow(notebookPath, { opener: "jupyter-cells" });
    assert.equal(start.mock.callCount(), 1);
    assert.partialDeepStrictEqual(start.mock.calls.at(0).arguments[0], {
      opener: "jupyter-cells",
      openerPath: notebookPath,
      newWindow: true,
    });
    assert.equal(load.mock.callCount(), 0);
  });

  it("yields automatic opening to a notebook viewer while allowing explicit import", async (t) => {
    lumine.config.set("jupyter-cells.importNotebookURI", true);
    registerViewer(t);
    const load = t.mock.method(
      require("../../lib/import-notebook"),
      "_loadNotebook",
      async () => {},
    );
    assert.equal(choiceFor().isDefault, false);

    await lumine.workspace.open(notebookPath, { opener: "jupyter-cells" });

    assert.equal(load.mock.callCount(), 1);
    const [openedPath, importResults, options] = load.mock.calls.at(-1).arguments;
    assert.equal(openedPath, notebookPath);
    assert.equal(importResults, lumine.config.get("jupyter-cells.importNotebookResults"));
    assert.equal(options.opener, "jupyter-cells");
  });

  it("can import automatically when notebook viewing is disabled", (t) => {
    lumine.config.set("jupyter-cells.importNotebookURI", true);
    registerViewer(t, () => false);
    assert.equal(choiceFor().isDefault, true);
  });

  it("becomes the default when the viewer registration is disposed", (t) => {
    lumine.config.set("jupyter-cells.importNotebookURI", true);
    registerViewer(t);
    assert.equal(choiceFor().isDefault, false);
    viewer.dispose();
    assert.equal(choiceFor().isDefault, true);
  });

  it("ignores everything that is not a notebook", () => {
    assert.equal(choiceFor(path.join(__dirname, "script.py")), undefined);
  });
});
