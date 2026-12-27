const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("TODO busy-signal provider ownership", () => {
  let main, indie, leases;

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("linter-todo");
    main = pack.mainModule;
    indie = require(path.join(pack.path, "lib/indie"));
    leases = [];
  });

  afterEach(async () => {
    leases.forEach((lease) => lease.dispose());
    await lumine.packages.deactivatePackage("linter-todo");
  });

  function provide(service = { create() {} }) {
    const lease = lumine.packages.serviceHub.provide("busy-signal", "1.0.0", service);
    leases.push(lease);
    return { service, lease };
  }

  it("retains a shared provider until its final hub edge disappears", () => {
    const first = provide();
    const second = provide(first.service);
    first.lease.dispose();
    assert.equal(indie.busySignal, first.service);
    second.lease.dispose();
    assert.equal(indie.busySignal, null);
  });

  it("falls back to a still-published provider when the newest edge disappears", () => {
    const first = provide();
    const second = provide();
    second.lease.dispose();
    assert.equal(indie.busySignal, first.service);
  });

  it("releases a rejected progress handle without retaining its registration", (t) => {
    const failure = new Error("Cannot display progress");
    const handle = {
      add() {
        throw failure;
      },
      dispose: t.mock.fn(),
    };
    indie.scanning = true;
    indie.scanController = new AbortController();
    try {
      assert.throws(
        () => main.consumeBusySignal({ create: () => handle }),
        (error) => error === failure,
      );
      assert.equal(handle.dispose.mock.callCount(), 1);
      assert.equal(indie.busyProvider, null);
      assert.equal(indie.busySignal, null);
    } finally {
      indie.cancelScan();
    }
  });

  it("changes the reporter without interrupting an active scan", (t) => {
    const first = { add: t.mock.fn(), dispose: t.mock.fn() };
    const next = { add: t.mock.fn(), dispose: t.mock.fn() };
    const scan = new AbortController();
    indie.scanning = true;
    indie.scanController = scan;
    try {
      const earlier = provide({ create: () => first });
      const latest = provide({ create: () => next });
      assert.equal(first.dispose.mock.callCount(), 1);
      assert.equal(indie.busyProvider, next);
      earlier.lease.dispose();
      assert.equal(next.dispose.mock.callCount(), 0);
      latest.lease.dispose();
      assert.equal(next.dispose.mock.callCount(), 1);
      assert.equal(indie.busyProvider, null);
      assert.equal(scan.signal.aborted, false);
    } finally {
      indie.cancelScan();
    }
  });

  it("does not clear a replacement activation from a retained old lease", async () => {
    const service = { create() {} };
    const previous = main.consumeBusySignal(service);
    await lumine.packages.deactivatePackage("linter-todo");
    main = (await lumine.packages.activatePackage("linter-todo")).mainModule;
    provide(service);
    previous.dispose();
    assert.equal(indie.busySignal, service);
  });
});
