const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point, TextBuffer } = require("lumine");
const legacy = require("../../lib/legacy-cells");
const syntax = require("../../lib/syntax-index");

describe("bounded cell marker reads", () => {
  it("yields to cancellation even when every candidate is rejected by syntax", async () => {
    const buffer = new TextBuffer({ text: "# %%\n".repeat(2000) });
    const controller = new AbortController();
    let probes = 0;
    const context = {
      getBuffer: () => buffer,
      getCommentStringsForBufferPosition: () => ({ commentStartString: "#" }),
      scopeDescriptorForBufferPosition() {
        if (++probes === 1) setImmediate(() => controller.abort());
        return { getScopeChain: () => "string" };
      },
    };
    try {
      await assert.rejects(
        syntax.legacy(
          context,
          { cursor: new Point(0, 0) },
          {
            signal: controller.signal,
            emit: () => assert.fail("Rejected markers must not be sent"),
          },
        ),
        { name: "AbortError" },
      );
      assert.ok(probes > 0 && probes < 2000);
    } finally {
      buffer.destroy();
    }
  });

  it("pauses inside a long run before requesting comment delimiters", async () => {
    const buffer = new TextBuffer({ text: " ".repeat(2 * 1024 * 1024) + "# %%" });
    const controller = new AbortController();
    const context = {
      getBuffer: () => buffer,
      getCommentStringsForBufferPosition: () => assert.fail("The scan was cancelled"),
    };
    try {
      setImmediate(() => controller.abort());
      await assert.rejects(
        syntax.legacy(context, { cursor: new Point(0, 0) }, { signal: controller.signal }),
        { name: "AbortError" },
      );
    } finally {
      buffer.destroy();
    }
  });

  it("awaits each marker packet before scanning the next and preserves renderer results", async () => {
    const text = "# %% [raw]\n# <markdown>\n# In[1]\n".repeat(190);
    const buffer = new TextBuffer({ text });
    const packets = [];
    let probes = 0;
    const context = {
      getBuffer: () => buffer,
      getCommentStringsForBufferPosition: () => ({ commentDelimiters: { line: "# " } }),
      scopeDescriptorForBufferPosition() {
        probes++;
        return { getScopeChain: () => "comment.line" };
      },
    };
    try {
      const result = await syntax.legacy(
        context,
        { cursor: new Point(0, 0) },
        {
          signal: new AbortController().signal,
          async emit({ field, records }) {
            assert.equal(field, "markers");
            packets.push(records);
            const seen = probes;
            assert.equal(seen, packets.flat().length);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(probes, seen);
          },
        },
      );
      assert.deepEqual(result, { comment: "#" });
      assert.deepEqual(
        packets.map((packet) => packet.length),
        [256, 256, 58],
      );
      assert.deepEqual(packets.flat(), legacy.collect(context, "#", false).markers);
    } finally {
      buffer.destroy();
    }
  });

  it("finds a split comment opener and a typed marker past the native search limit", async () => {
    const seed = new TextBuffer({ text: " ".repeat(1024) });
    let spaces = seed.getTextSnapshot();
    seed.destroy();
    // Double shared branches, keeping a single 1 KiB backing string.
    while (spaces.length < 8 * 1024 * 1024)
      spaces = spaces.replace(spaces.length, spaces.length, spaces);
    const start = spaces.length - 1;
    let source = spaces.replace(start, spaces.length, "//");
    source = source.replace(source.length, source.length, spaces.subtext(0, 65536));
    source = source.replace(source.length, source.length, "%%% [markdown] Title");
    let largestRead = 0;
    const snapshot = {
      length: source.length,
      lineStart: (row) => source.lineStart(row),
      positionAt: (offset) => source.positionAt(offset),
      reader(size) {
        largestRead = Math.max(largestRead, size);
        return source.reader(size);
      },
      slice(from, to) {
        if (to - from > 32768) throw new Error("Unbounded source read");
        largestRead = Math.max(largestRead, to - from);
        return source.slice(from, to);
      },
    };
    const buffer = {
      getTextSnapshot: () => snapshot,
      lineLengthForRow: () => snapshot.length,
    };
    const context = {
      getBuffer: () => buffer,
      getCommentStringsForBufferPosition(position) {
        assert.deepEqual(position, new Point(0, start));
        return { commentDelimiters: { line: "// " } };
      },
      scopeDescriptorForBufferPosition: () => ({ getScopeChain: () => "comment.line" }),
    };
    const markers = [];
    await syntax.legacy(
      context,
      { cursor: new Point(0, 0), fragment: false },
      {
        signal: new AbortController().signal,
        emit({ records }) {
          markers.push(...records);
        },
      },
    );
    assert.deepEqual(markers, [
      {
        start: new Point(0, start),
        end: new Point(0, source.length - " Title".length),
        cellType: "markdown",
      },
    ]);
    assert.ok(largestRead <= 32768);
  });

  it("preserves percent comment openers, exported prompt spans and syntax exclusions", () => {
    const gap = " ".repeat(8192);
    const buffer = new TextBuffer({
      text: ["%%% [raw]", "%" + gap + "<markdown>", "% In1]", "% In[23]", '"<md>"'].join("\n"),
    });
    const context = {
      getBuffer: () => buffer,
      scopeDescriptorForBufferPosition: ({ row }) => ({
        getScopeChain: () => (row === 4 ? "string" : "comment.line"),
      }),
    };
    try {
      const { markers } = legacy.collect(context, "%", false);
      assert.deepEqual(
        markers.map(({ start, end, cellType }) => [start.row, start.column, end.column, cellType]),
        [
          [0, 0, 9, "raw"],
          [1, 1, gap.length + 11, "markdown"],
          [2, 1, 6, "code"],
          [3, 1, 8, "code"],
        ],
      );
    } finally {
      buffer.destroy();
    }
  });

  it("keeps Unicode indentation, blank-row fallback and long fragment magic names", () => {
    const buffer = new TextBuffer({
      text: "\t \r\n\u2002%%" + "x-".repeat(4097) + " --arg\r\nbody",
    });
    const context = { getBuffer: () => buffer };
    try {
      assert.equal(legacy.commentColumn(buffer, new Point(0, 1)), 1);
      assert.equal(legacy.commentColumn(buffer, new Point(1, 0)), 1);
      const { magics } = legacy.collect(context, "#", true);
      assert.deepEqual(
        magics.map(({ start, bodyStart }) => [start.row, bodyStart.row]),
        [[1, 2]],
      );
      buffer.insert([1, 8197], ".");
      assert.deepEqual(legacy.collect(context, "#", true).magics, []);
    } finally {
      buffer.destroy();
    }
  });
});
