const { Emitter, CompositeDisposable, Point } = require("lumine");
const cells = require("./cells");
const services = require("./services");

// Serves the code-lens.provider contract with a run link per cell marker.
// Lenses are emitted while the jupyter-cells.codeLenses setting is on. Their
// titles are static. Only a click prepares code for the execution service.
module.exports = class CodeLensProvider {
  constructor() {
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable(
      lumine.config.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("jupyter-cells.codeLenses")) this.invalidate();
      }),
      cells.onDidUpdate(({ editor }) => {
        if (this.enabledFor(editor)) this.invalidate(editor);
      }),
    );
  }

  onDidInvalidate(fn) {
    return this.emitter.on("invalidate", fn);
  }

  invalidate(editor) {
    this.emitter.emit("invalidate", editor ? { editor } : {});
  }

  enabledFor(editor) {
    return !!lumine.config.get("jupyter-cells.codeLenses", {
      scope: editor.getRootScopeDescriptor(),
    });
  }

  async codeLenses(editor) {
    if (!this.enabledFor(editor)) {
      return null;
    }
    await cells.refreshIndex(editor);
    // Boundaries without the end-of-file terminator: one lens row per marker.
    const markers = cells.getBreakpoints(editor).slice(0, -1);
    if (!markers.length) {
      return null;
    }
    const cellRanges = cells.getCells(editor);
    const lenses = [];
    for (const [index, marker] of markers.entries()) {
      const row = marker.row;
      const range = [
        [row, 0],
        [row, editor.getBuffer().lineLengthForRow(row)],
      ];
      lenses.push({
        range,
        title: "Run Cell",
        tooltip: "Run the cell this marker opens.",
        // Computed at click time, not at fetch time: the buffer has usually
        // moved on since the lenses were fetched.
        execute: () => this.runCellBelow(editor, row),
      });
      // Everything before this cell; the first marker of a file with no
      // preamble has nothing above, and gets no dead link.
      if (index > 0 || cellRanges[0]?.start.row < row) {
        lenses.push({
          range,
          title: "Run All Above",
          tooltip: "Run every cell above this marker.",
          execute: () => this.runAllAbove(editor, row),
        });
      }
    }
    return lenses;
  }

  async runCellBelow(editor, markerRow) {
    if (editor.isDestroyed()) {
      return;
    }
    const { blockForCell, missingExecution } = require("./run-cells");
    const request = require("./command-request")(editor);
    try {
      if (!request.current()) return;
      const execution = services.getExecution();
      if (!execution) {
        return missingExecution();
      }
      await cells.refreshIndex(editor);
      if (!request.current() || execution !== services.getExecution()) return;
      const block = await blockForCell(editor, cells.getCell(editor, new Point(markerRow, 0)));
      if (!request.current() || execution !== services.getExecution()) return;
      if (!block) {
        return;
      }
      return execution.execute({ item: editor, editor, blocks: [block] });
    } finally {
      request.dispose();
    }
  }

  async runAllAbove(editor, markerRow) {
    if (editor.isDestroyed()) {
      return;
    }
    const request = require("./command-request")(editor);
    try {
      if (!request.current()) return;
      const execution = services.getExecution();
      if (!execution) {
        return require("./run-cells").missingExecution();
      }
      const blocks = await cells.getExecutionBlocks(editor, [
        [0, 0],
        [markerRow, 0],
      ]);
      if (!request.current() || execution !== services.getExecution()) return;
      if (!blocks.length) {
        return;
      }
      return execution.execute({ item: editor, editor, blocks });
    } finally {
      request.dispose();
    }
  }

  dispose() {
    this.subscriptions.dispose();
    this.emitter.dispose();
  }
};
