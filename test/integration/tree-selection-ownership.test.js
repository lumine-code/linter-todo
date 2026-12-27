const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Task } = require("lumine");

describe("TODO tree selection service ownership", () => {
  let testMocks;

  let directory, temporaryRoot, firstPath, secondPath, edges, indie, main, delegate;

  beforeEach(async (t) => {
    testMocks = t.mock;
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporaryRoot, "todo-edge-owned-")),
    );
    firstPath = path.join(directory, "first.js");
    secondPath = path.join(directory, "second.js");
    fs.writeFileSync(firstPath, "// TODO: first selected file\n");
    fs.writeFileSync(secondPath, "// TODO: second selected file\n");
    lumine.project.setPaths([directory]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    edges = [];
    main = (await lumine.packages.activatePackage("linter-todo")).mainModule;
    indie = require("../../lib/indie");
    delegate = {
      dispose: t.mock.fn(),
      setAllMessages: t.mock.fn(),
    };
    edges.push(lumine.packages.serviceHub.provide("linter.registry", "1.0.0", () => delegate));
  });

  afterEach(async () => {
    for (const edge of edges) edge.dispose();
    await lumine.packages.deactivatePackage("linter-todo");
    lumine.project.setPaths([]);
    const relative = path.relative(temporaryRoot, directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Temporary selection fixture escaped its root");
    }
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  function provider(filePath) {
    const selection = [filePath];
    return {
      getSelectionSnapshot: () => ({ count: 1 }),
      selectedPaths: testMocks.fn(() => selection),
      destroy: testMocks.fn(),
      dispose: testMocks.fn(),
    };
  }

  function provide(selection) {
    const edge = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", selection);
    edges.push(edge);
    return edge;
  }

  async function expectSelectedWorker(filePath) {
    const once = testMocks.method(Task, "once");
    const tree = document.createElement("div");
    tree.className = "tree-view";
    lumine.workspace.getElement().appendChild(tree);
    await lumine.commands.dispatch(tree, "linter-todo:lint-selected");
    await conditionPromise(() => delegate.setAllMessages.mock.callCount() > 0);
    await conditionPromise(() => !indie.scanning);
    assert.equal(once.mock.callCount(), 1);
    assert.equal(once.mock.calls.at(-1).arguments[0], path.join(__dirname, "../../lib/scanner.js"));
    const [messages, options] = delegate.setAllMessages.mock.calls.at(-1).arguments;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].location.file, filePath);
    assert.ok(messages[0].excerpt.includes("selected file"));
    assert.equal(options.showProjectView, true);
  }

  it("keeps the newer distinct provider and scans its selected file after an older edge is withdrawn", async () => {
    const first = provider(firstPath);
    const second = provider(secondPath);
    const firstEdge = provide(first);
    provide(second);
    assert.equal(indie.treeView, second);
    firstEdge.dispose();
    assert.equal(indie.treeView, second);
    // Fail at the ownership boundary on the original code, without waiting for
    // a worker that it never starts. The repaired path runs the actual Task.
    if (indie.treeView !== second) return;
    await expectSelectedWorker(secondPath);
    assert.equal(first.selectedPaths.mock.callCount(), 0);
    assert.equal(second.selectedPaths.mock.callCount(), 1);
  });

  it("shares an identical payload until its final registration is withdrawn", async () => {
    const selection = provider(firstPath);
    const firstEdge = provide(selection);
    const secondEdge = provide(selection);
    firstEdge.dispose();
    assert.equal(indie.treeView, selection);
    if (indie.treeView !== selection) return;
    await expectSelectedWorker(firstPath);
    assert.equal(selection.selectedPaths.mock.callCount(), 1);
    secondEdge.dispose();
    assert.equal(indie.treeView, null);
    assert.equal(selection.destroy.mock.callCount(), 0);
    assert.equal(selection.dispose.mock.callCount(), 0);
  });

  it("falls back to the preceding live provider and scans its own selection", async () => {
    const first = provider(firstPath);
    const second = provider(secondPath);
    provide(first);
    const secondEdge = provide(second);
    secondEdge.dispose();
    assert.equal(indie.treeView, first);
    if (indie.treeView !== first) return;
    await expectSelectedWorker(firstPath);
    assert.equal(first.selectedPaths.mock.callCount(), 1);
    assert.equal(second.selectedPaths.mock.callCount(), 0);
  });

  it("skips a retiring selection while another consumer is still cleaning up", () => {
    const hub = new lumine.packages.serviceHub.constructor();
    const first = provider(firstPath);
    const second = provider(secondPath);
    let observed;
    try {
      hub.consume("tree-view.selection", "^1", (selection) => ({
        dispose() {
          if (selection === second) observed = indie.treeView;
        },
      }));
      hub.consume("tree-view.selection", "^1", main.consumeTreeViewSelection.bind(main));
      hub.provide("tree-view.selection", "1.0.0", first);
      hub.provide("tree-view.selection", "1.0.0", second).dispose();
      assert.equal(observed, first);
      assert.equal(indie.treeView, first);
    } finally {
      hub.clear();
    }
  });

  it("orders interleaved shared payloads by the last still-live registration", () => {
    const first = provider(firstPath);
    const second = provider(secondPath);
    const oldest = provide(first);
    const middle = provide(second);
    const newest = provide(first);
    assert.equal(indie.treeView, first);
    newest.dispose();
    assert.equal(indie.treeView, second);
    oldest.dispose();
    assert.equal(indie.treeView, second);
    middle.dispose();
    assert.equal(indie.treeView, null);
  });

  it("keeps a replacement package owner when a captured old service lease is disposed", async () => {
    const oldSelection = provider(firstPath);
    const oldLease = main.consumeTreeViewSelection(oldSelection);
    const oldIndie = indie;
    await lumine.packages.deactivatePackage("linter-todo");
    assert.equal(oldIndie.treeView, null);
    main = (await lumine.packages.activatePackage("linter-todo")).mainModule;
    indie = require("../../lib/indie");
    const current = provider(secondPath);
    provide(current);
    oldLease.dispose();
    assert.equal(indie.treeView, current);
    assert.equal(oldSelection.destroy.mock.callCount(), 0);
    assert.equal(oldSelection.dispose.mock.callCount(), 0);
    await lumine.packages.deactivatePackage("linter-todo");
    assert.equal(indie.treeView, null);
    assert.equal(current.destroy.mock.callCount(), 0);
    assert.equal(current.dispose.mock.callCount(), 0);
  });

  it("executes a normal selected scan through the actual worker", async () => {
    const selection = provider(firstPath);
    provide(selection);
    await expectSelectedWorker(firstPath);
    assert.equal(selection.selectedPaths.mock.callCount(), 1);
  });
});
