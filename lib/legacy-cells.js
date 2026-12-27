// Shared by renderer-owned grammars and syntax workers. Read the immutable
// snapshot in bounded windows, including when a single row spans many pieces.
const { Point } = require("lumine");

const WINDOW = 16384;
const METADATA = /^(?:\[(md|markdown|raw)\]|(md|markdown))(?=[\t \r\n]|$)/;
const EXPORTED = /<(codecell|md|markdown)>|In(?=\[|\]|[0-9 ])/;
const markerCandidate = new RegExp("%%|" + EXPORTED.source);
const markerOverlap = "<markdown>".length - 1;

// A bare yield marks a safe pause, even if a long run has not produced a
// marker. Renderer callers drain these steps synchronously. A worker can
// give other requests a turn without losing the scanner or regexp offsets.
function scanner(source) {
  const read = source.reader(4096);
  return function* find(start, pattern, end = source.length) {
    while (start < end) {
      const part = read(start);
      const index = part.search(pattern);
      if (index >= 0) return Math.min(start + index, end);
      start += part.length;
      if (start < end) yield;
    }
    return end;
  };
}

function* columnSteps(buffer, cursor) {
  const source = buffer.getTextSnapshot();
  const start = source.lineStart(cursor.row);
  const end = start + buffer.lineLengthForRow(cursor.row);
  const find = scanner(source);
  const first = yield* find(start, /\S/, end);
  return first === end ? cursor.column : first - start;
}

function* fragmentMagics(buffer, source, find) {
  const first = yield* find(0, /\S/);
  if (source.slice(first, first + 2) !== "%%") return [];
  const name = first + 2;
  const end = source.slice(name, name + 1) === "!" ? name + 1 : yield* find(name, /[^\w-]/);
  if (end === name || (end < source.length && !/\s/.test(source.slice(end, end + 1)))) return [];
  const { row } = source.positionAt(first);
  return [
    {
      start: new Point(row, 0),
      end: buffer.getEndPosition(),
      bodyStart: buffer.clipPosition([row + 1, 0]),
    },
  ];
}

function isComment(editor, position) {
  return editor.scopeDescriptorForBufferPosition(position).getScopeChain().includes("comment.line");
}

function* percentMarker(source, find, offset) {
  const run = yield* find(offset, /[^\t ]/);
  if (source.slice(run, run + 2) !== "%%") return null;
  const end = yield* find(run + 2, /[^%]/);
  const start = yield* find(end, /[^\t ]/);
  if (start > end) {
    // Include a delimiter after the longest metadata token to reject title prefixes.
    const metadata = METADATA.exec(source.slice(start, start + "[markdown] ".length));
    if (metadata) return { end: start + metadata[0].length, type: metadata[1] ?? metadata[2] };
  }
  return { end };
}

function* exportedMarker(source, find, start) {
  const token = EXPORTED.exec(source.slice(start, start + markerOverlap + 1));
  if (!token || token.index !== 0) return null;
  if (token[1]) return { end: start + token[0].length, type: token[1] };
  // Older notebooks also use In1] without the opening bracket.
  const close = yield* find(start + 2, /[^[0-9 ]/);
  return source.slice(close, close + 1) === "]" ? { end: close + 1 } : null;
}

// Exported prompts and tags include preceding ASCII spaces in the match.
// Check blocks so a long gap does not require one tree lookup per character.
function* exportedStart(source, start, minimum) {
  while (start > minimum) {
    const offset = Math.max(minimum, start - 4096);
    const text = source.slice(offset, start);
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] !== " ") return offset + i + 1;
    }
    start = offset;
    if (start > minimum) yield;
  }
  return start;
}

function* collectSteps(editor, comment, fragment, packetSize = Infinity) {
  const buffer = editor.getBuffer();
  const source = buffer.getTextSnapshot();
  const find = scanner(source);
  if (fragment) return { markers: [], magics: yield* fragmentMagics(buffer, source, find) };
  let markers = [];
  if (!comment) return { markers, magics: [] };

  // Search for finite prefixes. Runs of whitespace, percent signs and prompt
  // digits have no length limit and are consumed separately across windows.
  const prefix = new RegExp(RegExp.escape(comment) + "(?=[\\t %])|" + EXPORTED.source, "g");
  const overlap = Math.max(comment.length, markerOverlap);
  let previousEnd = 0;
  for (let offset = 0; offset < source.length;) {
    if (offset > 0) yield;
    const limit = Math.min(offset + WINDOW, source.length);
    const text = source.slice(offset, limit + overlap);
    prefix.lastIndex = 0;
    for (let match; (match = prefix.exec(text)) && offset + match.index < limit;) {
      yield;
      let start = offset + match.index;
      let marker =
        match[0] === comment ? yield* percentMarker(source, find, offset + prefix.lastIndex) : null;
      if (!marker) {
        marker = yield* exportedMarker(source, find, start);
        if (!marker) {
          // A repeated opener can itself overlap the next valid opener.
          prefix.lastIndex = match.index + 1;
          continue;
        }
        start = yield* exportedStart(source, start, previousEnd);
      }
      const { end, type } = marker;
      previousEnd = end;
      prefix.lastIndex = end - offset;
      const position = Point.fromObject(source.positionAt(start));
      if (!isComment(editor, position)) continue;
      markers.push({
        start: position,
        end: Point.fromObject(source.positionAt(end)),
        cellType:
          type === "md" || type === "markdown" ? "markdown" : type === "raw" ? "raw" : "code",
      });
      if (markers.length === packetSize) {
        yield markers;
        markers = [];
      }
    }
    offset = Math.max(limit, previousEnd);
  }
  return { markers, magics: [] };
}

function finish(steps, signal) {
  for (;;) {
    signal?.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
  }
}

function collect(editor, comment, fragment, signal) {
  return finish(collectSteps(editor, comment, fragment), signal);
}

function commentColumn(buffer, cursor, signal) {
  return finish(columnSteps(buffer, cursor), signal);
}

module.exports = {
  collect,
  collectSteps,
  commentColumn,
  columnSteps,
  isComment,
  markerCandidate,
  markerOverlap,
};
