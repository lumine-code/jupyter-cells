const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("shared cell boundary decorations", () => {
  let editor, split, buffer, markers, service, updates, subscription;

  beforeEach(async () => {
    lumine.config.set("jupyter-cells.cellMarkers", false);
    await lumine.packages.activatePackage("language-python");
    const main = (await lumine.packages.activatePackage("jupyter-cells")).mainModule;
    markers = main.cellMarkers;
    service = main.provideJupyterCells();
    editor = await lumine.workspace.open("split-boundaries.py");
    buffer = editor.getBuffer();
    editor.setText(
      Array.from({ length: 64 }, (_, i) => "# %% " + i + "\nvalue = " + i + "\n").join(""),
    );
    await editor.whenGrammarSettled();
    split = editor.copy();
    updates = [];
    subscription = service.onDidUpdate((event) => {
      if (event.editor === editor || event.editor === split) updates.push(event);
    });
  });

  afterEach(() => {
    subscription?.dispose();
    lumine.config.set("jupyter-cells.cellMarkers", false);
    split?.destroy();
    editor?.destroy();
  });

  it("scans and paints once per buffer while both splits observe their own boundaries", async (t) => {
    const analyze = buffer.getLanguageMode().asynchronousSyntax
      ? t.mock.method(buffer, "analyzeSyntax")
      : t.mock.method(require("../../lib/legacy-cells"), "collect");
    const firstDecoration = t.mock.method(editor, "decorateMarkerLayer");
    const secondDecoration = t.mock.method(split, "decorateMarkerLayer");
    const tokens = t.mock.method(editor, "onDidTokenize");
    const stopped = t.mock.method(buffer, "onDidStopChanging");
    lumine.config.set("jupyter-cells.cellMarkers", true);
    markers.watchEditor(split);
    const layer = buffer.cellMarkerLayer;
    const mark = t.mock.method(layer, "markRange");
    const clear = t.mock.method(layer, "clear");
    const paint = t.mock.fn();
    const changed = layer.onDidUpdate(paint);
    // This synchronous query can run while the background paint is settling.
    service.initBreakpoints(editor);
    await conditionPromise(() => updates.length >= 2, "both split boundaries");
    assert.equal(analyze.mock.callCount(), 1);
    assert.equal(mark.mock.callCount(), 64);
    assert.equal(paint.mock.callCount(), 1);
    assert.equal(stopped.mock.callCount(), 1);
    assert.deepEqual(
      updates.map(({ editor }) => editor),
      [editor, split],
    );
    assert.deepEqual(updates[0].breakpoints, updates[1].breakpoints);
    assert.notEqual(updates[0].breakpoints[0], updates[1].breakpoints[0]);
    const first = firstDecoration.mock.calls.at(0).result;
    const second = secondDecoration.mock.calls.at(0).result;
    assert.notEqual(first.getMarkerLayer(), second.getMarkerLayer());
    const prior = layer.getMarkers();

    await tokens.mock.calls.at(0).arguments[0]();
    buffer.emitDidStopChangingEvent();
    await flushMicrotasks();
    assert.equal(analyze.mock.callCount(), 1);
    assert.equal(mark.mock.callCount(), 64);
    assert.equal(clear.mock.callCount(), 0);
    assert.equal(paint.mock.callCount(), 1);
    assert.equal(updates.length, 2);

    buffer.insert([0, 0], "# %% Inserted\nnew_value = 1\n");
    buffer.emitDidStopChangingEvent();
    await conditionPromise(() => layer.getMarkerCount() === 65, "one inserted cell");
    assert.equal(mark.mock.callCount(), 65);
    assert.equal(
      prior.every((marker) => marker.isValid()),
      true,
    );
    assert.equal(prior[0].getStartPosition().row, 2);
    assert.equal(clear.mock.callCount(), 0);
    assert.equal(
      updates.slice(-2).every((event) => event.breakpoints.length === 65),
      true,
    );
    changed.dispose();

    editor.destroy();
    assert.equal(first.isDestroyed(), true);
    assert.equal(second.isDestroyed(), false);
    assert.equal(layer.isDestroyed(), false);
    buffer.delete([
      [0, 0],
      [2, 0],
    ]);
    buffer.emitDidStopChangingEvent();
    await conditionPromise(() => layer.getMarkerCount() === 64, "surviving split refreshed");
    assert.equal(mark.mock.callCount(), 65);
    assert.equal(updates.at(-1).editor, split);
    assert.equal(updates.at(-1).breakpoints.length, 64);
    assert.equal(clear.mock.callCount(), 0);

    lumine.config.set("jupyter-cells.cellMarkers", false);
    assert.equal(second.isDestroyed(), true);
    assert.equal(layer.isDestroyed(), true);
    assert.equal(buffer.cellMarkerLayer, undefined);
    assert.deepEqual(updates.at(-1), { editor: split, breakpoints: [] });
  });

  it("finishes a delayed first paint in the surviving view", async (t) => {
    const held = Promise.withResolvers();
    const settle = t.mock.method(
      editor,
      "whenGrammarSettled",
      (
        (value) => () =>
          value
      )(held.promise),
    );
    lumine.config.set("jupyter-cells.cellMarkers", true);
    markers.watchEditor(split);
    try {
      await conditionPromise(() => settle.mock.callCount() > 0, "first reader waiting");
      editor.destroy();
      held.resolve(false);
      await conditionPromise(() => buffer.cellMarkerLayer.getMarkerCount() === 64);
      assert.deepEqual(
        updates.map((event) => event.editor),
        [split],
      );
    } finally {
      held.resolve(false);
    }
  });

  it("ignores closed editors and late deliveries from an observer disabled during setup", (t) => {
    const retired = t.mock.fn();
    const decorate = t.mock.method(editor, "decorateMarkerLayer");
    const closed = t.mock.method(split, "decorateMarkerLayer");
    split.destroy();
    let deliver;
    t.mock.method(lumine.workspace, "observeTextEditors", (callback) => {
      deliver = callback;
      callback(split);
      markers.setEnabled(false);
      callback(editor);
      return { dispose: retired };
    });
    markers.setEnabled(true);
    deliver(editor);
    assert.equal(retired.mock.callCount(), 1);
    assert.equal(closed.mock.callCount(), 0);
    assert.equal(decorate.mock.callCount(), 0);
    assert.equal(buffer.cellMarkerLayer, undefined);
  });
});
