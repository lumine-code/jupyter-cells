const path = require("path");
const { promises } = require("fs");
const { CompositeDisposable } = require("lumine");

const { getCellDescriptors } = require("./cells");
const services = require("./services");
const linesep = process.platform === "win32" ? "\r\n" : "\n";

// Valid nbformat v4 output types
const VALID_OUTPUT_TYPES = new Set(["execute_result", "display_data", "stream", "error"]);

/**
 * Sanitizes notebook data by filtering out non-standard output types
 * that may be present in some notebooks (e.g., "status", "execute_input")
 * but are not part of the nbformat v4 specification.
 *
 * @param {Object} data - Raw notebook JSON data
 * @returns {Object} - Sanitized notebook data
 */
function sanitizeNotebookData(data) {
  if (!data.cells) {
    return data;
  }

  return {
    ...data,
    cells: data.cells.map((cell) => {
      if (cell.cell_type !== "code" || !Array.isArray(cell.outputs)) {
        return cell;
      }

      const validOutputs = cell.outputs.filter((output) =>
        VALID_OUTPUT_TYPES.has(output.output_type),
      );

      if (validOutputs.length !== cell.outputs.length) {
        return { ...cell, outputs: validOutputs };
      }

      return cell;
    }),
  };
}

/**
 * Asks for notebook files and imports their cells into new source editors.
 */
async function importNotebook(options = {}) {
  const context = captureImportContext(options);
  try {
    if (!context.isCurrent()) return;
    const { canceled, filePaths } = await context.window.showOpenDialog({
      title: "Import Notebook",
      filters: [{ name: "Jupyter Notebooks", extensions: ["ipynb"] }],
      properties: ["openFile", "multiSelections"],
    });
    if (!context.isCurrent() || canceled || filePaths.length === 0) return;
    for (const filePath of filePaths) {
      if (!context.isCurrent()) return;
      if (path.extname(filePath).toLowerCase() !== ".ipynb") {
        lumine.notifications.addError("Selected file must have extension .ipynb", {
          window: context.window,
        });
        continue;
      }
      await _loadNotebook(
        filePath,
        lumine.config.get("jupyter-cells.importNotebookResults"),
        context,
      );
    }
  } catch (error) {
    if (context.isCurrent()) throw error;
  } finally {
    context.dispose();
  }
}

/**
 * Reads the given notebook file and coverts it to a text editor format with
 * Jupyter cell markers. Optionally after opening the notebook, it will also
 * load the previous results and display them.
 *
 * @param {String} filename - Path of the file.
 * @param {Boolean} importResults - Decides whether to display previous results
 * @param {Object} [options] - Captured workspace opening options.
 * @param {Pane} [options.pane] - Destination center pane, captured before reading.
 * @param {EditorWindow} [options.sourceWindow] - Owner of errors if the hidden destination closes.
 * @param {AbortSignal} [options.signal] - Cancels importing and saved-output restoration.
 * @returns {Promise<TextEditor|undefined>} The presented source editor when import succeeds.
 */
async function _loadNotebook(filename, importResults = false, options = {}) {
  const context = captureImportContext(options);
  try {
    if (context.isCurrent()) return await loadNotebook(filename, importResults, context);
  } finally {
    context.dispose();
  }
}

function captureImportContext(options) {
  const pane = options.pane ?? lumine.workspace.getCenter().getActivePane();
  const window = pane?.getContainer()?.getWindow();
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const generation = services.getLifecycleGeneration();
  const lifetime = new CompositeDisposable();
  if (pane) lifetime.add(pane.onDidDestroy(() => controller.abort()));
  if (window) lifetime.add(window.onWillDestroy(() => controller.abort()));
  return {
    pane,
    window,
    sourceWindow: options.sourceWindow ?? window,
    signal,
    activatePane: options.activatePane,
    activateItem: options.activateItem,
    isCurrent: (editor) =>
      !signal.aborted &&
      services.getLifecycleGeneration() === generation &&
      pane &&
      !pane.isDestroyed() &&
      pane.getContainer() === window?.getEditorContainer() &&
      (editor
        ? lumine.workspace.paneForItem(editor) === pane
        : lumine.workspace.getCenter().getPanes().includes(pane)),
    dispose: () => lifetime.dispose(),
  };
}

