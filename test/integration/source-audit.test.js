const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const timers = require("node:timers");

describe("TODO scan failure and keyword boundaries", () => {
  let main, indie, directory, file, leases, delegate;
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "todo-source-owned-")));
    file = path.join(directory, "source.js");
    fs.writeFileSync(file, "// TODO: owned meaningful message\n");
    lumine.project.setPaths([directory]);
    const pack = await lumine.packages.activatePackage("linter-todo");
    main = pack.mainModule;
    indie = require(path.join(pack.path, "lib", "indie"));
    leases = [];
    delegate = { dispose() {}, setAllMessages: t.mock.fn() };
    leases.push(lumine.packages.serviceHub.provide("linter.registry", "1.0.0", () => delegate));
  });
  afterEach(async () => {
    leases.forEach((lease) => lease.dispose());
    await lumine.packages.deactivatePackage("linter-todo");
    lumine.config.unset("linter-todo.keywords");
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe owned TODO cleanup");
    // Windows can briefly retain a released editor or watcher handle.
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  async function resultWithinDeadline() {
    if (delegate.setAllMessages.mock.callCount()) return true;
    return new Promise((resolve) => {
      const timeout = timers.setTimeout(() => resolve(false), 2500);
      const update = delegate.setAllMessages;
      update.mock.mockImplementation(() => {
        timers.clearTimeout(timeout);
        resolve(true);
      });
    });
  }
  it("ignores an empty keyword while the production scanner still finds a configured TODO", async () => {
    lumine.config.set("linter-todo.keywords", ["", "TODO"]);
    await indie.runScan([{ projectPath: directory, targetPaths: [file] }]);
    assert.equal(await resultWithinDeadline(), true);
    const [messages] = delegate.setAllMessages.mock.calls.at(-1).arguments;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].excerpt, "TODO: owned meaningful message");
  });
  it("filters selected source paths through the current registry delegate", async (t) => {
    const included = path.join(directory, "included.js");
    fs.writeFileSync(included, "// TODO: included by the linter policy\n");
    delegate.isPathIgnored = t.mock.fn((candidate) => candidate === file);
    const fakeTask = {
      on() {},
      terminate() {},
    };
    const start = t.mock.method(require("lumine").Task, "once", () => fakeTask);

    await indie.runScan([{ projectPath: directory, targetPaths: [file, included] }]);

    globalThis.assertCalledWith(delegate.isPathIgnored, file);
    assert.deepEqual(start.mock.calls.at(-1).arguments[1], [
      { projectPath: directory, files: [included] },
    ]);
  });
  it("releases scan and busy ownership after an actual crawl rejection and allows retry", async (t) => {
    const disposed = t.mock.fn();
    leases.push(
      lumine.packages.serviceHub.provide("busy-signal", "1.0.0", {
        create: () => ({ add() {}, dispose: disposed }),
      }),
    );
    const crawl = lumine.project.crawl.bind(lumine.project);
    let calls = 0;
    t.mock.method(lumine.project, "crawl", (...args) => {
      if (++calls === 1) return Promise.reject(new Error("Owned crawl failure"));
      return crawl(...args);
    });
    await assert.rejects(
      indie.runScan(),
      (error) => error instanceof Error && error.message === "Owned crawl failure",
    );
    assert.equal(indie.scanning, false);
    assert.equal(indie.busyProvider, null);
    assert.ok(disposed.mock.callCount() > 0);
    await indie.runScan();
    assert.equal(await resultWithinDeadline(), true);
    assert.equal(indie.scanning, false);
  });

  it("preserves previous results, clears busy state and permits retry after a native worker exit", async (t) => {
    const { Task } = require("lumine");
    const originalStart = Task.prototype.start;
    const start = t.mock.method(Task.prototype, "start", function () {
      this.childProcess.kill();
    });
    const disposed = t.mock.fn();
    leases.push(
      lumine.packages.serviceHub.provide("busy-signal", "1.0.0", {
        create: () => ({ add() {}, dispose: disposed }),
      }),
    );
    const previous = [{ excerpt: "previous result" }];
    delegate.setAllMessages(previous, { showProjectView: true });
    const warn = t.mock.method(lumine.notifications, "addWarning", () => {});
    const selection = [{ projectPath: directory, targetPaths: [file] }];

    await indie.runScan(selection);
    await conditionPromise(() => !indie.scanning, "failed TODO worker retired");

    assert.equal(indie.task, null);
    assert.equal(indie.scanFiles, null);
    assert.equal(indie.busyProvider, null);
    assert.equal(disposed.mock.callCount(), 1);
    assert.deepEqual(globalThis.callArgs(delegate.setAllMessages), [
      [previous, { showProjectView: true }],
    ]);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(warn.mock.calls.at(0).arguments[0], "TODO project scan failed");
    assert.match(warn.mock.calls.at(0).arguments[1].detail, /Task process (exited|disconnected)/);

    delegate.setAllMessages.mock.resetCalls();
    start.mock.mockImplementation(originalStart);
    await indie.runScan(selection);
    assert.equal(await resultWithinDeadline(), true);
    assert.equal(indie.scanning, false);
    assert.equal(disposed.mock.callCount(), 2);
  });

  it("releases scan state after startup throws or a started task completes without results", async (t) => {
    const task = { on() {}, terminate() {} };
    const start = t.mock.method(require("lumine").Task, "once", () => {
      throw new Error("Task could not start");
    });
    const warn = t.mock.method(lumine.notifications, "addWarning", () => {});
    const selection = [{ projectPath: directory, targetPaths: [file] }];

    await indie.runScan(selection);
    assert.equal(indie.scanning, false);
    assert.equal(indie.task, null);
    assert.equal(warn.mock.calls.at(-1).arguments[1].detail, "Task could not start");

    start.mock.mockImplementation(() => task);
    await indie.runScan(selection);
    start.mock.calls.at(-1).arguments.at(-1)();
    assert.equal(indie.scanning, false);
    assert.equal(indie.task, null);
    assert.equal(
      warn.mock.calls.at(-1).arguments[1].detail,
      "The scan task finished without returning results.",
    );
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
  });

  it("disables matching when only an empty keyword is configured", async () => {
    lumine.config.set("linter-todo.keywords", [""]);
    const editor = await lumine.workspace.open(file);
    try {
      assert.deepEqual(main.provideLinter().lint(editor), []);
    } finally {
      editor.destroy();
    }
  });

  it("cancels before a delayed metadata lookup can launch a scanner", async (t) => {
    const promises = require("node:fs/promises");
    const stat = promises.stat.bind(promises);
    const read = Promise.withResolvers();
    const entered = Promise.withResolvers();
    t.mock.method(promises, "stat", (target, ...args) => {
      if (target !== file) return stat(target, ...args);
      entered.resolve();
      return read.promise;
    });
    const start = t.mock.method(require("lumine").Task, "once", () => {});
    const pending = indie.runScan([{ projectPath: directory, targetPaths: [file] }]);
    await entered.promise;
    indie.cancelScan();
    await pending;
    read.resolve(await stat(file));
    await Promise.resolve();
    assert.equal(start.mock.callCount(), 0);
    assert.equal(indie.scanning, false);
    assert.equal(indie.scanFiles, null);
  });

  it("cancels the owned crawl and releases its wait before a late failure", async (t) => {
    const crawl = Promise.withResolvers();
    crawl.promise.cancel = t.mock.fn();
    const collect = t.mock.method(lumine.project, "crawl", () => crawl.promise);
    const scanning = indie.runScan();
    await conditionPromise(() => collect.mock.callCount() === 1);
    await lumine.packages.deactivatePackage("linter-todo");
    assert.equal(crawl.promise.cancel.mock.callCount(), 1);
    await assert.doesNotReject(scanning);
    crawl.reject(new Error("Owned obsolete crawl failure"));
    await Promise.resolve();
    assert.equal(indie.scanning, false);
  });

  it("stops its worker when a scanned file is added to the workspace already using None", async (t) => {
    const task = { on() {}, terminate: t.mock.fn() };
    const start = t.mock.method(require("lumine").Task, "once", () => task);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    await indie.runScan();
    assert.equal(start.mock.callCount(), 1);
    const editor = lumine.workspace.buildTextEditor();
    editor.getBuffer().setPath(file);
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    try {
      lumine.workspace.getActivePane().addItem(editor);
      assert.equal(task.terminate.mock.callCount(), 1);
      assert.equal(indie.scanning, false);
      start.mock.calls.at(-1).arguments.at(-1)();
      assert.equal(delegate.setAllMessages.mock.callCount(), 0);
      assert.equal(warning.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  it("cancels later roots when a collected document switches to None", async (t) => {
    const editor = await lumine.workspace.open(file);
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    const crawl = Promise.withResolvers();
    const collect = t.mock.method(lumine.project, "crawl", () => crawl.promise);
    const start = t.mock.method(require("lumine").Task, "once", () => {});
    try {
      const scanning = indie.runScan([{ projectPath: directory, targetPaths: [file] }, directory]);
      await conditionPromise(() => collect.mock.callCount() === 1);
      editor.setGrammar(lumine.grammars.nullGrammar);
      crawl.resolve();
      await scanning;
      assert.equal(start.mock.callCount(), 0);
      assert.equal(indie.scanning, false);
      assert.equal(indie.scanFiles, null);
    } finally {
      crawl.resolve();
      editor.destroy();
    }
  });

  it("retires an outgoing project's pending crawl before it can start a scanner", async (t) => {
    let finish;
    const pendingResult = new Promise((resolve) => (finish = resolve));
    t.mock.method(indie, "collectFiles", () => pendingResult);
    const fakeTask = {
      on() {},
      terminate() {},
    };
    const task = t.mock.method(require("lumine").Task, "once", () => fakeTask);
    const scanning = indie.runScan();
    const nextDirectory = fs.mkdtempSync(path.join(directory, "next-project-"));
    await lumine.project.setState([nextDirectory]);
    finish([file]);
    await scanning;
    assert.equal(task.mock.callCount(), 0);
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
    assert.equal(indie.scanning, false);
  });

  it("retires the outgoing scan before incoming storage is rebound ahead of roots", async (t) => {
    let finish, reached, resume;
    const rebound = new Promise((resolve) => (reached = resolve));
    const held = new Promise((resolve) => (resume = resolve));
    const pendingResult = new Promise((resolve) => (finish = resolve));
    t.mock.method(indie, "collectFiles", () => pendingResult);
    const fakeTask = { on() {}, terminate() {} };
    const task = t.mock.method(require("lumine").Task, "once", () => fakeTask);
    const scanning = indie.runScan();
    const switchProject = lumine.packages.storage.switchProject.bind(lumine.packages.storage);
    t.mock.method(lumine.packages.storage, "switchProject", async (paths) => {
      await switchProject(paths);
      reached();
      await held;
    });
    const nextDirectory = fs.mkdtempSync(path.join(directory, "rebound-project-"));
    const transition = lumine.project.setState([nextDirectory]);
    try {
      await rebound;
      assert.deepEqual(lumine.project.getPaths(), [directory]);
      finish([file]);
      await scanning;
      assert.equal(task.mock.callCount(), 0);
      assert.equal(delegate.setAllMessages.mock.callCount(), 0);
      assert.equal(indie.scanning, false);
    } finally {
      resume();
      await transition;
    }
  });

  it("retires a pending crawl when its registry delegate is replaced", async (t) => {
    let finish, reportPaths;
    const crawl = t.mock.method(lumine.project, "crawl", ({ didFindPaths }) => {
      reportPaths = didFindPaths;
      return new Promise((resolve) => (finish = resolve));
    });
    delegate.isPathIgnored = t.mock.fn(() => false);
    const fakeTask = { on() {}, terminate() {} };
    const task = t.mock.method(require("lumine").Task, "once", () => fakeTask);
    const scanning = indie.runScan([directory, path.join(directory, "next-root")]);
    await conditionPromise(() => crawl.mock.callCount() === 1);
    const replacement = { setAllMessages: t.mock.fn() };
    indie.register(replacement, main);
    reportPaths([file]);
    finish();
    await scanning;
    assert.equal(crawl.mock.callCount(), 1);
    assert.deepEqual(globalThis.callArgs(delegate.isPathIgnored), [[directory]]);
    assert.equal(task.mock.callCount(), 0);
    assert.equal(replacement.setAllMessages.mock.callCount(), 0);
    assert.equal(indie.scanning, false);
  });

  it("does not start a worker when availability observers replace the scan's delegate", async (t) => {
    const replacement = { dispose() {}, setAllMessages: t.mock.fn() };
    const invalidate = lumine.commands.invalidateAvailability.bind(lumine.commands);
    let replaced = false;
    t.mock.method(lumine.commands, "invalidateAvailability", (change) => {
      if (indie.scanning && !replaced) {
        replaced = true;
        leases.push(
          lumine.packages.serviceHub.provide("linter.registry", "1.0.0", () => replacement),
        );
      }
      return invalidate(change);
    });
    const fakeTask = {
      on() {},
      terminate() {},
    };
    const start = t.mock.method(require("lumine").Task, "once", () => fakeTask);

    await indie.runScan([{ projectPath: directory, targetPaths: [file] }]);

    assert.equal(indie.indieDelegate, replacement);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(replacement.setAllMessages.mock.callCount(), 0);
    assert.equal(indie.scanning, false);
  });

  it("keeps the restored delegate's scan separate from late callbacks of the retired worker", async (t) => {
    const warn = t.mock.method(lumine.notifications, "addWarning", () => {});
    const replacement = {
      dispose: t.mock.fn(),
      isPathIgnored: t.mock.fn(() => false),
      setAllMessages: t.mock.fn(),
    };
    delegate.isPathIgnored = t.mock.fn(() => false);
    const replacementEdge = lumine.packages.serviceHub.provide(
      "linter.registry",
      "1.0.0",
      () => replacement,
    );
    leases.push(replacementEdge);
    const workers = [];
    t.mock.method(require("lumine").Task, "once", (...args) => {
      const callbacks = new Map();
      const worker = {
        on(event, receive) {
          callbacks.set(event, receive);
        },
        receive: (result) => callbacks.get("linter-todo:project-scan")(result),
        fail: (error) => callbacks.get("task:failed")(error),
        finish: args.at(-1),
        terminate: t.mock.fn(),
      };
      workers.push(worker);
      return worker;
    });

    const selection = [{ projectPath: directory, targetPaths: [file] }];
    await indie.runScan(selection);
    const retired = workers[0];
    globalThis.assertCalledWith(replacement.isPathIgnored, file);

    replacementEdge.dispose();
    assert.equal(retired.terminate.mock.callCount(), 1);
    assert.equal(replacement.dispose.mock.callCount(), 1);
    assert.equal(indie.indieDelegate, delegate);
    await indie.runScan(selection);
    globalThis.assertCalledWith(delegate.isPathIgnored, file);
    const current = workers[1];

    retired.receive({ messages: [{ excerpt: "obsolete" }] });
    retired.fail(new Error("obsolete failure"));
    retired.finish();
    assert.equal(indie.scanning, true);
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
    assert.equal(replacement.setAllMessages.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 0);

    const messages = [{ excerpt: "restored" }];
    current.receive({ messages });
    assert.deepEqual(globalThis.callArgs(delegate.setAllMessages), [
      [messages, { showProjectView: true }],
    ]);
    assert.equal(indie.scanning, false);
  });
});
