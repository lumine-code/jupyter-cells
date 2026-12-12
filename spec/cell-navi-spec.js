const {
  nextCell,
  previousCell,
  selectCell,
  moveCellDown,
  moveCellUp,
} = require("../lib/cell-navi");
const cells = require("../lib/cells");
const { getCommentStartString, getCellDescriptors } = cells;
const path = require("path");
const { TextBuffer } = require("lumine");

describe("cell navigation", () => {
  let editor;

  const open = async (grammarPackage, fileName, text) => {
    await lumine.packages.activatePackage(
      grammarPackage === "language-ipython"
        ? path.resolve(__dirname, "..", "..", grammarPackage)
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

  it("moves the cursor between cells", async () => {
    await open("language-python", "cell-navi.py", "a = 1\n# %%\nb = 2\n# %%\nc = 3\n");
    editor.setCursorBufferPosition([0, 0]);
    const move = spyOn(editor, "setCursorBufferPosition").and.callThrough();

    await nextCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(2);
    expect(move.calls.mostRecent()?.args[1]?.mode).toBe("zone");
    await nextCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(4);

    move.calls.reset();
    await previousCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(2);
    expect(move.calls.mostRecent()?.args[1]?.mode).toBe("zone");
  });

  it("selects the cell around the cursor", async () => {
    await open("language-python", "cell-navi.py", "a = 1\n# %%\nb = 2\nc = 3\n# %%\nd = 4\n");
    editor.setCursorBufferPosition([2, 0]);

    await selectCell(editor);

    const range = editor.getSelectedBufferRange();
    expect(range.start.row).toBe(1);
    expect(range.end.row).toBe(4);
  });

  it("looks up a neighbor without rebuilding geometry for every indexed cell", async () => {
    await open("language-python", "navigation-index.py", "# %%\na = 1\n".repeat(256));
    const index = await cells.refreshIndex(editor);
    let reads = 0;
    const entries = new Proxy(index.entries, {
      get(target, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return target[key];
      },
    });
    spyOn(cells, "refreshIndex").and.resolveTo({ ...index, entries });
    editor.setCursorBufferPosition([257, 0]);
    await nextCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(259);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(12);
  });

  it("uses AST boundaries for IPython navigation and selects a markerless code file", async () => {
    await open(
      "language-ipython",
      "cell-navi.ipy",
      'value = """\n# %% [raw]\ninside\n"""\n# %% [markdown]\n# Heading\n# %% [raw]\nbytes',
    );
    editor.setCursorBufferPosition([0, 0]);
    await nextCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(5);
    await nextCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(7);
    await previousCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(5);
    editor.setText("value = 1\n");
    await selectCell(editor);
    expect(editor.getSelectedText()).toBe("value = 1\n");
  });

  it("invents the boundary marker in the grammar's own comment syntax", async () => {
    // The moved preamble needs a marker of its own; it used to be hard-coded
    // as "# %%", which is wrong for every language that does not comment
    // with a hash.
    await open("language-javascript", "cell-navi-example.js", "a = 1;\n// %%\nb = 2;\n");
    editor.setCursorBufferPosition([0, 0]);

    await moveCellDown(editor);

    expect(editor.getText()).toContain("// %%\na = 1;");
    expect(editor.getText()).not.toContain("# %%");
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
    expect(after.map((cell) => [cell.cellType, cell.source])).toEqual(
      [before[0], before[2], before[1]].map((cell) => [cell.cellType, cell.source]),
    );
  });

  it("does nothing, without throwing, in a grammar with no comment syntax", async () => {
    editor = await lumine.workspace.open("cell-navi.txt");
    editor.getBuffer().setText("a\nb\nc\n");
    editor.setCursorBufferPosition([0, 0]);

    await nextCell(editor);
    expect(editor.getCursorBufferPosition().row).toBe(0);
  });

  it("moves shared marker and body snapshots and selects the moved cell after CRLF normalization", async () => {
    const first = "# %% First\r\na = 1";
    const second = "# %% Second\r\nb = 2";
    await open("language-python", "cell-navigation-crlf.py", first + "\r\n" + second);
    editor.setCursorBufferPosition([1, 0]);
    const line = spyOn(editor, "lineTextForBufferRow").and.callThrough();
    const range = spyOn(editor, "getTextInBufferRange").and.callThrough();
    await moveCellDown(editor);
    expect(line).not.toHaveBeenCalled();
    expect(range).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(second + "\r\n" + first);
    expect(editor.getSelectedText()).toBe(first);
    await moveCellUp(editor);
    expect(editor.getText()).toBe(first + "\r\n" + second);
    expect(editor.getSelectedText()).toBe(first);
  });

  it("selects the moved cell when lone carriage returns become line breaks", async () => {
    const header = "# %% B\r\n";
    // The following CRLF is split across two reads of the reordered snapshot.
    const body = "x".repeat(4096 - header.length - 1);
    await open(
      "language-python",
      "cell-navigation-mixed-endings.py",
      "# %% A\rvalue\n" + header + body + "\r\n\nmore\rb = 2",
    );
    editor.setCursorBufferPosition([0, 0]);
    const read = spyOn(editor, "getTextInBufferRange").and.callThrough();
    await moveCellDown(editor);
    expect(read).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("# %% B\n" + body + "\n\nmore\nb = 2\n# %% A\nvalue\n");
    expect(editor.getSelectedText()).toBe("# %% A\nvalue\n");
  });

  it("moves an empty cell whose marker is the last line", async () => {
    await open("language-python", "cell-navigation-empty.py", "# %% Filled\nx\n# %% Empty");
    editor.setCursorBufferPosition([2, 0]);
    await moveCellUp(editor);
    expect(editor.getText()).toBe("# %% Empty\n\n# %% Filled\nx");
    expect(editor.getSelectedText()).toBe("# %% Empty\n");
  });

  it("looks up an indented line and falls back to a block-comment opener", () => {
    const buffer = new TextBuffer({ text: "\n\n    value" });
    const getCommentDelimitersForBufferPosition = jasmine
      .createSpy("getCommentDelimitersForBufferPosition")
      .and.returnValue({ block: ["/* ", " */"] });
    const fakeEditor = {
      getCursorBufferPosition: () => ({ row: 2, column: 11 }),
      getBuffer: () => buffer,
      getCommentDelimitersForBufferPosition,
    };

    try {
      expect(getCommentStartString(fakeEditor)).toBe("/*");
      expect(getCommentDelimitersForBufferPosition).toHaveBeenCalledWith([2, 4]);
    } finally {
      buffer.destroy();
    }
  });
});