// A declined open can return a pre-existing view. Only a fresh untitled
// buffer published during this request can be filled or discarded by it.
async function openImportSource(context) {
  const fresh = new WeakMap();
  const subscription = lumine.project.onDidAddBuffer((buffer) => {
    if (!buffer.getPath() && !buffer.getLength()) {
      fresh.set(buffer, {
        textRevision: buffer.getTextRevision(),
        pathRevision: buffer.getPathRevision(),
      });
    }
  });
  let editor;
  try {
    editor = await lumine.workspace.open("", {
      pane: context.pane,
      location: "center",
      pending: false,
      signal: context.signal,
      activatePane: context.activatePane,
      activateItem: context.activateItem,
    });
  } finally {
    subscription.dispose();
  }
  if (!editor || editor.isDestroyed?.()) return;
  const buffer = editor.getBuffer?.();
  const initial = fresh.get(buffer);
  if (!initial) {
    if (context.isCurrent()) {
      lumine.notifications.addWarning("Cannot create a new source editor for notebook import.", {
        window: context.sourceWindow,
      });
    }
    return;
  }
  return { editor, buffer, initial };
}

async function loadNotebook(filename, importResults, context) {
  let data;
  let nb;

  try {
    data = JSON.parse(
      await promises.readFile(filename, { encoding: "utf-8", signal: context.signal }),
    );
    if (!context.isCurrent()) return;

    if (data.nbformat < 4) {
      lumine.notifications.addError("Only notebook version 4+ is supported", {
        window: context.sourceWindow,
      });
      return;
    }

    // Sanitize notebook data to filter out non-standard output types
    data = sanitizeNotebookData(data);

    const { parseNotebook } = require("./nbformat");
    nb = parseNotebook(data, { preserveSourceLineEndings: true });
  } catch (err) {
    if (!context.isCurrent() || err.name === "AbortError") return;
    if (err.name === "SyntaxError") {
      lumine.notifications.addError("Error not a valid notebook", {
        window: context.sourceWindow,
        detail: err.stack,
        detailCollapsed: true,
      });
    } else {
      lumine.notifications.addError("Error reading file", {
        window: context.sourceWindow,
        detail: err,
      });
    }

    return;
  }

  if (!context.isCurrent()) return;
  const target = await openImportSource(context);
  if (!target || target.editor.isDestroyed()) return;
  const { editor, buffer, initial } = target;
  let expectedRevision = initial.textRevision;
  let expectedScope = editor.getGrammar().scopeName;
  let expectedLanguageId = lumine.grammars.getAssignedLanguageId(buffer);
  const ownsSource = () =>
    !editor.isDestroyed() &&
    editor.getBuffer() === buffer &&
    buffer.getPathRevision() === initial.pathRevision &&
    buffer.getTextRevision() === expectedRevision &&
    editor.getGrammar().scopeName === expectedScope &&
    lumine.grammars.getAssignedLanguageId(buffer) === expectedLanguageId;
  const isCurrent = () => context.isCurrent(editor) && ownsSource();
  let written = false;
  try {
    if (!isCurrent()) return;
    const selectedGrammar = getGrammarForNotebook(nb, context.sourceWindow);
    const pythonNotebook = selectedGrammar?.scopeName?.startsWith("source.python");
    const grammar = pythonNotebook
      ? lumine.grammars.grammarForScopeName("source.python.ipy") || selectedGrammar
      : selectedGrammar;
    if (!grammar) {
      return;
    }
    if (!isCurrent()) return;
    lumine.grammars.assignLanguageMode(buffer, grammar.scopeName);
    if (!context.isCurrent(editor) || editor.isDestroyed()) return;
    expectedScope = editor.getGrammar().scopeName;
    expectedLanguageId = lumine.grammars.getAssignedLanguageId(buffer);
    const literal = grammar.scopeName === "source.python.ipy";
    if (literal) {
      const suggestedPath = path.join(
        path.dirname(filename),
        path.basename(filename, path.extname(filename)) + ".ipy",
      );
      const originalOptions = editor.getSaveDialogOptions.bind(editor);
      editor.getSaveDialogOptions = () => ({
        ...originalOptions(),
        defaultPath: editor.getPath() || suggestedPath,
        filters: [{ name: "IPython", extensions: ["ipy"] }],
      });
    }
    const delimiters = literal
      ? null
      : (
          await editor.getCommentDelimitersForBufferPositions([editor.getCursorBufferPosition()])
        )?.[0];
    if (!isCurrent()) return;
    const commentStartString = literal
      ? "#"
      : (delimiters?.line ?? delimiters?.block?.[0])?.trimEnd();

    if (!commentStartString) {
      lumine.notifications.addError("No comment symbol defined in root scope", {
        window: context.sourceWindow,
      });
      return;
    }

    const nbCells = [];
    const sources = [];
    const resultRows = [];
    let previousBreakpoint = -1;
    nb.cells.forEach((cell) => {
      const importedCell = literal ? cell : { ...cell, source: cell.source.replace(/\r\n/g, "\n") };
      nbCells.push(importedCell);
      const hyCell = toJupyterCodeBlock(importedCell, `${commentStartString} `, literal);
      resultRows.push(previousBreakpoint + hyCell.code.trim().split("\n").length);
      previousBreakpoint += hyCell.row;
      if (sources.length) {
        // A trailing source CR must stay literal rather than becoming the CR
        // of the structural CRLF that TextBuffer excludes from the body range.
        sources.push(literal && sources.at(-1).endsWith("\r") ? "\r\n" : linesep);
      }
      sources.push(hyCell.code);
    });
    // Capture only our own transaction. A change observer can synchronously
    // edit the source before setText returns, including editing it back.
    const write = buffer.onDidApplyChanges(({ beforeRevision, afterRevision }) => {
      if (beforeRevision === initial.textRevision) expectedRevision = afterRevision;
    });
    try {
      written = Boolean(editor.setText(sources.join("")));
    } finally {
      write.dispose();
    }
    if (!written || !isCurrent()) return;
    if (literal) {
      const descriptors = await getCellDescriptors(editor);
      if (!isCurrent()) {
        if (context.isCurrent() && !editor.isDestroyed()) {
          lumine.notifications.addWarning(
            "Notebook import stopped because its source editor changed.",
            {
              window: context.sourceWindow,
              detail:
                "Your edits were preserved. Open the original notebook directly to keep its cells.",
            },
          );
        }
        return;
      }
      const mismatch = findConversionMismatch(nbCells, descriptors);
      if (mismatch) {
        lumine.notifications.addWarning(
          "Notebook cannot be converted without changing its source",
          {
            window: context.sourceWindow,
            description:
              "Cell marker lines are reserved in .ipy. Open the notebook directly to preserve its original cells and source.",
            detail: `Path: ${filename}\nCell: ${mismatch.cell}\nLine: ${mismatch.line}`,
          },
        );
        if (isCurrent()) editor.destroy();
        return;
      }
    }
    if (importResults) {
      importNotebookResults(editor, nbCells, resultRows, isCurrent, context.window);
    }
    if (isCurrent()) return editor;
  } finally {
    if (
      !written &&
      ownsSource() &&
      !buffer.getLength() &&
      lumine.workspace.paneForItem(editor) === context.pane &&
      context.pane.getContainer()?.getWindow() === context.window
    )
      editor.destroy();
  }
}

