const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const cells = require("../../lib/cells");

describe("background cell boundary detection", () => {
  let editor, service, previousExecution;

  beforeEach(async () => {
    previousExecution = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "worker";
    lumine.config.set("jupyter-cells.cellMarkers", false);
    await lumine.packages.activatePackage("language-python");
    service = (await lumine.packages.activatePackage("jupyter-cells")).mainModule;
    editor = await lumine.workspace.open("background-cells.py");
  });

  afterEach(() => {
    editor?.destroy();
    lumine.grammars.syntaxExecution = previousExecution;
  });

  it("keeps marker-free background checks text-only and answers explicit queries", async (t) => {
    editor.setText("meaning = 42\r\nname = '日'\r\n");
    const ready = t.mock.method(editor, "whenGrammarSettled");
    const analyze = t.mock.method(editor.getBuffer(), "analyzeSyntax");
    lumine.config.set("jupyter-cells.cellMarkers", true);

    assert.deepEqual(service.provideJupyterCells().initBreakpoints(editor), []);
    assert.deepEqual(await cells.updateCellMarkers(editor, { background: true }), []);
    assert.equal(ready.mock.callCount(), 0);
    assert.equal(analyze.mock.callCount(), 0);

    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map(({ source }) => source),
      ["meaning = 42\nname = '日'\n"],
    );
    assert.ok(analyze.mock.callCount() > 0);
  });

  it("asks exact syntax about candidates and clears dividers after their removal", async (t) => {
    editor.setText('value = "# %% not a comment"\n# %% A real header\nvalue = 1\n');
    cells.prepareCellDecoration(editor);
    const analyze = t.mock.method(editor.getBuffer(), "analyzeSyntax");
    const breakpoints = await cells.updateCellMarkers(editor, { background: true });
    assert.deepEqual(
      breakpoints.map(({ row }) => row),
      [1],
    );
    assert.equal(editor.getBuffer().cellMarkerLayer.getMarkerCount(), 1);
    assert.ok(analyze.mock.callCount() > 0);

    editor.setText("value = 1\n");
    analyze.mock.resetCalls();
    assert.deepEqual(await cells.updateCellMarkers(editor, { background: true }), []);
    assert.equal(analyze.mock.callCount(), 0);
    assert.ok(editor.getBuffer().cellMarkerLayer.getMarkerCount() === 0);
  });

  it("preserves marker forms already accepted by the legacy matcher", async () => {
    editor.setText("value = 1\r\n# In1]\r\nvalue = 2\r\n");
    const breakpoints = await cells.updateCellMarkers(editor, { background: true });
    assert.deepEqual(
      breakpoints.map(({ row }) => row),
      [1],
    );
  });

  it("does not publish an earlier scan onto a replacement marker layer", async (t) => {
    editor.setText("# %% Header\nx = 1\n");
    cells.prepareCellDecoration(editor);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const whenGrammarSettled = editor.whenGrammarSettled.bind(editor);
    const settle = t.mock.method(editor, "whenGrammarSettled", async () => {
      await gate;
      return whenGrammarSettled();
    });
    const pending = cells.updateCellMarkers(editor, { background: true });
    try {
      await conditionPromise(() => settle.mock.callCount() > 0);
      cells.destroyCellMarkers(editor);
      cells.prepareCellDecoration(editor);
      const replacement = editor.getBuffer().cellMarkerLayer;
      const sentinel = replacement.markPosition([1, 0]);
      release();
      assert.deepEqual(await pending, []);
      assert.deepEqual(replacement.getMarkers(), [sentinel]);
    } finally {
      release();
    }
  });

  it("does not admit syntax work when its marker layer is removed during the text preflight", async (t) => {
    editor.setText("# %% Header\nx = 1\n");
    cells.prepareCellDecoration(editor);
    const ready = t.mock.method(editor, "whenGrammarSettled");
    const pending = cells.updateCellMarkers(editor, { background: true });
    cells.destroyCellMarkers(editor);
    assert.deepEqual(await pending, []);
    assert.equal(ready.mock.callCount(), 0);
  });
});
