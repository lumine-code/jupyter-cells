const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const { CompositeDisposable } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

describe("the code-lens provider", () => {
  let mainModule, provider, editor, disposables, runs, runtimeRequest;

  const markers = ["# %%", "a = 1", "# %% markdown", "# text", "# %%", "b = 2"].join("\n");
  const literalCells = [
    "# %% Setup",
    "seed = 1",
    "# %% [markdown] Notes",
    "# Heading 😀",
    "  literal **bold**",
    "# %% [raw] Bytes",
    "%%bash remains raw",
    "<bytes>",
    "# %% Script",
    "%%writefile -a notes.txt",
    "first",
    "second",
    "# %% Last",
    "last = 2",
  ].join("\n");

  async function useIPython(text) {
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-ipython"));
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    editor.setText(text);
    await editor.whenGrammarSettled();
  }

  beforeEach(async (t) => {
    disposables = new CompositeDisposable();
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    provider = mainModule.provideCodeLens();
    lumine.config.set("jupyter-cells.codeLenses", true);
    runtimeRequest = t.mock.method(lumine.packages, "requestService");

    await lumine.packages.activatePackage("language-python");
    editor = await lumine.workspace.open("code-lens-cells.py");
    editor.getBuffer().setText(markers);
    const languageMode = editor.getBuffer().getLanguageMode();
    if (languageMode.atTransactionEnd) {
      await languageMode.atTransactionEnd();
    }

    runs = [];
    disposables.add(
      mainModule.consumeJupyterExecution({
        execute: ({ editor: target, blocks }) => {
          runs.push({ target, blocks });
          return Promise.resolve(true);
        },
      }),
    );
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("jupyter-cells");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  it("offers Run Cell on every marker, and Run All Above where something is above", async () => {
    const lenses = await provider.codeLenses(editor);
    const titlesByRow = {};
    for (const lens of lenses) {
      const row = lens.range[0][0];
      (titlesByRow[row] = titlesByRow[row] || []).push(lens.title);
    }
    // The first marker has an empty preamble above it, so it gets no dead
    // Run All Above link.
    assert.deepEqual(titlesByRow[0], ["Run Cell"]);
    assert.deepEqual(titlesByRow[2], ["Run Cell", "Run All Above"]);
    assert.deepEqual(titlesByRow[4], ["Run Cell", "Run All Above"]);
  });

  it("runs the cell below the clicked marker, wherever the cursor is", async () => {
    editor.setCursorBufferPosition([5, 0]);
    const lenses = await provider.codeLenses(editor);
    const runCell = lenses.find((lens) => lens.range[0][0] === 0 && lens.title === "Run Cell");

    await runCell.execute();

    assert.equal(runs.length, 1);
    assert.equal(runs[0].target, editor);
    assert.deepEqual(runs[0].blocks, [{ code: "a = 1", row: 1, cellType: "code" }]);
    assert.equal(runtimeRequest.mock.callCount(), 0);
  });

  it("runs everything above the clicked marker as one batch", async () => {
    const lenses = await provider.codeLenses(editor);
    const runAbove = lenses.find(
      (lens) => lens.range[0][0] === 4 && lens.title === "Run All Above",
    );

    await runAbove.execute();

    assert.equal(runs.length, 1);
    assert.equal(runs[0].blocks.length, 2);
    assert.deepEqual(
      runs[0].blocks.map((block) => block.cellType),
      ["code", "markdown"],
    );
  });

  it("runs literal typed cells and complete magic headers from their own lenses", async () => {
    await useIPython(literalCells);
    editor.setCursorBufferPosition([13, 0]);
    const lenses = await provider.codeLenses(editor);
    const expected = [
      [2, { code: "# Heading 😀\n  literal **bold**", row: 4, cellType: "markdown" }],
      [5, { code: "%%bash remains raw\n<bytes>", row: 7, cellType: "raw" }],
      [8, { code: "%%writefile -a notes.txt\nfirst\nsecond", row: 11, cellType: "code" }],
    ];
    for (const [markerRow, block] of expected) {
      await lenses
        .find((lens) => lens.range[0][0] === markerRow && lens.title === "Run Cell")
        .execute();
      assert.deepEqual(runs.at(-1), { target: editor, blocks: [block] });
    }
    assert.equal(runs.length, expected.length);
    assert.equal(runtimeRequest.mock.callCount(), 0);
  });

  it("preserves literal types and magic arguments in the batch above an IPython lens", async () => {
    await useIPython(literalCells);
    editor.setCursorBufferPosition([0, 0]);
    const lenses = await provider.codeLenses(editor);
    await lenses
      .find((lens) => lens.range[0][0] === 12 && lens.title === "Run All Above")
      .execute();
    assert.deepEqual(runs, [
      {
        target: editor,
        blocks: [
          { code: "seed = 1", row: 1, cellType: "code" },
          { code: "# Heading 😀\n  literal **bold**", row: 4, cellType: "markdown" },
          { code: "%%bash remains raw\n<bytes>", row: 7, cellType: "raw" },
          { code: "%%writefile -a notes.txt\nfirst\nsecond", row: 11, cellType: "code" },
        ],
      },
    ]);
  });

  it("runs flagged headers across literal and magic boundaries through the normal lenses", async () => {
    await useIPython(
      [
        "#%%$# Start",
        "seed = 1",
        "#%% [markdown] Notes",
        "# Literal heading",
        "#%%$$s+;<_# From Markdown",
        "%%writefile -a notes.txt",
        "first",
        "second",
        "#%% [raw] Data",
        "raw <payload>",
        "#%%$$p!_<;# From raw",
        "%%bash -e",
        "echo hello",
        "#%%$$v-# Last",
        "done = 1",
      ].join("\n"),
    );
    const service = mainModule.provideJupyterCells();
    const lenses = await provider.codeLenses(editor);
    assert.deepEqual(
      lenses.filter((lens) => lens.title === "Run Cell").map((lens) => lens.range[0][0]),
      [0, 2, 4, 8, 10, 13],
    );
    editor.setCursorBufferPosition([14, 0]);
    await lenses.find((lens) => lens.range[0][0] === 4 && lens.title === "Run Cell").execute();
    assert.deepEqual(runs.at(-1).blocks, [
      { code: "%%writefile -a notes.txt\nfirst\nsecond", row: 7, cellType: "code" },
    ]);
    await lenses.find((lens) => lens.range[0][0] === 10 && lens.title === "Run Cell").execute();
    assert.deepEqual(runs.at(-1).blocks, [
      { code: "%%bash -e\necho hello", row: 12, cellType: "code" },
    ]);
    assert.deepEqual(
      await service.getExecutionBlocks(editor, [
        [7, 0],
        [7, 6],
      ]),
      [{ code: "%%writefile -a notes.txt\nsecond", row: 7, cellType: "code" }],
    );
    await lenses
      .find((lens) => lens.range[0][0] === 13 && lens.title === "Run All Above")
      .execute();
    assert.deepEqual(runs.at(-1).blocks, [
      { code: "seed = 1", row: 1, cellType: "code" },
      { code: "# Literal heading", row: 3, cellType: "markdown" },
      { code: "%%writefile -a notes.txt\nfirst\nsecond", row: 7, cellType: "code" },
      { code: "raw <payload>", row: 9, cellType: "raw" },
      { code: "%%bash -e\necho hello", row: 12, cellType: "code" },
    ]);
    assert.equal(runtimeRequest.mock.callCount(), 0);
  });

  it("shares one scalar index across concurrent lenses and bulk reads of 1000 typed cells", async (t) => {
    lumine.config.set("jupyter-cells.cellMarkers", false);
    const payloads = Array.from({ length: 1000 }, (_, index) => {
      switch (index % 4) {
        case 0:
          return { type: "code", source: `value_${index} = ${index}` };
        case 1:
          return { type: "markdown", source: `# Heading ${index} 😀\n  literal **bold**` };
        case 2:
          return { type: "raw", source: `%%bash remains raw ${index}\n<bytes>` };
        default:
          return { type: "code", source: `%%capture --no-stderr\nvalue_${index} = ${index}` };
      }
    });
    await useIPython(
      payloads
        .map(({ type, source }, index) => `# %% [${type}] Cell ${index}\n${source}`)
        .join("\n"),
    );
    const cells = require("../../lib/cells");
    const service = mainModule.provideJupyterCells();
    const mode = editor.getBuffer().getLanguageMode();
    const snapshot = editor.getBuffer().getSyntaxSnapshotToken();
    const builds = t.mock.method(editor.getBuffer(), "analyzeSyntax");
    const scan = t.mock.method(editor.getBuffer(), "scan");
    const wholeSource = t.mock.method(editor, "getText");
    const ready = t.mock.fn();
    disposables.add(
      cells.onDidUpdate(({ editor: changed }) => {
        if (changed === editor) ready();
      }),
    );
    const requests = Array.from({ length: 8 }, () =>
      Promise.all([
        provider.codeLenses(editor),
        service.getCellDescriptors(editor),
        service.getExecutionBlocks(editor),
      ]),
    );
    const results = await Promise.all(requests);
    assert.equal(builds.mock.callCount(), 1);
    assert.equal(ready.mock.callCount(), 1);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(wholeSource.mock.callCount(), 0);
    assert.equal(editor.getBuffer().getLanguageMode(), mode);
    assert.equal(editor.getBuffer().getSyntaxSnapshotToken(), snapshot);
    const proof = await editor.analyzeSyntax(
      require.resolve("../helpers/syntax-inspection"),
      "indexTraversal",
    );
    assert.equal(proof.walks, 1);
    assert.equal(proof.descents, 1);
    assert.equal(proof.siblings, proof.children);
    const expected = payloads.map(({ type, source }) => [type, source]);
    for (const [lenses, descriptors, blocks] of results) {
      assert.equal(lenses.length, 1999);
      assert.deepEqual(
        descriptors.map((cell) => [cell.cellType, cell.source]),
        expected,
      );
      assert.deepEqual(
        blocks.map((block) => [block.cellType, block.code]),
        expected,
      );
    }
    const index = cells.getMarkerIndex(editor);
    assert.equal(index.magics.length, 250);
    assert.equal(index.entries.length, 1000);
    assert.equal(index.markers.length, 1000);
    await provider.codeLenses(editor);
    assert.equal(cells.getMarkerIndex(editor), index);
    assert.equal(builds.mock.callCount(), 1);
    assert.equal(ready.mock.callCount(), 1);
  });

  it("emits nothing while the setting is off", async () => {
    lumine.config.set("jupyter-cells.codeLenses", false);
    assert.equal(await provider.codeLenses(editor), null);
  });

  it("keeps the links visible without the execution service and explains why a run cannot start", async () => {
    disposables.dispose();
    const lenses = await provider.codeLenses(editor);
    const runCell = lenses.find((lens) => lens.range[0][0] === 0 && lens.title === "Run Cell");

    await runCell.execute();

    assert.equal(runtimeRequest.mock.callCount(), 0);
    assert.ok(lumine.notifications.getNotifications().at(-1).getMessage().includes("jupyter-repl"));
  });

  it("invalidates when the setting flips", async (t) => {
    const invalidated = t.mock.fn();
    disposables.add(provider.onDidInvalidate(invalidated));

    lumine.config.set("jupyter-cells.codeLenses", false);
    assert.equal(invalidated.mock.callCount(), 1);

    assert.equal(invalidated.mock.callCount(), 1);
  });

  it("scopes a cell index invalidation to its editor", async (t) => {
    await provider.codeLenses(editor);
    const invalidated = t.mock.fn();
    disposables.add(provider.onDidInvalidate(invalidated));

    editor.setText(`${markers}\n# %% Another cell\n`);
    await provider.codeLenses(editor);

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        invalidated.mock.calls,
        [{ editor }],
      ),
    );
    assert.ok(
      !((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        invalidated.mock.calls,
        [{}],
      ),
    );
  });

  it("emits nothing for a file with no markers", async () => {
    editor.getBuffer().setText("a = 1\nb = 2\n");
    const languageMode = editor.getBuffer().getLanguageMode();
    if (languageMode.atTransactionEnd) {
      await languageMode.atTransactionEnd();
    }
    assert.equal(await provider.codeLenses(editor), null);
  });

  it("keeps a Run Cell lens on an empty cell from running the next code cell", async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-ipython"));
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    for (const metadata of ["[markdown]", "[raw]", ""]) {
      editor.setText("# %% " + metadata + "\n# %% Code\ndangerous()\n");
      runs.length = 0;
      const lenses = await provider.codeLenses(editor);
      await lenses.find((lens) => lens.range[0][0] === 0 && lens.title === "Run Cell").execute();
      assert.deepEqual(runs, []);
      await lenses.find((lens) => lens.range[0][0] === 1 && lens.title === "Run Cell").execute();
      assert.equal(runs.length, 1);
      assert.deepEqual(
        runs[0].blocks.map((block) => block.code),
        ["dangerous()\n"],
      );
    }
  });

  for (const change of ["the source shifts", "the provider is replaced"]) {
    it(`cancels a lens run if ${change} during block preparation`, async (t) => {
      editor.setText("# %% Harmless\nharmless()\n# %% Code\ndangerous()\n");
      const lenses = await provider.codeLenses(editor);
      const cells = require("../../lib/cells");
      const prepare = cells.getExecutionBlocks.bind(cells);
      const ready = Promise.withResolvers();
      const handoff = Promise.withResolvers();
      t.mock.method(cells, "getExecutionBlocks", async (...args) => {
        const blocks = await prepare(...args);
        ready.resolve();
        await handoff.promise;
        return blocks;
      });
      const runCell = lenses.find((lens) => lens.range[0][0] === 0 && lens.title === "Run Cell");
      const pending = runCell.execute();
      await ready.promise;
      const replacement = t.mock.fn();
      if (change === "the source shifts") {
        editor.getBuffer().delete([
          [0, 0],
          [2, 0],
        ]);
      } else {
        disposables.add(
          lumine.packages.serviceHub.provide("jupyter.execution", "1.0.0", {
            execute: replacement,
          }),
        );
      }
      handoff.resolve();
      await pending;
      assert.deepEqual(runs, []);
      assert.equal(replacement.mock.callCount(), 0);
    });
  }
});
