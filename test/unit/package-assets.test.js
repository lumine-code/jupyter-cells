const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// This package was extracted from jupyter-repl, which used to own the whole
// cell layer. The guards below pin the boundary that made the split worth it:
// the keymap carries exactly the three run bindings that moved, the services
// are the two consumed and three provided contracts, and nothing here reaches
// for a kernel.
describe("jupyter-cells package assets", () => {
  it("ships plain CommonJS with no build step", () => {
    assert.equal(exists("lib/main.js"), true);
    assert.equal(exists("tsconfig.json"), false);
    assert.equal(exists("dist"), false);
    assert.equal(
      fs.readdirSync(path.join(root, "lib")).every((file) => /\.js$/.test(file)),
      true,
    );
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/jupyter-cells.css"), true);
    const css = read("styles/jupyter-cells.css");
    assert.ok(css.includes(".line.jupyter-cells-breakpoint"));
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes("jupyter-repl"));
    assert.ok(!css.includes("@import"));
    assert.doesNotMatch(css, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(|@[a-z-]+:/);
  });

  it("is named `jupyter-cells` and carries the lumine-code metadata", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "jupyter-cells");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/jupyter-cells");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/jupyter-cells/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.equal(pkg.version, "1.0.0");
    assert.equal(pkg.scripts.test, "npm run test:unit && npm run test:integration");
    assert.equal(pkg.scripts["test:integration"], "lumine --test test/integration");
    assert.ok(pkg.files.includes("test/integration"));
    assert.equal(pkg.engines.lumine, "^1.0.0");
  });

  it("declares the service pair on each side of the kernel boundary", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.consumedServices["jupyter.execution"].versions["^1.0.0"],
      "consumeJupyterExecution",
    );
    assert.equal(pkg.consumedServices["jupyter.kernel"].versions["^1.0.0"], "consumeJupyterKernel");
    assert.equal(pkg.consumedServices["jupyter.execution"].activation, undefined);
    assert.equal(pkg.consumedServices["jupyter.kernel"].activation, undefined);
    assert.equal(pkg.providedServices["jupyter.cells"].versions["1.0.0"], "provideJupyterCells");
    assert.equal(pkg.providedServices["code-lens.provider"].versions["1.0.0"], "provideCodeLens");
    assert.equal(pkg.providedServices["marker.layer"].versions["1.0.0"], "provideMarkerLayer");
    // The retired name must not resurface.
    assert.equal(pkg.providedServices["jupyter.breakpoints"], undefined);
  });

  it("keeps a keyword list that never repeats the package name", () => {
    const { keywords } = JSON.parse(read("package.json"));
    assert.ok(keywords.length > 2);
    assert.ok(keywords.length < 9);
    for (const keyword of keywords) {
      assert.equal(keyword, keyword.toLowerCase());
      assert.ok(!keyword.includes(" "));
      assert.equal("jupyter-cells".includes(keyword), false);
    }
  });

  it("keeps source-file execution in the Jupyter chord family", () => {
    const raw = read("keymaps/main.json").replace(/^\s*\/\/.*$/gm, "");
    const keymap = JSON.parse(raw);
    const selectors = Object.keys(keymap);
    assert.deepEqual(selectors, [
      "lumine-workspace lumine-text-editor:not([mini]):not(lumine-dock lumine-text-editor)",
    ]);
    const block = keymap[selectors[0]];
    assert.equal(block["alt-j c r"], "jupyter-cells:run-cell");
    assert.equal(block["alt-j c s"], "jupyter-cells:run-cell-and-move-down");
    assert.equal(block["alt-j c d"], "jupyter-cells:move-down-and-run-cell");
    assert.equal(block["alt-j c a"], "jupyter-cells:run-all");
    assert.equal(
      Object.keys(block).some((keystrokes) => keystrokes.includes("enter")),
      false,
    );
    assert.equal(Object.keys(block).length, 4);
  });

  it("keeps its commands in one Packages submenu", () => {
    const menu = JSON.parse(read("menus/main.json"));
    const packages = menu.menu.find((item) => item.label === "Packages");
    const submenu = packages.submenu.find((item) => item.label === "Jupyter Cells");
    // No separator opens or closes the submenu, and none doubles up.
    assert.equal(submenu.submenu[0].type, undefined);
    assert.equal(submenu.submenu[submenu.submenu.length - 1].type, undefined);
    submenu.submenu.forEach((item, index) => {
      if (item.type === "separator") {
        assert.notEqual(submenu.submenu[index + 1]?.type, "separator");
      }
    });
    // Every command in the menu is this package's own.
    const commands = [];
    const collect = (items) => {
      for (const item of items) {
        if (item.command) commands.push(item.command);
        if (item.submenu) collect(item.submenu);
      }
    };
    collect(submenu.submenu);
    assert.equal(commands.length, 18);
    assert.ok(commands.includes("jupyter-cells:move-down-and-run-cell"));
    assert.equal(
      commands.every((command) => command.startsWith("jupyter-cells:")),
      true,
    );
  });

  it("ships the contract document for the service it owns", () => {
    assert.equal(exists("docs/jupyter.cells.md"), true);
    const doc = read("docs/jupyter.cells.md");
    assert.equal(doc.split(/\r?\n/)[0], "# jupyter.cells");
    assert.ok(doc.includes("provideJupyterCells"));
    assert.ok(doc.includes("consumeJupyterCells"));
    // The breakpoints members folded in here; their old document must not linger.
    assert.equal(exists("docs/jupyter.breakpoints.md"), false);
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# jupyter-cells");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("keeps kernels out: no store, no kernel transport, no jupyter-repl require", () => {
    for (const file of fs.readdirSync(path.join(root, "lib"))) {
      const src = read(path.join("lib", file));
      assert.ok(!src.includes('require("jupyter-repl'));
      assert.ok(!src.includes("zmq"));
      assert.ok(!src.includes("kernelManager"));
    }
  });
});
