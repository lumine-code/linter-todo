# linter-todo

Report TODO-style keywords as linter messages.

Messages are reported at hint level by default, using the same default keywords as the built-in `language-todo` package.

## Features

- **Editor scan**: reports TODO-style keywords in open editors as hint-level linter messages.
- **Project scan**: scans whole projects or tree-view selections in a background task and reports results through the indie linter API.
- **Notebook support**: scans regular source files and Jupyter notebooks (`.ipynb`); in notebook mode each code cell is scanned individually and messages are mapped to the correct cell via [jupyter-view](https://github.com/lumine-code/jupyter-view).
- **Comment detection**: restricts matches to comment regions only, consistent with the built-in `language-todo` package.
- **Configurable keywords**: the list of detected keywords can be adjusted in the package settings.
- **Configurable severity**: matches are reported as hints, and any other severity can be selected in the package settings.
- **Ignore awareness**: project scans respect the editor's and package's ignored names, the linter ignore glob and the package's VCS policy.

![Collect TODO and FIXME annotations as navigable diagnostics.](.github/demo.png)

## Installation

To install `linter-todo` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/linter-todo`.

## Commands

Commands available in `lumine-workspace`:

- `linter-todo:toggle-state`: toggle config of linter state,
- `linter-todo:lint-projects`: scan entire project for TODO keywords.

Commands available in `.tree-view`:

- `linter-todo:lint-selected`: scan selected tree-view files or folders for TODO keywords.

## Usage

The following keywords are detected by default: `TODO`, `FIXME`, `CHANGED`, `XXX`, `IDEA`, `HACK`, `NOTE`, `REVIEW`, `NB`, `BUG`, `QUESTION`, `COMBAK`, `TEMP`, `DEBUG`, `OPTIMIZE`, `WARNING`.

Both scan modes restrict matches to comment regions only.

Scanning uses immutable source snapshots, bounded literal-search windows and an incremental comment cursor. Project workers decode files in chunks and return diagnostics without transferring source text; notebook code cells provide their snapshots directly. There is no whole-document string or per-row comment-map allocation. Edits and cancellation discard obsolete results.

Diagnostic excerpts are previews, visibly elided after 1,024 UTF-16 units, with at most eight continuation rows. A scan exceeding 10,000 diagnostics fails explicitly instead of publishing a partial list. Keywords are single-line literals of at most 4,096 units each, with a 65,536-unit combined pattern budget checked before compilation.

**Editor scan** uses hardcoded comment syntax for known file extensions, matching project scan behavior and avoiding tokenizer timing races when a file is first opened. Unknown extensions fall back to the tokenizer: a match is accepted only if its scope descriptor includes a `comment` scope or the file root is `text.plain`.

**Project scan** uses hardcoded comment syntax per file extension, since no tokenizer is available for files not open in the editor. Single-line and block comment markers are defined for all built-in extensions. Plain text files (`.txt`) are accepted in full. Files with no known comment syntax (e.g. `.json`, `.md`) produce no matches. Supported extensions: `.c` `.cpp` `.h` `.hpp` `.cs` `.java` `.js` `.ts` `.jsx` `.tsx` `.vue` `.svelte` `.astro` `.html` `.css` `.scss` `.less` `.xml` `.py` `.ipy` `.rb` `.pl` `.pm` `.sh` `.bash` `.zsh` `.ps1` `.bat` `.cmd` `.go` `.rs` `.swift` `.kt` `.dart` `.scala` `.hs` `.ml` `.el` `.clj` `.ex` `.exs` `.erl` `.yaml` `.yml` `.toml` `.cfg` `.ini` `.conf` `.sql` `.lua` `.r` `.m` `.tex` `.vim` `.coffee` `.cson` `.dat` `.gra` `.grb` `.txt`.

## Services

- `linter.provider`: provided to the linter package; exposes the TODO file linter with its name, grammar scopes and `lint` function.
- `linter.registry`: consumed to apply the linter's path policy and report project-wide scan results through an indie linter delegate.
- `busy-signal`: consumed to show a busy message while project scans are running.
- `tree-view.selection`: consumed to resolve the selected files or folders for `linter-todo:lint-selected`.

The most recently registered active tree selection provider supplies selected paths. Withdrawing it restores the preceding active registration; withdrawing one registration of a shared provider keeps its other registrations usable. The package releases its registrations without disposing the provider itself.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
