const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const timers = require("node:timers");

describe("TODO scan failure and keyword boundaries", () => {
  let main, indie, directory, file, leases, delegate;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.useRealClock();
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      spyOn(lumine.shell, name).and.resolveTo();
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "todo-source-owned-")));
    file = path.join(directory, "source.js");
    fs.writeFileSync(file, "// TODO: owned meaningful message\n");
    lumine.project.setPaths([directory]);
    const pack = await lumine.packages.activatePackage("linter-todo");
    main = pack.mainModule;
    indie = require(path.join(pack.path, "lib", "indie"));
    leases = [];
    delegate = { dispose() {}, setAllMessages: jasmine.createSpy("owned TODO results") };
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
    if (delegate.setAllMessages.calls.count()) return true;
    return new Promise((resolve) => {
      const timeout = timers.setTimeout(() => resolve(false), 2500);
      const update = delegate.setAllMessages;
      update.and.callFake(() => {
        timers.clearTimeout(timeout);
        resolve(true);
      });
    });
  }
  it("ignores an empty keyword while the production scanner still finds a configured TODO", async () => {
    lumine.config.set("linter-todo.keywords", ["", "TODO"]);
    await indie.runScan([{ projectPath: directory, targetPaths: [file] }]);
    expect(await resultWithinDeadline()).toBe(true);
    const [messages] = delegate.setAllMessages.calls.mostRecent().args;
    expect(messages.length).toBe(1);
    expect(messages[0].excerpt).toBe("TODO: owned meaningful message");
  });
  it("filters selected source paths through the current registry delegate", async () => {
    const included = path.join(directory, "included.js");
    fs.writeFileSync(included, "// TODO: included by the linter policy\n");
    delegate.isPathIgnored = jasmine.createSpy().and.callFake((candidate) => candidate === file);
    const start = spyOn(require("lumine").Task, "once").and.returnValue({
      on() {},
      terminate() {},
    });

    await indie.runScan([{ projectPath: directory, targetPaths: [file, included] }]);

    expect(delegate.isPathIgnored).toHaveBeenCalledWith(file);
    expect(start.calls.mostRecent().args[1]).toEqual([
      { projectPath: directory, files: [included] },
    ]);
  });
  it("releases scan and busy ownership after an actual crawl rejection and allows retry", async () => {
    const disposed = jasmine.createSpy("owned busy disposal");
    leases.push(
      lumine.packages.serviceHub.provide("busy-signal", "1.0.0", {
        create: () => ({ add() {}, dispose: disposed }),
      }),
    );
    const crawl = lumine.project.crawl.bind(lumine.project);
    let calls = 0;
    spyOn(lumine.project, "crawl").and.callFake((...args) => {
      if (++calls === 1) return Promise.reject(new Error("Owned crawl failure"));
      return crawl(...args);
    });
    await expectAsync(indie.runScan()).toBeRejectedWithError("Owned crawl failure");
    expect(indie.scanning).toBe(false);
    expect(indie.busyProvider).toBeNull();
    expect(disposed).toHaveBeenCalled();
    await indie.runScan();
    expect(await resultWithinDeadline()).toBe(true);
    expect(indie.scanning).toBe(false);
  });

  it("preserves previous results, clears busy state and permits retry after a native worker exit", async () => {
    const { Task } = require("lumine");
    const originalStart = Task.prototype.start;
    const start = spyOn(Task.prototype, "start").and.callFake(function () {
      this.childProcess.kill();
    });
    const disposed = jasmine.createSpy("dispose busy task");
    leases.push(
      lumine.packages.serviceHub.provide("busy-signal", "1.0.0", {
        create: () => ({ add() {}, dispose: disposed }),
      }),
    );
    const previous = [{ excerpt: "previous result" }];
    delegate.setAllMessages(previous, { showProjectView: true });
    const warn = spyOn(lumine.notifications, "addWarning");
    const selection = [{ projectPath: directory, targetPaths: [file] }];

    await indie.runScan(selection);
    await conditionPromise(() => !indie.scanning, "failed TODO worker retired");

    expect(indie.task).toBeNull();
    expect(indie.scanFiles).toBeNull();
    expect(indie.busyProvider).toBeNull();
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(delegate.setAllMessages.calls.allArgs()).toEqual([
      [previous, { showProjectView: true }],
    ]);
    expect(warn.calls.count()).toBe(1);
    expect(warn.calls.first().args[0]).toBe("TODO project scan failed");
    expect(warn.calls.first().args[1].detail).toMatch(/Task process (exited|disconnected)/);

    delegate.setAllMessages.calls.reset();
    start.and.callFake(originalStart);
    await indie.runScan(selection);
    expect(await resultWithinDeadline()).toBe(true);
    expect(indie.scanning).toBe(false);
    expect(disposed).toHaveBeenCalledTimes(2);
  });

  it("releases scan state after startup throws or a started task completes without results", async () => {
    const task = { on() {}, terminate() {} };
    const start = spyOn(require("lumine").Task, "once").and.throwError("Task could not start");
    const warn = spyOn(lumine.notifications, "addWarning");
    const selection = [{ projectPath: directory, targetPaths: [file] }];

    await indie.runScan(selection);
    expect(indie.scanning).toBe(false);
    expect(indie.task).toBeNull();
    expect(warn.calls.mostRecent().args[1].detail).toBe("Task could not start");

    start.and.returnValue(task);
    await indie.runScan(selection);
    start.calls.mostRecent().args.at(-1)();
    expect(indie.scanning).toBe(false);
    expect(indie.task).toBeNull();
    expect(warn.calls.mostRecent().args[1].detail).toBe(
      "The scan task finished without returning results.",
    );
    expect(delegate.setAllMessages).not.toHaveBeenCalled();
  });

  it("disables matching when only an empty keyword is configured", async () => {
    lumine.config.set("linter-todo.keywords", [""]);
    const editor = await lumine.workspace.open(file);
    try {
      expect(main.provideLinter().lint(editor)).toEqual([]);
    } finally {
      editor.destroy();
    }
  });

  it("cancels the owned crawl and releases its wait before a late failure", async () => {
    const crawl = Promise.withResolvers();
    crawl.promise.cancel = jasmine.createSpy("cancel crawl");
    spyOn(lumine.project, "crawl").and.returnValue(crawl.promise);
    const scanning = indie.runScan();
    await lumine.packages.deactivatePackage("linter-todo");
    expect(crawl.promise.cancel).toHaveBeenCalledTimes(1);
    await expectAsync(scanning).toBeResolved();
    crawl.reject(new Error("Owned obsolete crawl failure"));
    await Promise.resolve();
    expect(indie.scanning).toBe(false);
  });

  it("stops its worker when a scanned file is added to the workspace already using None", async () => {
    const task = { on() {}, terminate: jasmine.createSpy("terminate TODO scanner") };
    const start = spyOn(require("lumine").Task, "once").and.returnValue(task);
    const warning = spyOn(lumine.notifications, "addWarning");
    await indie.runScan();
    expect(start).toHaveBeenCalledTimes(1);
    const editor = lumine.workspace.buildTextEditor();
    editor.getBuffer().setPath(file);
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    try {
      lumine.workspace.getActivePane().addItem(editor);
      expect(task.terminate).toHaveBeenCalledTimes(1);
      expect(indie.scanning).toBe(false);
      start.calls.mostRecent().args.at(-1)();
      expect(delegate.setAllMessages).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
    } finally {
      editor.destroy();
    }
  });

  it("cancels later roots when a collected document switches to None", async () => {
    const editor = await lumine.workspace.open(file);
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    const crawl = Promise.withResolvers();
    const collect = spyOn(lumine.project, "crawl").and.returnValue(crawl.promise);
    const start = spyOn(require("lumine").Task, "once");
    try {
      const scanning = indie.runScan([{ projectPath: directory, targetPaths: [file] }, directory]);
      await conditionPromise(() => collect.calls.count() === 1);
      editor.setGrammar(lumine.grammars.nullGrammar);
      crawl.resolve();
      await scanning;
      expect(start).not.toHaveBeenCalled();
      expect(indie.scanning).toBeFalse();
      expect(indie.scanFiles).toBeNull();
    } finally {
      crawl.resolve();
      editor.destroy();
    }
  });

  it("retires an outgoing project's pending crawl before it can start a scanner", async () => {
    let finish;
    spyOn(indie, "collectFiles").and.returnValue(new Promise((resolve) => (finish = resolve)));
    const task = spyOn(require("lumine").Task, "once").and.returnValue({
      on() {},
      terminate() {},
    });
    const scanning = indie.runScan();
    const nextDirectory = fs.mkdtempSync(path.join(directory, "next-project-"));
    await lumine.project.setState([nextDirectory]);
    finish([file]);
    await scanning;
    expect(task).not.toHaveBeenCalled();
    expect(delegate.setAllMessages).not.toHaveBeenCalled();
    expect(indie.scanning).toBe(false);
  });

  it("retires the outgoing scan before incoming storage is rebound ahead of roots", async () => {
    let finish, reached, resume;
    const rebound = new Promise((resolve) => (reached = resolve));
    const held = new Promise((resolve) => (resume = resolve));
    spyOn(indie, "collectFiles").and.returnValue(new Promise((resolve) => (finish = resolve)));
    const task = spyOn(require("lumine").Task, "once").and.returnValue({ on() {}, terminate() {} });
    const scanning = indie.runScan();
    const switchProject = lumine.packages.storage.switchProject.bind(lumine.packages.storage);
    spyOn(lumine.packages.storage, "switchProject").and.callFake(async (paths) => {
      await switchProject(paths);
      reached();
      await held;
    });
    const nextDirectory = fs.mkdtempSync(path.join(directory, "rebound-project-"));
    const transition = lumine.project.setState([nextDirectory]);
    try {
      await rebound;
      expect(lumine.project.getPaths()).toEqual([directory]);
      finish([file]);
      await scanning;
      expect(task).not.toHaveBeenCalled();
      expect(delegate.setAllMessages).not.toHaveBeenCalled();
      expect(indie.scanning).toBe(false);
    } finally {
      resume();
      await transition;
    }
  });

  it("retires a pending crawl when its registry delegate is replaced", async () => {
    let finish, reportPaths;
    const crawl = spyOn(lumine.project, "crawl").and.callFake(({ didFindPaths }) => {
      reportPaths = didFindPaths;
      return new Promise((resolve) => (finish = resolve));
    });
    delegate.isPathIgnored = jasmine.createSpy().and.returnValue(false);
    const task = spyOn(require("lumine").Task, "once").and.returnValue({ on() {}, terminate() {} });
    const scanning = indie.runScan([directory, path.join(directory, "next-root")]);
    const replacement = { setAllMessages: jasmine.createSpy("replacement results") };
    indie.register(replacement, main);
    reportPaths([file]);
    finish();
    await scanning;
    expect(crawl).toHaveBeenCalledTimes(1);
    expect(delegate.isPathIgnored.calls.allArgs()).toEqual([[directory]]);
    expect(task).not.toHaveBeenCalled();
    expect(replacement.setAllMessages).not.toHaveBeenCalled();
    expect(indie.scanning).toBe(false);
  });

  it("does not start a worker when availability observers replace the scan's delegate", async () => {
    const replacement = { dispose() {}, setAllMessages: jasmine.createSpy("replacement results") };
    const invalidate = lumine.commands.invalidateAvailability.bind(lumine.commands);
    let replaced = false;
    spyOn(lumine.commands, "invalidateAvailability").and.callFake((change) => {
      if (indie.scanning && !replaced) {
        replaced = true;
        leases.push(
          lumine.packages.serviceHub.provide("linter.registry", "1.0.0", () => replacement),
        );
      }
      return invalidate(change);
    });
    const start = spyOn(require("lumine").Task, "once").and.returnValue({
      on() {},
      terminate() {},
    });

    await indie.runScan([{ projectPath: directory, targetPaths: [file] }]);

    expect(indie.indieDelegate).toBe(replacement);
    expect(start).not.toHaveBeenCalled();
    expect(replacement.setAllMessages).not.toHaveBeenCalled();
    expect(indie.scanning).toBeFalse();
  });

  it("keeps the restored delegate's scan separate from late callbacks of the retired worker", async () => {
    const warn = spyOn(lumine.notifications, "addWarning");
    const replacement = {
      dispose: jasmine.createSpy("dispose replacement delegate"),
      isPathIgnored: jasmine.createSpy("replacement ignore policy").and.returnValue(false),
      setAllMessages: jasmine.createSpy("replacement results"),
    };
    delegate.isPathIgnored = jasmine.createSpy("original ignore policy").and.returnValue(false);
    const replacementEdge = lumine.packages.serviceHub.provide(
      "linter.registry",
      "1.0.0",
      () => replacement,
    );
    leases.push(replacementEdge);
    const workers = [];
    spyOn(require("lumine").Task, "once").and.callFake((...args) => {
      const callbacks = new Map();
      const worker = {
        on(event, receive) {
          callbacks.set(event, receive);
        },
        receive: (result) => callbacks.get("linter-todo:project-scan")(result),
        fail: (error) => callbacks.get("task:failed")(error),
        finish: args.at(-1),
        terminate: jasmine.createSpy("terminate worker"),
      };
      workers.push(worker);
      return worker;
    });

    const selection = [{ projectPath: directory, targetPaths: [file] }];
    await indie.runScan(selection);
    const retired = workers[0];
    expect(replacement.isPathIgnored).toHaveBeenCalledWith(file);

    replacementEdge.dispose();
    expect(retired.terminate).toHaveBeenCalledTimes(1);
    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(indie.indieDelegate).toBe(delegate);
    await indie.runScan(selection);
    expect(delegate.isPathIgnored).toHaveBeenCalledWith(file);
    const current = workers[1];

    retired.receive({ messages: [{ excerpt: "obsolete" }] });
    retired.fail(new Error("obsolete failure"));
    retired.finish();
    expect(indie.scanning).toBeTrue();
    expect(delegate.setAllMessages).not.toHaveBeenCalled();
    expect(replacement.setAllMessages).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    const messages = [{ excerpt: "restored" }];
    current.receive({ messages });
    expect(delegate.setAllMessages).toHaveBeenCalledOnceWith(messages, { showProjectView: true });
    expect(indie.scanning).toBeFalse();
  });
});
