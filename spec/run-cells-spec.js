const path = require("path");
const { CompositeDisposable, Disposable } = require("lumine");

const packageRoot = path.join(__dirname, "..");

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
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  function holdPreparation(method) {
    const cells = require("../lib/cells");
    const prepare = cells[method].bind(cells);
    const ready = Promise.withResolvers();
    const handoff = Promise.withResolvers();
    spyOn(cells, method).and.callFake(async (...args) => {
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
    expect(run[1]).toBe(editor);
    expect(run[2]).toEqual([{ code: "a = 1", row: 1, cellType: "code" }]);
  });

  it("moves once per step, submits the whole next cell and stops at the last one", async () => {
    const execution = consume(makeExecution());
    const text = "# %%\na = 1\n# %%\nb = 2\nc = 3";
    editor.setText(text);
    editor.setCursorBufferPosition([1, 0]);
    await dispatch("jupyter-cells:move-down-and-run-cell");
    expect(editor.getCursorBufferPosition().toArray()).toEqual([3, 0]);
    await dispatch("jupyter-cells:move-down-and-run-cell");
    expect(editor.getText()).toBe(text);
    expect(execution.calls.length).toBe(1);
    expect(execution.calls[0][2]).toEqual([{ code: "b = 2\nc = 3", row: 4, cellType: "code" }]);
    expect(execution.calls[0][3].moveDown).toBeFalse();
  });

  it("stops at an empty neighbour and preserves typed cells on subsequent steps", async () => {
    const execution = consume(makeExecution());
    editor.setText("# %%\na = 1\n# %%\n# %% [markdown]\n# Title\n# %% [raw]\n# raw\n# %%\nlater()");
    editor.setCursorBufferPosition([1, 0]);
    const step = () => dispatch("jupyter-cells:move-down-and-run-cell");
    await step();
    expect(editor.getCursorBufferPosition().row).toBe(2);
    expect(execution.calls.length).toBe(0);
    await step();
    await step();
    expect(execution.calls.map((call) => call[2][0].cellType)).toEqual(["markdown", "raw"]);
    expect(editor.getCursorBufferPosition().row).toBe(6);
  });

  it("abandons a step when the user navigates during source preparation", async () => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([1, 0]);
    const held = holdPreparation("getExecutionBlocks");
    const pending = dispatch("jupyter-cells:move-down-and-run-cell");
    await held.ready;
    editor.setCursorBufferPosition([5, 0]);
    held.resume();
    await pending;
    expect(execution.calls).toEqual([]);
    expect(editor.getCursorBufferPosition().row).toBe(5);
  });

  it("uses the adapter's existing neighbour without triggering append-on-move", async () => {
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
      getNextRunTarget: jasmine.createSpy("append"),
    };
    disposables.add(mainModule.consumeJupyterAdapter({ getAdapterForItem: () => adapter }));
    const { runNextCell } = require("../lib/run-cells");
    await runNextCell(null, item);
    await runNextCell(null, item);
    expect(active).toBe("next");
    expect(execution.calls.length).toBe(1);
    expect(execution.calls[0][3].targets).toEqual([target]);
    expect(adapter.getNextRunTarget).not.toHaveBeenCalled();
  });

  it("captures the cell before moving down, and moves before running", async () => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([1, 0]);

    await dispatch("jupyter-cells:run-cell-and-move-down");
    await microtasks();

    expect(execution.calls.length).toBe(1);
    expect(execution.calls[0][3].moveDown).toBe(true);
    const run = execution.calls.find(([name]) => name === "execute");
    // The block was captured from the cell the cursor was in, wherever the
    // move put it afterwards.
    expect(run[2][0].code).toBe("a = 1");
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
    await require("../lib/run-cells").runCell(null, false, item);
    expect(execution.calls.length).toBe(1);
    expect(execution.calls[0][3]).toEqual(
      jasmine.objectContaining({ item, owner, targets, scope: "active" }),
    );
    expect(execution.calls[0][2]).toBeUndefined();
  });

  it("walks every cell for run-all, stripping markdown cells to their prose", async () => {
    const execution = consume(makeExecution());

    await dispatch("jupyter-cells:run-all");
    await microtasks();

    const run = execution.calls.find(([name]) => name === "execute");
    expect(run[2].map((block) => block.cellType)).toEqual(["code", "markdown", "code"]);
    // The comment prefix of the markdown cell is stripped before it is handed over.
    expect(run[2][1].code).toContain("text");
    expect(run[2][1].code).not.toContain("#");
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
    await require("../lib/run-cells").runCell(null, false, item);
    expect(execution.calls.length).toBe(1);
    expect(execution.calls[0][3].targets[0]).toBe(captured);
    current = target(snapshot.replace(0, 1, "changed"));
    await require("../lib/run-cells").runCell(null, false, item);
    expect(execution.calls.length).toBe(1);
  });

  it("declines a legacy lazy target whose source cost cannot be checked", async () => {
    const execution = consume(makeExecution());
    const item = { isDestroyed: () => false };
    const source = jasmine.createSpy("source getter").and.throwError("unbounded source");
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
    await require("../lib/run-cells").runCell(null, false, item);
    expect(source).not.toHaveBeenCalled();
    expect(execution.calls).toEqual([]);
  });

  it("runs only the cells at and above the cursor for run-all-above", async () => {
    const execution = consume(makeExecution());
    editor.setCursorBufferPosition([3, 0]);

    await dispatch("jupyter-cells:run-all-above");
    await microtasks();

    const run = execution.calls.find(([name]) => name === "execute");
    expect(run[2].length).toBe(2);
    expect(run[2][0].code).toBe("a = 1");
  });

  it("preserves literal types and the full magic header when Run All Above clips its body", async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "..", "..", "language-ipython"));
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
    expect(runs.length).toBe(1);
    expect(runs[0][2]).toEqual([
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

    expect(execution.calls.length).toBe(1);
    expect(execution.calls[0][3]).toEqual(
      jasmine.objectContaining({ editor, restart: true, clear: true }),
    );
    expect(execution.calls[0][2].length).toBe(3);
  });

  it("says what is missing when no execution service is consumed", async () => {
    const lookup = spyOn(lumine.packages, "requestService").and.callThrough();
    editor.setCursorBufferPosition([1, 0]);

    await dispatch("jupyter-cells:run-cell");
    await microtasks();

    const notifications = lumine.notifications.getNotifications();
    expect(notifications.length).toBe(1);
    expect(notifications[0].getType()).toBe("warning");
    expect(notifications[0].getMessage()).toContain("jupyter-repl");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("keeps empty typed cells inert and runs the following code only once", async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "..", "..", "language-ipython"));
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    const execution = consume(makeExecution());
    for (const metadata of ["[markdown]", "[raw]", ""]) {
      editor.setText("# %% " + metadata + "\n# %% Code\ndangerous()\n");
      editor.setCursorBufferPosition([0, 0]);
      execution.calls.length = 0;
      await mainModule.provideJupyterCells().getCellDescriptors(editor);
      await dispatch("jupyter-cells:run-cell");
      await microtasks();
      expect(execution.calls.filter(([name]) => name === "execute")).toEqual([]);
      await dispatch("jupyter-cells:run-all");
      await microtasks();
      const runs = execution.calls.filter(([name]) => name === "execute");
      expect(runs.length).toBe(1);
      expect(runs[0][2].map((block) => block.code)).toEqual(["dangerous()\n"]);
    }
  });

  it("cancels a cell run if source changes before block preparation finishes", async () => {
    editor.setText("# %% Harmless\nharmless()\n# %% Code\ndangerous()\n");
    editor.setCursorBufferPosition([1, 0]);
    const execution = consume(makeExecution());
    const preparation = holdPreparation("getExecutionBlocks");
    const pending = require("../lib/run-cells").runCell(editor);
    await preparation.ready;
    editor.getBuffer().delete([
      [0, 0],
      [2, 0],
    ]);
    preparation.resume();
    await pending;
    expect(execution.calls.filter(([name]) => name === "execute")).toEqual([]);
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
      const current = require("../lib/services")[getter];
      const first = { name: "first" };
      const second = { name: "second" };
      const older = publish(first);
      expect(current()).toBe(first);
      const newer = publish(second);
      expect(current()).toBe(second);

      newer.dispose();
      expect(current()).toBe(first);

      const replacement = publish(second);
      older.dispose();
      expect(current()).toBe(second);
      replacement.dispose();
      expect(current()).toBeNull();
    });

    it(`selects the fallback ${name} provider before its own cleanup runs`, () => {
      const current = require("../lib/services")[getter];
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
      expect(current()).toBe(second);

      publications.registrations.dispose();

      expect(duringCleanup).toBe(first);
      expect(current()).toBe(first);
    });

    it(`keeps separate ${name} registrations with the same service object`, () => {
      const current = require("../lib/services")[getter];
      const service = {};
      const older = publish(service);
      const newer = publish(service);

      newer.dispose();
      expect(current()).toBe(service);
      const replacement = publish(service);
      older.dispose();
      expect(current()).toBe(service);
      replacement.dispose();
      expect(current()).toBeNull();
    });
  }

  it("cancels run-all when source changes before block preparation finishes", async () => {
    const execution = consume(makeExecution());
    const preparation = holdPreparation("getExecutionBlocks");
    const pending = require("../lib/run-cells").runAll(editor);
    await preparation.ready;
    editor.setText("# %%\ndangerous()\n");
    preparation.resume();
    await pending;
    expect(execution.calls).toEqual([]);
  });

  it("cancels a run when the grammar changes before index preparation finishes", async () => {
    const execution = consume(makeExecution());
    const preparation = holdPreparation("refreshIndex");
    const pending = require("../lib/run-cells").runCell(editor);
    await preparation.ready;
    editor.setGrammar(lumine.grammars.nullGrammar);
    preparation.resume();
    await pending;
    expect(execution.calls).toEqual([]);
  });

  for (const withdrawn of ["older", "newer"]) {
    it(`hands prepared blocks to the live execution provider after withdrawing the ${withdrawn} one`, async () => {
      const older = makeExecution();
      const newer = makeExecution();
      const hub = lumine.packages.serviceHub;
      const olderEdge = hub.provide("jupyter.execution", "1.0.0", older);
      disposables.add(olderEdge);
      const preparation = holdPreparation("getExecutionBlocks");
      const pending = require("../lib/run-cells").runAll(editor);
      await preparation.ready;
      const newerEdge = hub.provide("jupyter.execution", "1.0.0", newer);
      disposables.add(newerEdge);
      const [retiredEdge, retired, live] =
        withdrawn === "older" ? [olderEdge, older, newer] : [newerEdge, newer, older];
      retiredEdge.dispose();
      await lumine.workspace.open("other-pane.py");
      preparation.resume();
      await pending;
      expect(retired.calls).toEqual([]);
      expect(live.calls.length).toBe(1);
      expect(live.calls[0][3].item).toBe(editor);
    });
  }

  it("keeps the invocation's cursor limit when restarting before run-all-above", async () => {
    const execution = consume(makeExecution());
    const preparation = holdPreparation("getExecutionBlocks");
    editor.setCursorBufferPosition([3, 0]);
    const pending = require("../lib/run-cells").recalculateAllAbove(editor);
    await preparation.ready;
    editor.setCursorBufferPosition([5, 0]);
    preparation.resume();
    await pending;
    const run = execution.calls.find(([name]) => name === "execute");
    expect(run[2].map((block) => block.code)).toEqual(["a = 1", "text"]);
  });

  it("cancels index preparation when the package deactivates", async () => {
    const cells = require("../lib/cells");
    const mode = editor.getBuffer().getLanguageMode();
    let release;
    spyOn(mode, "atGrammarSettlement").and.returnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    editor.setText("# %%\nnew source");
    const index = cells.refreshIndex(editor);
    await lumine.packages.deactivatePackage("jupyter-cells");
    release();
    expect(await index).toBeNull();
  });
});
