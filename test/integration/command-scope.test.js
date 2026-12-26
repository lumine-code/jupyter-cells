const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("jupyter-cells command scopes", () => {
  const commands = [
    "select-cell",
    "select-previous-cell",
    "select-next-cell",
    "go-to-next-cell",
    "go-to-previous-cell",
    "move-cell-up",
    "move-cell-down",
    "fold-current-cell",
    "fold-all-but-current-cell",
    "export-notebook",
    "run-cell",
    "run-cell-and-move-down",
    "move-down-and-run-cell",
    "run-all",
    "run-all-above",
    "recalculate-all",
    "recalculate-all-above",
  ].map((name) => `jupyter-cells:${name}`);
  let editor, mini, button;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-cells");
    editor = await lumine.workspace.open();
    mini = lumine.workspace.buildTextEditor({ mini: true });
    button = document.createElement("button");
    lumine.workspace.getElement().append(mini.getElement(), button);
  });

  afterEach(async () => {
    button.remove();
    mini.destroy();
    editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-cells");
  });

  it("exposes local actions only where their registered surface handles them", () => {
    for (const command of commands) {
      assert.equal(lumine.commands.canDispatch(editor.getElement(), command), true, command);
      assert.equal(lumine.commands.canDispatch(button, command), false, command);
      assert.equal(
        lumine.commands.canDispatch(lumine.workspace.getElement(), command),
        false,
        command,
      );
      assert.equal(lumine.commands.canDispatch(mini.getElement(), command), false, command);
    }
  });

  it("keeps selection and navigation available while disabling text mutations in a read-only editor", () => {
    editor.getElement().setAttribute("readonly", "");
    const mutators = new Set(
      ["move-cell-up", "move-cell-down"].map((name) => `jupyter-cells:${name}`),
    );
    for (const command of commands)
      assert.equal(
        lumine.commands.canDispatch(editor.getElement(), command),
        !mutators.has(command),
        command,
      );
  });

  it("does not offer local actions in an empty workspace", () => {
    editor.destroy();
    for (const command of commands)
      assert.equal(
        lumine.commands.canDispatch(lumine.workspace.getElement(), command),
        false,
        command,
      );
  });

  it("keeps importing global and limits notebook controls to runnable actions", () => {
    const notebook = document.createElement("div");
    notebook.className = "jupyter-notebook-container";
    lumine.workspace.getElement().appendChild(notebook);
    try {
      assert.equal(lumine.commands.canDispatch(button, "jupyter-cells:import-notebook"), true);
      assert.equal(lumine.commands.canDispatch(notebook, "jupyter-cells:run-cell"), true);
      assert.equal(lumine.commands.canDispatch(notebook, "jupyter-cells:select-cell"), false);
    } finally {
      notebook.remove();
    }
  });

  it("runs once when the target editor is nested in a notebook container", async (t) => {
    const { createRequire } = require("node:module");
    const requireCurrent = createRequire(
      require("node:path").join(
        lumine.packages.getLoadedPackage("jupyter-cells").path,
        "package.json",
      ),
    );
    const run = t.mock.method(requireCurrent("./lib/run-cells"), "runCell", async () => {});
    const notebook = document.createElement("div");
    notebook.className = "jupyter-notebook-container";
    const fragment = lumine.workspace.buildTextEditor();
    notebook.appendChild(fragment.getElement());
    lumine.workspace.getElement().appendChild(notebook);
    try {
      await lumine.commands.dispatch(fragment.getElement(), "jupyter-cells:run-cell");
      assert.equal(run.mock.callCount(), 1);
      assert.equal(run.mock.calls.at(-1).arguments[0], fragment);
    } finally {
      fragment.destroy();
      notebook.remove();
    }
  });
});
