const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs").promises;
const os = require("os");
const path = require("path");

const { exportNotebook, buildNotebook } = require("../../lib/export-notebook");
const cells = require("../../lib/cells");
const { _loadNotebook } = require("../../lib/import-notebook");
const { parseNotebook } = require("../../lib/nbformat");
const services = require("../../lib/services");

describe("notebook export", () => {
  let editor, temporaryDirectory, kernelReleases;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    kernelReleases = [];
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "jupyter-cells-export-"));
  });

  afterEach(async () => {
    for (const release of kernelReleases) release.dispose();
    const pane = lumine.workspace.paneForItem(editor);
    if (pane) await pane.destroyItem(editor, true);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });

  it("opens a save dialog for the source editor's notebook name", async (t) => {
    const choosePath = t.mock.method(
      lumine.window,
      "showSaveDialog",
      (
        (value) => () =>
          value
      )(Promise.resolve({ canceled: true })),
    );

    await exportNotebook(editor);

    const options = choosePath.mock.calls.at(-1).arguments[0];
    assert.equal(options.title, editor.getTitle());
    assert.match(options.defaultPath, /\.ipynb$/);
  });

  it("reads kernel metadata from the provider current after cell preparation", async (t) => {
    await lumine.packages.activatePackage("language-python");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    editor.setText("# %%\nanswer = 42\n");

    const settle = editor.whenGrammarSettled.bind(editor);
    const ready = Promise.withResolvers();
    const handoff = Promise.withResolvers();
    t.mock.method(editor, "whenGrammarSettled", async (...args) => {
      const settled = await settle(...args);
      ready.resolve();
      await handoff.promise;
      return settled;
    });
    const kernelSpec = { name: "python3", display_name: "Python 3", language: "python" };
    const previous = t.mock.fn();
    kernelReleases.push(services.addKernel({ getKernelForEditor: previous }));
    const filePath = path.join(temporaryDirectory, "export.ipynb");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ canceled: false, filePath }),
    );

    const pending = exportNotebook(editor);
    await Promise.race([
      ready.promise,
      pending.then(() => {
        throw new Error("Export finished before preparing its cells");
      }),
    ]);
    kernelReleases.push(
      services.addKernel({
        getKernelForEditor: (candidate) => (candidate === editor ? { kernelSpec } : null),
      }),
    );
    handoff.resolve();
    await pending;

    assert.equal(previous.mock.callCount(), 0);
    const notebook = parseNotebook(JSON.parse(await fs.readFile(filePath, "utf8")));
    assert.deepEqual(notebook.metadata.kernelspec, kernelSpec);
    assert.ok(notebook.cells[0].source.includes("answer = 42"));
  });

  it("exports without a kernelspec when no kernel provider is registered", async (t) => {
    const filePath = path.join(temporaryDirectory, "no-kernel.ipynb");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ canceled: false, filePath }),
    );

    await exportNotebook(editor);

    assert.equal(JSON.parse(await fs.readFile(filePath, "utf8")).metadata.kernelspec, undefined);
  });

  for (const change of ["close", "edit", "rename away and back"]) {
    it(`keeps an existing destination after a source ${change} during cell preparation`, async (t) => {
      const filePath = path.join(temporaryDirectory, "existing.ipynb");
      await fs.writeFile(filePath, "previous contents");
      t.mock.method(
        lumine.window,
        "showSaveDialog",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ canceled: false, filePath }),
      );
      const ready = Promise.withResolvers();
      const prepared = Promise.withResolvers();
      t.mock.method(cells, "getCellDescriptors", () => {
        ready.resolve();
        return prepared.promise;
      });
      const pending = exportNotebook(editor);
      await ready.promise;
      try {
        if (change === "close") editor.destroy();
        else if (change === "edit") editor.setText("newer input");
        else {
          editor.getBuffer().setPath(path.join(temporaryDirectory, "other.ipy"));
          editor.getBuffer().setPath(null);
        }
      } finally {
        prepared.resolve([]);
      }
      await pending;
      assert.equal(await fs.readFile(filePath, "utf8"), "previous contents");
    });
  }

  it("writes repeated exports to a destination in confirmation order", async (t) => {
    const filePath = path.join(temporaryDirectory, "same.ipynb");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ canceled: false, filePath }),
    );
    const ready = Promise.withResolvers();
    const prepared = Promise.withResolvers();
    let calls = 0;
    const descriptors = t.mock.method(cells, "getCellDescriptors", () => {
      if (++calls === 1) {
        ready.resolve();
        return prepared.promise;
      }
      return Promise.resolve([{ cellType: "code", source: "second" }]);
    });
    const first = exportNotebook(editor);
    await ready.promise;
    const second = exportNotebook(editor);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(descriptors.mock.callCount(), 1);
    prepared.resolve([{ cellType: "code", source: "first" }]);
    await Promise.all([first, second]);
    assert.equal(descriptors.mock.callCount(), 2);
    assert.equal(
      parseNotebook(JSON.parse(await fs.readFile(filePath, "utf8"))).cells[0].source,
      "second",
    );
  });
});

