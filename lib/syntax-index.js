const { Point, Range } = require("lumine");
const legacy = require("./legacy-cells");
const INDEX_CHUNK_NODES = 512,
  INDEX_SLICE_MS = 8;
const PACKET_SIZE = 256;
const yieldIndex = () => new Promise((resolve) => setImmediate(resolve));
const point = (position) => new Point(position.row, position.column);

exports.embedded = async function (context, { position }, { signal }) {
  const scope = context
    .scopeDescriptorForBufferPosition(position)
    .getScopesArray()
    .find((scope, i) => i > 0 && scope.startsWith("source."));
  if (!scope) return null;
  let start = position.row,
    end = start,
    steps = 0;
  const embedded = (row) =>
    context.scopeDescriptorForBufferPosition([row, 0]).getScopesArray().includes(scope);
  const yieldIfNeeded = () =>
    ++steps % 64 === 0 ? yieldIndex().then(() => signal.throwIfAborted()) : null;
  while (start > 0 && embedded(start - 1)) {
    start--;
    const pending = yieldIfNeeded();
    if (pending) await pending;
  }
  while (end < context.getLastBufferRow() && embedded(end + 1)) {
    end++;
    const pending = yieldIfNeeded();
    if (pending) await pending;
  }
  return new Range([start, 0], [end + 1, 0]);
};

async function send(data, comment, { signal, emit }) {
  for (const field of ["markers", "magics"])
    for (let start = 0; start < data[field].length; start += PACKET_SIZE) {
      signal.throwIfAborted();
      await emit({ field, records: data[field].slice(start, start + PACKET_SIZE) });
    }
  return { comment };
}

exports.ipython = async function (context, _params, options) {
  const root = context.getRootSyntaxNode();
  if (!root) throw new Error("IPython cell structure is unavailable");
  const result = await collectIPython(context, root.tree, () => !options.signal.aborted);
  if (!result) return null;
  return send(result, "#", options);
};

// Scope probes can dominate a dense file. Pause on elapsed time and on a
// bounded number of steps, including rejected candidates and empty windows.
async function scanLegacy(steps, { signal, emit }) {
  let deadline = performance.now() + 4;
  let count = 0;
  for (;;) {
    signal.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
    if (step.value) await emit({ field: "markers", records: step.value });
    if (++count >= 256 || performance.now() >= deadline) {
      await yieldIndex();
      deadline = performance.now() + 4;
      count = 0;
    }
  }
}

exports.legacy = async function (context, { fragment, cursor }, options) {
  const column = await scanLegacy(legacy.columnSteps(context.getBuffer(), cursor), options);
  options.signal.throwIfAborted();
  const strings = context.getCommentStringsForBufferPosition(new Point(cursor.row, column));
  const delimiters = strings.commentDelimiters;
  const comment =
    (delimiters?.line ?? delimiters?.block?.[0] ?? strings.commentStartString)?.trimEnd() ?? null;
  const data = await scanLegacy(
    legacy.collectSteps(context, comment, fragment, PACKET_SIZE),
    options,
  );
  return send(data, comment, options);
};
function markerType(node) {
  const metadata = node.childForFieldName("metadata")?.text?.replace(/^\[|\]$/g, "");
  if (metadata === "md" || metadata === "markdown") return "markdown";
  return metadata === "raw" ? "raw" : "code";
}
async function collectIPython(editor, tree, isCurrent) {
  const markers = [],
    magics = [];
  const cursor = tree.walk();
  const malformed = tree.rootNode.hasError;
  const addMagic = (node) => {
    const start = point(node.startPosition);
    magics.push({
      start,
      end: point(node.endPosition),
      bodyStart: editor.getBuffer().clipPosition([start.row + 1, 0]),
    });
  };
  let count = 0;
  let sliceStart = performance.now();
  try {
    let hasNode = cursor.gotoFirstChild();
    while (hasNode) {
      // Visit root scaffold cells only. Python bodies, special command nodes
      // inside them and native Python injection trees do not define cell bounds.
      const type = cursor.nodeType;
      if (type === "code_cell" || type === "markdown_cell" || type === "raw_cell") {
        const node = cursor.currentNode;
        const marker = node.childForFieldName("marker");
        if (marker)
          markers.push({
            start: point(marker.startPosition),
            end: point(marker.endPosition),
            cellType: type === "markdown_cell" ? "markdown" : type === "raw_cell" ? "raw" : "code",
          });
        const body = type === "code_cell" ? node.childForFieldName("body") : null;
        if (body?.type === "cell_magic") addMagic(body);
      } else if (type === "cell_marker") {
        // A complete document represents typed markers in their outer cell
        // nodes. Only recovery trees need the metadata fallback.
        markers.push({
          start: point(cursor.startPosition),
          end: point(cursor.endPosition),
          cellType: malformed ? markerType(cursor.currentNode) : "code",
        });
      } else if (type === "cell_magic") {
        // Retain the standalone structural recovery shape too.
        addMagic(cursor.currentNode);
      }
      hasNode = cursor.gotoNextSibling();
      count++;
      if (
        hasNode &&
        (count % INDEX_CHUNK_NODES === 0 ||
          (count % 64 === 0 && performance.now() - sliceStart >= INDEX_SLICE_MS))
      ) {
        await yieldIndex();
        if (!isCurrent()) return null;
        sliceStart = performance.now();
      }
    }
  } finally {
    // Native cursors are GC-owned; the web backend requires explicit release.
    cursor.delete?.();
  }
  return { markers, magics };
}
