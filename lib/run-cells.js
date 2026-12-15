const { Point, Range } = require("lumine");
const cells = require("./cells");
const services = require("./services");
const captureRequest = require("./command-request");

function terminateEditorPendingState(editor) {
  if (!editor || editor.isDestroyed?.()) return;
  const pane = lumine.workspace.paneForItem(editor);
  if (pane?.getPendingItem?.() === editor) pane.clearPendingItem();
  else editor.terminatePendingState?.();
}

function missingExecution() {
  lumine.notifications.addWarning("Running cells needs the jupyter-repl package", {
    description:
      "jupyter-cells computes the cells; the jupyter-repl package owns the kernels that run them. Install it to run cells.",
  });
}

async function blockForCell(editor, cell) {
  if (!cell) return null;
  const range = Range.fromObject(cell);
  if (range.isEmpty()) return null;
  return (await cells.getExecutionBlocks(editor, range))[0] ?? null;
}

function refuseMultilanguage(editor, label) {
  if (!cells.isMultilanguageGrammar(editor.getGrammar())) return false;
  lumine.notifications.addError(`"${label}" is not supported for this file type!`);
  return true;
}

function sameTargetSource(current, captured) {
  if (!current) return false;
  if (captured.sourceSnapshot || current.sourceSnapshot) {
    return Boolean(
      captured.sourceSnapshot &&
      current.sourceSnapshot &&
      captured.sourceSnapshot.equals(current.sourceSnapshot),
    );
  }
  // Adapter v1 supplies a string data field. Do not invoke an unknown lazy
  // getter while checking freshness; v2 exposes an immutable source snapshot.
  const previous = Object.getOwnPropertyDescriptor(captured, "source");
  const next = Object.getOwnPropertyDescriptor(current, "source");
  return (
    typeof previous?.value === "string" &&
    typeof next?.value === "string" &&
    previous.value === next.value
  );
}

async function prepareSource(editor, request, scope) {
  if (!editor) return;
  if (scope === "next") {
    const selected = editor.captureSelectionState();
    const cell = await require("./cell-navi").adjacentCell(editor, request.position, 1);
    if (!cell || !request.current() || !selected()) return;
    const block = await blockForCell(editor, cell.contentRange);
    if (!request.current() || !selected()) return;
    // Consecutive headers share a body boundary. Stay on the empty cell's own header.
    const position = cell.contentRange.isEmpty() ? cell.marker.start : cell.start;
    return { blocks: block ? [block] : [], position, selected };
  }
  if (scope === "active") {
    await cells.refreshIndex(editor);
    if (!request.current()) return;
    const range = cells.isMultilanguageGrammar(editor.getGrammar())
      ? await cells.getCurrentCell(editor, request.position)
      : cells.getCell(editor, request.position);
    const block = await blockForCell(editor, range);
    return { blocks: block ? [block] : [] };
  }
  if (refuseMultilanguage(editor, scope === "all" ? "Run All" : "Run All Above")) return;
  const range =
    scope === "above" ? [new Point(0, 0), new Point(request.position.row + 1, 0)] : undefined;
  return { blocks: await cells.getExecutionBlocks(editor, range) };
}

async function run(editor, scope, { moveDown = false, restart = false, item } = {}) {
  terminateEditorPendingState(editor);
  const request = captureRequest(editor, item);
  try {
    const adapter = services.getAdapter(request.item);
    const next = scope === "next";
    const owner = adapter?.getKernelOwner();
    const targets =
      adapter && (next ? [adapter.getNextCellTarget?.()] : adapter.getRunTargets(scope));
    const plan = adapter ? null : await prepareSource(editor, request, scope);
    if (!request.current() || owner?.isDestroyed?.()) return;
    if (adapter) {
      if (next && (!targets[0] || !adapter.focusTarget)) return;
    } else {
      if (!plan || plan.selected?.() === false) return;
      if (!plan.blocks.length) {
        if (plan.position) editor.setCursorBufferPosition(plan.position, { mode: "zone" });
        return;
      }
    }

    const execution = services.getExecution();
    if (!execution) return missingExecution();
    if (next) {
      if (adapter) {
        adapter.focusTarget(targets[0]);
        if (adapter.getActiveTargetId() !== targets[0].id) return;
      } else {
        editor.setCursorBufferPosition(plan.position, { mode: "zone" });
      }
      if (!request.current() || owner?.isDestroyed?.() || services.getExecution() !== execution)
        return;
    }
    if (
      adapter &&
      targets.some((target) => !sameTargetSource(adapter.getRunTarget(target.id), target))
    )
      return;
    return await execution.execute({
      item: request.item,
      ...(adapter ? { owner, targets } : { editor, blocks: plan.blocks }),
      scope: next ? "active" : scope,
      moveDown,
      restart,
      clear: restart,
    });
  } finally {
    request.dispose();
  }
}

module.exports = {
  blockForCell,
  missingExecution,
  runCell: (editor, moveDown = false, item) => run(editor, "active", { moveDown, item }),
  runNextCell: (editor, item) => run(editor, "next", { item }),
  runAll: (editor, item) => run(editor, "all", { item }),
  runAllAbove: (editor, item) => run(editor, "above", { item }),
  recalculateAll: (editor, item) => run(editor, "all", { item, restart: true }),
  recalculateAllAbove: (editor, item) => run(editor, "above", { item, restart: true }),
};
