const fs = require("fs");
const os = require("os");
const path = require("path");

// The module exports a singleton, not the class.
const linter = require("../lib/indie");

function buildFixture() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "linter-todo-crawl-")));
  fs.writeFileSync(path.join(dir, "index.js"), "// TODO: one\n");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "app.js"), "// TODO: two\n");
  fs.writeFileSync(path.join(dir, "notes.bin"), "// TODO: unknown extension\n");
  // ripgrep only consults `.gitignore` inside a repository, so the fixture
  // needs to look like one.
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "build/\n");
  fs.mkdirSync(path.join(dir, "build"));
  fs.writeFileSync(path.join(dir, "build", "bundle.js"), "// TODO: generated\n");
  fs.mkdirSync(path.join(dir, "vendor"));
  fs.writeFileSync(path.join(dir, "vendor", "lib.js"), "// TODO: vendored\n");
  return dir;
}

function relativize(dir, paths) {
  return new Set(paths.map((p) => path.relative(dir, p).split(path.sep).join("/")));
}

describe("linter-todo file collection", () => {
  let dir;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    dir = buildFixture();
    lumine.config.set("linter-todo.excludeVcsIgnoredPaths", true);
  });

  it("collects the scannable files under a directory", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    expect(files.has("index.js")).toBe(true);
    expect(files.has("src/app.js")).toBe(true);
  });

  it("skips files whose extension it cannot parse comments for", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    expect(files.has("notes.bin")).toBe(false);
  });

  it("skips VCS-ignored files by default", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    expect(files.has("build/bundle.js")).toBe(false);
  });

  it("includes VCS-ignored files when the setting is off", async () => {
    lumine.config.set("linter-todo.excludeVcsIgnoredPaths", false);
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    expect(files.has("build/bundle.js")).toBe(true);
  });

  it("applies the ignored names", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], ["vendor"], null));

    expect(files.has("index.js")).toBe(true);
    expect(files.has("vendor/lib.js")).toBe(false);
  });

  it("lets the delegate filter files returned by the project crawl", async () => {
    const ignored = path.join(dir, "src", "app.js");
    const delegate = {
      isPathIgnored: jasmine.createSpy().and.callFake((file) => file === ignored),
    };
    const files = relativize(dir, await linter.collectFiles([dir], [], delegate));

    expect(delegate.isPathIgnored).toHaveBeenCalledWith(ignored);
    expect(files.has("index.js")).toBe(true);
    expect(files.has("src/app.js")).toBe(false);
  });

  it("skips excluded directory and file targets before crawling", async () => {
    const target = path.join(dir, "index.js");
    const delegate = { isPathIgnored: jasmine.createSpy().and.returnValue(true) };
    const crawl = spyOn(lumine.project, "crawl");

    expect(await linter.collectFiles([dir, target], [], delegate)).toEqual([]);
    expect(delegate.isPathIgnored.calls.allArgs()).toEqual([[dir], [target]]);
    expect(crawl).not.toHaveBeenCalled();
  });

  it("preserves POSIX backslashes in path components passed to the delegate", async () => {
    if (process.platform === "win32") return;
    const target = path.join(dir, "source\\name.js");
    fs.writeFileSync(target, "// TODO: explicit selection\n");
    const delegate = { isPathIgnored: jasmine.createSpy().and.returnValue(false) };

    expect(await linter.collectFiles([target], [], delegate)).toEqual([target]);
    expect(delegate.isPathIgnored).toHaveBeenCalledWith(target);
  });

  it("takes an explicit file target as given", async () => {
    const target = path.join(dir, "build", "bundle.js");

    expect(await linter.collectFiles([target], [], null)).toEqual([target]);
  });

  it("looks up overlapping file targets once and skips unrelated editors", async () => {
    const file = path.join(dir, "index.js");
    const alias = [dir, "src", "..", "index.js"].join(path.sep);
    const unrelated = await lumine.workspace.open(path.join(dir, "src", "app.js"));
    try {
      const grammar = spyOn(unrelated, "getGrammar").and.callThrough();
      const scan = spyOn(lumine.workspace, "getTextEditors").and.callThrough();
      const lookup = spyOn(lumine.workspace, "getTextEditorsForPath").and.callThrough();
      const pending = linter.collectFiles([file, alias, path.join(dir, "notes.bin")], [], null);
      expect(lookup).toHaveBeenCalledOnceWith(file);
      expect(scan).not.toHaveBeenCalled();
      expect(grammar).not.toHaveBeenCalled();
      expect(await pending).toEqual([file]);
    } finally {
      unrelated.destroy();
    }
  });

  it("skips an open file with None even when explicitly selected", async () => {
    const filePath = path.join(dir, "index.js");
    const editor = await lumine.workspace.open(filePath);
    const grammar = editor.getGrammar();
    try {
      editor.setGrammar(lumine.grammars.nullGrammar);
      expect(await linter.collectFiles([filePath], [], null)).toEqual([]);
      editor.setGrammar(grammar);
      expect(await linter.collectFiles([filePath], [], null)).toEqual([filePath]);
    } finally {
      editor.destroy();
    }
  });

  it("skips a closed None association and honors an explicit real grammar", async () => {
    const previous = lumine.config.get("core.customFileTypes");
    const filePath = path.join(dir, "index.js");
    let editor;
    try {
      lumine.config.set("core.customFileTypes", {
        [lumine.grammars.nullGrammar.scopeName]: ["js"],
      });
      expect(await linter.collectFiles([filePath], [], null)).toEqual([]);
      editor = await lumine.workspace.open(filePath);
      lumine.grammars.assignGrammar(editor, lumine.grammars.grammarForScopeName("text.plain"));
      expect(await linter.collectFiles([filePath], [], null)).toEqual([filePath]);
    } finally {
      editor?.destroy();
      if (previous === undefined) lumine.config.unset("core.customFileTypes");
      else lumine.config.set("core.customFileTypes", previous);
    }
  });

  it("ignores a target that cannot be read", async () => {
    expect(await linter.collectFiles([path.join(dir, "nope")], [], null)).toEqual([]);
  });
});