describe("notebook marker round-trip", () => {
  let info, temporaryDirectory;

  async function writeNotebook(name, original) {
    const notebookPath = path.join(temporaryDirectory, name + ".ipynb");
    const serialized = JSON.stringify({
      cells: original,
      metadata: { language_info: { name: "python" } },
      nbformat: 4,
      nbformat_minor: 5,
    });
    await fs.writeFile(notebookPath, serialized);
    return { notebookPath, serialized };
  }

  function originalCell(cellType, source) {
    return cellType === "code"
      ? { cell_type: cellType, source, outputs: [], metadata: {}, execution_count: null }
      : { cell_type: cellType, source, metadata: {} };
  }

  async function pauseImportValidation(t, notebookPath) {
    let reach, resume;
    const reached = new Promise((resolve) => {
      reach = resolve;
    });
    const gate = new Promise((resolve) => {
      resume = resolve;
    });
    const assign = lumine.grammars.assignLanguageMode.bind(lumine.grammars);
    t.mock.method(lumine.grammars, "assignLanguageMode", (buffer, ...args) => {
      const result = assign(buffer, ...args);
      const mode = buffer.getLanguageMode();
      const method = mode.atGrammarSettlement ? "atGrammarSettlement" : "atTransactionEnd";
      if (typeof mode[method]?.mock?.callCount === "function") return result;
      const settle = mode[method].bind(mode);
      t.mock.method(mode, method, async () => {
        const transaction = await settle();
        reach(lumine.workspace.getTextEditors().find((editor) => editor.getBuffer() === buffer));
        await gate;
        return transaction;
      });
      return result;
    });
    const pending = _loadNotebook(notebookPath, true);
    return { editor: await reached, pending, resume };
  }

  beforeEach(async (t) => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-ipython"));
    info = t.mock.method(lumine.notifications, "addInfo", () => {});
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "jupyter-cells-"));
  });

  afterEach(async () => {
    for (const editor of lumine.workspace.getTextEditors()) editor.destroy();
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });

  it("imports preferred markers and exports their original cell types", async () => {
    const notebookPath = path.join(temporaryDirectory, "markers.ipynb");
    const notebook = {
      cells: [
        {
          cell_type: "code",
          source: ["value = 1"],
          outputs: [],
          execution_count: null,
          metadata: {},
        },
        {
          cell_type: "markdown",
          source: ["Heading\n", "body"],
          metadata: {},
        },
      ],
      metadata: { language_info: { name: "python" } },
      nbformat: 4,
      nbformat_minor: 5,
    };
    await fs.writeFile(notebookPath, JSON.stringify(notebook));

    await _loadNotebook(notebookPath, true);
    const editor = lumine.workspace.getActiveTextEditor();
    const languageMode = editor.getBuffer().getLanguageMode();
    await languageMode.ready;
    await languageMode.atTransactionEnd();

    assert.deepEqual(editor.getText().split(/\r?\n/), [
      "# %%",
      "value = 1",
      "# %% [markdown]",
      "Heading",
      "body",
    ]);

    const roundTripped = parseNotebook(await buildNotebook(editor));
    assert.deepEqual(
      roundTripped.cells.map((cell) => cell.cell_type),
      ["code", "markdown"],
    );
    assert.deepEqual(
      roundTripped.cells.map((cell) => cell.source),
      ["value = 1", "Heading\nbody"],
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        info.mock.calls,
        [
          "Install the jupyter-repl package to render the notebook's saved results inline.",
          { window: lumine.workspace.getMainWindow() },
        ],
      ),
    );
    assert.equal(editor.getGrammar().scopeName, "source.python.ipy");
    assert.equal(
      editor.getSaveDialogOptions().defaultPath,
      path.join(temporaryDirectory, "markers.ipy"),
    );
  });

  it("round-trips literal Markdown, raw, empty cells and trailing source newlines", async () => {
    const original = [
      {
        cell_type: "code",
        source: ["value = 1\n"],
        outputs: [],
        metadata: {},
        execution_count: null,
      },
      { cell_type: "markdown", source: ["# Heading\n", "    indented\n"], metadata: {} },
      { cell_type: "raw", source: ["literal <bytes>\n"], metadata: {} },
      { cell_type: "markdown", source: [], metadata: {} },
      { cell_type: "code", source: ["last\n"], outputs: [], metadata: {}, execution_count: null },
    ];
    const notebookPath = path.join(temporaryDirectory, "literal.ipynb");
    await fs.writeFile(
      notebookPath,
      JSON.stringify({
        cells: original,
        metadata: { language_info: { name: "python" } },
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );
    await _loadNotebook(notebookPath);
    const editor = lumine.workspace.getActiveTextEditor();
    const result = parseNotebook(await buildNotebook(editor));
    assert.deepEqual(
      result.cells.map((cell) => cell.cell_type),
      original.map((cell) => cell.cell_type),
    );
    assert.deepEqual(
      result.cells.map((cell) => cell.source),
      original.map((cell) => cell.source.join("")),
    );
  });

  it("round-trips magic arguments and literal magic-looking Markdown and raw source", async () => {
    const original = [
      originalCell("code", "\n%%writefile -a notes.txt\nfirst\nsecond\n"),
      originalCell("markdown", "# Heading 😀\n%%capture remains prose\n  **bold**\n"),
      originalCell("raw", "%%time stays raw\n<bytes>\n"),
      originalCell("code", "%%capture --no-stderr\nvalue = 1"),
    ];
    const { notebookPath } = await writeNotebook("literal-magics", original);

    await _loadNotebook(notebookPath);
    const editor = lumine.workspace.getActiveTextEditor();
    const result = parseNotebook(await buildNotebook(editor));

    assert.deepEqual(
      result.cells.map((cell) => [cell.cell_type, cell.source]),
      original.map((cell) => [cell.cell_type, cell.source]),
    );
    assert.equal(editor.getGrammar().scopeName, "source.python.ipy");
  });

  for (const [endingName, ending] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["lone CR", "\r"],
  ]) {
    it(`round-trips exact literal source with internal CRLF and CR and trailing ${endingName}`, async () => {
      const original = ["code", "markdown", "raw", "raw"].map((cellType, index) => {
        const source =
          cellType === "code"
            ? 'text = """first\r\nmiddle\rcarriage\r\nlast"""' + ending
            : `# First ${index} 😀\r\nmiddle\rcarriage\r\nlast` + ending;
        return originalCell(cellType, source);
      });
      const { notebookPath } = await writeNotebook(
        "exact-" + endingName.replace(" ", "-"),
        original,
      );

      await _loadNotebook(notebookPath);
      const editor = lumine.workspace.getActiveTextEditor();
      const descriptors = await require("../../lib/cells").getCellDescriptors(editor);
      const expected = original.map((cell) => [cell.cell_type, cell.source]);
      assert.deepEqual(
        descriptors.map((cell) => [cell.cellType, cell.source]),
        expected,
      );
      const blocks = await require("../../lib/cells").getExecutionBlocks(editor);
      assert.deepEqual(
        blocks.map((block) => [block.cellType, block.code]),
        original.map((cell) => [cell.cell_type, cell.source.replace(/\r\n|\r/g, "\n")]),
      );
      const exported = await buildNotebook(editor);
      assert.deepEqual(
        exported.cells.map((cell) => [cell.cell_type, cell.source.join("")]),
        expected,
      );
      assert.deepEqual(
        parseNotebook(exported, { preserveSourceLineEndings: true }).cells.map((cell) => [
          cell.cell_type,
          cell.source,
        ]),
        expected,
      );
      assert.equal(editor.getGrammar().scopeName, "source.python.ipy");
    });
  }

  for (const cellType of ["raw", "markdown", "code"]) {
    it(`refuses a reserved delimiter inside an imported ${cellType} payload`, async (t) => {
      const original = [
        originalCell("code", "first = 1"),
        originalCell(cellType, "before\n# %% [raw] Payload\nbytes"),
        originalCell("code", "after = 1"),
      ];
      const { notebookPath, serialized } = await writeNotebook("collision-" + cellType, original);
      const previous = await lumine.workspace.open();
      previous.setText("existing source");
      const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});

      await _loadNotebook(notebookPath, true);

      assert.deepEqual(lumine.workspace.getTextEditors(), [previous]);
      assert.equal(previous.isDestroyed(), false);
      assert.equal(previous.getText(), "existing source");
      const [message, options] = warnings.mock.calls.at(-1).arguments;
      assert.equal(message, "Notebook cannot be converted without changing its source");
      assert.equal(options.detail, `Path: ${notebookPath}\nCell: 2\nLine: 2`);
      assert.ok(options.description.includes("Open the notebook directly"));
      assert.equal(info.mock.callCount(), 0);
      assert.equal(await fs.readFile(notebookPath, "utf8"), serialized);
    });
  }

  it("keeps a marker inside a Python string as code during import validation", async (t) => {
    const original = [
      originalCell("code", 'value = """\n# %% [raw]\ninside string\n"""\n'),
      originalCell("markdown", "# Heading\n"),
      originalCell("raw", "unchanged bytes\n"),
    ];
    const { notebookPath } = await writeNotebook("string-marker", original);
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});

    await _loadNotebook(notebookPath);

    const result = parseNotebook(await buildNotebook(lumine.workspace.getActiveTextEditor()));
    assert.deepEqual(
      result.cells.map((cell) => [cell.cell_type, cell.source]),
      original.map((cell) => [cell.cell_type, cell.source]),
    );
    assert.equal(warnings.mock.callCount(), 0);
  });

  it("preserves edits made while the import's descriptor validation is awaiting its tree", async (t) => {
    const { notebookPath, serialized } = await writeNotebook("edited-collision", [
      originalCell("raw", "before\n# %% [raw]\nafter"),
    ]);
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
    const request = await pauseImportValidation(t, notebookPath);
    try {
      request.editor.setText("User edits remain here");
    } finally {
      request.resume();
    }
    await request.pending;

    assert.equal(request.editor.isDestroyed(), false);
    assert.equal(request.editor.getText(), "User edits remain here");
    const [message, options] = warnings.mock.calls.at(-1).arguments;
    assert.ok(message.includes("source editor changed"));
    assert.ok(options.detail.includes("Your edits were preserved"));
    assert.equal(info.mock.callCount(), 0);
    assert.equal(await fs.readFile(notebookPath, "utf8"), serialized);
  });

  it("keeps an import editor that was given a save path during validation", async (t) => {
    const { notebookPath } = await writeNotebook("saved-collision", [
      originalCell("markdown", "before\n# %% [code]\nafter = 1"),
    ]);
    const request = await pauseImportValidation(t, notebookPath);
    const savePath = path.join(temporaryDirectory, "user-saved.ipy");
    try {
      request.editor.getBuffer().setPath(savePath);
    } finally {
      request.resume();
    }
    await request.pending;

    assert.equal(request.editor.isDestroyed(), false);
    assert.equal(request.editor.getPath(), savePath);
    assert.equal(info.mock.callCount(), 0);
  });

  it("preserves a grammar override chosen while import validation awaits its tree", async (t) => {
    const { notebookPath, serialized } = await writeNotebook("grammar-choice", [
      originalCell("markdown", "# Heading\n"),
    ]);
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
    const request = await pauseImportValidation(t, notebookPath);
    const source = request.editor.getText();
    try {
      assert.equal(
        lumine.grammars.assignLanguageMode(request.editor.getBuffer(), "source.python"),
        true,
      );
    } finally {
      request.resume();
    }
    await request.pending;

    assert.equal(request.editor.isDestroyed(), false);
    assert.equal(request.editor.getText(), source);
    assert.equal(request.editor.getGrammar().scopeName, "source.python");
    assert.equal(
      lumine.grammars.getAssignedLanguageId(request.editor.getBuffer()),
      "source.python",
    );
    assert.ok(warnings.mock.calls.at(-1).arguments[0].includes("source editor changed"));
    assert.equal(info.mock.callCount(), 0);
    assert.equal(await fs.readFile(notebookPath, "utf8"), serialized);
  });

  it("does not overwrite or close an existing editor if a fresh import editor is declined", async (t) => {
    const { notebookPath } = await writeNotebook("existing-editor", [
      originalCell("raw", "payload"),
    ]);
    const previous = await lumine.workspace.open();
    previous.setText("existing source");
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )(previous),
    );

    await _loadNotebook(notebookPath);

    assert.equal(previous.isDestroyed(), false);
    assert.equal(previous.getText(), "existing source");
  });
});
