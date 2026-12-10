const path = require("path");

describe("linter-todo", () => {
  let mainModule, workspaceElement;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    workspaceElement = lumine.views.getView(lumine.workspace);
    jasmine.attachToDOM(workspaceElement);

    // The package defers activation until one of its commands is dispatched.
    const activation = lumine.packages.activatePackage("linter-todo");
    lumine.commands.dispatch(workspaceElement, "linter-todo:lint-projects");
    mainModule = (await activation).mainModule;
  });

  describe("linter provider", () => {
    it("exposes the shape expected by the linter service", () => {
      const provider = mainModule.provideLinter();
      expect(provider.name).toBe("TODO");
      expect(provider.scope).toBe("file");
      expect(provider.lintsOnChange).toBe(true);
      expect(provider.grammarScopes).toEqual(["*"]);
      expect(typeof provider.lint).toBe("function");
    });
  });

  describe("service lifecycle", () => {
    it("disposes the indie delegate when linter.registry disappears", () => {
      const delegate = { dispose: jasmine.createSpy("dispose") };
      const registration = mainModule.consumeLinterRegistry(() => delegate);

      registration.dispose();
      expect(delegate.dispose).toHaveBeenCalled();
      expect(require("../lib/indie").indieDelegate).toBeNull();
    });

    it("shares a delegate across duplicate registrar edges and restores a live predecessor", () => {
      const pack = lumine.packages.getActivePackage("linter-todo");
      const indie = require(path.join(pack.path, "lib", "indie"));
      const original = indie.indieDelegate;
      const { constructor: ServiceHub } = lumine.packages.serviceHub;
      const hub = new ServiceHub();
      hub.consume("linter.registry", "^1.0.0", mainModule.consumeLinterRegistry.bind(mainModule));
      const publish = (provider) => hub.provide("linter.registry", "1.0.0", provider);
      const earlier = { dispose: jasmine.createSpy("dispose earlier delegate") };
      const shared = { dispose: jasmine.createSpy("dispose shared delegate") };
      const registerShared = jasmine.createSpy("register shared provider").and.returnValue(shared);
      try {
        const earlierEdge = publish(() => earlier);
        const olderDuplicate = publish(registerShared);
        const newestEdge = publish(registerShared);
        expect(registerShared).toHaveBeenCalledOnceWith({
          name: "TODO/Project",
          deleteOnOpen: true,
        });

        olderDuplicate.dispose();
        expect(indie.indieDelegate).toBe(shared);
        expect(shared.dispose).not.toHaveBeenCalled();

        newestEdge.dispose();
        expect(indie.indieDelegate).toBe(earlier);
        expect(shared.dispose).toHaveBeenCalledTimes(1);
        expect(earlier.dispose).not.toHaveBeenCalled();

        earlierEdge.dispose();
        expect(indie.indieDelegate).toBe(original);
        expect(earlier.dispose).toHaveBeenCalledTimes(1);
      } finally {
        hub.clear();
      }
    });

    it("forgets busy-signal when its edge disappears", () => {
      const signal = { create() {} };
      const registration = mainModule.consumeBusySignal(signal);

      registration.dispose();
      expect(require("../lib/indie").busySignal).toBeNull();
    });
  });

  describe("lint()", () => {
    let editor;

    beforeEach(async () => {
      editor = await lumine.workspace.open(path.join(__dirname, "fixtures", "sample.js"));
    });

    it("reports keywords found in comments and skips code occurrences", () => {
      spyOn(editor.getBuffer(), "getLines").and.callThrough();
      const messages = mainModule.provideLinter().lint(editor);

      expect(messages.length).toBe(2);
      expect(editor.getBuffer().getLines).not.toHaveBeenCalled();

      expect(messages[0].severity).toBe("hint");
      expect(messages[0].excerpt).toBe("TODO: implement feature");
      expect(messages[0].location.file).toBe(editor.getPath());
      expect(messages[0].location.position).toEqual([
        [0, 3],
        [0, 7],
      ]);

      expect(messages[1].excerpt).toBe("FIXME: broken, `const x = 1;`");
      expect(messages[1].location.position).toEqual([
        [1, 16],
        [1, 21],
      ]);
    });

    it("skips the full comment map when a CADINP buffer contains no keywords", () => {
      spyOn(editor, "getPath").and.returnValue(path.join(__dirname, "fixtures", "sample.dat"));
      editor.setText("node 1 x 0 y 0 z 0\nend\n");
      spyOn(editor.getBuffer(), "getLines").and.throwError("Unexpected full comment scan");

      expect(mainModule.provideLinter().lint(editor)).toEqual([]);
      expect(editor.getBuffer().getLines).not.toHaveBeenCalled();
    });

    it("classifies CADINP matches incrementally, including a first match in code", () => {
      spyOn(editor, "getPath").and.returnValue(path.join(__dirname, "fixtures", "sample.dat"));
      editor.setText("TODO = 1\n$ TODO: mesh\n\n! FIXME: loads\n\n// NOTE: check\n");
      spyOn(editor.getBuffer(), "getLines").and.callThrough();

      const messages = mainModule.provideLinter().lint(editor);

      expect(messages.map((message) => message.excerpt)).toEqual([
        "TODO: mesh, `$`",
        "FIXME: loads",
        "NOTE: check",
      ]);
      expect(editor.getBuffer().getLines).not.toHaveBeenCalled();
    });

    it("honors the configured keyword list", () => {
      lumine.config.set("linter-todo.keywords", ["FIXME"]);
      const messages = mainModule.provideLinter().lint(editor);
      expect(messages.length).toBe(1);
      expect(messages[0].excerpt).toContain("FIXME");
    });

    it("honors the configured severity", () => {
      lumine.config.set("linter-todo.severity", "warning");
      const messages = mainModule.provideLinter().lint(editor);

      expect(messages.length).toBe(2);
      expect(messages.map((message) => message.severity)).toEqual(["warning", "warning"]);
    });

    it("returns an empty list when the linter state is disabled", () => {
      lumine.config.set("linter-todo.state", false);
      expect(mainModule.provideLinter().lint(editor)).toEqual([]);
    });

    it("returns an empty list when no keywords are configured", () => {
      lumine.config.set("linter-todo.keywords", []);
      expect(mainModule.provideLinter().lint(editor)).toEqual([]);
    });
  });

  describe("notebook source editors", () => {
    const notebookPath = path.join(__dirname, "fixtures", "sample.ipynb");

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

      expect(messages.length).toBe(1);
      expect(messages[0].excerpt).toBe("TODO: fix the kernel");
      expect(messages[0].location.file).toBe(notebookPath);
      // 1-based cell and cell-relative rows: jupyter-view resolves the cell
      // buffers from these, so the message itself names no buffer.
      expect(messages[0].location.cell).toBe(2);
      expect(messages[0].location.position).toEqual([
        [1, 2],
        [1, 6],
      ]);
      expect("buffer" in messages[0].location).toBe(false);
    });

    it("requires the keyword to sit in a comment within the cell", async () => {
      const sourceEditor = fakeSourceEditor([{ type: "code", source: "TODO = 1\nprint(TODO)\n" }]);
      expect(await mainModule.provideLinter().lint(sourceEditor)).toEqual([]);
    });

    it("reports nothing while no notebook view is attached", async () => {
      const sourceEditor = {
        isJupyterNotebookSourceEditor: true,
        getJupyterNotebookEditors: () => [],
      };
      expect(mainModule.provideLinter().lint(sourceEditor)).toEqual([]);
    });
  });

  describe("comment regions", () => {
    const { buildCommentRegions, isInComment } = require("../lib/comment-regions");

    it("detects line and block comments in JavaScript", () => {
      const lines = ["// line comment", "const a = 1; /* block", "still block */ const b = 2;"];
      const regions = buildCommentRegions(lines, ".js");

      expect(isInComment(regions, 0, 4)).toBe(true);
      expect(isInComment(regions, 1, 2)).toBe(false);
      expect(isInComment(regions, 1, 15)).toBe(true);
      expect(isInComment(regions, 2, 5)).toBe(true);
      expect(isInComment(regions, 2, 20)).toBe(false);
    });

    it("detects hash comments in Python", () => {
      const lines = ["x = 1  # TODO later", "y = 2"];
      const regions = buildCommentRegions(lines, ".py");

      expect(isInComment(regions, 0, 10)).toBe(true);
      expect(isInComment(regions, 0, 0)).toBe(false);
      expect(isInComment(regions, 1, 0)).toBe(false);
    });

    it("treats plain text files as comment throughout", () => {
      const regions = buildCommentRegions(["TODO everywhere"], ".txt");
      expect(isInComment(regions, 0, 0)).toBe(true);
    });
  });

  describe("commands", () => {
    it("requires tree focus and cached scan prerequisites while project scanning stays global", () => {
      expect(lumine.commands.canDispatch(workspaceElement, "linter-todo:lint-projects")).toBe(
        false,
      );
      spyOn(lumine.project, "getPaths").and.returnValue(["/project"]);
      mainModule.consumeLinterRegistry(() => ({ dispose() {} }));
      mainModule.consumeTreeViewSelection({ getSelectionSnapshot: () => ({ count: 1 }) });
      expect(lumine.commands.canDispatch(workspaceElement, "linter-todo:lint-projects")).toBe(true);
      expect(lumine.commands.canDispatch(workspaceElement, "linter-todo:lint-selected")).toBe(
        false,
      );
      const tree = document.createElement("div");
      tree.className = "tree-view";
      workspaceElement.appendChild(tree);
      expect(lumine.commands.canDispatch(tree, "linter-todo:lint-selected")).toBe(true);
    });

    it("toggles the linter state", () => {
      expect(lumine.config.get("linter-todo.state")).toBe(true);
      lumine.commands.dispatch(workspaceElement, "linter-todo:toggle-state");
      expect(lumine.config.get("linter-todo.state")).toBe(false);
      lumine.commands.dispatch(workspaceElement, "linter-todo:toggle-state");
      expect(lumine.config.get("linter-todo.state")).toBe(true);
    });
  });
});