function findConversionMismatch(originalCells, descriptors) {
  for (let index = 0; index < Math.max(originalCells.length, descriptors.length); index++) {
    const original = originalCells[index];
    const actual = descriptors[index];
    const source = original?.source ?? "";
    if (original && actual && original.cell_type === actual.cellType && source === actual.source)
      continue;
    const expectedLines = source.split("\n");
    const actualLines = actual?.source?.split("\n") ?? [];
    let line = expectedLines.findIndex((text, row) => text !== actualLines[row]);
    if (line < 0) line = Math.max(0, expectedLines.length - 1);
    return { cell: Math.min(index + 1, Math.max(1, originalCells.length)), line: line + 1 };
  }
  return null;
}

/**
 * Tries to determine the Lumine Grammar of a notebook. Default is Python.
 *
 * @param {Notebook} nb - The Notebook to determine the Lumine Grammar of.
 * @param {EditorWindow} window - Owner of import notifications.
 * @returns {Grammar} - The grammar of the notebook.
 */
function getGrammarForNotebook(nb, window) {
  const { kernelspec, language_info } = nb.metadata;

  const kernel = kernelspec;
  const lang = language_info;

  if (!kernel && !lang) {
    // The import succeeds either way and there is nothing to fix, so this says
    // what was assumed rather than warning about a notebook that is fine.
    lumine.notifications.addHint("No language metadata in notebook; assuming Python", { window });
    return lumine.grammars.grammarForScopeName("source.python");
  }

  let matchedGrammar;

  if (lang) {
    // lang.name should be required
    matchedGrammar = getGrammarForLanguageName(lang.name);
    if (matchedGrammar) {
      return matchedGrammar;
    }

    // lang.file_extension is not required, but if lang.name retrieves no match,
    // this is the next best thing.
    if (lang.file_extension) {
      matchedGrammar = getGrammarForFileExtension(lang.file_extension);
    }

    if (matchedGrammar) {
      return matchedGrammar;
    }
  }

  if (kernel) {
    // kernel.language is not required, but its often more accurate than name
    matchedGrammar = getGrammarForLanguageName(kernel.language);
    if (matchedGrammar) {
      return matchedGrammar;
    }
    // kernel.name should be required, but is often a kernel name, so its hard
    // to match effciently
    matchedGrammar = getGrammarForKernelspecName(kernel.name);
    if (matchedGrammar) {
      return matchedGrammar;
    }
  }

  lumine.notifications.addWarning("Unable to determine correct language grammar", { window });
  return lumine.grammars.grammarForScopeName("source.python");
}

/**
 * Tries to find a matching Lumine Grammar from a language name
 *
 * @param {String} name - The language name to find a grammar for.
 * @returns {Grammar} - The matching Lumine Grammar.
 */
