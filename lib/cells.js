const { Emitter, Point, Range } = require("lumine");
let legacy;
const getLegacy = () => (legacy ??= require("./legacy-cells"));

const markupGrammars = new Set([
  "source.gfm",
  "source.asciidoc",
  "text.restructuredtext",
  "text.tex.latex.knitr",
  "text.md",
  "source.weave.noweb",
  "source.weave.md",
  "source.weave.latex",
  "source.weave.restructuredtext",
  "source.pweave.noweb",
  "source.pweave.md",
  "source.pweave.latex",
  "source.pweave.restructuredtext",
  "source.dyndoc.md.stata",
  "source.dyndoc.latex.stata",
]);
const indexes = new WeakMap();
const paintedLayers = new WeakMap();
const indexStates = new Set();
const updates = new Emitter();
const INDEX_CHUNK_NODES = 512;
const INDEX_SLICE_MS = 8;

function yieldIndex() {
  return new Promise((resolve) => setImmediate(resolve));
}

function isMultilanguageGrammar(grammar) {
  return markupGrammars.has(grammar?.scopeName);
}
function isFragment(editor) {
  return lumine.textEditors?.roleFor?.(editor) === "fragment";
}
function isIPythonDocument(editor) {
  return editor.getGrammar?.()?.scopeName === "source.python.ipy" && !isFragment(editor);
}
function getEmbeddedScope(editor, position) {
  return editor
    .scopeDescriptorForBufferPosition(position)
    .getScopesArray()
    .find((scope, index) => index > 0 && scope.startsWith("source."));
}
function normalizeString(code) {
  return code ? code.replace(/\r\n|\r/g, "\n") : null;
}
function getTextInRange(editor, start, end) {
  return normalizeString(editor.getTextInBufferRange([start, end]));
}
function getRows(editor, startRow, endRow) {
  return getTextInRange(editor, [startRow, 0], [endRow, Infinity]);
}
function isBlank(editor, row) {
  return editor.getBuffer().isRowBlank(row);
}
function escapeBlankRows(editor, startRow, endRow) {
  while (endRow > startRow && isBlank(editor, endRow)) endRow--;
  return endRow;
}
function getCommentStartString(editor) {
  if (isIPythonDocument(editor)) return "#";
  if (editor.getBuffer?.().getLanguageMode().asynchronousSyntax) {
    const state = stateFor(editor);
    return indexIsCurrent(editor, state) ? state.index.comment : null;
  }
  const cursor = editor.getCursorBufferPosition();
  const column = getLegacy().commentColumn(editor.getBuffer(), cursor);
  const delimiters = editor.getCommentDelimitersForBufferPosition([cursor.row, column]);
  return (delimiters?.line ?? delimiters?.block?.[0])?.trimEnd() ?? null;
}
function stateFor(editor) {
  const buffer = editor.getBuffer();
  let state = indexes.get(buffer);
  if (!state) {
    state = { revision: 0, builtRevision: -1, index: null, promise: null };
    indexes.set(buffer, state);
    const subscription = buffer.onDidChange(() => {
      state.revision++;
      state.legacyProbe = null;
    });
    const languageSubscription = buffer.onDidChangeLanguageMode(() => {
      state.revision++;
      state.index = null;
      state.mode = null;
      state.syntaxToken = null;
      state.backgroundFailure = null;
      const reader = state.reader?.deref();
      if (reader && !reader.isDestroyed?.()) {
        updates.emit("did-update", { editor: reader, breakpoints: [] });
      }
    });
    const destroySubscription = buffer.onDidDestroy?.(() => state.dispose());
    state.dispose = () => {
      subscription.dispose();
      languageSubscription.dispose();
      destroySubscription?.dispose();
      state.disposed = true;
      state.index = null;
      state.tree = null;
      state.mode = null;
      state.backgroundFailure = null;
      state.legacyProbe = null;
      indexes.delete(buffer);
      indexStates.delete(state);
    };
    indexStates.add(state);
  }
  state.reader = new WeakRef(editor);
  return state;
}
function lowerBound(items, position, key = "start") {
  let low = 0,
    high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle][key].isLessThan(position)) low = middle + 1;
    else high = middle;
  }
  return low;
}
async function buildSyntaxIndex(editor, isCurrent) {
  const literal = isIPythonDocument(editor);
  const markers = [],
    magics = [];
  const result = await editor.getBuffer().analyzeSyntax(
    require.resolve("./syntax-index"),
    literal ? "ipython" : "legacy",
    { fragment: isFragment(editor), cursor: editor.getCursorBufferPosition() },
    {
      onChunk: ({ field, records }) => {
        const target = field === "markers" ? markers : magics;
        for (const record of records)
          target.push({
            ...record,
            start: Point.fromObject(record.start),
            end: Point.fromObject(record.end),
            ...(record.bodyStart ? { bodyStart: Point.fromObject(record.bodyStart) } : {}),
          });
      },
    },
  );
  if (!result || !isCurrent()) return null;
  let count = 0,
    sliceStart = performance.now();
  const entries = [];
  for (const entry of makeEntries(editor, markers, literal)) {
    entries.push(entry);
    count++;
    if (
      count % INDEX_CHUNK_NODES === 0 ||
      (count % 64 === 0 && performance.now() - sliceStart >= INDEX_SLICE_MS)
    ) {
      await yieldIndex();
      if (!isCurrent()) return null;
      sliceStart = performance.now();
    }
  }
  const index = { markers, entries, magics, literal, comment: result.comment };
  bindMagicExtents(index);
  return index;
}
function* makeEntries(editor, markers, literal) {
  const buffer = editor.getBuffer(),
    end = buffer.getEndPosition();
  let start = new Point(0, 0),
    marker = null;
  const add = (boundary, terminal) => {
    const contentRange = new Range(start, boundary);
    // One newline before the next header separates cells, independently of
    // source newlines. The importer writes that separator explicitly.
    let sourceEnd = boundary;
    if (!terminal && boundary.row > start.row && boundary.column === 0) {
      sourceEnd = new Point(boundary.row - 1, buffer.lineLengthForRow(boundary.row - 1));
    }
    if (marker || !contentRange.isEmpty())
      return {
        start,
        end: boundary,
        contentRange,
        range: new Range(start, sourceEnd),
        cellType: marker?.cellType ?? "code",
        marker,
        literal,
      };
  };
  for (const next of markers) {
    const entry = add(next.start, false);
    if (entry) yield entry;
    marker = next;
    start = new Point(Math.min(next.start.row + 1, end.row), 0);
    if (next.start.row === end.row) start = end;
  }
  const entry = add(end, true);
  if (entry) yield entry;
}
function bindMagicExtents(index) {
  for (const magic of index.magics) {
    const entry = entryAt(index, magic.start);
    if (entry) magic.end = entry.range.end.copy();
  }
}
function buildLegacyIndex(editor) {
  const comment = getCommentStartString(editor);
  const { markers, magics } = getLegacy().collect(editor, comment, isFragment(editor));
  const index = {
    markers,
    entries: [...makeEntries(editor, markers, false)],
    magics,
    literal: false,
    comment,
  };
  bindMagicExtents(index);
  return index;
}
function indexIsCurrent(editor, state) {
  const mode = editor.getBuffer().getLanguageMode();
  return (
    state.index &&
    state.builtRevision === state.revision &&
    state.mode === mode &&
    state.fragment === isFragment(editor) &&
    state.syntaxToken != null &&
    state.syntaxToken === editor.getBuffer().getSyntaxSnapshotToken()
  );
}
function indexAttempt(editor, state) {
  const mode = editor.getBuffer().getLanguageMode();
  return {
    revision: state.revision,
    mode,
    epoch: mode.getSyntaxRequestEpoch?.() ?? mode.getSyntaxGeneration?.(),
    fragment: isFragment(editor),
  };
}
function sameIndexAttempt(a, b) {
  return (
    a &&
    b &&
    a.revision === b.revision &&
    a.mode === b.mode &&
    a.epoch === b.epoch &&
    a.fragment === b.fragment
  );
}
async function scanLegacyMarkerCandidates(snapshot, isCurrent) {
  await yieldIndex();
  const { markerCandidate, markerOverlap } = getLegacy();
  let tail = "",
    started = performance.now();
  for (const chunk of snapshot.chunks()) {
    if (!isCurrent()) return false;
    // Keep just enough context to recognize a marker crossing two pieces.
    if (
      markerCandidate.test(chunk) ||
      (tail && markerCandidate.test(tail + chunk.slice(0, markerOverlap)))
    )
      return true;
    tail =
      chunk.length >= markerOverlap
        ? chunk.slice(-markerOverlap)
        : (tail + chunk).slice(-markerOverlap);
    if (performance.now() - started >= INDEX_SLICE_MS) {
      await yieldIndex();
      started = performance.now();
    }
  }
  return false;
}

