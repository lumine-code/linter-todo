const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");

// The module exports a singleton, not the class.
const linter = require("../../lib/indie");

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

    assert.equal(files.has("index.js"), true);
    assert.equal(files.has("src/app.js"), true);
  });

  it("skips files whose extension it cannot parse comments for", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    assert.equal(files.has("notes.bin"), false);
  });

  it("skips VCS-ignored files by default", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    assert.equal(files.has("build/bundle.js"), false);
  });

  it("includes VCS-ignored files when the setting is off", async () => {
    lumine.config.set("linter-todo.excludeVcsIgnoredPaths", false);
    const files = relativize(dir, await linter.collectFiles([dir], [], null));

    assert.equal(files.has("build/bundle.js"), true);
  });

  it("applies the ignored names", async () => {
    const files = relativize(dir, await linter.collectFiles([dir], ["vendor"], null));

    assert.equal(files.has("index.js"), true);
    assert.equal(files.has("vendor/lib.js"), false);
  });

  it("lets the delegate filter files returned by the project crawl", async (t) => {
    const ignored = path.join(dir, "src", "app.js");
    const delegate = {
      isPathIgnored: t.mock.fn((file) => file === ignored),
    };
    const files = relativize(dir, await linter.collectFiles([dir], [], delegate));

    assert.ok(
      delegate.isPathIgnored.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [ignored]),
      ),
    );
    assert.equal(files.has("index.js"), true);
    assert.equal(files.has("src/app.js"), false);
  });

  it("skips excluded directory and file targets before crawling", async (t) => {
    const target = path.join(dir, "index.js");
    const delegate = { isPathIgnored: t.mock.fn(() => true) };
    const crawl = t.mock.method(lumine.project, "crawl", () => {});

    assert.deepEqual(await linter.collectFiles([dir, target], [], delegate), []);
    assert.deepEqual(
      delegate.isPathIgnored.mock.calls.map((call) => call.arguments),
      [[dir], [target]],
    );
    assert.equal(crawl.mock.callCount(), 0);
  });

  it("preserves POSIX backslashes in path components passed to the delegate", async (t) => {
    if (process.platform === "win32") return;
    const target = path.join(dir, "source\\name.js");
    fs.writeFileSync(target, "// TODO: explicit selection\n");
    const delegate = { isPathIgnored: t.mock.fn(() => false) };

    assert.deepEqual(await linter.collectFiles([target], [], delegate), [target]);
    assert.ok(
      delegate.isPathIgnored.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [target])),
    );
  });

  it("takes an explicit file target as given", async () => {
    const target = path.join(dir, "build", "bundle.js");

    assert.deepEqual(await linter.collectFiles([target], [], null), [target]);
  });

  it("looks up overlapping file targets once and skips unrelated editors", async (t) => {
    const file = path.join(dir, "index.js");
    const alias = [dir, "src", "..", "index.js"].join(path.sep);
    const unrelated = await lumine.workspace.open(path.join(dir, "src", "app.js"));
    try {
      const grammar = t.mock.method(unrelated, "getGrammar");
      const scan = t.mock.method(lumine.workspace, "getTextEditors");
      const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
      const pending = linter.collectFiles([file, alias, path.join(dir, "notes.bin")], [], null);
      assert.deepEqual(
        lookup.mock.calls.map((call) => call.arguments),
        [[file]],
      );
      assert.equal(scan.mock.callCount(), 0);
      assert.equal(grammar.mock.callCount(), 0);
      assert.deepEqual(await pending, [file]);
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
      assert.deepEqual(await linter.collectFiles([filePath], [], null), []);
      editor.setGrammar(grammar);
      assert.deepEqual(await linter.collectFiles([filePath], [], null), [filePath]);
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
      assert.deepEqual(await linter.collectFiles([filePath], [], null), []);
      editor = await lumine.workspace.open(filePath);
      lumine.grammars.assignGrammar(editor, lumine.grammars.grammarForScopeName("text.plain"));
      assert.deepEqual(await linter.collectFiles([filePath], [], null), [filePath]);
    } finally {
      editor?.destroy();
      if (previous === undefined) lumine.config.unset("core.customFileTypes");
      else lumine.config.set("core.customFileTypes", previous);
    }
  });

  it("ignores a target that cannot be read", async () => {
    assert.deepEqual(await linter.collectFiles([path.join(dir, "nope")], [], null), []);
  });
});