function getGrammarForLanguageName(name) {
  if (!name) {
    return null;
  }
  const formattedName = name.toLowerCase().replace(" ", "-");
  const scopeName = `source.${formattedName}`;
  const grammars = lumine.grammars.getGrammars();

  for (const g of grammars) {
    if (g && ((g.name && g.name.toLowerCase() == name.toLowerCase()) || g.scopeName == scopeName)) {
      return g;
    }
  }

  return null;
}

/**
 * Tries to find a matching Lumine Grammar from a file extensions
 *
 * @param {String} ext - The file extension to find a grammar for.
 * @returns {Grammar} - The matching Lumine Grammar.
 */
function getGrammarForFileExtension(ext) {
  if (!ext) {
    return null;
  }
  ext = ext.startsWith(".") ? ext.slice(1) : ext;
  const grammars = lumine.grammars.getGrammars();
  return grammars.find((grammar) => {
    return grammar.fileTypes.includes(ext);
  });
}

/**
 * Tries to find a matching Lumine Grammar from KernelspecMetadata name
 *
 * @param {String} name - The KernelspecMetadata name to find a grammar for.
 * @returns {Grammar} - The matching Lumine Grammar.
 */
function getGrammarForKernelspecName(name) {
  // Check if there exists an Lumine grammar named source.${name}
  const grammar = getGrammarForLanguageName(name);
  if (grammar) {
    return grammar;
  }
  // Otherwise attempt manual matching from kernelspec name to Lumine scope
  const crosswalk = {
    python2: "source.python",
    python3: "source.python",
    bash: "source.shell",
    javascript: "source.js",
    ir: "source.r",
  };

  if (crosswalk[name]) {
    return lumine.grammars.grammarForScopeName(crosswalk[name]);
  }
}

/**
 * Converts notebook cells to Jupyter code blocks.
 *
 * @param {Cell} cell - Notebook cell to convert
 * @param {String} commentStartString - The comment syntax of the code language.
 * @returns {Object} - A Jupyter Code Block.
 */
function toJupyterCodeBlock(cell, commentStartString, literal = false) {
  const cellType = ["markdown", "raw"].includes(cell.cell_type) ? cell.cell_type : "code";
  const cellHeader = getCellHeader(commentStartString, cellType);
  let source = cell.source;
  let cellLength;

  if (!literal && cellType !== "code") {
    source = source.split("\n");
    source[0] = commentStartString + source[0];
    cellLength = source.length;
    source = source.join(linesep + commentStartString);
  } else {
    cellLength = source.split("\n").length;
  }

  return {
    cellType,
    code: cellHeader + linesep + source,
    row: cellLength + 1, // plus 1 for the header
  };
}

/**
 * Creates a Jupyter cell header
 *
 * @param {String} commentStartString - The comment syntax of the code language.
 * @param {String} cellType - The normalized cell type.
 * @returns {String} - A Jupyter Cell Header.
 */
function getCellHeader(commentStartString, cellType) {
  const marker = `${commentStartString}%%`;
  return cellType === "code" ? marker : `${marker} [${cellType}]`;
}

/**
 * Displays previous cell results inline of the provided editor, through the
 * jupyter.output service — the bubbles are jupyter-repl's. Without it the
 * source still imports; a hint says the saved results were left behind.
 * nbCells and resultRows should be the same length.
 *
 * @param {TextEditor} editor - The editor to display the results in.
 * @param {Cell[]} nbCells - The original notebook cells.
 * @param {Number[]} resultRows - The rows to display the results on.
 * @param {Function} isCurrent - Tests ownership of the imported document.
 * @param {EditorWindow} window - Window containing the imported source.
 */
function importNotebookResults(editor, nbCells, resultRows, isCurrent, window) {
  if (!isCurrent() || nbCells.length != resultRows.length) {
    return;
  }
  const output = services.getOutput();
  if (!output) {
    lumine.notifications.addInfo(
      "Install the jupyter-repl package to render the notebook's saved results inline.",
      { window },
    );
    return;
  }
  let cellNumber = 0;

  for (const cell of nbCells) {
    if (!isCurrent() || output !== services.getOutput()) return;
    const row = resultRows[cellNumber];

    switch (cell.cell_type) {
      case "code":
        if (cell.outputs.length > 0) {
          output.importOutputs(editor, {
            outputs: cell.outputs,
            row,
          });
        }

        break;

      case "markdown": {
        const markdown = output.markdownToOutput(cell.source);
        if (!isCurrent() || output !== services.getOutput()) return;
        output.importOutputs(editor, {
          outputs: [markdown],
          row,
        });
        break;
      }
    }

    cellNumber++;
  }
}

module.exports = {
  importNotebook,
  _loadNotebook,
};
