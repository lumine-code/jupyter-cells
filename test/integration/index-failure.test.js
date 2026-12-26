const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { TextEditor } = require("lumine");
const cells = require("../../lib/cells");
const CellMarkers = require("../../lib/cell-markers");

describe("Cell indexes after syntax failures", () => {
  let editor, error;
  beforeEach((t) => {
    editor = new TextEditor();
    t.mock.method(
      editor,
      "getGrammar",
      (
        (value) => () =>
          value
      )({ scopeName: "source.python" }),
    );
    editor.setText("# %%\nvalue = 1\n");
    editor.getBuffer().getLanguageMode().asynchronousSyntax = true;
    error = new Error("Parser unavailable");
    t.mock.method(
      editor,
      "whenGrammarSettled",
      (
        (error) => () =>
          Promise.reject(error)
      )(error),
    );
    t.mock.method(console, "error", () => {});
  });
  afterEach(() => {
    editor.destroy();
    cells.dispose();
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  it("handles a background index failure and does not retry it until the document changes", async () => {
    assert.deepEqual(cells.getCells(editor), []);
    await flush();
    assert.equal(console.error.mock.callCount(), 1);
    cells.getCells(editor);
    await flush();
    assert.equal(editor.whenGrammarSettled.mock.callCount(), 1);
    editor.getBuffer().append("next = 2\n");
    cells.getCells(editor);
    await flush();
    assert.equal(editor.whenGrammarSettled.mock.callCount(), 2);
  });
  it("handles failure of an automatically scheduled marker update", async () => {
    const markers = new CellMarkers();
    try {
      markers.watchEditor(editor);
      await flush();
      assert.equal(console.error.mock.callCount(), 1);
    } finally {
      markers.dispose();
    }
  });
  for (const getter of ["getSyntaxRequestEpoch", "getSyntaxGeneration"])
    it(`retries after ${getter} changes and still rejects explicit failed requests`, async () => {
      let epoch = 1;
      editor.getBuffer().getLanguageMode()[getter] = () => epoch;
      cells.getCells(editor);
      await flush();
      epoch++;
      cells.getCells(editor);
      await flush();
      assert.equal(editor.whenGrammarSettled.mock.callCount(), 2);
      await assert.rejects(
        cells.refreshIndex(editor),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(error),
      );
    });
  it("does not report a background failure from an editor that has closed", async () => {
    let reject;
    editor.whenGrammarSettled.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(
        new Promise((_, fail) => {
          reject = fail;
        }),
      ),
    );
    cells.getCells(editor);
    editor.destroy();
    reject(error);
    await flush();
    assert.equal(console.error.mock.callCount(), 0);
  });
});
