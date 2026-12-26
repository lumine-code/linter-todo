const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("linter-todo scan availability", () => {
  it("reads roots, service and passive tree selection without starting a scan", async (t) => {
    await lumine.packages.activatePackage("linter-todo");
    const indie = require("../../lib/indie");
    globalThis.attachToDOM(lumine.workspace.getElement());
    const target = document.createElement("div");
    target.className = "tree-view";
    lumine.workspace.getElement().appendChild(target);
    const available = (action) => lumine.commands.canDispatch(target, "linter-todo:" + action);
    const returnValue = [];
    const roots = t.mock.method(lumine.project, "getPaths", () => returnValue);
    indie.indieDelegate = null;
    assert.equal(available("lint-projects"), false);
    indie.indieDelegate = {};
    const projectPaths = ["/project"];
    roots.mock.mockImplementation(() => projectPaths);
    assert.equal(available("lint-projects"), true);
    indie.treeView = {
      getSelectionSnapshot: () => ({ count: 0 }),
      selectedPaths: t.mock.fn(),
    };
    assert.equal(available("lint-selected"), false);
    indie.treeView.getSelectionSnapshot = () => ({ count: 1 });
    assert.equal(available("lint-selected"), true);
    assert.equal(indie.treeView.selectedPaths.mock.callCount(), 0);
    indie.scanning = true;
    assert.equal(available("lint-projects"), false);
    indie.scanning = false;
    indie.indieDelegate = null;
    indie.indieDelegate = null;
    target.remove();
    await lumine.packages.deactivatePackage("linter-todo");
  });
});
