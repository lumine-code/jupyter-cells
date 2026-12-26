const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  parseNotebook,
  makeCodeCell,
  makeMarkdownCell,
  makeRawCell,
  makeNotebook,
  stringifyNotebook,
} = require("../../lib/nbformat");

// lib/nbformat.js replaced @nteract/commutable, and its whole contract is
// "what commutable did, byte for byte" — key order, the legacy cell-metadata
// blobs, the multiline split, the 2-space stringify with no trailing newline.
// The golden string below is the pin: an export produced before the switch
// must equal one produced after it.
describe("the nbformat model", () => {
  describe("parsing", () => {
    it("joins array sources and output texts into strings", () => {
      const nb = parseNotebook({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            cell_type: "code",
            source: ["a = 1\n", "b = 2"],
            outputs: [
              { output_type: "stream", name: "stdout", text: ["one\n", "two\n"] },
              {
                output_type: "display_data",
                data: { "text/plain": ["line\n", "line"], "application/vnd+json": { x: 1 } },
                metadata: {},
              },
            ],
            execution_count: 1,
            metadata: {},
          },
        ],
      });

      assert.equal(nb.cells[0].source, "a = 1\nb = 2");
      assert.equal(nb.cells[0].outputs[0].text, "one\ntwo\n");
      assert.equal(nb.cells[0].outputs[1].data["text/plain"], "line\nline");
      // JSON mimetypes hold real structures, never multiline encodings.
      assert.deepEqual(nb.cells[0].outputs[1].data["application/vnd+json"], { x: 1 });
    });

    it("normalizes CRLF sources and tolerates a missing source", () => {
      const nb = parseNotebook({
        nbformat: 4,
        nbformat_minor: 4,
        metadata: {},
        cells: [
          { cell_type: "code", source: "a\r\nb", outputs: [], metadata: {} },
          { cell_type: "markdown", metadata: {} },
        ],
      });
      assert.equal(nb.cells[0].source, "a\nb");
      assert.equal(nb.cells[1].source, "");
    });

    it("preserves arrays in application/json instead of joining them as text", () => {
      const values = [{ name: "one" }, { name: "two" }];
      const nb = parseNotebook({
        nbformat: 4,
        nbformat_minor: 0,
        cells: [
          {
            cell_type: "code",
            source: "",
            outputs: [
              {
                output_type: "display_data",
                data: { "application/json": values },
                metadata: {},
              },
            ],
          },
        ],
      });
      assert.deepEqual(nb.cells[0].outputs[0].data["application/json"], values);
    });

    it("preserves source line endings only when the literal-source option is selected", () => {
      const source = "first\r\nsecond\rthird\r";
      const options = { preserveSourceLineEndings: true };
      const exact = makeNotebook([
        makeCodeCell(source, options),
        makeMarkdownCell(source, options),
        makeRawCell(source, options),
      ]);
      assert.deepEqual(
        exact.cells.map((cell) => cell.source.join("")),
        [source, source, source],
      );
      assert.deepEqual(
        parseNotebook(exact, options).cells.map((cell) => cell.source),
        [source, source, source],
      );
      const legacy = source.replace(/\r\n/g, "\n");
      assert.deepEqual(
        parseNotebook(exact).cells.map((cell) => cell.source),
        [legacy, legacy, legacy],
      );
      assert.deepEqual(
        [makeCodeCell(source), makeMarkdownCell(source), makeRawCell(source)].map((cell) =>
          cell.source.join(""),
        ),
        [legacy, legacy, legacy],
      );
      assert.throws(
        () => parseNotebook({ ...exact, cells: [{ cell_type: "raw", source: {} }] }, options),
        TypeError,
      );
    });

    it("refuses anything that is not a v4 notebook", () => {
      assert.throws(() => parseNotebook({ nbformat: 3, nbformat_minor: 0 }), TypeError);
      assert.throws(() => parseNotebook(null), TypeError);
    });
  });

  describe("serialization", () => {
    it("writes exactly what @nteract/commutable used to write", () => {
      const notebook = makeNotebook([makeCodeCell("x = 1\ny = 2"), makeMarkdownCell("hello")], {
        display_name: "Python 3",
        language: "python",
        name: "python3",
      });

      // Built with the commutable pipeline this module replaced:
      // emptyNotebook.setIn(["metadata","kernelspec"], spec) + emptyCodeCell/
      // emptyMarkdownCell.set("source", …) + appendCellToNotebook + toJS +
      // stringifyNotebook.
      const golden = [
        "{",
        '  "cells": [',
        "    {",
        '      "cell_type": "code",',
        '      "source": [',
        '        "x = 1\\n",',
        '        "y = 2"',
        "      ],",
        '      "outputs": [],',
        '      "execution_count": null,',
        '      "metadata": {',
        '        "jupyter": {',
        '          "source_hidden": false,',
        '          "outputs_hidden": false',
        "        },",
        '        "nteract": {',
        '          "transient": {',
        '            "deleting": false',
        "          }",
        "        }",
        "      }",
        "    },",
        "    {",
        '      "cell_type": "markdown",',
        '      "source": [',
        '        "hello"',
        "      ],",
        '      "metadata": {',
        '        "nteract": {',
        '          "transient": {',
        '            "deleting": false',
        "          }",
        "        }",
        "      }",
        "    }",
        "  ],",
        '  "metadata": {',
        '    "kernelspec": {',
        '      "display_name": "Python 3",',
        '      "language": "python",',
        '      "name": "python3"',
        "    }",
        "  },",
        '  "nbformat": 4,',
        '  "nbformat_minor": 0',
        "}",
      ].join("\n");

      assert.equal(stringifyNotebook(notebook), golden);
    });

    it("writes an empty source as an empty array, and no kernelspec without one", () => {
      const notebook = makeNotebook([makeCodeCell("")]);
      assert.deepEqual(notebook.cells[0].source, []);
      assert.deepEqual(notebook.metadata, {});
    });

    it("round-trips its own output", () => {
      const notebook = makeNotebook([makeCodeCell("a = 1\nb = 2"), makeMarkdownCell("t\next")]);
      const back = parseNotebook(JSON.parse(stringifyNotebook(notebook)));
      assert.deepEqual(
        back.cells.map((cell) => cell.source),
        ["a = 1\nb = 2", "t\next"],
      );
      assert.deepEqual(
        back.cells.map((cell) => cell.cell_type),
        ["code", "markdown"],
      );
    });
  });
});
