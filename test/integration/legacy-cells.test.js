const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point, TextBuffer } = require("lumine");
const legacy = require("../../lib/legacy-cells");
const syntax = require("../../lib/syntax-index");

describe("bounded cell marker reads", () => {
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
