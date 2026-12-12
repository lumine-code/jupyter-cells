const { Emitter, CompositeDisposable } = require("lumine");
const cells = require("./cells");

// The marker-line decoration and the update stream behind the jupyter.cells
// boundary members. Observing the config is what fixed the old "requires
// reopening the editor" caveat: enabling decorates every open editor on the
// spot, disabling strips them and announces empty boundaries so a scrollbar
// layer redraws clean.
module.exports = class CellMarkers {
  constructor() {
    this.emitter = new Emitter();
    this.buffers = new Map();
    this.enabled = false;
    this.observer = null;
    this.subscriptions = new CompositeDisposable(
      cells.onDidUpdate((event) => {
        const group = this.buffers.get(event.editor.getBuffer());
        // Explicit index reads (including code lenses) may settle before a
        // stop-changing event. A running paint already awaits that same index.
        if (group) this.update(group);
        if (!group?.views.has(event.editor)) {
          this.emitter.emit("did-update", {
            editor: event.editor,
            breakpoints: this.enabled ? event.breakpoints : [],
          });
        }
      }),
      lumine.config.observe("jupyter-cells.cellMarkers", (value) => this.setEnabled(!!value)),
    );
  }

  isEnabled() {
    return this.enabled;
  }

  // fn({editor, breakpoints}) — the boundaries of one editor changed.
  onDidUpdate(fn) {
    return this.emitter.on("did-update", fn);
  }

  setEnabled(enabled) {
    if (enabled && this.disposed) return;
    if (enabled === this.enabled && (enabled || !this.buffers.size)) return;
    this.enabled = enabled;
    if (enabled) {
      // Initial delivery is synchronous and can turn the setting off again.
      const owner = (this.observer = {});
      owner.subscription = lumine.workspace.observeTextEditors((editor) => {
        if (this.observer === owner) this.watchEditor(editor);
      });
      if (this.observer !== owner) owner.subscription.dispose();
    } else {
      const owner = this.observer;
      this.observer = null;
      owner?.subscription?.dispose();
      for (const group of [...this.buffers.values()]) {
        for (const editor of [...group.views.keys()]) this.unwatchEditor(editor, { strip: true });
      }
    }
  }

  watchEditor(editor) {
    if (this.disposed || editor.isDestroyed()) return;
    const buffer = editor.getBuffer();
    let group = this.buffers.get(buffer);
    if (!group) {
      group = { buffer, views: new Map() };
      this.buffers.set(buffer, group);
    }
    if (group.views.has(editor)) return;
    const view = { destruction: editor.onDidDestroy(() => this.unwatchEditor(editor)) };
    group.views.set(editor, view);
    const decoration = cells.prepareCellDecoration(editor);
    if (group.views.get(editor) !== view) return decoration.destroy();
    view.decoration = decoration;
    if (!group.reader) this.observeBuffer(group, editor);
    else if (!group.pending) this.update(group);
  }

  // Splits share the buffer, tokenizer and physical marker layer. Only the
  // decoration and the service notification belong to a particular editor.
  observeBuffer(group, editor) {
    group.reader = editor;
    const update = () => this.update(group);
    group.subscriptions = new CompositeDisposable(
      editor.onDidTokenize(update),
      editor.onDidChangeGrammar(update),
      group.buffer.onDidStopChanging(update),
    );
    update();
  }

  async update(group) {
    const { buffer, reader } = group;
    if (this.buffers.get(buffer) !== group || reader.isDestroyed()) return;
    const revision = buffer.getTextRevision();
    const mode = buffer.getLanguageMode();
    const token = buffer.getSyntaxSnapshotToken();
    const previous = group.pending;
    if (
      previous &&
      previous.mode === mode &&
      previous.revision === revision &&
      previous.token === token
    )
      return;
    const request = (group.pending = { mode, revision, token });
    const current = () =>
      group.pending === request &&
      this.buffers.get(buffer) === group &&
      buffer.getLanguageMode() === mode &&
      buffer.getTextRevision() === revision;
    try {
      const breakpoints = await cells.updateCellMarkers(reader, {
        background: true,
        canStart: current,
      });
      for (const [editor, view] of group.views) {
        if (!current()) return;
        if (view.breakpoints === breakpoints) continue;
        view.breakpoints = breakpoints;
        this.emitter.emit("did-update", {
          editor,
          breakpoints: breakpoints.map((point) => point.copy()),
        });
      }
    } finally {
      if (group.pending === request) group.pending = null;
    }
  }

  unwatchEditor(editor, { strip = false } = {}) {
    const buffer = editor.getBuffer();
    const group = this.buffers.get(buffer);
    const view = group?.views.get(editor);
    if (!view) return;
    group.views.delete(editor);
    view.destruction.dispose();
    view.decoration?.destroy();
    if (group.reader === editor) {
      group.subscriptions.dispose();
      group.pending = null;
      if (group.views.size && (!strip || this.enabled))
        this.observeBuffer(group, group.views.keys().next().value);
    }
    if (!group.views.size) {
      this.buffers.delete(buffer);
      if (strip || editor.isDestroyed()) cells.destroyCellMarkers(editor);
    }
    if (strip && !editor.isDestroyed())
      this.emitter.emit("did-update", { editor, breakpoints: [] });
  }

  dispose() {
    this.disposed = true;
    this.setEnabled(false);
    this.subscriptions.dispose();
    this.emitter.dispose();
  }
};
