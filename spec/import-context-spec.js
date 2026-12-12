const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable, Disposable } = require("lumine");

describe("Notebook import opening context", () => {
  let directory, notebookPath, importer, load, command, releases, previousEditors;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    const pack = await lumine.packages.activatePackage("jupyter-cells");
    importer = require(path.join(pack.path, "lib/import-notebook"));
    load = spyOn(importer, "_loadNotebook").and.callThrough();
    command = spyOn(importer, "importNotebook").and.callThrough();
    releases = [];
    previousEditors = new Set(lumine.workspace.getTextEditors());
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "notebook-import-context-"));
    notebookPath = path.join(directory, "model.ipynb");
    fs.writeFileSync(
      notebookPath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source: ["answer = 42\n"],
            metadata: {},
            execution_count: 1,
            outputs: [{ output_type: "stream", name: "stdout", text: "42\n" }],
          },
        ],
        metadata: { language_info: { name: "python" } },
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );
    lumine.config.set("jupyter-cells.importNotebookResults", false);
  });

  afterEach(async () => {
    for (const release of releases) release();
    await Promise.allSettled(
      [...command.calls.all(), ...load.calls.all()].map(({ returnValue }) => returnValue),
    );
    for (const editor of lumine.workspace.getTextEditors())
      if (!previousEditors.has(editor)) editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-cells");
    await lumine.workspace.discardEditorWindows();
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function holdRead() {
    let reached, release;
    const started = new Promise((resolve) => {
      reached = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    releases.push(release);
    const read = fs.promises.readFile.bind(fs.promises);
    spyOn(fs.promises, "readFile").and.callFake(async (filePath, options) => {
      if (filePath === notebookPath) {
        reached();
        await gate;
      }
      return read(filePath, options);
    });
    return { started, release };
  }

  function panes() {
    const original = lumine.workspace.getCenter().getActivePane();
    const another = original.splitRight({ activate: false });
    original.activate();
    return { original, another };
  }

  function open(pane, signal) {
    return lumine.workspace.open(notebookPath, { opener: "jupyter-cells", pane, signal });
  }

  it("returns the source presented once in the selected detached window", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const opened = [];
    const listener = workspace.onDidOpen(({ item }) => opened.push(item));
    lumine.config.set("jupyter-cells.importNotebookResults", true);
    const info = spyOn(lumine.notifications, "addInfo");
    try {
      const editor = await workspace.open(notebookPath, {
        opener: "jupyter-cells",
        destination: "detached-window",
        pane,
        sourceWindow: workspace.getMainWindow(),
      });
      expect(editor).toBe(pane.getActiveItem());
      expect(editor.getText()).toContain("answer = 42");
      expect(opened).toEqual([editor]);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.calls.first().args[1].window).toBe(extra);
    } finally {
      listener.dispose();
    }
  });

  it("reports a failed detached import to the initiating window", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const error = spyOn(lumine.notifications, "addError");
    fs.writeFileSync(notebookPath, "invalid");
    const editor = await workspace.open(notebookPath, {
      opener: "jupyter-cells",
      destination: "detached-window",
      pane,
      sourceWindow: workspace.getMainWindow(),
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.calls.first().args[0]).toBe("Error not a valid notebook");
    expect(error.calls.first().args[1].window).toBe(workspace.getMainWindow());
    expect(editor).toBeUndefined();
    expect(pane.getItems()).toEqual([]);
  });

  it("recognizes the new source buffer without enumerating open editors", async () => {
    const pane = lumine.workspace.getCenter().getActivePane();
    const scan = spyOn(lumine.workspace, "getTextEditors").and.callThrough();
    await importer._loadNotebook(notebookPath, false, { pane });
    expect(pane.getActiveItem().getText()).toContain("answer = 42");
    expect(scan).not.toHaveBeenCalled();
  });

  it("does not overwrite a new source changed by another opening observer", async () => {
    const pane = lumine.workspace.getCenter().getActivePane();
    const listener = lumine.workspace.onDidAddTextEditor(({ textEditor }) => {
      textEditor.setText("local edit");
    });
    try {
      await importer._loadNotebook(notebookPath, false, { pane });
      expect(pane.getActiveItem().getText()).toBe("local edit");
    } finally {
      listener.dispose();
    }
  });

  for (const changed of [false, true]) {
    it(`only removes an unclaimed empty import after cancellation${changed ? " and a reverted edit" : ""}`, async () => {
      const pane = lumine.workspace.getCenter().getActivePane();
      const controller = new AbortController();
      let editor;
      const openEditor = lumine.workspace.open.bind(lumine.workspace);
      spyOn(lumine.workspace, "open").and.callFake(async (...args) => {
        editor = await openEditor(...args);
        if (changed) {
          editor.setText("typed and reverted");
          editor.setText("");
        }
        controller.abort();
        return editor;
      });
      await importer._loadNotebook(notebookPath, false, { pane, signal: controller.signal });
      expect(editor.isDestroyed()).toBe(!changed);
    });
  }

  it("imports into the requested center pane after another pane becomes active during file reading", async () => {
    const { original, another } = panes();
    const activate = spyOn(lumine.packages, "activatePackage").and.callThrough();
    const read = holdRead();
    const pending = open(original);
    await read.started;
    another.activate();
    read.release();
    await pending;

    const editors = lumine.workspace
      .getTextEditors()
      .filter((editor) => !previousEditors.has(editor));
    expect(editors.length).toBe(1);
    expect(editors[0].getText()).toContain("answer = 42");
    expect(editors[0].getGrammar().scopeName).toBe("source.python.ipy");
    expect(editors[0].getSaveDialogOptions().defaultPath).toBe(path.join(directory, "model.ipy"));
    expect(activate).not.toHaveBeenCalledWith("language-ipython");
    expect(lumine.workspace.paneForItem(editors[0])).toBe(original);
    expect(another.getItems()).toEqual([]);
  });

  it("imports with Python when no IPython grammar is registered", async () => {
    await lumine.packages.deactivatePackage("language-ipython");
    expect(lumine.grammars.grammarForScopeName("source.python.ipy")).toBeFalsy();
    const activate = spyOn(lumine.packages, "activatePackage").and.callThrough();
    const pane = lumine.workspace.getCenter().getActivePane();

    await open(pane);

    const editors = lumine.workspace
      .getTextEditors()
      .filter((editor) => !previousEditors.has(editor));
    expect(editors.length).toBe(1);
    const [editor] = editors;
    expect(editor.getGrammar().scopeName).toBe("source.python");
    expect(editor.getText()).toContain("# %%");
    expect(editor.getText()).toContain("answer = 42");
    expect(editor.getSaveDialogOptions().defaultPath).not.toBe(path.join(directory, "model.ipy"));
    expect(activate).not.toHaveBeenCalledWith("language-ipython");
  });

  for (const retirement of ["cancellation", "pane closure", "package deactivation"]) {
    it(`creates no late source editor after ${retirement} while reading a notebook`, async () => {
      const { original, another } = panes();
      const read = holdRead();
      const controller = new AbortController();
      const error = spyOn(lumine.notifications, "addError");
      const pending = open(original, controller.signal);
      await read.started;
      if (retirement === "cancellation") controller.abort();
      else if (retirement === "pane closure") original.destroy();
      else await lumine.packages.deactivatePackage("jupyter-cells");
      another.activate();
      read.release();
      await pending;
      await load.calls.mostRecent().returnValue;

      expect(
        lumine.workspace.getTextEditors().filter((editor) => !previousEditors.has(editor)),
      ).toEqual([]);
      expect(another.getItems()).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    });
  }

  for (const explicit of [true, false]) {
    it(`keeps an auxiliary center destination ${explicit ? "passed explicitly" : "captured without options"} while main becomes active during reading`, async () => {
      const workspace = lumine.workspace;
      const extra = await workspace.openEditorWindow({ show: false });
      const pane = extra.getEditorContainer().getActivePane();
      pane.activate();
      const read = holdRead();
      const pending = explicit ? open(pane) : importer._loadNotebook(notebookPath);
      await read.started;
      workspace.getMainWindow().getEditorContainer().getActivePane().activate();
      read.release();
      await pending;

      const editors = workspace.getTextEditors().filter((editor) => !previousEditors.has(editor));
      expect(editors.length).toBe(1);
      expect(workspace.paneForItem(editors[0])).toBe(pane);
      expect(workspace.getWindowForElement(editors[0].getElement())).toBe(extra);
      expect(editors[0].getText()).toContain("answer = 42");
    });
  }

  it("keeps the native import command's auxiliary owner and pane while its dialog is pending", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    pane.activate();
    let release;
    const selected = new Promise((resolve) => {
      release = resolve;
    });
    releases.push(() => release({ canceled: true, filePaths: [] }));
    const dialog = spyOn(extra, "showOpenDialog").and.returnValue(selected);
    const mainDialog = spyOn(workspace.getMainWindow(), "showOpenDialog");

    lumine.commands.dispatch(pane.getElement(), "jupyter-cells:import-notebook");

    expect(command.calls.mostRecent().args[0].pane).toBe(pane);
    expect(dialog).toHaveBeenCalledOnceWith({
      title: "Import Notebook",
      filters: [{ name: "Jupyter Notebooks", extensions: ["ipynb"] }],
      properties: ["openFile", "multiSelections"],
    });
    expect(mainDialog).not.toHaveBeenCalled();
    workspace.getMainWindow().getEditorContainer().getActivePane().activate();
    release({ canceled: false, filePaths: [notebookPath] });
    await command.calls.mostRecent().returnValue;

    const editors = workspace.getTextEditors().filter((editor) => !previousEditors.has(editor));
    expect(editors.length).toBe(1);
    expect(workspace.paneForItem(editors[0])).toBe(pane);
    expect(workspace.getWindowForElement(editors[0].getElement())).toBe(extra);
    expect(editors[0].getText()).toContain("answer = 42");
  });

  it("finishes without importing when the native chooser's auxiliary owner closes", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    let rejectDialog;
    const selected = new Promise((_resolve, reject) => {
      rejectDialog = reject;
    });
    releases.push(() => rejectDialog(new Error("The editor window has closed.")));
    const dialog = spyOn(extra, "showOpenDialog").and.returnValue(selected);
    lumine.commands.dispatch(pane.getElement(), "jupyter-cells:import-notebook");
    expect(dialog).toHaveBeenCalledTimes(1);
    const pending = command.calls.mostRecent().returnValue;

    expect(await workspace.closeEditorWindow(extra)).toBe(true);
    rejectDialog(
      Object.assign(new Error("The editor window has closed."), { code: "CLOSED_WINDOW" }),
    );
    await expectAsync(pending).toBeResolved();

    expect(load).not.toHaveBeenCalled();
    expect(workspace.getTextEditors().filter((editor) => !previousEditors.has(editor))).toEqual([]);
  });

  function holdImportValidation() {
    const ready = Promise.withResolvers();
    const validation = Promise.withResolvers();
    releases.push(validation.resolve);
    const assign = lumine.grammars.assignLanguageMode.bind(lumine.grammars);
    spyOn(lumine.grammars, "assignLanguageMode").and.callFake((buffer, id) => {
      const result = assign(buffer, id);
      if (id !== "source.python.ipy") return result;
      const editor = lumine.workspace.getTextEditors().find((item) => item.getBuffer() === buffer);
      if (!editor || jasmine.isSpy(editor.whenGrammarSettled)) return result;
      const settle = editor.whenGrammarSettled.bind(editor);
      spyOn(editor, "whenGrammarSettled").and.callFake(async () => {
        const settled = await settle();
        if (editor.getText().includes("answer = 42")) {
          ready.resolve(editor);
          await validation.promise;
        }
        return settled;
      });
      return result;
    });
    return { ready: ready.promise, resume: validation.resolve };
  }

  it("retires saved output after a path changes away and back during validation", async () => {
    const pane = lumine.workspace.getCenter().getActivePane();
    const validation = holdImportValidation();
    const output = { importOutputs: jasmine.createSpy("importOutputs") };
    const registration = lumine.packages.serviceHub.provide("jupyter.output", "1.0.0", output);
    try {
      const pending = importer._loadNotebook(notebookPath, true, { pane });
      const editor = await validation.ready;
      editor.getBuffer().setPath(path.join(directory, "changed.ipy"));
      editor.getBuffer().setPath(null);
      validation.resume();
      await pending;
      expect(editor.isDestroyed()).toBeFalse();
      expect(editor.getText()).toContain("answer = 42");
      expect(output.importOutputs).not.toHaveBeenCalled();
    } finally {
      registration.dispose();
    }
  });

  for (const canceled of [false, true]) {
    const title = canceled
      ? "keeps imported source and skips saved outputs after cancellation during validation"
      : "restores saved outputs through a provider published during validation";
    it(title, async () => {
      const { original } = panes();
      const controller = new AbortController();
      const validation = holdImportValidation();
      const output = { importOutputs: jasmine.createSpy("importOutputs") };
      lumine.config.set("jupyter-cells.importNotebookResults", true);
      const pending = open(original, controller.signal);
      const editor = await validation.ready;
      expect(editor).toBe(original.getActiveItem());
      const registration = lumine.packages.serviceHub.provide("jupyter.output", "1.0.0", output);
      try {
        if (canceled) controller.abort();
        validation.resume();
        await pending;
        await load.calls.mostRecent().returnValue;
      } finally {
        registration.dispose();
      }

      expect(output.importOutputs).toHaveBeenCalledTimes(canceled ? 0 : 1);
      expect(editor.isDestroyed()).toBe(false);
      expect(editor.getText()).toContain("answer = 42");
    });
  }

  for (const withSurvivor of [true, false]) {
    const remaining = withSurvivor ? "another renderer" : "no renderer";
    it(`stops mounting saved output when Markdown conversion retires its provider with ${remaining}`, async () => {
      const { original } = panes();
      const notebook = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
      notebook.cells.unshift({
        cell_type: "markdown",
        source: ["# Introduction\n"],
        metadata: {},
      });
      fs.writeFileSync(notebookPath, JSON.stringify(notebook));
      lumine.config.set("jupyter-cells.importNotebookResults", true);
      const info = spyOn(lumine.notifications, "addInfo");
      const payload = { output_type: "display_data", data: { "text/plain": "intro" } };
      const survivor = {
        markdownToOutput: jasmine.createSpy("live Markdown conversion").and.returnValue(payload),
        importOutputs: jasmine.createSpy("live output mount"),
      };
      const publications = { registrations: new CompositeDisposable() };
      const retiring = {
        markdownToOutput: jasmine.createSpy("retiring Markdown conversion").and.callFake(() => {
          publications.registrations.dispose();
          return payload;
        }),
        importOutputs: jasmine.createSpy("retiring output mount"),
      };
      const hub = lumine.packages.serviceHub;
      const services = require("../lib/services");
      let duringCleanup;
      const cleanup = hub.consume(
        "spec.before-cells-output",
        "1.0.0",
        () =>
          new Disposable(() => {
            duringCleanup = services.getOutput();
          }),
      );
      const older = withSurvivor ? hub.provide("jupyter.output", "1.0.0", survivor) : null;
      try {
        hub.provideForActivation("spec.before-cells-output", { "1.0.0": {} }, publications);
        hub.provideForActivation("jupyter.output", { "1.0.0": retiring }, publications);
        await open(original);

        expect(retiring.markdownToOutput).toHaveBeenCalledTimes(1);
        expect(duringCleanup).toBe(older ? survivor : null);
        expect(retiring.importOutputs).not.toHaveBeenCalled();
        expect(survivor.importOutputs).not.toHaveBeenCalled();
        expect(original.getActiveItem().getText()).toContain("answer = 42");

        await open(original);
        const editor = original.getActiveItem();
        expect(editor.getText()).toContain("answer = 42");
        if (older) {
          expect(survivor.importOutputs).toHaveBeenCalledTimes(2);
          expect(survivor.importOutputs.calls.first().args[0]).toBe(editor);
          expect(survivor.importOutputs.calls.first().args[1].outputs).toEqual([payload]);
        } else {
          expect(info).toHaveBeenCalledOnceWith(
            "Install the jupyter-repl package to render the notebook's saved results inline.",
            { window: original.getContainer().getWindow() },
          );
        }
      } finally {
        cleanup.dispose();
        publications.registrations.dispose();
        older?.dispose();
      }
    });
  }
});
