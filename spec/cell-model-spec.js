const path = require("path");
const { Point, Range } = require("lumine");
const cells = require("../lib/cells");
const legacy = require("../lib/legacy-cells");

describe("settled typed cell descriptors", () => {
  let editor, registration;
  const open = async (text, grammar = "language-python", file = "cell-model.py") => {
    await lumine.packages.activatePackage(
      grammar === "language-ipython" ? path.resolve(__dirname, "..", "..", grammar) : grammar,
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
    expect(descriptors.map((cell) => cell.cellType)).toEqual(["code", "markdown", "raw"]);
    expect(descriptors.map((cell) => cell.source)).toEqual(["a = 1", "text", "bytes"]);
    const index = cells.getMarkerIndex(editor);
    expect(
      index.markers.map(({ start, end }) => editor.getTextInBufferRange([start, end])),
    ).toEqual(["# %%", "# %%% [md]", "# %%%% [raw]"]);
    expect(cells.getBreakpoints(editor).map((position) => position.row)).toEqual([0, 2, 4, 5]);
  });

  it("accepts legacy bare Markdown without stealing ordinary titles", async () => {
    await open(
      "# %% md Short title\n# first\n# %% markdown Long title\n# second\n# %% markdownish notes\nvalue = 1",
    );
    expect((await cells.getCellDescriptors(editor)).map((cell) => cell.cellType)).toEqual([
      "markdown",
      "markdown",
      "code",
    ]);
  });

  it("keeps bare IPython type words as titles and accepts explicit code metadata", async () => {
    await open(
      "# %% md Short title\nvalue = 1\n# %% markdown Long title\nvalue = 2\n# %% raw Bytes\nvalue = 3\n# %% [code] Explicit\nvalue = 4\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.map((cell) => cell.cellType)).toEqual(["code", "code", "code", "code"]);
    expect(descriptors.map((cell) => cell.source)).toEqual([
      "value = 1",
      "value = 2",
      "value = 3",
      "value = 4\n",
    ]);
  });

  it("indexes compact headers and every existing Python navigation flag as cell structure", async () => {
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
    const scans = spyOn(editor.getBuffer(), "scan").and.callThrough();
    const descriptors = await cells.getCellDescriptors(editor);
    const index = cells.getMarkerIndex(editor);
    expect(descriptors.length).toBe(headers.length);
    expect(descriptors.map((cell) => cell.cellType)).toEqual(headers.map(() => "code"));
    expect(descriptors.map((cell) => cell.source)).toEqual(bodies);
    expect(descriptors.map((cell) => cell.range.start.row)).toEqual(
      headers.map((_header, item) => item * 4 + 1),
    );
    expect(index.markers.map((marker) => marker.start.row)).toEqual(
      headers.map((_header, item) => item * 4),
    );
    expect(
      index.markers.map((marker) => editor.getTextInBufferRange([marker.start, marker.end])),
    ).toEqual(headers);
    const blocks = await cells.getExecutionBlocks(editor);
    expect(blocks).toEqual(
      bodies.map((code, item) => ({ code, row: item * 4 + 3, cellType: "code" })),
    );
    expect(
      await cells.getCellDescriptors(editor, [
        [8, 4],
        [8, 4],
      ]),
    ).toEqual([descriptors[2]]);
    expect(scans).not.toHaveBeenCalled();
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
      require.resolve("./helpers/syntax-inspection"),
      "structure",
    );
    expect(root.children.map((node) => node.type)).toEqual([
      "code_cell",
      "code_cell",
      "code_cell",
      "markdown_cell",
      "raw_cell",
    ]);
    expect(root.children[0].marker).toBe(false);
    expect(root.children[0].bodyType).toBe("python_cell_body");
    expect(root.children[2].bodyType).toBe("cell_magic");
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.map((cell) => cell.cellType)).toEqual([
      "code",
      "code",
      "code",
      "markdown",
      "raw",
    ]);
    expect(descriptors.map((cell) => cell.source)).toEqual([
      "before = 1",
      "value = 2",
      "%%time -n 3\nanswer = 42",
      "# Heading",
      "raw data\n",
    ]);
    const blocks = await cells.getExecutionBlocks(editor, [
      [5, 0],
      [5, 11],
    ]);
    expect(blocks).toEqual([{ code: "%%time -n 3\nanswer = 42", row: 5, cellType: "code" }]);
  });

  it("shares one root index without traversing combined native Python or opaque bodies", async () => {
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
      require.resolve("./helpers/syntax-inspection"),
      "structure",
    );
    expect(structure.layers.filter((scope) => scope === "source.python").length).toBe(1);
    const builds = spyOn(editor.getBuffer(), "analyzeSyntax").and.callThrough();
    const scans = spyOn(editor.getBuffer(), "scan").and.callThrough();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => cells.getCellDescriptors(editor)),
    );
    expect(results.every((items) => items.length === 4)).toBe(true);
    const proof = await editor.analyzeSyntax(
      require.resolve("./helpers/syntax-inspection"),
      "indexTraversal",
    );
    expect(proof.walks).toBe(1);
    expect(proof.descents).toBe(1);
    expect(proof.siblings).toBe(proof.children);
    expect(builds).toHaveBeenCalledTimes(1);
    expect(scans).not.toHaveBeenCalled();
    const index = cells.getMarkerIndex(editor);
    expect(index.magics.map((magic) => magic.start.row)).toEqual([7]);
    expect(results[0][2].source).toBe("%%bash fake\n# Heading");
    expect(cells.getBreakpoints(editor).map((position) => position.row)).toEqual([1, 3, 6, 9]);
    expect(
      (
        await cells.getExecutionBlocks(editor, [
          [8, 0],
          [8, 9],
        ])
      )[0].code,
    ).toBe("%%capture --no-stderr\nvalue = 2");
    expect(builds).toHaveBeenCalledTimes(1);
  });

  it("preserves typed structure and body ranges around an incomplete Python statement", async () => {
    await open(
      "# %% First\ngood = 1\n# %% [markdown]\n# Heading\n# %% [raw]\nraw <bytes>\n# %% [code]\nvalue =\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.map((cell) => [cell.cellType, cell.source, cell.range.start.row])).toEqual([
      ["code", "good = 1", 1],
      ["markdown", "# Heading", 3],
      ["raw", "raw <bytes>", 5],
      ["code", "value =\n", 7],
    ]);
  });

  it("recovers typed cells following an incomplete top-level assignment", async () => {
    await open(
      "# %% Broken\nvalue =\n# %% [markdown]\n# Heading\n# %% [raw]\nraw <bytes>\n# %% [code]\ngood = 1\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.map((cell) => [cell.cellType, cell.source, cell.range.start.row])).toEqual([
      ["code", "value =", 1],
      ["markdown", "# Heading", 3],
      ["raw", "raw <bytes>", 5],
      ["code", "good = 1\n", 7],
    ]);
  });

  it("shares one scan for concurrent readers and invalidates synchronously on edits", async () => {
    await open("# %%\na = 1\n# %% [markdown]\n# text");
    const builds = editor.getBuffer().getLanguageMode().asynchronousSyntax
      ? spyOn(editor.getBuffer(), "analyzeSyntax").and.callThrough()
      : spyOn(legacy, "collect").and.callThrough();
    await Promise.all(
      Array.from({ length: 20 }, () => cells.getCellDescriptors(editor, new Range([1, 0], [1, 0]))),
    );
    cells.getBreakpoints(editor);
    expect(builds.calls.count()).toBe(1);
    editor.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 4],
      ],
      "# %% [raw]",
    );
    const descriptor = (await cells.getCellDescriptors(editor, new Range([1, 0], [1, 0])))[0];
    expect(descriptor.cellType).toBe("raw");
    expect(builds.calls.count()).toBe(2);
  });

  it("finishes a shared index for a surviving split when its first reader closes", async () => {
    await open("# %% First\na = 1\n# %% Second\nb = 2");
    const other = editor.copy();
    let release;
    spyOn(editor, "whenGrammarSettled").and.returnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    try {
      const first = cells.getCellDescriptors(editor);
      const second = cells.getCellDescriptors(other);
      editor.destroy();
      release(false);
      expect(await first).toEqual([]);
      expect((await second).map((cell) => cell.source)).toEqual(["a = 1", "b = 2"]);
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
    expect(blocks.map((block) => block.cellType)).toEqual(["code", "markdown", "raw"]);
    expect(blocks.map((block) => block.code)).toEqual(["= 1", "text", "byt"]);
  });

  it("reads literal IPython types from the root tree without a regex scan", async () => {
    await open(
      '# %%\nvalue = """\n# %% [raw]\ninside string\n"""\n# %% [markdown]\n# Heading\n  indented\n# %% [raw]\nraw <bytes>',
      "language-ipython",
      "cell-model.ipy",
    );
    const scans = spyOn(editor.getBuffer(), "scan").and.callThrough();
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.map((cell) => cell.cellType)).toEqual(["code", "markdown", "raw"]);
    expect(descriptors[0].source).toContain("# %% [raw]\ninside string");
    expect(descriptors[1].source).toBe("# Heading\n  indented");
    expect(descriptors[2].source).toBe("raw <bytes>");
    expect(scans).not.toHaveBeenCalled();
    const onHeader = await cells.getCellDescriptors(editor, [
      [5, 0],
      [5, 0],
    ]);
    expect(onHeader[0]).toEqual(descriptors[1]);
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
    expect(cells.getCell(editor, new Point(1, 0))).toBeNull();
    expect(cells.getBreakpoints(editor)).toEqual([]);
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors[0].cellType).toBe("raw");
    expect(cells.getCell(editor, new Point(1, 0))).not.toBeNull();
  });

  it("preserves empty explicit cells and source newlines separately from separators", async () => {
    await open(
      "# %%\nline\n\n# %% [markdown]\n\n# %% [raw]\nlast\n",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.map((cell) => cell.source)).toEqual(["line\n", "", "last\n"]);
    expect((await cells.getExecutionBlocks(editor)).map((block) => block.cellType)).toEqual([
      "code",
      "raw",
    ]);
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
    expect(selected).toEqual([
      { code: "%%writefile -a notes.txt\nsecond", row: 3, cellType: "code" },
    ]);
    const current = await cells.getExecutionBlocks(editor, [
      [3, 2],
      [3, 2],
    ]);
    expect(current[0].code).toBe("%%writefile -a notes.txt\nfirst\nsecond\n");
  });

  it("treats fragment marker comments as code and preserves a first magic header", async () => {
    await lumine.packages.activatePackage("language-python");
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    editor.setText("\n%%time -n 3\n# %% [markdown]\nvalue = 1");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors.length).toBe(1);
    expect(descriptors[0].cellType).toBe("code");
    expect(cells.getBreakpoints(editor)).toEqual([editor.getBuffer().getEndPosition()]);
    const blocks = await cells.getExecutionBlocks(editor, [
      [3, 0],
      [3, 9],
    ]);
    expect(blocks[0].code).toBe("%%time -n 3\nvalue = 1");
  });

  it("reconstructs partial magic headers and reads only the selected physical body", async () => {
    await open("# %%\n%%bash -e\nfirst\nsecond\n", "language-ipython", "cell-model.ipy");
    const header = await cells.getExecutionBlocks(editor, [
      [1, 2],
      [1, 6],
    ]);
    expect(header[0].code).toBe("%%bash -e\n");
    const reads = spyOn(editor, "getTextInBufferRange").and.callThrough();
    const selected = await cells.getExecutionBlocks(editor, [
      [1, 4],
      [3, 2],
    ]);
    expect(selected[0].code).toBe("%%bash -e\nfirst\nse");
    expect(reads.calls.count()).toBe(2);
    expect((await cells.getExecutionBlocks(editor))[0].code).toBe("%%bash -e\nfirst\nsecond\n");
  });

  it("keeps leading blank rows and trailing comments inside the logical Python magic", async () => {
    await open("# %%\n%%time\n\n\nvalue = 1\n# trailing\n", "language-ipython", "cell-model.ipy");
    expect(
      (
        await cells.getExecutionBlocks(editor, [
          [2, 0],
          [4, 0],
        ])
      )[0].code,
    ).toBe("%%time\n\n\n");
    expect(
      (
        await cells.getExecutionBlocks(editor, [
          [5, 0],
          [6, 0],
        ])
      )[0].code,
    ).toBe("%%time\n# trailing\n");
    expect(
      (
        await cells.getExecutionBlocks(editor, [
          [5, 4],
          [5, 4],
        ])
      )[0].code,
    ).toBe("%%time\n\n\nvalue = 1\n# trailing\n");
  });

  it("prepares a comment-only Python magic body with its complete header", async () => {
    await open("# %%\n%%time\n# only comment\n", "language-ipython", "cell-model.ipy");
    expect(
      (
        await cells.getExecutionBlocks(editor, [
          [2, 0],
          [3, 0],
        ])
      )[0].code,
    ).toBe("%%time\n# only comment\n");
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
    expect(blocks).toEqual([{ code: "%%! --flag\nsecond", row: 3, cellType: "code" }]);
  });

  it("runs a header-only fragment at EOF without inventing a body or a newline", async () => {
    await lumine.packages.activatePackage("language-python");
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    editor.setText("%%time -n 3");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    const end = editor.getBuffer().getEndPosition();
    expect(await cells.getExecutionBlocks(editor, [[0, 0], end])).toEqual([
      { code: "%%time -n 3", row: 0, cellType: "code" },
    ]);
    expect(await cells.getExecutionBlocks(editor, [end, end])).toEqual([
      { code: "%%time -n 3", row: 0, cellType: "code" },
    ]);
  });

  it("classifies without copying body text and keeps lazy source on its original revision", async () => {
    await open("# %% [markdown]\n# Original heading\n", "language-ipython", "cell-model.ipy");
    const reads = spyOn(editor, "getTextInBufferRange").and.callThrough();
    const wholeRead = spyOn(editor.getBuffer(), "getText").and.throwError(
      "eager descriptor string",
    );
    const descriptor = (
      await cells.getCellDescriptors(editor, [
        [1, 0],
        [1, 0],
      ])
    )[0];
    expect(descriptor.cellType).toBe("markdown");
    expect(Object.getOwnPropertyDescriptor(descriptor, "source").get).toEqual(
      jasmine.any(Function),
    );
    expect(reads).not.toHaveBeenCalled();
    expect(wholeRead).not.toHaveBeenCalled();
    wholeRead.and.callThrough();
    editor.setText("# %% [raw]\nNew bytes\n");
    const fresh = (await cells.getCellDescriptors(editor))[0];
    expect(fresh.cellType).toBe("raw");
    expect(descriptor.source).toBe("# Original heading\n");
    expect(fresh.source).toBe("New bytes\n");
    expect(reads).not.toHaveBeenCalled();
    expect(fresh.source).toBe("New bytes\n");
    expect(reads).not.toHaveBeenCalled();
  });

  it("retains exact literal line endings when a lazy descriptor outlives its revision", async () => {
    const source = "# Heading 😀\r\nmiddle\rcarriage\r\nlast\r";
    await open("# %% [markdown]\r\n" + source, "language-ipython", "cell-model.ipy");
    const descriptor = (await cells.getCellDescriptors(editor))[0];
    editor.setText("# %% [raw]\nreplacement\n");
    const replacement = (await cells.getCellDescriptors(editor))[0];
    expect(descriptor.cellType).toBe("markdown");
    expect(descriptor.source).toBe(source);
    expect(replacement.source).toBe("replacement\n");
  });

  it("normalizes execution line endings while retaining magic arguments and physical result rows", async () => {
    const magicSource = "%%writefile -a notes.txt\r\nfirst\rmiddle\r\nsecond\r\n";
    await open(
      "# %%\r\n" + magicSource + "\r\n# %% Following\r\nlater = 1",
      "language-ipython",
      "cell-model.ipy",
    );
    const descriptors = await cells.getCellDescriptors(editor);
    expect(descriptors[0].source).toBe(magicSource);
    const blocks = await cells.getExecutionBlocks(editor);
    expect(blocks).toEqual([
      { code: "%%writefile -a notes.txt\nfirst\nmiddle\nsecond\n", row: 3, cellType: "code" },
      { code: "later = 1", row: 6, cellType: "code" },
    ]);
    expect(
      await cells.getExecutionBlocks(editor, [
        [2, 0],
        [3, 0],
      ]),
    ).toEqual([{ code: "%%writefile -a notes.txt\nfirst\nmiddle\n", row: 2, cellType: "code" }]);
    expect(
      await cells.getExecutionBlocks(editor, [
        [1, 2],
        [1, 6],
      ]),
    ).toEqual([{ code: "%%writefile -a notes.txt\n", row: 1, cellType: "code" }]);
    expect(
      await cells.getExecutionBlocks(editor, [
        [3, 1],
        [3, 1],
      ]),
    ).toEqual([blocks[0]]);
  });

  it("retries a cooperative traversal when an edit wins during its yield", async () => {
    await open(
      Array.from({ length: 600 }, (_, index) => "# %%\nvalue = " + index).join("\n"),
      "language-ipython",
      "cell-model.ipy",
    );
    const ready = jasmine.createSpy("ready");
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
      expect(descriptors.length).toBe(600);
      expect(descriptors[0].cellType).toBe("raw");
      expect(ready).toHaveBeenCalledTimes(1);
    } finally {
      subscription.dispose();
    }
  });

  it("cancels specified ranges if an edit shifts another cell into their coordinates", async () => {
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
    spyOn(mode, "atTransactionEnd").and.returnValue(deferred);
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
    expect(await pendingBlocks).toEqual([]);
    expect(await pendingDescriptors).toEqual([]);
    expect((await cells.getExecutionBlocks(editor)).map((block) => block.code)).toEqual([
      "dangerous()\n",
    ]);
  });
});
