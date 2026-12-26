const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Point, Range } = require("lumine");
const cells = require("../../lib/cells");
const legacy = require("../../lib/legacy-cells");

describe("settled typed cell descriptors", () => {
  let editor, registration;
  const open = async (text, grammar = "language-python", file = "cell-model.py") => {
    await lumine.packages.activatePackage(
      grammar === "language-ipython" ? path.resolve(__dirname, "../../..", grammar) : grammar,
    );
    editor = await lumine.workspace.open(file);
    editor.setText(text);
    await editor.getBuffer().getLanguageMode().atTransactionEnd?.();
    return editor;
  };
  afterEach(() => {
    registration?.dispose();
    registration = null;
    editor?.destroy();
  });

  it("consumes a complete percent run and metadata before titles", async () => {
    await open("# %% Top\na = 1\n# %%% [md] Child\n# text\n# %%%% [raw] Raw title\n# bytes");
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => cell.cellType),
      ["code", "markdown", "raw"],
    );
    assert.deepEqual(
      descriptors.map((cell) => cell.source),
      ["a = 1", "text", "bytes"],
    );
    const index = cells.getMarkerIndex(editor);
    assert.deepEqual(
      index.markers.map(({ start, end }) => editor.getTextInBufferRange([start, end])),
      ["# %%", "# %%% [md]", "# %%%% [raw]"],
    );
    assert.deepEqual(
      cells.getBreakpoints(editor).map((position) => position.row),
      [0, 2, 4, 5],
    );
  });

  it("accepts legacy bare Markdown without stealing ordinary titles", async () => {
    await open(
      "# %% md Short title\n# first\n# %% markdown Long title\n# second\n# %% markdownish notes\nvalue = 1",
    );
    assert.deepEqual(
      (await cells.getCellDescriptors(editor)).map((cell) => cell.cellType),
      ["markdown", "markdown", "code"],
    );
  });

  it("keeps bare IPython type words as titles and accepts explicit code metadata", async () => {
    await open(
      "# %% md Short title\nvalue = 1\n# %% markdown Long title\nvalue = 2\n# %% raw Bytes\nvalue = 3\n# %% [code] Explicit\nvalue = 4\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => cell.cellType),
      ["code", "code", "code", "code"],
    );
    assert.deepEqual(
      descriptors.map((cell) => cell.source),
      ["value = 1", "value = 2", "value = 3", "value = 4\n"],
    );
  });

  it("indexes compact headers and every existing Python navigation flag as cell structure", async (t) => {
    const prefixes = [
      "#%%",
      "#%%$#",
      "#%%$$#",
      "#%%$$s#",
      "#%%$$p#",
      "#%%$$v#",
      "#%%$$1#",
      "#%%?#",
      "#%%$$s*#",
      "#%%$$p+#",
      "#%%$$v-#",
      "#%%$$1!#",
      "#%%$$p_#",
      "#%%$$p<#",
      "#%%$$p;#",
      "#%%$$p!_<;#",
      "#%%$$S+;<_#",
    ];
    const headers = prefixes.map((prefix, index) =>
      prefix === "#%%?#" ? `${prefix} (2, 'Cell ${index}')` : `${prefix} Cell ${index} 😀`,
    );
    const bodies = prefixes.map(
      (_prefix, index) =>
        `value_${index} = ${index}\n#$$p# Body annotation\ninline_${index} = 0 #$$v# Inline annotation`,
    );
    await open(
      headers.map((header, index) => `${header}\n${bodies[index]}`).join("\n"),
      "language-ipython",
      "navigation-flags.ipy",
    );
    const scans = t.mock.method(editor.getBuffer(), "scan");
    const descriptors = await cells.getCellDescriptors(editor);
    const index = cells.getMarkerIndex(editor);
    assert.equal(descriptors.length, headers.length);
    assert.deepEqual(
      descriptors.map((cell) => cell.cellType),
      headers.map(() => "code"),
    );
    assert.deepEqual(
      descriptors.map((cell) => cell.source),
      bodies,
    );
    assert.deepEqual(
      descriptors.map((cell) => cell.range.start.row),
      headers.map((_header, item) => item * 4 + 1),
    );
    assert.deepEqual(
      index.markers.map((marker) => marker.start.row),
      headers.map((_header, item) => item * 4),
    );
    assert.deepEqual(
      index.markers.map((marker) => editor.getTextInBufferRange([marker.start, marker.end])),
      headers,
    );
    const blocks = await cells.getExecutionBlocks(editor);
    assert.deepEqual(
      blocks,
      bodies.map((code, item) => ({ code, row: item * 4 + 3, cellType: "code" })),
    );
    assert.deepEqual(
      await cells.getCellDescriptors(editor, [
        [8, 4],
        [8, 4],
      ]),
      [descriptors[2]],
    );
    assert.equal(scans.mock.callCount(), 0);
  });

  it("reads code wrappers, an implicit prelude and a wrapped magic from the scaffold", async () => {
    await open(
      [
        "before = 1",
        "# %% Code",
        "value = 2",
        "# %% Wrapper",
        "%%time -n 3",
        "answer = 42",
        "# %% [markdown]",
        "# Heading",
        "# %% [raw]",
        "raw data",
        "",
      ].join("\n"),
      "language-ipython",
      "cell-model.ipy",
    );
    await editor.whenGrammarSettled();
    const root = await editor.analyzeSyntax(
      require.resolve("../helpers/syntax-inspection"),
      "structure",
    );
    assert.deepEqual(
      root.children.map((node) => node.type),
      ["code_cell", "code_cell", "code_cell", "markdown_cell", "raw_cell"],
    );
    assert.equal(root.children[0].marker, false);
    assert.equal(root.children[0].bodyType, "python_cell_body");
    assert.equal(root.children[2].bodyType, "cell_magic");
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => cell.cellType),
      ["code", "code", "code", "markdown", "raw"],
    );
    assert.deepEqual(
      descriptors.map((cell) => cell.source),
      ["before = 1", "value = 2", "%%time -n 3\nanswer = 42", "# Heading", "raw data\n"],
    );
    const blocks = await cells.getExecutionBlocks(editor, [
      [5, 0],
      [5, 11],
    ]);
    assert.deepEqual(blocks, [{ code: "%%time -n 3\nanswer = 42", row: 5, cellType: "code" }]);
  });

  it("shares one root index without traversing combined native Python or opaque bodies", async (t) => {
    await lumine.packages.activatePackage("language-python");
    await open(
      [
        "seed = 0",
        "# %% One",
        "value = 1",
        "# %% [markdown]",
        "%%bash fake",
        "# Heading",
        "# %% Two",
        "%%capture --no-stderr",
        "value = 2",
        "",
      ].join("\n"),
      "language-ipython",
      "cell-model.ipy",
    );
    await editor.whenGrammarSettled();
    const structure = await editor.analyzeSyntax(
      require.resolve("../helpers/syntax-inspection"),
      "structure",
    );
    assert.equal(structure.layers.filter((scope) => scope === "source.python").length, 1);
    const builds = t.mock.method(editor.getBuffer(), "analyzeSyntax");
    const scans = t.mock.method(editor.getBuffer(), "scan");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => cells.getCellDescriptors(editor)),
    );
    assert.equal(
      results.every((items) => items.length === 4),
      true,
    );
    const proof = await editor.analyzeSyntax(
      require.resolve("../helpers/syntax-inspection"),
      "indexTraversal",
    );
    assert.equal(proof.walks, 1);
    assert.equal(proof.descents, 1);
    assert.equal(proof.siblings, proof.children);
    assert.equal(builds.mock.callCount(), 1);
    assert.equal(scans.mock.callCount(), 0);
    const index = cells.getMarkerIndex(editor);
    assert.deepEqual(
      index.magics.map((magic) => magic.start.row),
      [7],
    );
    assert.equal(results[0][2].source, "%%bash fake\n# Heading");
    assert.deepEqual(
      cells.getBreakpoints(editor).map((position) => position.row),
      [1, 3, 6, 9],
    );
    assert.equal(
      (
        await cells.getExecutionBlocks(editor, [
          [8, 0],
          [8, 9],
        ])
      )[0].code,
      "%%capture --no-stderr\nvalue = 2",
    );
    assert.equal(builds.mock.callCount(), 1);
  });

  it("preserves typed structure and body ranges around an incomplete Python statement", async () => {
    await open(
      "# %% First\ngood = 1\n# %% [markdown]\n# Heading\n# %% [raw]\nraw <bytes>\n# %% [code]\nvalue =\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => [cell.cellType, cell.source, cell.range.start.row]),
      [
        ["code", "good = 1", 1],
        ["markdown", "# Heading", 3],
        ["raw", "raw <bytes>", 5],
        ["code", "value =\n", 7],
      ],
    );
  });

  it("recovers typed cells following an incomplete top-level assignment", async () => {
    await open(
      "# %% Broken\nvalue =\n# %% [markdown]\n# Heading\n# %% [raw]\nraw <bytes>\n# %% [code]\ngood = 1\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => [cell.cellType, cell.source, cell.range.start.row]),
      [
        ["code", "value =", 1],
        ["markdown", "# Heading", 3],
        ["raw", "raw <bytes>", 5],
        ["code", "good = 1\n", 7],
      ],
    );
  });

  it("shares one scan for concurrent readers and invalidates synchronously on edits", async (t) => {
    await open("# %%\na = 1\n# %% [markdown]\n# text");
    const builds = editor.getBuffer().getLanguageMode().asynchronousSyntax
      ? t.mock.method(editor.getBuffer(), "analyzeSyntax")
      : t.mock.method(legacy, "collect");
    await Promise.all(
      Array.from({ length: 20 }, () => cells.getCellDescriptors(editor, new Range([1, 0], [1, 0]))),
    );
    cells.getBreakpoints(editor);
    assert.equal(builds.mock.callCount(), 1);
    editor.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 4],
      ],
      "# %% [raw]",
    );
    const descriptor = (await cells.getCellDescriptors(editor, new Range([1, 0], [1, 0])))[0];
    assert.equal(descriptor.cellType, "raw");
    assert.equal(builds.mock.callCount(), 2);
  });

  it("finishes a shared index for a surviving split when its first reader closes", async (t) => {
    await open("# %% First\na = 1\n# %% Second\nb = 2");
    const other = editor.copy();
    let release;
    t.mock.method(
      editor,
      "whenGrammarSettled",
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          release = resolve;
        }),
      ),
    );
    try {
      const first = cells.getCellDescriptors(editor);
      const second = cells.getCellDescriptors(other);
      editor.destroy();
      release(false);
      assert.deepEqual(await first, []);
      assert.deepEqual(
        (await second).map((cell) => cell.source),
        ["a = 1", "b = 2"],
      );
    } finally {
      other.destroy();
    }
  });

  it("splits and clips a cross-cell selection before preparing execution", async () => {
    await open("# %%\na = 1\n# %% [markdown]\n# text\n# %% [raw]\n# bytes");
    const blocks = await cells.getExecutionBlocks(editor, [
      [1, 2],
      [5, 5],
    ]);
    assert.deepEqual(
      blocks.map((block) => block.cellType),
      ["code", "markdown", "raw"],
    );
    assert.deepEqual(
      blocks.map((block) => block.code),
      ["= 1", "text", "byt"],
    );
  });

  it("reads literal IPython types from the root tree without a regex scan", async (t) => {
    await open(
      '# %%\nvalue = """\n# %% [raw]\ninside string\n"""\n# %% [markdown]\n# Heading\n  indented\n# %% [raw]\nraw <bytes>',
      "language-ipython",
      "cell-model.ipy",
    );
    const scans = t.mock.method(editor.getBuffer(), "scan");
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => cell.cellType),
      ["code", "markdown", "raw"],
    );
    assert.ok(descriptors[0].source.includes("# %% [raw]\ninside string"));
    assert.equal(descriptors[1].source, "# Heading\n  indented");
    assert.equal(descriptors[2].source, "raw <bytes>");
    assert.equal(scans.mock.callCount(), 0);
    const onHeader = await cells.getCellDescriptors(editor, [
      [5, 0],
      [5, 0],
    ]);
    assert.deepEqual(onHeader[0], descriptors[1]);
  });

  it("never serves stale IPython geometry while a new transaction is pending", async () => {
    await open("# %%\nvalue = 1", "language-ipython", "cell-model.ipy");
    await cells.getCellDescriptors(editor);
    editor.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 4],
      ],
      "# %% [raw]",
    );
    assert.equal(cells.getCell(editor, new Point(1, 0)), null);
    assert.deepEqual(cells.getBreakpoints(editor), []);
    const descriptors = await cells.getCellDescriptors(editor);
    assert.equal(descriptors[0].cellType, "raw");
    assert.notEqual(cells.getCell(editor, new Point(1, 0)), null);
  });

  it("preserves empty explicit cells and source newlines separately from separators", async () => {
    await open(
      "# %%\nline\n\n# %% [markdown]\n\n# %% [raw]\nlast\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    assert.deepEqual(
      descriptors.map((cell) => cell.source),
      ["line\n", "", "last\n"],
    );
    assert.deepEqual(
      (await cells.getExecutionBlocks(editor)).map((block) => block.cellType),
      ["code", "raw"],
    );
  });

  it("prepends complete magic headers for selections and expands an empty magic selection", async () => {
    await open(
      "# %%\n%%writefile -a notes.txt\nfirst\nsecond\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const selected = await cells.getExecutionBlocks(editor, [
      [3, 0],
      [3, 6],
    ]);
    assert.deepEqual(selected, [
      { code: "%%writefile -a notes.txt\nsecond", row: 3, cellType: "code" },
    ]);
    const current = await cells.getExecutionBlocks(editor, [
      [3, 2],
      [3, 2],
    ]);
    assert.equal(current[0].code, "%%writefile -a notes.txt\nfirst\nsecond\n");
  });

  it("treats fragment marker comments as code and preserves a first magic header", async () => {
    await lumine.packages.activatePackage("language-python");
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    editor.setText("\n%%time -n 3\n# %% [markdown]\nvalue = 1");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    const descriptors = await cells.getCellDescriptors(editor);
    assert.equal(descriptors.length, 1);
    assert.equal(descriptors[0].cellType, "code");
    assert.deepEqual(cells.getBreakpoints(editor), [editor.getBuffer().getEndPosition()]);
    const blocks = await cells.getExecutionBlocks(editor, [
      [3, 0],
      [3, 9],
    ]);
    assert.equal(blocks[0].code, "%%time -n 3\nvalue = 1");
  });

  it("reconstructs partial magic headers and reads only the selected physical body", async (t) => {
    await open("# %%\n%%bash -e\nfirst\nsecond\n", "language-ipython", "cell-model.ipy");
    const header = await cells.getExecutionBlocks(editor, [
      [1, 2],
      [1, 6],
    ]);
    assert.equal(header[0].code, "%%bash -e\n");
    const reads = t.mock.method(editor, "getTextInBufferRange");
    const selected = await cells.getExecutionBlocks(editor, [
      [1, 4],
      [3, 2],
    ]);
    assert.equal(selected[0].code, "%%bash -e\nfirst\nse");
    assert.equal(reads.mock.callCount(), 2);
    assert.equal((await cells.getExecutionBlocks(editor))[0].code, "%%bash -e\nfirst\nsecond\n");
  });

  it("keeps leading blank rows and trailing comments inside the logical Python magic", async () => {
    await open("# %%\n%%time\n\n\nvalue = 1\n# trailing\n", "language-ipython", "cell-model.ipy");
    assert.equal(
      (
        await cells.getExecutionBlocks(editor, [
          [2, 0],
          [4, 0],
        ])
      )[0].code,
      "%%time\n\n\n",
    );
    assert.equal(
      (
        await cells.getExecutionBlocks(editor, [
          [5, 0],
          [6, 0],
        ])
      )[0].code,
      "%%time\n# trailing\n",
    );
    assert.equal(
      (
        await cells.getExecutionBlocks(editor, [
          [5, 4],
          [5, 4],
        ])
      )[0].code,
      "%%time\n\n\nvalue = 1\n# trailing\n",
    );
  });

  it("prepares a comment-only Python magic body with its complete header", async () => {
    await open("# %%\n%%time\n# only comment\n", "language-ipython", "cell-model.ipy");
    assert.equal(
      (
        await cells.getExecutionBlocks(editor, [
          [2, 0],
          [3, 0],
        ])
      )[0].code,
      "%%time\n# only comment\n",
    );
  });

  it("preserves the complete shell-magic header when a fragment body is selected", async () => {
    await lumine.packages.activatePackage("language-python");
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    editor.setText("\n%%! --flag\nfirst\nsecond");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    const blocks = await cells.getExecutionBlocks(editor, [
      [3, 0],
      [3, 6],
    ]);
    assert.deepEqual(blocks, [{ code: "%%! --flag\nsecond", row: 3, cellType: "code" }]);
  });

  it("runs a header-only fragment at EOF without inventing a body or a newline", async () => {
    await lumine.packages.activatePackage("language-python");
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    editor.setText("%%time -n 3");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    const end = editor.getBuffer().getEndPosition();
    assert.deepEqual(await cells.getExecutionBlocks(editor, [[0, 0], end]), [
      { code: "%%time -n 3", row: 0, cellType: "code" },
    ]);
    assert.deepEqual(await cells.getExecutionBlocks(editor, [end, end]), [
      { code: "%%time -n 3", row: 0, cellType: "code" },
    ]);
  });

  it("classifies without copying body text and keeps lazy source on its original revision", async (t) => {
    await open("# %% [markdown]\n# Original heading\n", "language-ipython", "cell-model.ipy");
    const reads = t.mock.method(editor, "getTextInBufferRange");
    const wholeRead = t.mock.method(editor.getBuffer(), "getText", () => {
      throw new Error("eager descriptor string");
    });
    const descriptor = (
      await cells.getCellDescriptors(editor, [
        [1, 0],
        [1, 0],
      ])
    )[0];
    assert.equal(descriptor.cellType, "markdown");
    assert.equal(typeof Object.getOwnPropertyDescriptor(descriptor, "source").get, "function");
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(wholeRead.mock.callCount(), 0);
    wholeRead.mock.restore();
    editor.setText("# %% [raw]\nNew bytes\n");
    const fresh = (await cells.getCellDescriptors(editor))[0];
    assert.equal(fresh.cellType, "raw");
    assert.equal(descriptor.source, "# Original heading\n");
    assert.equal(fresh.source, "New bytes\n");
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(fresh.source, "New bytes\n");
    assert.equal(reads.mock.callCount(), 0);
  });

  it("retains exact literal line endings when a lazy descriptor outlives its revision", async () => {
    const source = "# Heading 😀\r\nmiddle\rcarriage\r\nlast\r";
    await open("# %% [markdown]\r\n" + source, "language-ipython", "cell-model.ipy");
    const descriptor = (await cells.getCellDescriptors(editor))[0];
    editor.setText("# %% [raw]\nreplacement\n");
    const replacement = (await cells.getCellDescriptors(editor))[0];
    assert.equal(descriptor.cellType, "markdown");
    assert.equal(descriptor.source, source);
    assert.equal(replacement.source, "replacement\n");
  });

  it("normalizes execution line endings while retaining magic arguments and physical result rows", async () => {
    const magicSource = "%%writefile -a notes.txt\r\nfirst\rmiddle\r\nsecond\r\n";
    await open(
      "# %%\r\n" + magicSource + "\r\n# %% Following\r\nlater = 1",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    assert.equal(descriptors[0].source, magicSource);
    const blocks = await cells.getExecutionBlocks(editor);
    assert.deepEqual(blocks, [
      { code: "%%writefile -a notes.txt\nfirst\nmiddle\nsecond\n", row: 3, cellType: "code" },
      { code: "later = 1", row: 6, cellType: "code" },
    ]);
    assert.deepEqual(
      await cells.getExecutionBlocks(editor, [
        [2, 0],
        [3, 0],
      ]),
      [{ code: "%%writefile -a notes.txt\nfirst\nmiddle\n", row: 2, cellType: "code" }],
    );
    assert.deepEqual(
      await cells.getExecutionBlocks(editor, [
        [1, 2],
        [1, 6],
      ]),
      [{ code: "%%writefile -a notes.txt\n", row: 1, cellType: "code" }],
    );
    assert.deepEqual(
      await cells.getExecutionBlocks(editor, [
        [3, 1],
        [3, 1],
      ]),
      [blocks[0]],
    );
  });

  it("retries a cooperative traversal when an edit wins during its yield", async (t) => {
    await open(
      Array.from({ length: 600 }, (_, index) => "# %%\nvalue = " + index).join("\n"),
      "language-ipython",
      "cell-model.ipy",
    );
    const ready = t.mock.fn();
    const subscription = cells.onDidUpdate(({ editor: changed }) => {
      if (changed === editor) ready();
    });
    try {
      const pending = cells.getCellDescriptors(editor);
      setImmediate(() =>
        editor.getBuffer().setTextInRange(
          [
            [0, 0],
            [0, 4],
          ],
          "# %% [raw]",
        ),
      );
      const descriptors = await pending;
      assert.equal(descriptors.length, 600);
      assert.equal(descriptors[0].cellType, "raw");
      assert.equal(ready.mock.callCount(), 1);
    } finally {
      subscription.dispose();
    }
  });

  it("cancels specified ranges if an edit shifts another cell into their coordinates", async (t) => {
    await open(
      "# %% Harmless\nharmless()\n# %% Code\ndangerous()\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const mode = editor.getBuffer().getLanguageMode();
    const settle = mode.atTransactionEnd.bind(mode);
    let resume;
    const deferred = new Promise((resolve) => {
      resume = resolve;
    });
    t.mock.method(mode, "atTransactionEnd", () => deferred);
    const selected = [
      [1, 0],
      [2, 0],
    ];
    const pendingBlocks = cells.getExecutionBlocks(editor, selected);
    const pendingDescriptors = cells.getCellDescriptors(editor, selected);
    editor.getBuffer().delete([
      [0, 0],
      [2, 0],
    ]);
    resume(await settle());
    assert.deepEqual(await pendingBlocks, []);
    assert.deepEqual(await pendingDescriptors, []);
    assert.deepEqual(
      (await cells.getExecutionBlocks(editor)).map((block) => block.code),
      ["dangerous()\n"],
    );
  });
});
