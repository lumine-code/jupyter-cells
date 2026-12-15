# jupyter-cells

Navigate, run, and organize code cells marked with # %% comments.

A `# %%` comment splits a plain source file into runnable cells — the script twin of a Jupyter notebook. This package owns that structure in the editor: moving between cells, selecting, reordering and folding them, drawing their boundaries, running them through the jupyter-repl package's kernels, and converting to and from `.ipynb` notebooks.

## Features

- **Cell markers**: recognizes runs of two or more `%` characters in every grammar's own comment syntax, plus `<codecell>` tags and `In[n]` prompts from exported notebooks. Additional `%` characters express outline depth but still create one cell boundary, and a title may follow any marker.
- **Run commands**: runs a cell, every cell, or everything above the cursor through the jupyter-repl package, with recalculate variants that restart the kernel first.
- **Navigation**: moves the cursor between cells, and selects or extends the selection cell by cell.
- **Reordering**: swaps a cell with its neighbour above or below, inventing the boundary marker where the file's top needs one.
- **Folding**: folds the current cell, or everything except it.
- **Boundary lines**: draws a line on every marker row, live with the setting and customisable from your stylesheet, and shows the same boundaries on the scrollbar and minimap via the marker hub. Choosing None as the grammar clears the boundaries and pauses cell indexing until a grammar is restored.
- **Notebook import and export**: imports a Python `.ipynb` as literal `.ipy` source with code, Markdown and raw cells, suggests its `.ipy` filename when saving, and exports all three types with their source newlines preserved. Other languages retain commented non-code cells. Saved results render inline when jupyter-repl is present.
- **Code lenses**: offers Run Cell and Run All Above links above each marker through the code-lens package.
- **Typed cells**: `# %% [markdown]` and `# %% [raw]` select literal bodies in `.ipy`; `[md]` abbreviates Markdown and `[code]` explicitly selects code. Bare words are titles, so `# %% markdown notes` remains code. Other source languages keep legacy bare Markdown metadata. IPython boundaries come from its syntax tree, excluding marker text inside strings or Python expressions.

![Python cell boundaries and executed results in the source editor.](.github/demo.png)

## Installation

To install `jupyter-cells` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/jupyter-cells`.

## Commands

Commands available in `lumine-workspace`:

- `jupyter-cells:import-notebook`: open an ipynb notebook as a source file.

Commands available in `lumine-text-editor:not([mini]):not(.jupyter-notebook-container lumine-text-editor)` and `.jupyter-notebook-container`:

- `jupyter-cells:run-cell`: run the cell holding the cursor,
- `jupyter-cells:run-cell-and-move-down`: run the cell holding the cursor and move on to the next,
- `jupyter-cells:move-down-and-run-cell` (`Alt-J C D`): move to the next existing cell and run it, staying there. An empty cell stops the step without executing later code,
- `jupyter-cells:run-all`: run every cell in the file, from the top,
- `jupyter-cells:run-all-above`: run every cell above the cursor,
- `jupyter-cells:recalculate-all`: restart the kernel, clear the results, and run everything,
- `jupyter-cells:recalculate-all-above`: restart the kernel and run everything above the cursor.

Commands available in `lumine-text-editor:not([mini])`:

- `jupyter-cells:go-to-next-cell`: move the cursor to the start of the next cell,
- `jupyter-cells:go-to-previous-cell`: move the cursor to the start of the previous cell,
- `jupyter-cells:select-cell`: select the whole of the cell holding the cursor,
- `jupyter-cells:select-previous-cell`: extend the selection to take in the previous cell,
- `jupyter-cells:select-next-cell`: extend the selection to take in the next cell,
- `jupyter-cells:fold-current-cell`: fold the cell holding the cursor,
- `jupyter-cells:fold-all-but-current-cell`: fold every cell except the one holding the cursor,
- `jupyter-cells:export-notebook`: write this file out as an ipynb notebook.

Commands available in `lumine-text-editor:not([mini]):not([readonly])`:

- `jupyter-cells:move-cell-up`: swap this cell with the one above it,
- `jupyter-cells:move-cell-down`: swap this cell with the one below it.

## Documentation

- [Notebook conversion](docs/notebook-conversion.md): import, export, cell types and exact source preservation.
- [IPython and Jupyter cells](https://github.com/lumine-code/jupyter-repl/blob/master/docs/4_ipython.md): source documents, magics, execution and analysis.
- [`jupyter.cells` service](docs/jupyter.cells.md): cell discovery and source ranges.

## Customization

The boundary line drawn on marker rows can be adjusted in the `styles.css` file, e.g. change its color:

```css
.line.jupyter-cells-breakpoint::before {
  --jupyter-cells-breakpoint-color: var(--accent-indicator-color);
  height: 2px;
}
```

## Services

- [`jupyter.cells`](docs/jupyter.cells.md): provided to answer cell ranges, types, and boundary positions — to the scrollbar marker layer, and to jupyter-repl's own run paths.
- `code-lens.provider`: provided to render Run Cell and Run All Above links above each cell marker.
- `marker.layer`: provided to draw the cell boundaries on the editor's overview maps (scrollbar, minimap).
- `jupyter.execution`: consumed to run the computed cells through jupyter-repl's kernels and result bubbles.
- `jupyter.adapter`: consumed to capture the dispatched notebook's execution targets.
- `jupyter.kernel`: consumed to stamp the running kernel's spec into an exported notebook.
- `jupyter.output`: consumed to restore saved output bubbles when importing a notebook.
- `background-tips.provider`: provided to teach source-cell execution in the empty workspace.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