function hasLegacyMarkerCandidates(buffer, state) {
  const snapshot = buffer.getTextSnapshot();
  if (state.legacyProbe?.snapshot !== snapshot) {
    state.legacyProbe = {
      snapshot,
      result: scanLegacyMarkerCandidates(
        snapshot,
        () => !state.disposed && buffer.getTextSnapshot() === snapshot,
      ),
    };
  }
  return state.legacyProbe.result;
}

async function refreshIndex(editor, { background = false, markersOnly = false, canStart } = {}) {
  if (!editor || editor.isDestroyed?.() || editor.getGrammar() === lumine.grammars.nullGrammar)
    return null;
  const state = stateFor(editor),
    attempt = indexAttempt(editor, state);
  if (background && sameIndexAttempt(state.backgroundFailure, attempt)) return null;
  try {
    if (
      markersOnly &&
      attempt.mode.asynchronousSyntax &&
      !isIPythonDocument(editor) &&
      !indexIsCurrent(editor, state)
    ) {
      if (attempt.fragment || !(await hasLegacyMarkerCandidates(editor.getBuffer(), state)))
        return null;
      if (editor.isDestroyed?.() || !sameIndexAttempt(attempt, indexAttempt(editor, state)))
        return null;
    }
    if (canStart && !canStart()) return null;
    return await refreshIndexImpl(editor);
  } catch (error) {
    if (!background) throw error;
    if (
      !state.disposed &&
      !editor.isDestroyed?.() &&
      error.name !== "AbortError" &&
      sameIndexAttempt(attempt, indexAttempt(editor, state))
    ) {
      if (!sameIndexAttempt(state.backgroundFailure, attempt))
        console.error("Unable to update cell index", error);
      state.backgroundFailure = attempt;
    }
    return null;
  }
}
async function refreshIndexImpl(editor) {
  if (!editor || editor.isDestroyed?.()) return null;
  const state = stateFor(editor);
  if (indexIsCurrent(editor, state)) return state.index;
  state.reader = new WeakRef(editor);
  if (state.promise) return state.promise;
  state.promise = (async () => {
    while (!state.disposed) {
      if (editor.isDestroyed?.()) editor = state.reader.deref();
      if (!editor || editor.isDestroyed?.() || editor.getGrammar() === lumine.grammars.nullGrammar)
        return null;
      const revision = state.revision,
        mode = editor.getBuffer().getLanguageMode();
      const fragment = isFragment(editor);
      const settled = await editor.whenGrammarSettled();
      if (state.disposed) return null;
      if (editor.isDestroyed?.()) continue;
      if (revision !== state.revision || mode !== editor.getBuffer().getLanguageMode()) continue;
      if (!settled) return null;
      const syntaxToken = editor.getBuffer().getSyntaxSnapshotToken();
      const isCurrent = () =>
        !editor.isDestroyed?.() &&
        !state.disposed &&
        revision === state.revision &&
        mode === editor.getBuffer().getLanguageMode() &&
        fragment === isFragment(editor) &&
        syntaxToken === editor.getBuffer().getSyntaxSnapshotToken();
      // A synchronous geometry query may have built the legacy index while
      // the background reader was waiting for this same grammar to settle.
      const index = indexIsCurrent(editor, state)
        ? state.index
        : isIPythonDocument(editor) || mode.asynchronousSyntax
          ? await buildSyntaxIndex(editor, isCurrent)
          : buildLegacyIndex(editor);
      if (!index || !isCurrent()) continue;
      state.index = index;
      state.backgroundFailure = null;
      state.builtRevision = revision;
      state.mode = mode;
      state.syntaxToken = syntaxToken;
      state.fragment = fragment;
      updates.emit("did-update", {
        editor,
        get breakpoints() {
          return index.markers.map((marker) => marker.start.copy());
        },
      });
      return index;
    }
    return null;
  })().finally(() => {
    state.promise = null;
  });
  return state.promise;
}
function getMarkerIndex(editor, { markersOnly = false, canStart } = {}) {
  if (!editor || editor.isDestroyed?.() || editor.getGrammar() === lumine.grammars.nullGrammar)
    return null;
  const state = stateFor(editor);
  if (indexIsCurrent(editor, state)) return state.index;
  const buffer = editor.getBuffer();
  if (isIPythonDocument(editor) || buffer.getLanguageMode().asynchronousSyntax) {
    const layer = buffer.cellMarkerLayer;
    void refreshIndex(editor, {
      background: true,
      markersOnly,
      canStart: markersOnly
        ? () => buffer.cellMarkerLayer === layer && (canStart?.() ?? true)
        : canStart,
    });
    return null;
  }
  state.index = buildLegacyIndex(editor);
  state.builtRevision = state.revision;
  state.mode = editor.getBuffer().getLanguageMode();
  state.syntaxToken = editor.getBuffer().getSyntaxSnapshotToken();
  state.fragment = isFragment(editor);
  return state.index;
}
function entryAt(index, position) {
  const marker = index.markers[lowerBound(index.markers, new Point(position.row, 0))];
  if (marker?.start.row === position.row) {
    const at = lowerBound(index.entries, new Point(position.row + 1, 0));
    return index.entries[Math.min(at, index.entries.length - 1)] ?? null;
  }
  const at = lowerBound(index.entries, position);
  if (index.entries[at]?.start.isEqual(position)) return index.entries[at];
  return index.entries[Math.max(0, at - 1)] ?? null;
}
function getCell(editor, position = editor?.getCursorBufferPosition()) {
  const index = getMarkerIndex(editor);
  if (!index) return null;
  const rowEnd = new Point(position.row, editor.getBuffer().lineLengthForRow(position.row));
  return entryAt(index, rowEnd)?.contentRange.copy() ?? null;
}
function getCurrentCell(editor, position = editor.getCursorBufferPosition()) {
  if (isMultilanguageGrammar(editor.getGrammar())) {
    if (editor.getBuffer().getLanguageMode().asynchronousSyntax) {
      const revision = editor.getBuffer().getTextRevision();
      const mode = editor.getBuffer().getLanguageMode();
      return editor
        .analyzeSyntax(require.resolve("./syntax-index"), "embedded", { position })
        .then((range) => {
          if (
            editor.isDestroyed() ||
            editor.getBuffer().getTextRevision() !== revision ||
            editor.getBuffer().getLanguageMode() !== mode
          )
            return null;
          return range ? Range.fromObject(range) : getCell(editor, position);
        });
    }
    const scope = getEmbeddedScope(editor, position);
    if (scope) {
      let { row: start } = position,
        end = start;
      const embedded = (row) =>
        editor.scopeDescriptorForBufferPosition([row, 0]).getScopesArray().includes(scope);
      while (start > 0 && embedded(start - 1)) start--;
      while (end < editor.getLastBufferRow() && embedded(end + 1)) end++;
      return new Range([start, 0], [end + 1, 0]);
    }
  }
  return getCell(editor, position);
}
function getBreakpoints(editor, options) {
  const index = getMarkerIndex(editor, options);
  return index
    ? [...index.markers.map((marker) => marker.start.copy()), editor.getBuffer().getEndPosition()]
    : [];
}
function getCells(editor) {
  return getMarkerIndex(editor)?.entries.map((entry) => entry.contentRange.copy()) ?? [];
}
function uncomment(comment, text) {
  if (!comment) return text;
  const source = text
    .split("\n")
    .map((line) => (line.startsWith(comment) ? line.slice(comment.length) : line))
    .join("\n");
  const indents = source.match(/^[ \t]*(?=\S)/gm);
  const indent = indents
    ? indents.reduce((minimum, value) => Math.min(minimum, value.length), Infinity)
    : 0;
  return indent ? source.replace(new RegExp("^[ \\t]{" + indent + "}", "gm"), "") : source;
}
function entriesForRange(index, range) {
  if (!range) return index.entries;
  range = Range.fromObject(range);
  if (range.isEmpty()) return [entryAt(index, range.start)].filter(Boolean);
  const first = Math.max(0, lowerBound(index.entries, range.start) - 1),
    entries = [];
  for (let at = first; at < index.entries.length; at++) {
    const entry = index.entries[at];
    if (entry.start.isGreaterThanOrEqual(range.end)) break;
    if (entry.end.isGreaterThan(range.start)) entries.push(entry);
  }
  return entries;
}
function describe(editor, index, requestedRange) {
  const selection = requestedRange ? Range.fromObject(requestedRange) : null;
  // Keep the immutable piece tree, not a materialized document string. A
  // descriptor's lazy source belongs to this revision even after later edits.
  const buffer = editor.getBuffer();
  const text = buffer.getTextSnapshot();
  const { comment } = index;
  return entriesForRange(index, selection)
    .map((entry) => {
      const start =
        selection && !selection.isEmpty() && selection.start.isGreaterThan(entry.range.start)
          ? selection.start
          : entry.range.start;
      const end =
        selection && !selection.isEmpty() && selection.end.isLessThan(entry.range.end)
          ? selection.end
          : entry.range.end;
      if (start.isGreaterThan(end)) return null;
      const range = new Range(start.copy(), end.copy());
      const sourceStart = buffer.characterIndexForPosition(range.start);
      const sourceEnd = buffer.characterIndexForPosition(range.end);
      let source;
      return {
        range,
        cellType: entry.cellType,
        get source() {
          if (source === undefined) {
            source = text.slice(sourceStart, sourceEnd);
            if (!entry.literal) {
              source = source.replace(/\r\n|\r/g, "\n");
              if (entry.cellType !== "code") source = uncomment(comment, source);
            }
          }
          return source;
        },
      };
    })
    .filter(Boolean);
}
async function getCellDescriptors(editor, requestedRange) {
  if (!editor || editor.isDestroyed?.()) return [];
  const selection = requestedRange ? Range.fromObject(requestedRange).copy() : null;
  const revision = stateFor(editor).revision;
  const index = await settledIndex(editor);
  if (!index || editor.isDestroyed?.()) return [];
  if (selection && stateFor(editor).revision !== revision) return [];
  return describe(editor, index, selection);
}
async function settledIndex(editor) {
  while (editor && !editor.isDestroyed?.()) {
    const index = await refreshIndex(editor);
    if (!index) return null;
    const state = stateFor(editor);
    if (state.index === index && indexIsCurrent(editor, state)) return index;
  }
  return null;
}
function magicAt(index, position) {
  const at = lowerBound(index.magics, position);
  const magic = index.magics[at]?.start.isEqual(position) ? index.magics[at] : index.magics[at - 1];
  return magic?.end.isGreaterThan(position) ? magic : null;
}
async function getExecutionBlocks(editor, requestedRange) {
  if (!editor || editor.isDestroyed?.()) return [];
  let selection = requestedRange ? Range.fromObject(requestedRange).copy() : null;
  const revision = stateFor(editor).revision;
  const index = await settledIndex(editor);
  if (!index || editor.isDestroyed?.()) return [];
  if (selection && stateFor(editor).revision !== revision) return [];
  if (selection?.isEmpty()) {
    const magic = magicAt(index, selection.start);
    if (magic) selection = new Range(magic.start, magic.end);
  }
  const descriptors = describe(editor, index, selection);
  const blocks = [];
  for (const descriptor of descriptors) {
    const { range, cellType } = descriptor;
    const entry = entryAt(index, range.start);
    const whole = !selection || range.isEqual(entry.range);
    let magic = !whole && cellType === "code" ? magicAt(index, range.start) : null;
    if (!magic && !whole && cellType === "code") {
      const next = index.magics[lowerBound(index.magics, range.start)];
      if (next?.start.isLessThan(range.end)) magic = next;
    }
    let source;
    if (magic) {
      const bodyStart = range.start.isGreaterThan(magic.bodyStart) ? range.start : magic.bodyStart;
      const requestedEnd = range.end.isLessThan(magic.end) ? range.end : magic.end;
      const bodyEnd = requestedEnd.isGreaterThan(bodyStart) ? requestedEnd : bodyStart;
      const header = editor.getTextInBufferRange([magic.start, magic.bodyStart]);
      const body = bodyEnd.isGreaterThan(bodyStart)
        ? editor.getTextInBufferRange([bodyStart, bodyEnd])
        : "";
      source = (header + body).replace(/\r\n|\r/g, "\n");
    } else {
      source = descriptor.source;
      if (entry.literal) source = source.replace(/\r\n|\r/g, "\n");
    }
    if (!/\S/.test(source)) continue;
    let lastRow =
      range.end.row - (range.end.column === 0 && range.end.row > range.start.row ? 1 : 0);
    lastRow = escapeBlankRows(editor, range.start.row, lastRow);
    blocks.push({ code: source, row: lastRow, cellType });
  }
  return blocks;
}
function adjustCellFoldRange(editor, range) {
  const startRow = range.start.row > 0 ? range.start.row - 1 : 0;
  const endRow = range.end.row === editor.getLastBufferRow() ? range.end.row : range.end.row - 1;
  return new Range(
    [startRow, editor.getBuffer().lineLengthForRow(startRow)],
    [endRow, editor.getBuffer().lineLengthForRow(endRow)],
  );
}
async function foldCurrentCell(editor) {
  if (!(await refreshIndex(editor)) || editor.isDestroyed?.()) return;
  const cell = await getCurrentCell(editor);
  if (!cell) return;
  editor.setSelectedBufferRange(adjustCellFoldRange(editor, cell));
  editor.getSelections()[0].fold();
}
async function foldAllButCurrentCell(editor) {
  if (!(await refreshIndex(editor)) || editor.isDestroyed?.()) return;
  const selections = editor.getSelectedBufferRanges(),
    current = await getCurrentCell(editor);
  if (editor.isDestroyed() || !current) return;
  const ranges = getCells(editor)
    .filter((range) => !range.isEqual(current))
    .map((range) => adjustCellFoldRange(editor, range));
  if (!ranges.length) return;
  editor.setSelectedBufferRanges(ranges);
  editor.getSelections().forEach((selection) => selection.fold());
  editor.setSelectedBufferRanges(selections);
}
function getEscapeBlankRowsEndRow(editor, end) {
  return end.row === editor.getLastBufferRow() ? end.row : end.row - 1;
}
function prepareCellDecoration(editor) {
  // Invalidate the index before the decoration observer reacts to a new mode.
  stateFor(editor);
  if (!editor.buffer.cellMarkerLayer)
    editor.buffer.cellMarkerLayer = editor.buffer.addMarkerLayer({
      role: "jupyter-cells-breakpoints",
    });
  return editor.decorateMarkerLayer(editor.buffer.cellMarkerLayer, {
    type: "line",
    class: "jupyter-cells-breakpoint",
  });
}
function markerKey({ row, column }) {
  return column === 0 ? row : `${row}:${column}`;
}

