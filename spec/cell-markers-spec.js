describe("shared cell boundary decorations", () => {
  let editor, split, buffer, markers, service, updates, subscription;

  beforeEach(async () => {
    jasmine.useRealClock();
    lumine.config.set("jupyter-cells.cellMarkers", false);
    await lumine.packages.activatePackage("language-python");
    const main = (await lumine.packages.activatePackage("jupyter-cells")).mainModule;
    markers = main.cellMarkers;
    service = main.provideJupyterCells();
    editor = await lumine.workspace.open("split-boundaries.py");
    buffer = editor.getBuffer();
    editor.setText(
      Array.from({ length: 64 }, (_, i) => "# %% " + i + "\nvalue = " + i + "\n").join(""),
    );
    await editor.whenGrammarSettled();
    split = editor.copy();
    updates = [];
    subscription = service.onDidUpdate((event) => {
      if (event.editor === editor || event.editor === split) updates.push(event);
    });
  });

  afterEach(() => {
    subscription?.dispose();
    lumine.config.set("jupyter-cells.cellMarkers", false);
    split?.destroy();
    editor?.destroy();
  });

  it("scans and paints once per buffer while both splits observe their own boundaries", async () => {
    const analyze = buffer.getLanguageMode().asynchronousSyntax
      ? spyOn(buffer, "analyzeSyntax").and.callThrough()
      : spyOn(require("../lib/legacy-cells"), "collect").and.callThrough();
    const firstDecoration = spyOn(editor, "decorateMarkerLayer").and.callThrough();
    const secondDecoration = spyOn(split, "decorateMarkerLayer").and.callThrough();
    const tokens = spyOn(editor, "onDidTokenize").and.callThrough();
    const stopped = spyOn(buffer, "onDidStopChanging").and.callThrough();
    lumine.config.set("jupyter-cells.cellMarkers", true);
    markers.watchEditor(split);
    const layer = buffer.cellMarkerLayer;
    const mark = spyOn(layer, "markRange").and.callThrough();
    const clear = spyOn(layer, "clear").and.callThrough();
    const paint = jasmine.createSpy("paint");
    const changed = layer.onDidUpdate(paint);
    // This synchronous query can run while the background paint is settling.
    service.initBreakpoints(editor);
    await conditionPromise(() => updates.length >= 2, "both split boundaries");
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledTimes(64);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(updates.map(({ editor }) => editor)).toEqual([editor, split]);
    expect(updates[0].breakpoints).toEqual(updates[1].breakpoints);
    expect(updates[0].breakpoints[0]).not.toBe(updates[1].breakpoints[0]);
    const first = firstDecoration.calls.first().returnValue;
    const second = secondDecoration.calls.first().returnValue;
    expect(first.getMarkerLayer()).not.toBe(second.getMarkerLayer());
    const prior = layer.getMarkers();

    await tokens.calls.first().args[0]();
    buffer.emitDidStopChangingEvent();
    await flushMicrotasks();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledTimes(64);
    expect(clear).not.toHaveBeenCalled();
    expect(paint).toHaveBeenCalledTimes(1);
    expect(updates.length).toBe(2);

    buffer.insert([0, 0], "# %% Inserted\nnew_value = 1\n");
    buffer.emitDidStopChangingEvent();
    await conditionPromise(() => layer.getMarkerCount() === 65, "one inserted cell");
    expect(mark).toHaveBeenCalledTimes(65);
    expect(prior.every((marker) => marker.isValid())).toBeTrue();
    expect(prior[0].getStartPosition().row).toBe(2);
    expect(clear).not.toHaveBeenCalled();
    expect(updates.slice(-2).every((event) => event.breakpoints.length === 65)).toBeTrue();
    changed.dispose();

    editor.destroy();
    expect(first.isDestroyed()).toBeTrue();
    expect(second.isDestroyed()).toBeFalse();
    expect(layer.isDestroyed()).toBeFalse();
    buffer.delete([
      [0, 0],
      [2, 0],
    ]);
    buffer.emitDidStopChangingEvent();
    await conditionPromise(() => layer.getMarkerCount() === 64, "surviving split refreshed");
    expect(mark).toHaveBeenCalledTimes(65);
    expect(updates.at(-1).editor).toBe(split);
    expect(updates.at(-1).breakpoints.length).toBe(64);
    expect(clear).not.toHaveBeenCalled();

    lumine.config.set("jupyter-cells.cellMarkers", false);
    expect(second.isDestroyed()).toBeTrue();
    expect(layer.isDestroyed()).toBeTrue();
    expect(buffer.cellMarkerLayer).toBeUndefined();
    expect(updates.at(-1)).toEqual({ editor: split, breakpoints: [] });
  });

  it("finishes a delayed first paint in the surviving view", async () => {
    const held = Promise.withResolvers();
    const settle = spyOn(editor, "whenGrammarSettled").and.returnValue(held.promise);
    lumine.config.set("jupyter-cells.cellMarkers", true);
    markers.watchEditor(split);
    try {
      await conditionPromise(() => settle.calls.any(), "first reader waiting");
      editor.destroy();
      held.resolve(false);
      await conditionPromise(() => buffer.cellMarkerLayer.getMarkerCount() === 64);
      expect(updates.map((event) => event.editor)).toEqual([split]);
    } finally {
      held.resolve(false);
    }
  });

  it("ignores closed editors and late deliveries from an observer disabled during setup", () => {
    const retired = jasmine.createSpy("retire observer");
    const decorate = spyOn(editor, "decorateMarkerLayer").and.callThrough();
    const closed = spyOn(split, "decorateMarkerLayer").and.callThrough();
    split.destroy();
    let deliver;
    spyOn(lumine.workspace, "observeTextEditors").and.callFake((callback) => {
      deliver = callback;
      callback(split);
      markers.setEnabled(false);
      callback(editor);
      return { dispose: retired };
    });
    markers.setEnabled(true);
    deliver(editor);
    expect(retired).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
    expect(decorate).not.toHaveBeenCalled();
    expect(buffer.cellMarkerLayer).toBeUndefined();
  });
});
