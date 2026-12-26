const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Cell boundaries with no grammar", () => {
  let cells, editor, markers;

  beforeEach(async () => {
    await lumine.packages.activatePackage("jupyter-cells");
    cells = require("../../lib/cells");
    const CellMarkers = require("../../lib/cell-markers");
    await lumine.packages.activatePackage("language-python");
    editor = await lumine.workspace.open("none-cells.py");
    editor.setText("# %% First\nfirst = 1\n# %% Second\nsecond = 2\n");
    await editor.whenGrammarSettled();
    markers = new CellMarkers();
    markers.watchEditor(editor);
    await conditionPromise(() => editor.buffer.cellMarkerLayer.getMarkerCount() === 2);
  });

  afterEach(() => {
    markers.dispose();
    editor.destroy();
    cells.dispose();
  });

  it("clears existing boundaries on a grammar change and resumes after a grammar is restored", async (t) => {
    const updates = t.mock.fn();
    const subscription = markers.onDidUpdate(updates);
    try {
      lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
      await conditionPromise(() => editor.buffer.cellMarkerLayer.getMarkerCount() === 0);
      assert.deepEqual(updates.mock.calls.at(-1).arguments[0].breakpoints, []);

      lumine.grammars.autoAssignLanguageMode(editor.buffer);
      await conditionPromise(() => editor.buffer.cellMarkerLayer.getMarkerCount() === 2);
      assert.deepEqual(
        updates.mock.calls.at(-1).arguments[0].breakpoints.map((point) => point.row),
        [0, 2],
      );
    } finally {
      subscription.dispose();
    }
  });

  it("does not paint an old index after real to None to real changes in the same turn", async () => {
    markers.unwatchEditor(editor);
    const grammar = editor.getGrammar();
    const pending = cells.updateCellMarkers(editor);
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    editor.buffer.cellMarkerLayer.clear();
    editor.setText("# %% Fresh\nfresh = 1\n");
    lumine.grammars.assignGrammar(editor, grammar);

    await pending;
    assert.ok(editor.buffer.cellMarkerLayer.getMarkerCount() === 0);
    await cells.updateCellMarkers(editor);
    assert.equal(editor.buffer.cellMarkerLayer.getMarkerCount(), 1);
  });

  it("does not settle syntax or read the document while None is selected", async (t) => {
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    await conditionPromise(() => editor.buffer.cellMarkerLayer.getMarkerCount() === 0);
    t.mock.method(editor, "whenGrammarSettled");
    t.mock.method(editor, "getText");
    t.mock.method(editor, "lineTextForBufferRow");
    t.mock.method(editor.buffer, "analyzeSyntax");

    assert.deepEqual(cells.getCells(editor), []);
    assert.deepEqual(cells.getBreakpoints(editor), []);
    assert.deepEqual(await cells.getCellDescriptors(editor), []);
    assert.deepEqual(await cells.getExecutionBlocks(editor), []);
    assert.equal(editor.whenGrammarSettled.mock.callCount(), 0);
    assert.equal(editor.getText.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow.mock.callCount(), 0);
    assert.equal(editor.buffer.analyzeSyntax.mock.callCount(), 0);
  });
});
