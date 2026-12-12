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

  function registerViewer(isDefaultEligible = () => true) {
    viewer = lumine.workspace.addPathOpener({
      id: "test-notebook-viewer",
      label: "Test Notebook Viewer",
      defaultRole: "notebook-viewer",
      canOpen: (uri) => uri === notebookPath,
      isDefaultEligible,
      open: jasmine.createSpy("open notebook viewer"),
    });
  }

  it("stays available while automatic import is off", () => {
    lumine.config.set("jupyter-cells.importNotebookURI", false);
    expect(choiceFor()).toEqual(
      jasmine.objectContaining({ label: "Import Notebook as Source", isDefault: false }),
    );
    expect(choiceFor().destinations).toEqual(["current", "new-window", "detached-window"]);
  });

  it("sends the import choice to the new project window without importing here", async () => {
    const start = spyOn(lumine.applicationDelegate, "open");
    const load = spyOn(require("../lib/import-notebook"), "_loadNotebook");
    await lumine.workspace.openPathInNewWindow(notebookPath, { opener: "jupyter-cells" });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.calls.first().args[0]).toEqual(
      jasmine.objectContaining({
        opener: "jupyter-cells",
        openerPath: notebookPath,
        newWindow: true,
      }),
    );
    expect(load).not.toHaveBeenCalled();
  });

  it("yields automatic opening to a notebook viewer while allowing explicit import", async () => {
    lumine.config.set("jupyter-cells.importNotebookURI", true);
    registerViewer();
    const load = spyOn(require("../lib/import-notebook"), "_loadNotebook").and.resolveTo();
    expect(choiceFor().isDefault).toBe(false);

    await lumine.workspace.open(notebookPath, { opener: "jupyter-cells" });

    expect(load).toHaveBeenCalledTimes(1);
    const [openedPath, importResults, options] = load.calls.mostRecent().args;
    expect(openedPath).toBe(notebookPath);
    expect(importResults).toBe(lumine.config.get("jupyter-cells.importNotebookResults"));
    expect(options.opener).toBe("jupyter-cells");
  });

  it("can import automatically when notebook viewing is disabled", () => {
    lumine.config.set("jupyter-cells.importNotebookURI", true);
    registerViewer(() => false);
    expect(choiceFor().isDefault).toBe(true);
  });

  it("becomes the default when the viewer registration is disposed", () => {
    lumine.config.set("jupyter-cells.importNotebookURI", true);
    registerViewer();
    expect(choiceFor().isDefault).toBe(false);
    viewer.dispose();
    expect(choiceFor().isDefault).toBe(true);
  });

  it("ignores everything that is not a notebook", () => {
    expect(choiceFor(path.join(__dirname, "script.py"))).toBeUndefined();
  });
});
