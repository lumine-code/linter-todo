const { Task, ProjectPathIndex, classifyPaths, waitWithSignal } = require("lumine");
const path = require("path");
const { KNOWN_EXTENSIONS } = require("./comment-regions");

function fileKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeScanItem(item) {
  if (typeof item === "string") {
    return { projectPath: item, targetPaths: [item] };
  }

  return {
    projectPath: item.projectPath,
    targetPaths:
      Array.isArray(item.targetPaths) && item.targetPaths.length
        ? item.targetPaths
        : [item.projectPath],
  };
}

function isScannable(filePath) {
  return KNOWN_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

class ProjectLinter {
  constructor() {
    this.indieDelegate = null;
    this.busySelection = null;
    this.busyProvider = null;
    this.scanning = false;
    this.main = null;
    this.scanController = null;
    this.task = null;
    this.treeSelection = null;
  }

  register(delegate, main) {
    if (this.indieDelegate === delegate && this.main === main) return;
    this.indieDelegate = delegate;
    this.main = main;
    this.cancelScan();
  }

  setBusySelection(selection) {
    this.busySelection = selection;
  }

  get busySignal() {
    return this.busySelection?.current ?? null;
  }

  setTreeSelection(selection) {
    this.treeSelection = selection;
  }

  get treeView() {
    return this.treeSelection?.current ?? null;
  }

  refreshBusyMessage() {
    const scan = this.scanController;
    const service = this.busySignal;
    const active = () =>
      scan &&
      this.scanning &&
      this.scanController === scan &&
      this.busySignal === service &&
      !this.busyProvider;
    this.disposeBusyMessage();
    if (!active()) return;
    const provider = service?.create?.();
    if (!provider) return;
    if (!active()) {
      provider.dispose();
      return;
    }
    this.busyProvider = provider;
    try {
      provider.add("Scanning project for TODOs");
    } catch (error) {
      if (this.busyProvider === provider) this.disposeBusyMessage();
      throw error;
    }
  }

  disposeBusyMessage() {
    const provider = this.busyProvider;
    this.busyProvider = null;
    provider?.dispose();
  }

  getSelectedScanItems(signal) {
    const paths = this.treeView?.selectedPaths?.() ?? [];
    const roots = new ProjectPathIndex(lumine.project.getPaths(), { first: true });
    return roots.group(paths, { signal });
  }

  runSelectedScan() {
    return this.runScan(null, { selected: true });
  }

  // Gathers the files to scan for one entry of the scan list.
  //
  // Directories go through `lumine.project.crawl()` so the editor's ripgrep does
  // the walking — which is also what makes `.gitignore` apply, unless the user
  // turns `excludeVcsIgnoredPaths` off. Explicit file targets bypass the crawl.
  async collectFiles(targetPaths, ignoredNames, delegate, signal, scanFiles = new Set()) {
    const directoryPaths = [];
    const files = [];
    const isPathIgnored = (filePath) => delegate?.isPathIgnored?.(filePath) ?? false;

    const targets = targetPaths.filter((file) => !isPathIgnored(file));
    const kinds = await classifyPaths(targets, { signal });
    if (signal?.aborted) return [];
    for (const [index, target] of targets.entries()) {
      if (kinds[index] === "directory") directoryPaths.push(target);
      else if (kinds[index] != null) files.push(target);
    }

    if (directoryPaths.length) {
      if (signal?.aborted) return [];
      const crawl = lumine.project.crawl({
        directoryPaths,
        ignoredNames,
        excludeVcsIgnoredPaths: lumine.config.get("linter-todo.excludeVcsIgnoredPaths"),
        didFindPaths: (paths) => {
          if (!signal?.aborted) for (const file of paths) files.push(file);
        },
      });
      await waitWithSignal(crawl, signal, () => crawl.cancel?.());
      if (signal?.aborted) return [];
    }

    const none = lumine.grammars.nullGrammar;
    const associated = lumine.config.get("core.customFileTypes")?.[none.scopeName];
    const accepted = [];
    let deadline = performance.now() + 4;
    for (const file of files) {
      if (performance.now() >= deadline) {
        await new Promise((resolve) => setImmediate(resolve));
        if (signal?.aborted) return [];
        deadline = performance.now() + 4;
      }
      if (!isScannable(file) || isPathIgnored(file)) continue;
      const key = fileKey(file);
      if (scanFiles.has(key)) continue;
      // The last matching pane has always supplied the live grammar. Only
      // closed files use the path association for None.
      const editor = lumine.workspace.getTextEditorsForPath(file).at(-1);
      const disabled = editor
        ? editor.getGrammar() === none
        : associated?.length && lumine.grammars.getGrammarScore(none, file, "") > 0;
      if (disabled) continue;
      scanFiles.add(key);
      accepted.push(file);
    }
    return accepted;
  }

  async runScan(scanItems = null, { selected = false } = {}) {
    const delegate = this.indieDelegate;
    const main = this.main;
    if (!delegate || !main?.regex || this.scanning) return;

    const scan = new AbortController();
    this.scanController = scan;
    this.scanning = true;
    const ownsScan = () => this.scanController === scan && this.indieDelegate === delegate;
    const isCurrent = () => this.scanning && ownsScan();
    const finish = () => {
      if (!isCurrent()) return;
      this.scanning = false;
      this.task = null;
      this.scanFiles = null;
      this.disposeBusyMessage();
      lumine.commands.invalidateAvailability();
    };
    lumine.commands.invalidateAvailability();
    if (!isCurrent()) return;

    const ignoredNames = lumine.config.get("linter-todo.ignoredNames") || [];

    const scanTargets = [];
    // Explicit targets, directory results and nested roots can overlap.
    // Expose each accepted path to cancellation while later roots still crawl.
    const scanFiles = new Set();
    this.scanFiles = scanFiles;
    try {
      this.refreshBusyMessage();
      if (!isCurrent()) return;
      const resolvedScanItems = selected
        ? await this.getSelectedScanItems(scan.signal)
        : scanItems || lumine.project.getPaths();
      if (!isCurrent()) return;
      if (!resolvedScanItems.length) {
        finish();
        if (selected && ownsScan()) {
          lumine.notifications.addWarning("TODO selected scan skipped", {
            detail: "Select one or more files or folders in the tree view first.",
            dismissable: true,
          });
        }
        return;
      }
      for (const scanItem of resolvedScanItems) {
        const { projectPath, targetPaths } = normalizeScanItem(scanItem);
        const files = await this.collectFiles(
          targetPaths,
          ignoredNames,
          delegate,
          scan.signal,
          scanFiles,
        );
        if (!isCurrent()) return;
        scanTargets.push({ projectPath, files });
      }
    } catch (error) {
      if (!isCurrent()) return;
      finish();
      throw error;
    }
    if (!isCurrent()) return;

    const taskPath = path.join(__dirname, "scanner.js");
    let receivedResults = false;
    const fail = (error) => {
      if (!isCurrent() || receivedResults) return;
      finish();
      if (!ownsScan()) return;
      lumine.notifications.addWarning("TODO project scan failed", {
        detail: error.message,
        dismissable: true,
      });
    };
    let task;
    try {
      task = Task.once(
        taskPath,
        scanTargets,
        main.regex.source,
        main.regex.flags,
        main.severity,
        main.keywordLength,
        () => fail(new Error("The scan task finished without returning results.")),
      );
    } catch (error) {
      fail(error);
      return;
    }
    if (!isCurrent()) {
      task.terminate();
      return;
    }
    this.task = task;
    task.on("task:failed", fail);

    task.on("linter-todo:project-scan", ({ messages = [], errors = [] } = {}) => {
      if (!isCurrent()) return;
      receivedResults = true;

      delegate.setAllMessages(messages, {
        showProjectView: true,
      });

      for (const error of errors) {
        if (!isCurrent()) return;
        console.error("[linter-todo] Project scan failed:", error);
        lumine.notifications.addWarning("TODO project scan failed", {
          detail: error.projectPath ? `${error.projectPath}\n\n${error.message}` : error.message,
          dismissable: true,
        });
      }

      finish();
    });
  }

  cancelScanForEditor(editor) {
    if (!this.scanFiles || editor.getGrammar?.() !== lumine.grammars.nullGrammar) return;
    const file = editor.getPath();
    if (file && this.scanFiles.has(fileKey(file))) this.cancelScan();
  }

  cancelScan() {
    const scan = this.scanController;
    this.scanController = null;
    scan?.abort();
    if (this.task && typeof this.task.terminate === "function") {
      this.task.terminate();
    }
    this.task = null;
    this.scanFiles = null;
    this.disposeBusyMessage();
    this.scanning = false;
    lumine.commands.invalidateAvailability();
  }

  dispose() {
    this.busySelection = null;
    this.treeSelection = null;
    this.main = null;
    this.indieDelegate = null;
    this.cancelScan();
  }
}

module.exports = new ProjectLinter();
