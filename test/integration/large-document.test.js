const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const path = require("node:path");

describe("TODO source scanning", () => {
  const scan = (text, extension = ".txt", extra = {}) => {
    const source = typeof text === "string" ? TextBuffer.createTextSnapshot(text) : text;
    return require("../../lib/source-scanner").collectSource(source, {
      regex: /\b(TODO|FIXME)\b/g,
      keywordLength: 5,
      severity: "hint",
      filePath: `sample${extension}`,
      extension,
      ...extra,
    });
  };
  beforeEach(() => {});

  it("reads giant rows in bounded windows and retains exact positions with elided excerpts", async (t) => {
    const source = TextBuffer.createTextSnapshot(
      "// " + "x".repeat(1024 * 1024) + " TODO: " + "z".repeat(10000),
    );
    const wrapped = { length: source.length, lineCount: source.lineCount };
    for (const name of ["positionAt", "lineStart", "charCodeAt"])
      wrapped[name] = source[name].bind(source);
    wrapped.slice = t.mock.fn((start, end) => {
      assert.ok(end - start < 65536);
      return source.slice(start, end);
    });
    const [message] = await scan(wrapped, ".js");
    assert.deepEqual(message.location.position, [
      [0, 1024 * 1024 + 4],
      [0, 1024 * 1024 + 8],
    ]);
    assert.ok(message.excerpt.length <= 1025);
    assert.ok(message.excerpt.includes("…"));
  });

  it("matches tokens and comment delimiters across source window boundaries", async () => {
    const text =
      " ".repeat(32767) + "TODO one\n" + " ".repeat(32756) + "<!-- FIXME two --> TODO outside";
    assert.deepEqual(
      (await scan(text, ".txt")).map((message) => message.location.position[0]),
      [
        [0, 32767],
        [1, 32761],
        [1, 32775],
      ],
    );
    assert.deepEqual(
      (await scan(text, ".html")).map((message) => message.location.position[0]),
      [[1, 32761]],
    );
  });

  it("retains the existing comment classification across deterministic mixed inputs", async () => {
    const { buildCommentRegions, isInComment } = require("../../lib/comment-regions");
    let seed = 11237;
    const pieces = [
      "TODO",
      "FIXME",
      " ",
      "a",
      "\n",
      "\r\n",
      "/*",
      "*/",
      "//",
      "#",
      "<!--",
      "-->",
      "!",
      "$",
      '"',
    ];
    for (const extension of [".js", ".py", ".html", ".dat"])
      for (let test = 0; test < 20; test++) {
        let text = "";
        for (let index = 0; index < 80; index++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          text += pieces[seed % pieces.length];
        }
        const source = TextBuffer.createTextSnapshot(text);
        const regions = buildCommentRegions(text.split("\n"), extension);
        const expected = [...text.matchAll(/\b(TODO|FIXME)\b/g)]
          .filter((match) => {
            const point = source.positionAt(match.index);
            return isInComment(regions, point.row, point.column);
          })
          .map((match) => {
            const point = source.positionAt(match.index);
            return [point.row, point.column];
          });
        assert.deepEqual(
          (await scan(source, extension)).map((message) => message.location.position[0]),
          expected,
          extension + " " + test,
        );
      }
  });

  it("cancels sparse scans and refuses dense diagnostic results without a partial list", async () => {
    const controller = new AbortController();
    const pending = scan("x".repeat(4 * 1024 * 1024), ".txt", { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(scan("TODO\n".repeat(10001)), { code: "ERR_TODO_RESULTS_LIMIT" });
  });
});

describe("TODO large-source provider ownership", () => {
  let main, editor;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    main = (await lumine.packages.activatePackage("linter-todo")).mainModule;
    editor = lumine.workspace.buildTextEditor();
    editor.getBuffer().setPath(path.join(lumine.getConfigDirPath(), "large-todo.txt"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    lumine.config.set("linter-todo.keywords", ["TODO"]);
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("linter-todo");
  });

  it("uses canonical notebook snapshots without invoking source getters", async () => {
    const source = TextBuffer.createTextSnapshot("# " + "x".repeat(1024 * 1024) + " TODO: cell");
    const cell = { type: "code", getSourceSnapshot: () => source };
    Object.defineProperty(cell, "source", {
      get() {
        throw new Error("large cell source getter");
      },
    });
    const item = { document: { cells: [cell] }, getPath: () => "large.ipynb" };
    const messages = await main.lintNotebook(item);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].location.cell, 1);
  });

  it("clears over-budget results, reports once per revision and resumes after shrinking", async (t) => {
    editor.setText("TODO\n".repeat(10001));
    const warning = t.mock.method(lumine.notifications, "addWarning");
    t.mock.method(editor.getBuffer(), "getLines", () => {
      throw new Error("whole row array");
    });
    t.mock.method(editor, "getText", () => {
      throw new Error("whole document");
    });
    assert.deepEqual(await main.lint(editor), []);
    assert.deepEqual(await main.lint(editor), []);
    assert.equal(warning.mock.callCount(), 1);
    editor.setText("TODO: current");
    assert.deepEqual(
      (await main.lint(editor)).map((message) => message.excerpt),
      ["TODO: current"],
    );
  });

  it("discards an asynchronous source scan after its keyword configuration changes", async () => {
    editor.setText("x".repeat(2 * 1024 * 1024) + " TODO: old query");
    const pending = main.lint(editor);
    lumine.config.set("linter-todo.keywords", ["FIXME"]);
    assert.equal(await pending, null);
    assert.deepEqual(await main.lint(editor), []);
  });
});
