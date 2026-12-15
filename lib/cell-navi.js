const { Point, Range } = require("lumine");
const cells = require("./cells");

// Geometry comes from the same settled index as execution. Source-file
// navigation never rediscovers markers inside strings or foreign cell bodies.
async function structure(editor) {
  const index = await cells.refreshIndex(editor);
  return index?.comment && index.entries.length ? index : null;
}
function headerRow(entry) {
  return entry.marker?.start.row ?? 0;
}
function findCell(entries, row) {
  let low = 0,
    high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (headerRow(entries[middle]) <= row) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}
function selectedRange(editor, entries) {
  const selection = editor.getSelectedBufferRange();
  const first = findCell(entries, selection.start.row);
  const end =
    selection.end.column === 0 && !selection.isEmpty() ? selection.end.row - 1 : selection.end.row;
  const last = findCell(entries, end);
  return { first, last, range: new Range([headerRow(entries[first]), 0], entries[last].end) };
}
function reverseSelect(editor, range) {
  return editor.setSelectedBufferRange(range, { reversed: true });
}
async function selectCell(editor) {
  const index = await structure(editor);
  if (index) return reverseSelect(editor, selectedRange(editor, index.entries).range);
}
async function selectDown(editor) {
  const index = await structure(editor);
  if (!index) return;
  const { range, last } = selectedRange(editor, index.entries);
  return editor.setSelectedBufferRange([range.start, index.entries[last + 1]?.end ?? range.end]);
}
async function selectUp(editor) {
  const index = await structure(editor);
  if (!index) return;
  const { first, range } = selectedRange(editor, index.entries);
  const previous = index.entries[Math.max(0, first - 1)];
  return reverseSelect(editor, [[headerRow(previous), 0], range.end]);
}
async function adjacentCell(editor, position, direction) {
  const index = await structure(editor);
  if (!index) return null;
  return index.entries[findCell(index.entries, position.row) + direction] ?? null;
}
async function navigate(editor, direction) {
  const target = await adjacentCell(editor, editor.getCursorBufferPosition(), direction);
  if (target) return editor.setCursorBufferPosition(target.start, { mode: "zone" });
}
function cellSource(buffer, entry, comment) {
  const row = headerRow(entry);
  const source = buffer.getTextSnapshotInRange([[row, 0], entry.range.end]);
  // A marker on the last row has no newline separating it from its empty body.
  if (entry.marker && row === entry.start.row)
    return source.replace(source.length, source.length, "\n");
  if (comment && !entry.marker) return source.replace(0, 0, comment + " %%\n");
  return source;
}
function normalizedPositions(source, start, end) {
  const read = source.reader(4096);
  const newline = /\n|\r(?!\n)/g;
  let offset = 0;
  let row = 0;
  let column = 0;
  const advance = (target) => {
    while (offset < target) {
      const part = read(offset);
      const length = Math.min(target - offset, part.length);
      newline.lastIndex = 0;
      let lineStart = 0;
      for (let match; (match = newline.exec(part)) && match.index < length;) {
        const next = match.index + 1;
        // A CRLF split between reads finishes on the next read's LF.
        if (match[0] === "\r" && next === part.length && source.charCodeAt(offset + next) === 10)
          break;
        row++;
        column = 0;
        lineStart = next;
      }
      column += length - lineStart;
      offset += length;
    }
    return new Point(row, column);
  };
  return [advance(start), advance(end)];
}
async function move(editor, direction) {
  const index = await structure(editor);
  if (!index) return;
  const { entries, comment } = index;
  const { first, last, range } = selectedRange(editor, entries);
  const neighbor = entries[direction < 0 ? first - 1 : last + 1];
  if (!neighbor) return reverseSelect(editor, range);
  const moved = entries.slice(first, last + 1);
  const ordered = direction < 0 ? [...moved, neighbor] : [neighbor, ...moved];
  const start = direction < 0 ? new Point(headerRow(neighbor), 0) : range.start;
  const end = direction < 0 ? range.end : neighbor.end;
  const buffer = editor.getBuffer();
  const parts = ordered.map((entry, order) =>
    cellSource(buffer, entry, order === 0 ? null : comment),
  );
  let text = parts[0];
  for (let index = 1; index < parts.length; index++) {
    text = text.replace(text.length, text.length, "\n");
    text = text.replace(text.length, text.length, parts[index]);
  }
  const movedStart = direction < 0 ? 0 : parts[0].length + 1;
  const movedEnd = direction < 0 ? text.length - parts.at(-1).length - 1 : text.length;
  if (end.isLessThan(buffer.getEndPosition())) text = text.replace(text.length, text.length, "\n");
  // LF and CRLF normalization keeps relative points intact. A lone CR is
  // stored in a row's text and becomes a row break only when normalized.
  const normalizesLoneCR =
    text.hasLoneCarriageReturn &&
    (buffer.getPreferredLineEnding() ||
      buffer.lineEndingForRow(start.row) ||
      buffer.lineEndingForRow(start.row - 1));
  const [from, to] = normalizesLoneCR
    ? normalizedPositions(text, movedStart, movedEnd)
    : [text.positionAt(movedStart), text.positionAt(movedEnd)];
  return editor.transact(() => {
    editor.setTextInBufferRange([start, end], text);
    return reverseSelect(editor, [start.traverse(from), start.traverse(to)]);
  });
}
module.exports = {
  adjacentCell,
  selectCell,
  selectDown,
  selectUp,
  nextCell: (editor) => navigate(editor, 1),
  previousCell: (editor) => navigate(editor, -1),
  moveCellUp: (editor) => move(editor, -1),
  moveCellDown: (editor) => move(editor, 1),
};
