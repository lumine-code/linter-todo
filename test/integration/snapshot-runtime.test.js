const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Task } = require("lumine");

describe("TODO project snapshot runtime", () => {
  it("decodes bounded chunks into a public immutable snapshot in a real Task", async () => {
    let task;
    const result = await new Promise((resolve, reject) => {
      task = Task.once(
        require.resolve("../../spec/helpers/snapshot-worker"),
        path.join(__dirname, "../../spec", "fixtures", "sample.js"),
        resolve,
      );
      task.on("task:error", reject);
    }).finally(() => task?.terminate());
    assert.equal(result.error, undefined);
    assert.ok(result.length > 30);
    assert.ok(result.text.includes("TODO"));
  });

  it("rejects a file that changes while decoding and closes its descriptor", async (t) => {
    const fs = require("node:fs");
    let reads = 0;
    const file = {
      stat: async () => (reads++ ? { size: 8n, mtimeNs: 2n } : { size: 7n, mtimeNs: 1n }),
      async *createReadStream() {
        yield "// TODO";
      },
      close: t.mock.fn(async () => {}),
    };
    t.mock.method(fs.promises, "open", async () => file);
    await assert.rejects(
      require("../../lib/read-snapshot")("changed.js"),
      (error) => error instanceof Error && /changed while/.test(error.message),
    );
    assert.equal(file.close.mock.callCount(), 1);
  });
});
