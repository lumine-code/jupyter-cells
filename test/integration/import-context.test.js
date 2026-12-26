const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable, Disposable } = require("lumine");

describe("Notebook import opening context", () => {
  let directory, notebookPath, importer, load, command, releases, previousEditors;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    const pack = await lumine.packages.activatePackage("jupyter-cells");
    importer = require(path.join(pack.path, "lib/import-notebook"));
    load = t.mock.method(importer, "_loadNotebook");
    command = t.mock.method(importer, "importNotebook");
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
      [...command.mock.calls, ...load.mock.calls].map(({ result }) => result),
    );
    for (const editor of lumine.workspace.getTextEditors())
      if (!previousEditors.has(editor)) editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-cells");
    await lumine.workspace.discardEditorWindows();
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function holdRead(t) {
    let reached, release;
    const started = new Promise((resolve) => {
      reached = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    releases.push(release);
    const read = fs.promises.readFile.bind(fs.promises);
    t.mock.method(fs.promises, "readFile", async (filePath, options) => {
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

  it("returns the source presented once in the selected detached window", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const opened = [];
    const listener = workspace.onDidOpen(({ item }) => opened.push(item));
    lumine.config.set("jupyter-cells.importNotebookResults", true);
    const info = t.mock.method(lumine.notifications, "addInfo", () => {});
    try {
      const editor = await workspace.open(notebookPath, {
        opener: "jupyter-cells",
        destination: "detached-window",
        pane,
        sourceWindow: workspace.getMainWindow(),
      });
      assert.equal(editor, pane.getActiveItem());
      assert.ok(editor.getText().includes("answer = 42"));
      assert.deepEqual(opened, [editor]);
      assert.equal(info.mock.callCount(), 1);
      assert.equal(info.mock.calls.at(0).arguments[1].window, extra);
    } finally {
      listener.dispose();
    }
  });

  it("reports a failed detached import to the initiating window", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    fs.writeFileSync(notebookPath, "invalid");
    const editor = await workspace.open(notebookPath, {
      opener: "jupyter-cells",
      destination: "detached-window",
      pane,
      sourceWindow: workspace.getMainWindow(),
    });
    assert.equal(error.mock.callCount(), 1);
    assert.equal(error.mock.calls.at(0).arguments[0], "Error not a valid notebook");
    assert.equal(error.mock.calls.at(0).arguments[1].window, workspace.getMainWindow());
    assert.equal(editor, undefined);
    assert.deepEqual(pane.getItems(), []);
  });

  it("recognizes the new source buffer without enumerating open editors", async (t) => {
    const pane = lumine.workspace.getCenter().getActivePane();
    const scan = t.mock.method(lumine.workspace, "getTextEditors");
    await importer._loadNotebook(notebookPath, false, { pane });
    assert.ok(pane.getActiveItem().getText().includes("answer = 42"));
    assert.equal(scan.mock.callCount(), 0);
  });

  it("does not overwrite a new source changed by another opening observer", async () => {
    const pane = lumine.workspace.getCenter().getActivePane();
    const listener = lumine.workspace.onDidAddTextEditor(({ textEditor }) => {
      textEditor.setText("local edit");
    });
    try {
      await importer._loadNotebook(notebookPath, false, { pane });
      assert.equal(pane.getActiveItem().getText(), "local edit");
    } finally {
      listener.dispose();
    }
  });

  for (const changed of [false, true]) {
    it(`only removes an unclaimed empty import after cancellation${changed ? " and a reverted edit" : ""}`, async (t) => {
      const pane = lumine.workspace.getCenter().getActivePane();
      const controller = new AbortController();
      let editor;
      const openEditor = lumine.workspace.open.bind(lumine.workspace);
      t.mock.method(lumine.workspace, "open", async (...args) => {
        editor = await openEditor(...args);
        if (changed) {
          editor.setText("typed and reverted");
          editor.setText("");
        }
        controller.abort();
        return editor;
      });
      await importer._loadNotebook(notebookPath, false, { pane, signal: controller.signal });
      assert.equal(editor.isDestroyed(), !changed);
    });
  }

  it("imports into the requested center pane after another pane becomes active during file reading", async (t) => {
    const { original, another } = panes();
    const activate = t.mock.method(lumine.packages, "activatePackage");
    const read = holdRead(t);
    const pending = open(original);
    await read.started;
    another.activate();
    read.release();
    await pending;

    const editors = lumine.workspace
      .getTextEditors()
      .filter((editor) => !previousEditors.has(editor));
    assert.equal(editors.length, 1);
    assert.ok(editors[0].getText().includes("answer = 42"));
    assert.equal(editors[0].getGrammar().scopeName, "source.python.ipy");
    assert.equal(editors[0].getSaveDialogOptions().defaultPath, path.join(directory, "model.ipy"));
    assert.ok(
      !activate.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["language-ipython"])),
    );
    assert.equal(lumine.workspace.paneForItem(editors[0]), original);
    assert.deepEqual(another.getItems(), []);
  });

  it("imports with Python when no IPython grammar is registered", async (t) => {
    await lumine.packages.deactivatePackage("language-ipython");
    assert.ok(!lumine.grammars.grammarForScopeName("source.python.ipy"));
    const activate = t.mock.method(lumine.packages, "activatePackage");
    const pane = lumine.workspace.getCenter().getActivePane();

    await open(pane);

    const editors = lumine.workspace
      .getTextEditors()
      .filter((editor) => !previousEditors.has(editor));
    assert.equal(editors.length, 1);
    const [editor] = editors;
    assert.equal(editor.getGrammar().scopeName, "source.python");
    assert.ok(editor.getText().includes("# %%"));
    assert.ok(editor.getText().includes("answer = 42"));
    assert.notEqual(editor.getSaveDialogOptions().defaultPath, path.join(directory, "model.ipy"));
    assert.ok(
      !activate.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["language-ipython"])),
    );
  });

  for (const retirement of ["cancellation", "pane closure", "package deactivation"]) {
    it(`creates no late source editor after ${retirement} while reading a notebook`, async (t) => {
      const { original, another } = panes();
      const read = holdRead(t);
      const controller = new AbortController();
      const error = t.mock.method(lumine.notifications, "addError", () => {});
      const pending = open(original, controller.signal);
      await read.started;
      if (retirement === "cancellation") controller.abort();
      else if (retirement === "pane closure") original.destroy();
      else await lumine.packages.deactivatePackage("jupyter-cells");
      another.activate();
      read.release();
      await pending;
      await load.mock.calls.at(-1).result;

      assert.deepEqual(
        lumine.workspace.getTextEditors().filter((editor) => !previousEditors.has(editor)),
        [],
      );
      assert.deepEqual(another.getItems(), []);
      assert.equal(error.mock.callCount(), 0);
    });
  }

  for (const explicit of [true, false]) {
    it(`keeps an auxiliary center destination ${explicit ? "passed explicitly" : "captured without options"} while main becomes active during reading`, async (t) => {
      const workspace = lumine.workspace;
      const extra = await workspace.openEditorWindow({ show: false });
      const pane = extra.getEditorContainer().getActivePane();
      pane.activate();
      const read = holdRead(t);
      const pending = explicit ? open(pane) : importer._loadNotebook(notebookPath);
      await read.started;
      workspace.getMainWindow().getEditorContainer().getActivePane().activate();
      read.release();
      await pending;

      const editors = workspace.getTextEditors().filter((editor) => !previousEditors.has(editor));
      assert.equal(editors.length, 1);
      assert.equal(workspace.paneForItem(editors[0]), pane);
      assert.equal(workspace.getWindowForElement(editors[0].getElement()), extra);
      assert.ok(editors[0].getText().includes("answer = 42"));
    });
  }

  it("keeps the native import command's auxiliary owner and pane while its dialog is pending", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    pane.activate();
    let release;
    const selected = new Promise((resolve) => {
      release = resolve;
    });
    releases.push(() => release({ canceled: true, filePaths: [] }));
    const dialog = t.mock.method(extra, "showOpenDialog", () => selected);
    const mainDialog = t.mock.method(workspace.getMainWindow(), "showOpenDialog", () => {});

    lumine.commands.dispatch(pane.getElement(), "jupyter-cells:import-notebook");

    assert.equal(command.mock.calls.at(-1).arguments[0].pane, pane);
    assert.deepEqual(
      dialog.mock.calls.map((call) => call.arguments),
      [
        [
          {
            title: "Import Notebook",
            filters: [{ name: "Jupyter Notebooks", extensions: ["ipynb"] }],
            properties: ["openFile", "multiSelections"],
          },
        ],
      ],
    );
    assert.equal(mainDialog.mock.callCount(), 0);
    workspace.getMainWindow().getEditorContainer().getActivePane().activate();
    release({ canceled: false, filePaths: [notebookPath] });
    await command.mock.calls.at(-1).result;

    const editors = workspace.getTextEditors().filter((editor) => !previousEditors.has(editor));
    assert.equal(editors.length, 1);
    assert.equal(workspace.paneForItem(editors[0]), pane);
    assert.equal(workspace.getWindowForElement(editors[0].getElement()), extra);
    assert.ok(editors[0].getText().includes("answer = 42"));
  });

  it("finishes without importing when the native chooser's auxiliary owner closes", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    let rejectDialog;
    const selected = new Promise((_resolve, reject) => {
      rejectDialog = reject;
    });
    releases.push(() => rejectDialog(new Error("The editor window has closed.")));
    const dialog = t.mock.method(extra, "showOpenDialog", () => selected);
    lumine.commands.dispatch(pane.getElement(), "jupyter-cells:import-notebook");
    assert.equal(dialog.mock.callCount(), 1);
    const pending = command.mock.calls.at(-1).result;

    assert.equal(await workspace.closeEditorWindow(extra), true);
    rejectDialog(
      Object.assign(new Error("The editor window has closed."), { code: "CLOSED_WINDOW" }),
    );
    await assert.doesNotReject(pending);

    assert.equal(load.mock.callCount(), 0);
    assert.deepEqual(
      workspace.getTextEditors().filter((editor) => !previousEditors.has(editor)),
      [],
    );
  });

  function holdImportValidation(t) {
    const ready = Promise.withResolvers();
    const validation = Promise.withResolvers();
    releases.push(validation.resolve);
    const assign = lumine.grammars.assignLanguageMode.bind(lumine.grammars);
    t.mock.method(lumine.grammars, "assignLanguageMode", (buffer, id) => {
      const result = assign(buffer, id);
      if (id !== "source.python.ipy") return result;
      const editor = lumine.workspace.getTextEditors().find((item) => item.getBuffer() === buffer);
      if (!editor || typeof editor.whenGrammarSettled?.mock?.callCount === "function")
        return result;
      const settle = editor.whenGrammarSettled.bind(editor);
      t.mock.method(editor, "whenGrammarSettled", async () => {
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

  it("retires saved output after a path changes away and back during validation", async (t) => {
    const pane = lumine.workspace.getCenter().getActivePane();
    const validation = holdImportValidation(t);
    const output = { importOutputs: t.mock.fn() };
    const registration = lumine.packages.serviceHub.provide("jupyter.output", "1.0.0", output);
    try {
      const pending = importer._loadNotebook(notebookPath, true, { pane });
      const editor = await validation.ready;
      editor.getBuffer().setPath(path.join(directory, "changed.ipy"));
      editor.getBuffer().setPath(null);
      validation.resume();
      await pending;
      assert.equal(editor.isDestroyed(), false);
      assert.ok(editor.getText().includes("answer = 42"));
      assert.equal(output.importOutputs.mock.callCount(), 0);
    } finally {
      registration.dispose();
    }
  });

  for (const canceled of [false, true]) {
    const title = canceled
      ? "keeps imported source and skips saved outputs after cancellation during validation"
      : "restores saved outputs through a provider published during validation";
    it(title, async (t) => {
      const { original } = panes();
      const controller = new AbortController();
      const validation = holdImportValidation(t);
      const output = { importOutputs: t.mock.fn() };
      lumine.config.set("jupyter-cells.importNotebookResults", true);
      const pending = open(original, controller.signal);
      const editor = await validation.ready;
      assert.equal(editor, original.getActiveItem());
      const registration = lumine.packages.serviceHub.provide("jupyter.output", "1.0.0", output);
      try {
        if (canceled) controller.abort();
        validation.resume();
        await pending;
        await load.mock.calls.at(-1).result;
      } finally {
        registration.dispose();
      }

      assert.equal(output.importOutputs.mock.callCount(), canceled ? 0 : 1);
      assert.equal(editor.isDestroyed(), false);
      assert.ok(editor.getText().includes("answer = 42"));
    });
  }

  for (const withSurvivor of [true, false]) {
    const remaining = withSurvivor ? "another renderer" : "no renderer";
    it(`stops mounting saved output when Markdown conversion retires its provider with ${remaining}`, async (t) => {
      const { original } = panes();
      const notebook = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
      notebook.cells.unshift({
        cell_type: "markdown",
        source: ["# Introduction\n"],
        metadata: {},
      });
      fs.writeFileSync(notebookPath, JSON.stringify(notebook));
      lumine.config.set("jupyter-cells.importNotebookResults", true);
      const info = t.mock.method(lumine.notifications, "addInfo", () => {});
      const payload = { output_type: "display_data", data: { "text/plain": "intro" } };
      const survivor = {
        markdownToOutput: t.mock.fn(() => payload),
        importOutputs: t.mock.fn(),
      };
      const publications = { registrations: new CompositeDisposable() };
      const retiring = {
        markdownToOutput: t.mock.fn(() => {
          publications.registrations.dispose();
          return payload;
        }),
        importOutputs: t.mock.fn(),
      };
      const hub = lumine.packages.serviceHub;
      const services = require("../../lib/services");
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

        assert.equal(retiring.markdownToOutput.mock.callCount(), 1);
        assert.equal(duringCleanup, older ? survivor : null);
        assert.equal(retiring.importOutputs.mock.callCount(), 0);
        assert.equal(survivor.importOutputs.mock.callCount(), 0);
        assert.ok(original.getActiveItem().getText().includes("answer = 42"));

        await open(original);
        const editor = original.getActiveItem();
        assert.ok(editor.getText().includes("answer = 42"));
        if (older) {
          assert.equal(survivor.importOutputs.mock.callCount(), 2);
          assert.equal(survivor.importOutputs.mock.calls.at(0).arguments[0], editor);
          assert.deepEqual(survivor.importOutputs.mock.calls.at(0).arguments[1].outputs, [payload]);
        } else {
          assert.deepEqual(
            info.mock.calls.map((call) => call.arguments),
            [
              [
                "Install the jupyter-repl package to render the notebook's saved results inline.",
                { window: original.getContainer().getWindow() },
              ],
            ],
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
