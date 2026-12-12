const path = require("path");
const os = require("os");
const { promises } = require("fs");
const pendingExports = new Map();

const cells = require("./cells");
const services = require("./services");

// The cell ranges of the editor as an nbformat notebook. Kernel metadata comes
// from the jupyter.kernel service when a kernel is live; a notebook without a
// kernelspec is still valid, so exporting works with no kernel and with no
// jupyter-repl at all.
async function buildNotebook(editor) {
  const nbformat = require("./nbformat");
  const notebookCells = [];
  const descriptors = await cells.getCellDescriptors(editor);
  const sourceOptions = { preserveSourceLineEndings: cells.isIPythonDocument(editor) };

  for (const { source, cellType } of descriptors) {
    if (cellType === "code") {
      notebookCells.push(nbformat.makeCodeCell(source, sourceOptions));
    } else if (cellType === "markdown") {
      notebookCells.push(nbformat.makeMarkdownCell(source, sourceOptions));
    } else if (cellType === "raw") {
      notebookCells.push(nbformat.makeRawCell(source, sourceOptions));
    }
  }

  const kernelSpec = services.getKernel()?.getKernelForEditor?.(editor)?.kernelSpec;
  return nbformat.makeNotebook(notebookCells, kernelSpec);
}

async function exportNotebook(editor) {
  if (!editor || editor.isDestroyed()) return;
  const generation = services.getLifecycleGeneration();
  const buffer = editor.getBuffer();
  const pathRevision = buffer.getPathRevision();
  const revision = buffer.getTextRevision();
  const isCurrent = () =>
    generation === services.getLifecycleGeneration() &&
    !editor.isDestroyed() &&
    editor.getBuffer() === buffer &&
    buffer.getPathRevision() === pathRevision &&
    buffer.getTextRevision() === revision;
  const editorPath = editor.getPath();
  const directory = editorPath ? path.dirname(editorPath) : os.homedir();
  const rawFileName = editorPath ? path.basename(editorPath, path.extname(editorPath)) : "untitled";
  const noteBookPath = path.join(directory, `${rawFileName}.ipynb`);

  const { canceled, filePath } = await lumine.window.showSaveDialog({
    title: editor.getTitle(),
    defaultPath: noteBookPath,
  });
  if (canceled || !filePath || !isCurrent()) return;
  const destination = path.extname(filePath) ? filePath : filePath + ".ipynb";
  const absolute = path.resolve(destination);
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  // Keep the user's confirmation order even if the first cell index is
  // slow to settle. Other destinations remain independent.
  const previous = pendingExports.get(key) ?? Promise.resolve();
  const saving = previous
    .then(async () => {
      if (!isCurrent()) return;
      const notebook = await buildNotebook(editor);
      // A closed editor can yield an empty list of cells. Never replace the
      // chosen destination with that result or a later source revision.
      if (!isCurrent()) return;
      const { stringifyNotebook } = require("./nbformat");
      await promises.writeFile(destination, stringifyNotebook(notebook));
      lumine.notifications.addSuccess("Save successful", {
        detail: `Saved notebook as ${destination}`,
      });
    })
    .catch((error) => {
      lumine.notifications.addError("Error saving file", { detail: error.message });
    });
  pendingExports.set(key, saving);
  try {
    await saving;
  } finally {
    if (pendingExports.get(key) === saving) pendingExports.delete(key);
  }
}

module.exports = {
  exportNotebook,
  buildNotebook,
};
