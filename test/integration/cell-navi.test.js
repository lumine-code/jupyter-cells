const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const {
  nextCell,
  previousCell,
  selectCell,
  moveCellDown,
  moveCellUp,
} = require("../../lib/cell-navi");
const cells = require("../../lib/cells");
const { getCommentStartString, getCellDescriptors } = cells;
const path = require("path");
const { TextBuffer } = require("lumine");

describe("cell navigation", () => {
  let editor;

  const open = async (grammarPackage, fileName, text) => {
    await lumine.packages.activatePackage(
      grammarPackage === "language-ipython"
        ? path.resolve(__dirname, "../../..", grammarPackage)
        : grammarPackage,
    );
    editor = await lumine.workspace.open(fileName);
    editor.getBuffer().setText(text);
    const languageMode = editor.getBuffer().getLanguageMode();
    if (languageMode.atTransactionEnd) {
      await languageMode.atTransactionEnd();
    }
    return editor;
  };

  it("moves the cursor between cells", async (t) => {
    await open("language-python", "cell-navi.py", "a = 1\n# %%\nb = 2\n# %%\nc = 3\n");
    editor.setCursorBufferPosition([0, 0]);
    const move = t.mock.method(editor, "setCursorBufferPosition");

    await nextCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 2);
    assert.equal(move.mock.calls.at(-1)?.arguments[1]?.mode, "zone");
    await nextCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 4);

    move.mock.resetCalls();
    await previousCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 2);
    assert.equal(move.mock.calls.at(-1)?.arguments[1]?.mode, "zone");
  });

  it("selects the cell around the cursor", async () => {
    await open("language-python", "cell-navi.py", "a = 1\n# %%\nb = 2\nc = 3\n# %%\nd = 4\n");
    editor.setCursorBufferPosition([2, 0]);

    await selectCell(editor);

    const range = editor.getSelectedBufferRange();
    assert.equal(range.start.row, 1);
    assert.equal(range.end.row, 4);
  });

  it("looks up a neighbor without rebuilding geometry for every indexed cell", async (t) => {
    await open("language-python", "navigation-index.py", "# %%\na = 1\n".repeat(256));
    const index = await cells.refreshIndex(editor);
    let reads = 0;
    const entries = new Proxy(index.entries, {
      get(target, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return target[key];
      },
    });
    t.mock.method(
      cells,
      "refreshIndex",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ ...index, entries }),
    );
    editor.setCursorBufferPosition([257, 0]);
    await nextCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 259);
    assert.ok(reads > 0);
    assert.ok(reads < 12);
  });

  it("uses AST boundaries for IPython navigation and selects a markerless code file", async () => {
    await open(
      "language-ipython",
      "cell-navi.ipy",
      'value = """\n# %% [raw]\ninside\n"""\n# %% [markdown]\n# Heading\n# %% [raw]\nbytes',
    );
    editor.setCursorBufferPosition([0, 0]);
    await nextCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 5);
    await nextCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 7);
    await previousCell(editor);
    assert.equal(editor.getCursorBufferPosition().row, 5);
    editor.setText("value = 1\n");
    await selectCell(editor);
    assert.equal(editor.getSelectedText(), "value = 1\n");
  });

  it("invents the boundary marker in the grammar's own comment syntax", async () => {
    // The moved preamble needs a marker of its own; it used to be hard-coded
    // as "# %%", which is wrong for every language that does not comment
    // with a hash.
    await open("language-javascript", "cell-navi-example.js", "a = 1;\n// %%\nb = 2;\n");
    editor.setCursorBufferPosition([0, 0]);

    await moveCellDown(editor);

    assert.ok(editor.getText().includes("// %%\na = 1;"));
    assert.ok(!editor.getText().includes("# %%"));
  });

  it("preserves typed source and its trailing newlines when moving a cell", async () => {
    await open(
      "language-ipython",
      "cell-navi.ipy",
      "# %%\nvalue = 1\n\n# %% [markdown]\n# Heading\n# %% [raw]\nbytes",
    );
    const before = await getCellDescriptors(editor);
    editor.setCursorBufferPosition([4, 0]);
    await moveCellDown(editor);
    const after = await getCellDescriptors(editor);
    assert.deepEqual(
      after.map((cell) => [cell.cellType, cell.source]),
      [before[0], before[2], before[1]].map((cell) => [cell.cellType, cell.source]),
    );
  });

  it("does nothing, without throwing, in a grammar with no comment syntax", async () => {
    editor = await lumine.workspace.open("cell-navi.txt");
    editor.getBuffer().setText("a\nb\nc\n");
    editor.setCursorBufferPosition([0, 0]);

    await nextCell(editor);
    assert.ok(editor.getCursorBufferPosition().row === 0);
  });

  it("moves shared marker and body snapshots and selects the moved cell after CRLF normalization", async (t) => {
    const first = "# %% First\r\na = 1";
    const second = "# %% Second\r\nb = 2";
    await open("language-python", "cell-navigation-crlf.py", first + "\r\n" + second);
    editor.setCursorBufferPosition([1, 0]);
    const line = t.mock.method(editor, "lineTextForBufferRow");
    const range = t.mock.method(editor, "getTextInBufferRange");
    await moveCellDown(editor);
    assert.equal(line.mock.callCount(), 0);
    assert.equal(range.mock.callCount(), 0);
    assert.equal(editor.getText(), second + "\r\n" + first);
    assert.equal(editor.getSelectedText(), first);
    await moveCellUp(editor);
    assert.equal(editor.getText(), first + "\r\n" + second);
    assert.equal(editor.getSelectedText(), first);
  });

  it("selects the moved cell when lone carriage returns become line breaks", async (t) => {
    const header = "# %% B\r\n";
    // The following CRLF is split across two reads of the reordered snapshot.
    const body = "x".repeat(4096 - header.length - 1);
    await open(
      "language-python",
      "cell-navigation-mixed-endings.py",
      "# %% A\rvalue\n" + header + body + "\r\n\nmore\rb = 2",
    );
    editor.setCursorBufferPosition([0, 0]);
    const read = t.mock.method(editor, "getTextInBufferRange");
    await moveCellDown(editor);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(editor.getText(), "# %% B\n" + body + "\n\nmore\nb = 2\n# %% A\nvalue\n");
    assert.equal(editor.getSelectedText(), "# %% A\nvalue\n");
  });

  it("moves an empty cell whose marker is the last line", async () => {
    await open("language-python", "cell-navigation-empty.py", "# %% Filled\nx\n# %% Empty");
    editor.setCursorBufferPosition([2, 0]);
    await moveCellUp(editor);
    assert.equal(editor.getText(), "# %% Empty\n\n# %% Filled\nx");
    assert.equal(editor.getSelectedText(), "# %% Empty\n");
  });

  it("looks up an indented line and falls back to a block-comment opener", (t) => {
    const buffer = new TextBuffer({ text: "\n\n    value" });
    const getCommentDelimitersForBufferPosition = t.mock.fn(
      (
        (value) => () =>
          value
      )({ block: ["/* ", " */"] }),
    );
    const fakeEditor = {
      getCursorBufferPosition: () => ({ row: 2, column: 11 }),
      getBuffer: () => buffer,
      getCommentDelimitersForBufferPosition,
    };

    try {
      assert.equal(getCommentStartString(fakeEditor), "/*");
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          getCommentDelimitersForBufferPosition.mock.calls,
          [[2, 4]],
        ),
      );
    } finally {
      buffer.destroy();
    }
  });
});
