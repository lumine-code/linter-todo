const { Task, waitWithSignal } = require("lumine");
const fs = require("fs");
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
    this.busySignal = null;
    this.busyProvider = null;
    this.scanning = false;
    this.main = null;
    this.scanController = null;
    this.task = null;
    this.treeView = null;
  }

  register(delegate, main) {
    if (this.indieDelegate === delegate && this.main === main) return;
    this.indieDelegate = delegate;
    this.main = main;
    this.cancelScan();
  }

  setBusySignal(busySignal) {
    this.busySignal = busySignal;
  }

  setTreeView(treeView) {
    this.treeView = treeView;
    lumine.commands.invalidateAvailability();
  }

  startBusyMessage() {
    this.disposeBusyMessage();
    if (this.busySignal && typeof this.busySignal.create === "function") {
      this.busyProvider = this.busySignal.create();
      this.busyProvider.add("Scanning project for TODOs");
    }
  }

  disposeBusyMessage() {
    const provider = this.busyProvider;
    this.busyProvider = null;
    provider?.dispose();
  }

  getProjectPathForPath(filePath, projectPaths = lumine.project.getPaths()) {
    return projectPaths.find((projectPath) => {
      const relativePath = path.relative(projectPath, filePath);
      return (
        relativePath === "" ||
        (relativePath !== ".." &&
          !relativePath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativePath))
      );
    });
  }

  getSelectedScanItems() {
    if (!this.treeView || typeof this.treeView.selectedPaths !== "function") return [];

    const projectPaths = lumine.project.getPaths();
    const scanItemsByProject = new Map();
    for (const selectedPath of new Set(this.treeView.selectedPaths())) {
      if (!selectedPath) continue;
      try {
        if (!fs.existsSync(selectedPath)) continue;
      } catch {
        continue;
      }
      const projectPath = this.getProjectPathForPath(selectedPath, projectPaths);
      if (!projectPath) continue;

      if (!scanItemsByProject.has(projectPath)) {
        scanItemsByProject.set(projectPath, {
          projectPath,
          targetPaths: [],
        });
      }
      scanItemsByProject.get(projectPath).targetPaths.push(selectedPath);
    }

    return Array.from(scanItemsByProject.values());
  }

  runSelectedScan() {
    const scanItems = this.getSelectedScanItems();
    if (!scanItems.length) {
      lumine.notifications.addWarning("TODO selected scan skipped", {
        detail: "Select one or more files or folders in the tree view first.",
        dismissable: true,
      });
      return;
    }

    this.runScan(scanItems);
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

    for (const targetPath of targetPaths) {
      if (isPathIgnored(targetPath)) continue;
      try {
        if (fs.statSync(targetPath).isDirectory()) {
          directoryPaths.push(targetPath);
        } else {
          files.push(targetPath);
        }
      } catch {
        // unreadable target, skip it
      }
    }

    if (directoryPaths.length) {
      if (signal?.aborted) return [];
      const crawl = lumine.project.crawl({
        directoryPaths,
        ignoredNames,
        excludeVcsIgnoredPaths: lumine.config.get("linter-todo.excludeVcsIgnoredPaths"),
        didFindPaths: (paths) => {
          if (!signal?.aborted) files.push(...paths);
        },
      });
      await waitWithSignal(crawl, signal, () => crawl.cancel?.());
      if (signal?.aborted) return [];
    }

    const none = lumine.grammars.nullGrammar;
    const associated = lumine.config.get("core.customFileTypes")?.[none.scopeName];
    return files.filter((file) => {
      if (!isScannable(file) || isPathIgnored(file)) return false;
      const key = fileKey(file);
      if (scanFiles.has(key)) return false;
      // The last matching pane has always supplied the live grammar. Only
      // closed files use the path association for None.
      const editor = lumine.workspace.getTextEditorsForPath(file).at(-1);
      const disabled = editor
        ? editor.getGrammar() === none
        : associated?.length && lumine.grammars.getGrammarScore(none, file, "") > 0;
      if (disabled) return false;
      scanFiles.add(key);
      return true;
    });
  }

  async runScan(scanItems = null) {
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
    this.startBusyMessage();
    if (!isCurrent()) return;

    const resolvedScanItems = scanItems || lumine.project.getPaths();
    if (!resolvedScanItems.length) {
      finish();
      return;
    }

    const ignoredNames = lumine.config.get("linter-todo.ignoredNames") || [];

    const scanTargets = [];
    // Explicit targets, directory results and nested roots can overlap.
    // Expose each accepted path to cancellation while later roots still crawl.
    const scanFiles = new Set();
    this.scanFiles = scanFiles;
    try {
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
    this.busySignal = null;
    this.treeView = null;
    this.main = null;
    this.indieDelegate = null;
    this.cancelScan();
  }
}

module.exports = new ProjectLinter();