function reconcileMarkers(buffer, layer, breakpoints) {
  if (!breakpoints.length) {
    if (layer.getMarkerCount()) layer.clear();
    return;
  }
  // Edits already move markers through the buffer's splice index. Match
  // their live positions so inserting rows above a cell keeps its marker.
  const remaining = new Map();
  for (const marker of layer.getMarkers()) {
    if (!marker.isValid()) {
      marker.destroy();
      continue;
    }
    const { start, end } = marker.getRange();
    const key = markerKey(start);
    if (remaining.has(key)) marker.destroy();
    else remaining.set(key, { marker, end });
  }
  for (const position of breakpoints) {
    const key = markerKey(position);
    const existing = remaining.get(key);
    if (existing) {
      remaining.delete(key);
      const { end, marker } = existing;
      if (end.row !== position.row || end.column !== buffer.lineLengthForRow(position.row))
        marker.setRange([position, [position.row, Infinity]]);
    } else {
      layer.markRange([position, [position.row, Infinity]], {
        invalidate: "surround",
        exclusive: true,
      });
    }
  }
  for (const { marker } of remaining.values()) marker.destroy();
}

async function updateCellMarkers(editor, options) {
  const buffer = editor.getBuffer();
  const mode = buffer.getLanguageMode();
  const revision = buffer.getTextRevision();
  const layer = buffer.cellMarkerLayer;
  const canStart = () => buffer.cellMarkerLayer === layer && (options?.canStart?.() ?? true);
  const index = await refreshIndex(editor, {
    ...options,
    markersOnly: options?.background,
    canStart,
  });
  if (
    editor.isDestroyed?.() ||
    !canStart() ||
    buffer.getLanguageMode() !== mode ||
    buffer.getTextRevision() !== revision
  )
    return [];
  const painted = layer && paintedLayers.get(layer);
  if (painted && painted.index === index && layer.getMarkerCount() === painted.breakpoints.length)
    return painted.breakpoints;
  const breakpoints = index?.markers.map((marker) => marker.start.copy()) ?? [];
  if (layer) {
    buffer.batchMarkerLayerUpdates(() => reconcileMarkers(buffer, layer, breakpoints));
    paintedLayers.set(layer, { index, breakpoints });
  }
  return breakpoints;
}
function destroyCellMarkers(editor) {
  const layer = editor.buffer.cellMarkerLayer;
  if (!layer) return;
  delete editor.buffer.cellMarkerLayer;
  paintedLayers.delete(layer);
  layer.destroy();
}
module.exports = {
  dispose() {
    for (const state of [...indexStates]) state.dispose();
  },
  isMultilanguageGrammar,
  isIPythonDocument,
  getEmbeddedScope,
  normalizeString,
  getTextInRange,
  getRows,
  get isComment() {
    return getLegacy().isComment;
  },
  isBlank,
  escapeBlankRows,
  getCommentStartString,
  getMarkerIndex,
  refreshIndex,
  getCellDescriptors,
  getExecutionBlocks,
  getBreakpoints,
  getCell,
  getCurrentCell,
  getCells,
  foldCurrentCell,
  foldAllButCurrentCell,
  getEscapeBlankRowsEndRow,
  prepareCellDecoration,
  updateCellMarkers,
  destroyCellMarkers,
  onDidUpdate: (fn) => updates.on("did-update", fn),
};
