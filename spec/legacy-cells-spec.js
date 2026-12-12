const { Point, TextBuffer } = require("lumine");
const legacy = require("../lib/legacy-cells");
const syntax = require("../lib/syntax-index");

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
        expect(position).toEqual(new Point(0, start));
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
    expect(markers).toEqual([
      {
        start: new Point(0, start),
        end: new Point(0, source.length - " Title".length),
        cellType: "markdown",
      },
    ]);
    expect(largestRead).toBeLessThanOrEqual(32768);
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
      expect(
        markers.map(({ start, end, cellType }) => [start.row, start.column, end.column, cellType]),
      ).toEqual([
        [0, 0, 9, "raw"],
        [1, 1, gap.length + 11, "markdown"],
        [2, 1, 6, "code"],
        [3, 1, 8, "code"],
      ]);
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
      expect(legacy.commentColumn(buffer, new Point(0, 1))).toBe(1);
      expect(legacy.commentColumn(buffer, new Point(1, 0))).toBe(1);
      const { magics } = legacy.collect(context, "#", true);
      expect(magics.map(({ start, bodyStart }) => [start.row, bodyStart.row])).toEqual([[1, 2]]);
      buffer.insert([1, 8197], ".");
      expect(legacy.collect(context, "#", true).magics).toEqual([]);
    } finally {
      buffer.destroy();
    }
  });
});
