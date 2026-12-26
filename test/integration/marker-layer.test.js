const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Emitter, Point } = require("lumine");

describe("jupyter-cells marker layer", () => {
  let workspaceElement, editor, mainModule, markerLayer;

  beforeEach(async () => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    editor = await lumine.workspace.open();
    editor.setText(Array(30).fill("lorem ipsum").join("\n"));
    const pack = await lumine.packages.activatePackage("jupyter-cells");
    mainModule = pack.mainModule;
    markerLayer = mainModule.markerLayer;
    // Activation connected the layer to the package's own jupyter.cells
    // service; the specs below connect fakes, so that wiring has to go first.
    mainModule.markerLayerConnection.dispose();
  });

  function createCellsService(breakpointsByEditor) {
    const emitter = new Emitter();
    return {
      emitter,
      getBreakpoints: (serviceEditor) => breakpointsByEditor.get(serviceEditor) || [],
      initBreakpoints: (serviceEditor) => breakpointsByEditor.get(serviceEditor) || [],
      onDidUpdate: (callback) => emitter.on("did-update", callback),
    };
  }

  // The data half of a host's layer, which is the only half a provider sees.
  function createLayer(t, provider, layerEditor = editor) {
    const layer = {
      editor: layerEditor,
      props: provider,
      cache: new Map(),
      items: [],
      disposables: new CompositeDisposable(),
      update: t.mock.fn(),
    };
    provider.initialize(layer);
    return layer;
  }

  describe("activation", () => {
    it("wires the layer to the package's own cells service", () => {
      assert.equal(lumine.packages.isPackageActive("jupyter-cells"), true);
      assert.notEqual(mainModule.markerLayerConnection, undefined);
    });
  });

  describe("jupyter.cells service connection", () => {
    it("returns no breakpoints when no service is connected", () => {
      assert.deepEqual(markerLayer.breakpoints(editor), []);
    });

    it("reads initial breakpoints from the connected service", () => {
      const points = [new Point(2, 0), new Point(10, 0)];
      const service = createCellsService(new Map([[editor, points]]));
      const disposable = markerLayer.connect(service);

      assert.deepEqual(markerLayer.breakpoints(editor), points);

      disposable.dispose();
    });

    it("seeds existing jupyter-cells layers on connection", (t) => {
      const points = [new Point(4, 0)];
      const layer = createLayer(t, mainModule.provideMarkerLayer());

      const service = createCellsService(new Map([[editor, points]]));
      const disposable = markerLayer.connect(service);

      assert.deepEqual(layer.cache.get("data"), points);
      assert.ok(layer.update.mock.callCount() > 0);

      layer.disposables.dispose();
      disposable.dispose();
    });

    it("pushes fresh breakpoints into the layer on service updates", (t) => {
      const layer = createLayer(t, mainModule.provideMarkerLayer());

      const service = createCellsService(new Map());
      const disposable = markerLayer.connect(service);
      layer.update.mock.resetCalls();

      const breakpoints = [new Point(7, 0), new Point(15, 0)];
      service.emitter.emit("did-update", { editor, breakpoints });

      assert.deepEqual(layer.cache.get("data"), breakpoints);
      assert.ok(layer.update.mock.callCount() > 0);

      layer.disposables.dispose();
      disposable.dispose();
    });

    it("detaches the service on disposal", (t) => {
      const layer = createLayer(t, mainModule.provideMarkerLayer());
      const service = createCellsService(new Map([[editor, [new Point(1, 0)]]]));
      const disposable = markerLayer.connect(service);
      assert.equal(markerLayer.cellsService, service);
      layer.update.mock.resetCalls();

      disposable.dispose();
      assert.equal(markerLayer.cellsService, null);
      assert.deepEqual(markerLayer.breakpoints(editor), []);
      assert.deepEqual(layer.cache.get("data"), []);
      assert.equal(layer.update.mock.callCount(), 1);

      layer.disposables.dispose();
    });

    it("ignores updates and disposal from a replaced service connection", (t) => {
      const layer = createLayer(t, mainModule.provideMarkerLayer());
      const firstService = createCellsService(new Map([[editor, [new Point(2, 0)]]]));
      const nextPoints = [new Point(6, 0)];
      const nextService = createCellsService(new Map([[editor, nextPoints]]));
      const firstConnection = markerLayer.connect(firstService);
      const nextConnection = markerLayer.connect(nextService);
      layer.update.mock.resetCalls();

      firstService.emitter.emit("did-update", { editor, breakpoints: [new Point(3, 0)] });
      firstConnection.dispose();

      assert.equal(markerLayer.cellsService, nextService);
      assert.deepEqual(layer.cache.get("data"), nextPoints);
      assert.equal(layer.update.mock.callCount(), 0);

      nextConnection.dispose();
      assert.deepEqual(layer.cache.get("data"), []);
      assert.equal(layer.update.mock.callCount(), 1);

      layer.disposables.dispose();
    });

    it("keeps a newer connection when the same service object reconnects", (t) => {
      const points = [new Point(3, 0)];
      const layer = createLayer(t, mainModule.provideMarkerLayer());
      const service = createCellsService(new Map([[editor, points]]));
      const firstConnection = markerLayer.connect(service);
      const nextConnection = markerLayer.connect(service);
      layer.update.mock.resetCalls();

      firstConnection.dispose();

      assert.equal(markerLayer.cellsService, service);
      assert.deepEqual(layer.cache.get("data"), points);
      assert.equal(layer.update.mock.callCount(), 0);

      nextConnection.dispose();
      layer.disposables.dispose();
    });
  });

  describe("marker.layer service provider", () => {
    let provider;

    beforeEach(() => {
      provider = mainModule.provideMarkerLayer();
    });

    it("describes the jupyter-cells layer", () => {
      assert.equal(provider.name, "jupyter-cells");
      assert.equal(provider.enabled, "jupyter-cells.marker.enabled");
      assert.equal(provider.threshold, "jupyter-cells.marker.threshold");
      assert.equal(typeof provider.initialize, "function");
      assert.equal(typeof provider.getItems, "function");
    });

    it("seeds the cache with current breakpoints on initialize", (t) => {
      const points = [new Point(3, 0)];
      const service = createCellsService(new Map([[editor, points]]));
      const disposable = markerLayer.connect(service);

      const layer = createLayer(t, provider);
      assert.deepEqual(layer.cache.get("data"), points);

      layer.disposables.dispose();
      disposable.dispose();
    });

    it("maps breakpoints to marker rows", (t) => {
      const layer = createLayer(t, provider);
      layer.cache.set("data", [new Point(2, 0), new Point(12, 0)]);

      assert.deepEqual(provider.getItems(layer), [{ row: 2 }, { row: 12 }]);
    });

    it("returns no items without cached data", (t) => {
      const layer = createLayer(t, provider);
      assert.deepEqual(provider.getItems(layer), []);
    });

    it("forgets the editor when its layer detaches", (t) => {
      const layer = createLayer(t, provider);
      const service = createCellsService(new Map());
      const disposable = markerLayer.connect(service);
      layer.disposables.dispose();
      layer.update.mock.resetCalls();

      const breakpoints = [new Point(9, 0)];
      service.emitter.emit("did-update", { editor, breakpoints });

      assert.deepEqual(layer.cache.get("data"), []);
      assert.equal(layer.update.mock.callCount(), 0);

      disposable.dispose();
    });
  });
});
