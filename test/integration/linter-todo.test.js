const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("linter-todo", () => {
  let mainModule, workspaceElement;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);

    // The package defers activation until one of its commands is dispatched.
    const activation = lumine.packages.activatePackage("linter-todo");
    lumine.commands.dispatch(workspaceElement, "linter-todo:lint-projects");
    mainModule = (await activation).mainModule;
  });

  describe("linter provider", () => {
    it("exposes the shape expected by the linter service", () => {
      const provider = mainModule.provideLinter();
      assert.equal(provider.name, "TODO");
      assert.equal(provider.scope, "file");
      assert.equal(provider.lintsOnChange, true);
      assert.deepEqual(provider.grammarScopes, ["*"]);
      assert.equal(typeof provider.lint, "function");
    });
  });

  describe("service lifecycle", () => {
    it("disposes the indie delegate when linter.registry disappears", (t) => {
      const delegate = { dispose: t.mock.fn() };
      const registration = mainModule.consumeLinterRegistry(() => delegate);

      registration.dispose();
      assert.ok(delegate.dispose.mock.callCount() > 0);
      assert.equal(require("../../lib/indie").indieDelegate, null);
    });

    it("shares a delegate across duplicate registrar edges and restores a live predecessor", (t) => {
      const pack = lumine.packages.getActivePackage("linter-todo");
      const indie = require(path.join(pack.path, "lib", "indie"));
      const original = indie.indieDelegate;
      const { constructor: ServiceHub } = lumine.packages.serviceHub;
      const hub = new ServiceHub();
      hub.consume("linter.registry", "^1.0.0", mainModule.consumeLinterRegistry.bind(mainModule));
      const publish = (provider) => hub.provide("linter.registry", "1.0.0", provider);
      const earlier = { dispose: t.mock.fn() };
      const shared = { dispose: t.mock.fn() };
      const registerShared = t.mock.fn(() => shared);
      try {
        const earlierEdge = publish(() => earlier);
        const olderDuplicate = publish(registerShared);
        const newestEdge = publish(registerShared);
        assert.deepEqual(
          registerShared.mock.calls.map((call) => call.arguments),
          [
            [
              {
                name: "TODO/Project",
                deleteOnOpen: true,
              },
            ],
          ],
        );

        olderDuplicate.dispose();
        assert.equal(indie.indieDelegate, shared);
        assert.equal(shared.dispose.mock.callCount(), 0);

        newestEdge.dispose();
        assert.equal(indie.indieDelegate, earlier);
        assert.equal(shared.dispose.mock.callCount(), 1);
        assert.equal(earlier.dispose.mock.callCount(), 0);

        earlierEdge.dispose();
        assert.equal(indie.indieDelegate, original);
        assert.equal(earlier.dispose.mock.callCount(), 1);
      } finally {
        hub.clear();
      }
    });

    it("forgets busy-signal when its edge disappears", () => {
      const signal = { create() {} };
      const registration = mainModule.consumeBusySignal(signal);

      registration.dispose();
      assert.equal(require("../../lib/indie").busySignal, null);
    });
  });

  describe("lint()", () => {
    let editor;

    beforeEach(async () => {
      editor = await lumine.workspace.open(
        path.join(__dirname, "../../spec", "fixtures", "sample.js"),
      );
    });

    it("reports keywords found in comments and skips code occurrences", (t) => {
      t.mock.method(editor.getBuffer(), "getLines");
      const messages = mainModule.provideLinter().lint(editor);

      assert.equal(messages.length, 2);
      assert.ok(!(editor.getBuffer().getLines.mock.callCount() > 0));

      assert.equal(messages[0].severity, "hint");
      assert.equal(messages[0].excerpt, "TODO: implement feature");
      assert.equal(messages[0].location.file, editor.getPath());
      assert.deepEqual(messages[0].location.position, [
        [0, 3],
        [0, 7],
      ]);

      assert.equal(messages[1].excerpt, "FIXME: broken, `const x = 1;`");
      assert.deepEqual(messages[1].location.position, [
        [1, 16],
        [1, 21],
      ]);
    });

    it("skips the full comment map when a CADINP buffer contains no keywords", (t) => {
      t.mock.method(editor, "getPath", () =>
        path.join(__dirname, "../../spec", "fixtures", "sample.dat"),
      );
      editor.setText("node 1 x 0 y 0 z 0\nend\n");
      t.mock.method(editor.getBuffer(), "getLines", () => {
        throw new Error("Unexpected full comment scan");
      });

      assert.deepEqual(mainModule.provideLinter().lint(editor), []);
      assert.ok(!(editor.getBuffer().getLines.mock.callCount() > 0));
    });

    it("classifies CADINP matches incrementally, including a first match in code", (t) => {
      t.mock.method(editor, "getPath", () =>
        path.join(__dirname, "../../spec", "fixtures", "sample.dat"),
      );
      editor.setText("TODO = 1\n$ TODO: mesh\n\n! FIXME: loads\n\n// NOTE: check\n");
      t.mock.method(editor.getBuffer(), "getLines");

      const messages = mainModule.provideLinter().lint(editor);

      assert.deepEqual(
        messages.map((message) => message.excerpt),
        ["TODO: mesh, `$`", "FIXME: loads", "NOTE: check"],
      );
      assert.ok(!(editor.getBuffer().getLines.mock.callCount() > 0));
    });

    it("honors the configured keyword list", () => {
      lumine.config.set("linter-todo.keywords", ["FIXME"]);
      const messages = mainModule.provideLinter().lint(editor);
      assert.equal(messages.length, 1);
      assert.ok(messages[0].excerpt.includes("FIXME"));
    });

    it("honors the configured severity", () => {
      lumine.config.set("linter-todo.severity", "warning");
      const messages = mainModule.provideLinter().lint(editor);

      assert.equal(messages.length, 2);
      assert.deepEqual(
        messages.map((message) => message.severity),
        ["warning", "warning"],
      );
    });

    it("returns an empty list when the linter state is disabled", () => {
      lumine.config.set("linter-todo.state", false);
      assert.deepEqual(mainModule.provideLinter().lint(editor), []);
    });

    it("returns an empty list when no keywords are configured", () => {
      lumine.config.set("linter-todo.keywords", []);
      assert.deepEqual(mainModule.provideLinter().lint(editor), []);
    });
  });

  describe("notebook source editors", () => {
    const notebookPath = path.join(__dirname, "../../spec", "fixtures", "sample.ipynb");

    // What jupyter-view registers with the linter: the shared source editor
    // marked as such, with the notebook views reachable behind it.
    function fakeSourceEditor(cells) {
      const notebookEditor = {
        document: { cells },
        getPath: () => notebookPath,
      };
      return {
        isJupyterNotebookSourceEditor: true,
        getJupyterNotebookEditors: () => [notebookEditor],
      };
    }

    it("scans the cells instead of the JSON projection", async () => {
      const sourceEditor = fakeSourceEditor([
        { type: "markdown", source: "TODO in prose stays out of it" },
        { type: "code", source: "x = 1\n# TODO: fix the kernel\n" },
      ]);

      const messages = await mainModule.provideLinter().lint(sourceEditor);

      assert.equal(messages.length, 1);
      assert.equal(messages[0].excerpt, "TODO: fix the kernel");
      assert.equal(messages[0].location.file, notebookPath);
      // 1-based cell and cell-relative rows: jupyter-view resolves the cell
      // buffers from these, so the message itself names no buffer.
      assert.equal(messages[0].location.cell, 2);
      assert.deepEqual(messages[0].location.position, [
        [1, 2],
        [1, 6],
      ]);
      assert.equal("buffer" in messages[0].location, false);
    });

    it("requires the keyword to sit in a comment within the cell", async () => {
      const sourceEditor = fakeSourceEditor([{ type: "code", source: "TODO = 1\nprint(TODO)\n" }]);
      assert.deepEqual(await mainModule.provideLinter().lint(sourceEditor), []);
    });

    it("reports nothing while no notebook view is attached", async () => {
      const sourceEditor = {
        isJupyterNotebookSourceEditor: true,
        getJupyterNotebookEditors: () => [],
      };
      assert.deepEqual(mainModule.provideLinter().lint(sourceEditor), []);
    });
  });

  describe("comment regions", () => {
    const { buildCommentRegions, isInComment } = require("../../lib/comment-regions");

    it("detects line and block comments in JavaScript", () => {
      const lines = ["// line comment", "const a = 1; /* block", "still block */ const b = 2;"];
      const regions = buildCommentRegions(lines, ".js");

      assert.equal(isInComment(regions, 0, 4), true);
      assert.equal(isInComment(regions, 1, 2), false);
      assert.equal(isInComment(regions, 1, 15), true);
      assert.equal(isInComment(regions, 2, 5), true);
      assert.equal(isInComment(regions, 2, 20), false);
    });

    it("detects hash comments in Python", () => {
      const lines = ["x = 1  # TODO later", "y = 2"];
      const regions = buildCommentRegions(lines, ".py");

      assert.equal(isInComment(regions, 0, 10), true);
      assert.equal(isInComment(regions, 0, 0), false);
      assert.equal(isInComment(regions, 1, 0), false);
    });

    it("treats plain text files as comment throughout", () => {
      const regions = buildCommentRegions(["TODO everywhere"], ".txt");
      assert.equal(isInComment(regions, 0, 0), true);
    });
  });

  describe("commands", () => {
    it("requires tree focus and cached scan prerequisites while project scanning stays global", (t) => {
      assert.equal(
        lumine.commands.canDispatch(workspaceElement, "linter-todo:lint-projects"),
        false,
      );
      const returnValue = ["/project"];
      t.mock.method(lumine.project, "getPaths", () => returnValue);
      mainModule.consumeLinterRegistry(() => ({ dispose() {} }));
      mainModule.consumeTreeViewSelection({ getSelectionSnapshot: () => ({ count: 1 }) });
      assert.equal(
        lumine.commands.canDispatch(workspaceElement, "linter-todo:lint-projects"),
        true,
      );
      assert.equal(
        lumine.commands.canDispatch(workspaceElement, "linter-todo:lint-selected"),
        false,
      );
      const tree = document.createElement("div");
      tree.className = "tree-view";
      workspaceElement.appendChild(tree);
      assert.equal(lumine.commands.canDispatch(tree, "linter-todo:lint-selected"), true);
    });

    it("toggles the linter state", () => {
      assert.equal(lumine.config.get("linter-todo.state"), true);
      lumine.commands.dispatch(workspaceElement, "linter-todo:toggle-state");
      assert.equal(lumine.config.get("linter-todo.state"), false);
      lumine.commands.dispatch(workspaceElement, "linter-todo:toggle-state");
      assert.equal(lumine.config.get("linter-todo.state"), true);
    });
  });
});
