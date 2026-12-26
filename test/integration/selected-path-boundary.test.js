const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Task } = require("lumine");

describe("TODO selected paths inside their actual project", () => {
  let testMocks;

  let root, temporary, project, priorPaths, indie, delegate, edges;

  beforeEach(async (t) => {
    testMocks = t.mock;
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      if (typeof lumine.shell[method]?.mock?.callCount !== "function")
        t.mock.method(lumine.shell, method, async () => {});
    if (typeof lumine.application.openWindow?.mock?.callCount !== "function")
      t.mock.method(lumine.application, "openWindow", async () => {});
    temporary = fs.realpathSync.native(os.tmpdir());
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "todo-path-owned-")));
    project = path.join(root, "project");
    fs.mkdirSync(project);
    priorPaths = lumine.project.getPaths();
    lumine.project.setPaths([project]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    const pkg = await lumine.packages.activatePackage("linter-todo");
    indie = require(path.join(pkg.path, "lib/indie"));
    delegate = {
      dispose() {},
      setAllMessages: t.mock.fn(),
    };
    edges = [lumine.packages.serviceHub.provide("linter.registry", "1.0.0", () => delegate)];
  });

  afterEach(async () => {
    for (const edge of edges) edge.dispose();
    await lumine.packages.deactivatePackage("linter-todo");
    lumine.project.setPaths(priorPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const target = fs.realpathSync.native(root);
    if (path.dirname(target) !== temporary || !path.basename(target).startsWith("todo-path-owned-"))
      throw new Error("Owned TODO path cleanup escaped");
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function scan(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "// TODO: actual selected path\n");
    edges.push(
      lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getSelectionSnapshot: () => ({ count: [file].length }),
        selectedPaths: () => [file],
      }),
    );
    const warnings = testMocks.method(lumine.notifications, "addWarning", () => {});
    const task = testMocks.method(Task, "once");
    const tree = document.createElement("div");
    tree.className = "tree-view";
    lumine.workspace.getElement().appendChild(tree);
    lumine.commands.dispatch(tree, "linter-todo:lint-selected");
    await flushMicrotasks();
    return { warnings, task };
  }

  it("uses one project snapshot for all unique tree selections", (t) => {
    const first = path.join(project, "first.js");
    const second = path.join(project, "second.js");
    fs.writeFileSync(first, "");
    fs.writeFileSync(second, "");
    edges.push(
      lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getSelectionSnapshot: () => ({ count: 3 }),
        selectedPaths: () => [first, second, first],
      }),
    );
    const roots = t.mock.method(lumine.project, "getPaths");
    assert.deepEqual(indie.getSelectedScanItems(), [
      { projectPath: project, targetPaths: [first, second] },
    ]);
    assert.equal(roots.mock.callCount(), 1);
  });

  for (const directory of ["..notes", "ordinary"])
    it(`scans an actual selected file in the ${directory} child directory`, async () => {
      const file = path.join(project, directory, "selected.js");
      const { warnings, task } = await scan(file);
      assert.equal(warnings.mock.callCount(), 0);
      assert.equal(task.mock.callCount(), 1);
      // On the immutable source, the legal ..notes child is rejected before a
      // worker starts; report that exact path failure without a timeout.
      if (!task.mock.callCount()) return;
      await conditionPromise(() => delegate.setAllMessages.mock.callCount() > 0);
      await conditionPromise(() => !indie.scanning);
      const [messages] = delegate.setAllMessages.mock.calls.at(-1).arguments;
      assert.equal(messages.length, 1);
      assert.equal(messages[0].location.file, file);
      assert.equal(messages[0].excerpt, "TODO: actual selected path");
    });

  it("rejects an actual selected file outside the project", async () => {
    const { warnings, task } = await scan(path.join(root, "outside.js"));
    assert.ok(warnings.mock.callCount() > 0);
    assert.equal(task.mock.callCount(), 0);
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
  });
});
