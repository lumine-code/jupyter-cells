// Shared by renderer-owned grammars and syntax workers. Read the immutable
// snapshot in bounded windows, including when a single row spans many pieces.
const { Point } = require("lumine");

const WINDOW = 16384;
const METADATA = /^(?:\[(md|markdown|raw)\]|(md|markdown))(?=[\t \r\n]|$)/;
const EXPORTED = /<(codecell|md|markdown)>|In(?=\[|\]|[0-9 ])/;
const markerCandidate = new RegExp("%%|" + EXPORTED.source);
const markerOverlap = "<markdown>".length - 1;

function scanner(source, signal) {
  const read = source.reader(4096);
  return (start, pattern, end = source.length) => {
    while (start < end) {
      signal?.throwIfAborted();
      const part = read(start);
      const index = part.search(pattern);
      if (index >= 0) return Math.min(start + index, end);
      start += part.length;
    }
    return end;
  };
}

function commentColumn(buffer, cursor, signal) {
  const source = buffer.getTextSnapshot();
  const start = source.lineStart(cursor.row);
  const end = start + buffer.lineLengthForRow(cursor.row);
  const find = scanner(source, signal);
  const first = find(start, /\S/, end);
  return first === end ? cursor.column : first - start;
}

function fragmentMagics(buffer, source, find) {
  const first = find(0, /\S/);
  if (source.slice(first, first + 2) !== "%%") return [];
  const name = first + 2;
  const end = source.slice(name, name + 1) === "!" ? name + 1 : find(name, /[^\w-]/);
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

function percentMarker(source, find, offset) {
  const run = find(offset, /[^\t ]/);
  if (source.slice(run, run + 2) !== "%%") return null;
  const end = find(run + 2, /[^%]/);
  const start = find(end, /[^\t ]/);
  if (start > end) {
    // Include a delimiter after the longest metadata token to reject title prefixes.
    const metadata = METADATA.exec(source.slice(start, start + "[markdown] ".length));
    if (metadata) return { end: start + metadata[0].length, type: metadata[1] ?? metadata[2] };
  }
  return { end };
}

function exportedMarker(source, find, start) {
  const token = EXPORTED.exec(source.slice(start, start + markerOverlap + 1));
  if (!token || token.index !== 0) return null;
  if (token[1]) return { end: start + token[0].length, type: token[1] };
  // Older notebooks also use In1] without the opening bracket.
  const close = find(start + 2, /[^[0-9 ]/);
  return source.slice(close, close + 1) === "]" ? { end: close + 1 } : null;
}

// Exported prompts and tags include preceding ASCII spaces in the match.
// Check blocks so a long gap does not require one tree lookup per character.
function exportedStart(source, start, minimum, signal) {
  while (start > minimum) {
    signal?.throwIfAborted();
    const offset = Math.max(minimum, start - 4096);
    const text = source.slice(offset, start);
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] !== " ") return offset + i + 1;
    }
    start = offset;
  }
  return start;
}

function collect(editor, comment, fragment, signal) {
  const buffer = editor.getBuffer();
  const source = buffer.getTextSnapshot();
  const find = scanner(source, signal);
  if (fragment) return { markers: [], magics: fragmentMagics(buffer, source, find) };
  const markers = [];
  if (!comment) return { markers, magics: [] };

  // Search for finite prefixes. Runs of whitespace, percent signs and prompt
  // digits have no length limit and are consumed separately across windows.
  const prefix = new RegExp(RegExp.escape(comment) + "(?=[\\t %])|" + EXPORTED.source, "g");
  const overlap = Math.max(comment.length, markerOverlap);
  let previousEnd = 0;
  for (let offset = 0; offset < source.length;) {
    signal?.throwIfAborted();
    const limit = Math.min(offset + WINDOW, source.length);
    const text = source.slice(offset, limit + overlap);
    prefix.lastIndex = 0;
    for (let match; (match = prefix.exec(text)) && offset + match.index < limit;) {
      let start = offset + match.index;
      let marker =
        match[0] === comment ? percentMarker(source, find, offset + prefix.lastIndex) : null;
      if (!marker) {
        marker = exportedMarker(source, find, start);
        if (!marker) {
          // A repeated opener can itself overlap the next valid opener.
          prefix.lastIndex = match.index + 1;
          continue;
        }
        start = exportedStart(source, start, previousEnd, signal);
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
    }
    offset = Math.max(limit, previousEnd);
  }
  return { markers, magics: [] };
}

module.exports = { collect, commentColumn, isComment, markerCandidate, markerOverlap };
