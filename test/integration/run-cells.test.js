const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { CompositeDisposable, Disposable } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

async function microtasks(count = 20) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

// A jupyter.execution fake recording every call, so the specs can assert what
// the moved commands hand over without a kernel anywhere near them.
function makeExecution() {
  const calls = [];
  return {
    calls,
    execute(request) {
      calls.push(["execute", request.editor, request.blocks, request]);
      return Promise.resolve({ accepted: true, done: Promise.resolve({ status: "ok" }) });
    },
  };
}

describe("the cell run commands", () => {
  let mainModule, editor, disposables;

  const markers = ["# %%", "a = 1", "# %% markdown", "# text", "# %%", "b = 2"].join("\n");

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    disposables = new CompositeDisposable();
    lumine.notifications.clear();
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    await lumine.packages.activatePackage("language-python");
    editor = await lumine.workspace.open("run-cells.py");
    editor.getBuffer().setText(markers);
    const languageMode = editor.getBuffer().getLanguageMode();
    if (languageMode.atTransactionEnd) {
      await languageMode.atTransactionEnd();
    }
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("jupyter-cells");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  const consume = (execution) => {
    disposables.add(mainModule.consumeJupyterExecution(execution));
    return execution;
  };

  const dispatch = (command) => {
    return lumine.commands.dispatch(lumine.views.getView(editor), command);
  };

  function holdPreparation(t, method) {
    const cells = require("../../lib/cells");
    const prepare = cells[method].bind(cells);
    const ready = Promise.withResolvers();
    const handoff = Promise.withResolvers();
    t.mock.method(cells, method, async (...args) => {
      const result = await prepare(...args);
      ready.resolve();
      await handoff.promise;
      return result;
    });
    return { ready: ready.promise, resume: handoff.resolve };
  }

  it("hands the cursor's cell to the execution service as one block", async () => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([1, 0]);

    await dispatch("jupyter-cells:run-cell");
    await microtasks();

    const run = execution.calls.find(([name]) => name === "execute");
    assert.equal(run[1], editor);
    assert.deepEqual(run[2], [{ code: "a = 1", row: 1, cellType: "code" }]);
  });

  it("moves once per step, submits the whole next cell and stops at the last one", async () => {
    const execution = consume(makeExecution());
    const text = "# %%\na = 1\n# %%\nb = 2\nc = 3";
    editor.setText(text);
    editor.setCursorBufferPosition([1, 0]);
    await dispatch("jupyter-cells:move-down-and-run-cell");
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [3, 0]);
    await dispatch("jupyter-cells:move-down-and-run-cell");
    assert.equal(editor.getText(), text);
    assert.equal(execution.calls.length, 1);
    assert.deepEqual(execution.calls[0][2], [{ code: "b = 2\nc = 3", row: 4, cellType: "code" }]);
    assert.equal(execution.calls[0][3].moveDown, false);
  });

  it("stops at an empty neighbour and preserves typed cells on subsequent steps", async () => {
    const execution = consume(makeExecution());
    editor.setText("# %%\na = 1\n# %%\n# %% [markdown]\n# Title\n# %% [raw]\n# raw\n# %%\nlater()");
    editor.setCursorBufferPosition([1, 0]);
    const step = () => dispatch("jupyter-cells:move-down-and-run-cell");
    await step();
    assert.equal(editor.getCursorBufferPosition().row, 2);
    assert.equal(execution.calls.length, 0);
    await step();
    await step();
    assert.deepEqual(
      execution.calls.map((call) => call[2][0].cellType),
      ["markdown", "raw"],
    );
    assert.equal(editor.getCursorBufferPosition().row, 6);
  });

  it("abandons a step when the user navigates during source preparation", async (t) => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([1, 0]);
    const held = holdPreparation(t, "getExecutionBlocks");
    const pending = dispatch("jupyter-cells:move-down-and-run-cell");
    await held.ready;
    editor.setCursorBufferPosition([5, 0]);
    held.resume();
    await pending;
    assert.deepEqual(execution.calls, []);
    assert.equal(editor.getCursorBufferPosition().row, 5);
  });

  it("uses the adapter's existing neighbour without triggering append-on-move", async (t) => {
    const execution = consume(makeExecution());
    const target = { id: "next", source: "next()" };
    const item = {};
    let active = "first";
    const adapter = {
      getKernelOwner: () => item,
      getActiveTargetId: () => active,
      getNextCellTarget: () => (active === "first" ? target : null),
      getRunTarget: () => target,
      focusTarget: (cell) => {
        active = cell.id;
      },
      getNextRunTarget: t.mock.fn(),
    };
    disposables.add(mainModule.consumeJupyterAdapter({ getAdapterForItem: () => adapter }));
    const { runNextCell } = require("../../lib/run-cells");
    await runNextCell(null, item);
    await runNextCell(null, item);
    assert.equal(active, "next");
    assert.equal(execution.calls.length, 1);
    assert.deepEqual(execution.calls[0][3].targets, [target]);
    assert.equal(adapter.getNextRunTarget.mock.callCount(), 0);
  });

  it("captures the cell before moving down, and moves before running", async () => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([1, 0]);

    await dispatch("jupyter-cells:run-cell-and-move-down");
    await microtasks();

    assert.equal(execution.calls.length, 1);
    assert.equal(execution.calls[0][3].moveDown, true);
    const run = execution.calls.find(([name]) => name === "execute");
    // The block was captured from the cell the cursor was in, wherever the
    // move put it afterwards.
    assert.equal(run[2][0].code, "a = 1");
  });

  it("submits the explicit notebook and captured adapter targets only once", async () => {
    const execution = consume(makeExecution());
    const item = { isDestroyed: () => false };
    const owner = { isDestroyed: () => false };
    const targets = [{ id: "cell", source: "original()" }];
    const adapter = {
      getRunTargets: () => targets,
      getRunTarget: () => targets[0],
      getKernelOwner: () => owner,
    };
    disposables.add(
      mainModule.consumeJupyterAdapter({
        getAdapterForItem: (candidate) => (candidate === item ? adapter : null),
      }),
    );
    await require("../../lib/run-cells").runCell(null, false, item);
    assert.equal(execution.calls.length, 1);
    assert.partialDeepStrictEqual(execution.calls[0][3], { item, owner, targets, scope: "active" });
    assert.equal(execution.calls[0][2], undefined);
  });

  it("walks every cell for run-all, stripping markdown cells to their prose", async () => {
    const execution = consume(makeExecution());

    await dispatch("jupyter-cells:run-all");
    await microtasks();

    const run = execution.calls.find(([name]) => name === "execute");
    assert.deepEqual(
      run[2].map((block) => block.cellType),
      ["code", "markdown", "code"],
    );
    // The comment prefix of the markdown cell is stripped before it is handed over.
    assert.ok(run[2][1].code.includes("text"));
    assert.ok(!run[2][1].code.includes("#"));
  });

  it("checks notebook target snapshots without invoking legacy source getters", async () => {
    const execution = consume(makeExecution());
    const item = { isDestroyed: () => false };
    const owner = { isDestroyed: () => false };
    const snapshot = editor.getBuffer().getTextSnapshot();
    const target = (sourceSnapshot) =>
      Object.defineProperty({ id: "cell", sourceSnapshot }, "source", {
        get() {
          throw new Error("Snapshot target source must stay lazy");
        },
      });
    const captured = target(snapshot);
    let current = target(snapshot);
    disposables.add(
      mainModule.consumeJupyterAdapter({
        getAdapterForItem: (candidate) =>
          candidate === item
            ? {
                getRunTargets: () => [captured],
                getRunTarget: () => current,
                getKernelOwner: () => owner,
              }
            : null,
      }),
    );
    await require("../../lib/run-cells").runCell(null, false, item);
    assert.equal(execution.calls.length, 1);
    assert.equal(execution.calls[0][3].targets[0], captured);
    current = target(snapshot.replace(0, 1, "changed"));
    await require("../../lib/run-cells").runCell(null, false, item);
    assert.equal(execution.calls.length, 1);
  });

  it("declines a legacy lazy target whose source cost cannot be checked", async (t) => {
    const execution = consume(makeExecution());
    const item = { isDestroyed: () => false };
    const source = t.mock.fn(() => {
      throw new Error("unbounded source");
    });
    const target = Object.defineProperty({ id: "legacy" }, "source", { get: source });
    disposables.add(
      mainModule.consumeJupyterAdapter({
        getAdapterForItem: (candidate) =>
          candidate === item
            ? {
                getRunTargets: () => [target],
                getRunTarget: () => target,
                getKernelOwner: () => item,
              }
            : null,
      }),
    );
    await require("../../lib/run-cells").runCell(null, false, item);
    assert.equal(source.mock.callCount(), 0);
    assert.deepEqual(execution.calls, []);
  });

  it("runs only the cells at and above the cursor for run-all-above", async () => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([3, 0]);

    await dispatch("jupyter-cells:run-all-above");
    await microtasks();

    const run = execution.calls.find(([name]) => name === "execute");
    assert.equal(run[2].length, 2);
    assert.equal(run[2][0].code, "a = 1");
  });

  it("preserves literal types and the full magic header when Run All Above clips its body", async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-ipython"));
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    editor.setText(
      [
        "# %% Setup",
        "seed = 1",
        "# %% [markdown]",
        "# Literal heading",
        "  **bold**",
        "# %% [raw]",
        "%%time is raw",
        "# %% Script",
        "%%writefile -a notes.txt",
        "first",
        "second",
        "# %% Following",
        "later = 1",
      ].join("\n"),
    );
    await mainModule.provideJupyterCells().getCellDescriptors(editor);
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([9, 2]);

    await dispatch("jupyter-cells:run-all-above");
    await microtasks();

    const runs = execution.calls.filter(([name]) => name === "execute");
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0][2], [
      { code: "seed = 1", row: 1, cellType: "code" },
      { code: "# Literal heading\n  **bold**", row: 4, cellType: "markdown" },
      { code: "%%time is raw", row: 6, cellType: "raw" },
      { code: "%%writefile -a notes.txt\nfirst\n", row: 9, cellType: "code" },
    ]);
  });

  it("clears, restarts, and reruns for recalculate-all", async () => {
    const execution = consume(makeExecution());

    await dispatch("jupyter-cells:recalculate-all");
    await microtasks();

    assert.equal(execution.calls.length, 1);
    assert.partialDeepStrictEqual(execution.calls[0][3], { editor, restart: true, clear: true });
    assert.equal(execution.calls[0][2].length, 3);
  });

  it("says what is missing when no execution service is consumed", async (t) => {
    const lookup = t.mock.method(lumine.packages, "requestService");
    editor.setCursorBufferPosition([1, 0]);

    await dispatch("jupyter-cells:run-cell");
    await microtasks();

    const notifications = lumine.notifications.getNotifications();
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].getType(), "warning");
    assert.ok(notifications[0].getMessage().includes("jupyter-repl"));
    assert.equal(lookup.mock.callCount(), 0);
  });

  it("keeps empty typed cells inert and runs the following code only once", async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-ipython"));
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    const execution = consume(makeExecution());
    for (const metadata of ["[markdown]", "[raw]", ""]) {
      editor.setText("# %% " + metadata + "\n# %% Code\ndangerous()\n");
      editor.setCursorBufferPosition([0, 0]);
      execution.calls.length = 0;
      await mainModule.provideJupyterCells().getCellDescriptors(editor);
      await dispatch("jupyter-cells:run-cell");
      await microtasks();
      assert.deepEqual(
        execution.calls.filter(([name]) => name === "execute"),
        [],
      );
      await dispatch("jupyter-cells:run-all");
      await microtasks();
      const runs = execution.calls.filter(([name]) => name === "execute");
      assert.equal(runs.length, 1);
      assert.deepEqual(
        runs[0][2].map((block) => block.code),
        ["dangerous()\n"],
      );
    }
  });

  it("cancels a cell run if source changes before block preparation finishes", async (t) => {
    editor.setText("# %% Harmless\nharmless()\n# %% Code\ndangerous()\n");
    editor.setCursorBufferPosition([1, 0]);
    const execution = consume(makeExecution());
    const preparation = holdPreparation(t, "getExecutionBlocks");
    const pending = require("../../lib/run-cells").runCell(editor);
    await preparation.ready;
    editor.getBuffer().delete([
      [0, 0],
      [2, 0],
    ]);
    preparation.resume();
    await pending;
    assert.deepEqual(
      execution.calls.filter(([name]) => name === "execute"),
      [],
    );
  });

  for (const [name, getter] of [
    ["jupyter.execution", "getExecution"],
    ["jupyter.kernel", "getKernel"],
    ["jupyter.output", "getOutput"],
  ]) {
    function publish(service) {
      const edge = lumine.packages.serviceHub.provide(name, "1.0.0", service);
      disposables.add(edge);
      return edge;
    }

    it(`selects the most recently registered live ${name} provider`, () => {
      const current = require("../../lib/services")[getter];
      const first = { name: "first" };
      const second = { name: "second" };
      const older = publish(first);
      assert.equal(current(), first);
      const newer = publish(second);
      assert.equal(current(), second);

      newer.dispose();
      assert.equal(current(), first);

      const replacement = publish(second);
      older.dispose();
      assert.equal(current(), second);
      replacement.dispose();
      assert.equal(current(), null);
    });

    it(`selects the fallback ${name} provider before its own cleanup runs`, () => {
      const current = require("../../lib/services")[getter];
      const hub = lumine.packages.serviceHub;
      const first = {};
      const second = {};
      const publications = { registrations: new CompositeDisposable() };
      const beforeService = "spec.before-cells-service";
      let duringCleanup;
      disposables.add(
        publications.registrations,
        hub.consume(
          beforeService,
          "1.0.0",
          () =>
            new Disposable(() => {
              duringCleanup = current();
            }),
        ),
      );
      publish(first);
      hub.provideForActivation(beforeService, { "1.0.0": {} }, publications);
      hub.provideForActivation(name, { "1.0.0": second }, publications);
      assert.equal(current(), second);

      publications.registrations.dispose();

      assert.equal(duringCleanup, first);
      assert.equal(current(), first);
    });

    it(`keeps separate ${name} registrations with the same service object`, () => {
      const current = require("../../lib/services")[getter];
      const service = {};
      const older = publish(service);
      const newer = publish(service);

      newer.dispose();
      assert.equal(current(), service);
      const replacement = publish(service);
      older.dispose();
      assert.equal(current(), service);
      replacement.dispose();
      assert.equal(current(), null);
    });
  }

  it("cancels run-all when source changes before block preparation finishes", async (t) => {
    const execution = consume(makeExecution());
    const preparation = holdPreparation(t, "getExecutionBlocks");
    const pending = require("../../lib/run-cells").runAll(editor);
    await preparation.ready;
    editor.setText("# %%\ndangerous()\n");
    preparation.resume();
    await pending;
    assert.deepEqual(execution.calls, []);
  });

  it("cancels a run when the grammar changes before index preparation finishes", async (t) => {
    const execution = consume(makeExecution());
    const preparation = holdPreparation(t, "refreshIndex");
    const pending = require("../../lib/run-cells").runCell(editor);
    await preparation.ready;
    editor.setGrammar(lumine.grammars.nullGrammar);
    preparation.resume();
    await pending;
    assert.deepEqual(execution.calls, []);
  });

  for (const withdrawn of ["older", "newer"]) {
    it(`hands prepared blocks to the live execution provider after withdrawing the ${withdrawn} one`, async (t) => {
      const older = makeExecution();
      const newer = makeExecution();
      const hub = lumine.packages.serviceHub;
      const olderEdge = hub.provide("jupyter.execution", "1.0.0", older);
      disposables.add(olderEdge);
      const preparation = holdPreparation(t, "getExecutionBlocks");
      const pending = require("../../lib/run-cells").runAll(editor);
      await preparation.ready;
      const newerEdge = hub.provide("jupyter.execution", "1.0.0", newer);
      disposables.add(newerEdge);
      const [retiredEdge, retired, live] =
        withdrawn === "older" ? [olderEdge, older, newer] : [newerEdge, newer, older];
      retiredEdge.dispose();
      await lumine.workspace.open("other-pane.py");
      preparation.resume();
      await pending;
      assert.deepEqual(retired.calls, []);
      assert.equal(live.calls.length, 1);
      assert.equal(live.calls[0][3].item, editor);
    });
  }

  it("keeps the invocation's cursor limit when restarting before run-all-above", async (t) => {
    const execution = consume(makeExecution());
    const preparation = holdPreparation(t, "getExecutionBlocks");
    editor.setCursorBufferPosition([3, 0]);
    const pending = require("../../lib/run-cells").recalculateAllAbove(editor);
    await preparation.ready;
    editor.setCursorBufferPosition([5, 0]);
    preparation.resume();
    await pending;
    const run = execution.calls.find(([name]) => name === "execute");
    assert.deepEqual(
      run[2].map((block) => block.code),
      ["a = 1", "text"],
    );
  });

  it("cancels index preparation when the package deactivates", async (t) => {
    const cells = require("../../lib/cells");
    const mode = editor.getBuffer().getLanguageMode();
    let release;
    t.mock.method(
      mode,
      "atGrammarSettlement",
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          release = resolve;
        }),
      ),
    );
    editor.setText("# %%\nnew source");
    const index = cells.refreshIndex(editor);
    await lumine.packages.deactivatePackage("jupyter-cells");
    release();
    assert.equal(await index, null);
  });
});
