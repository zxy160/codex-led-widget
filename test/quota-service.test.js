const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const cp = require("node:child_process");
const fs = require("node:fs");
const timers = require("node:timers/promises");

function setup(t, onRead) {
  const children = [];
  t.mock.method(fs, "mkdirSync", () => {});
  t.mock.method(fs, "appendFileSync", () => {});
  t.mock.method(timers, "setTimeout", async () => {});
  t.mock.method(cp, "spawn", () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: children.length + 1, exitCode: null, killed: false, calls: [],
      kill() { this.killed = true; }
    });
    children.push(child);
    child.stdin.on("data", data => {
      const { id, method } = JSON.parse(data);
      child.calls.push(method);
      const reply = body => child.stdout.write(JSON.stringify({ id, ...body }) + "\n");
      if (method === "initialize") reply({ result: {} });
      if (method === "account/rateLimits/read") onRead(child, reply);
    });
    return child;
  });
  delete require.cache[require.resolve("../src/main/quota-service")];
  const service = require("../src/main/quota-service");
  t.after(service.shutdownQuota);
  return { ...service, children };
}

const quota = { result: { rateLimits: { primary: { usedPercent: 32 } } } };

test("overlapping refreshes share a read and sequential reads reuse initialization", async t => {
  const { getQuota, shutdownQuota, children } = setup(t, (_, reply) => reply(quota));
  const first = getQuota();
  assert.equal(first, getQuota());
  assert.equal((await first).remainingPercent, 68);
  await getQuota();
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].calls, [
    "initialize", "initialized", "account/rateLimits/read", "account/rateLimits/read"
  ]);
  shutdownQuota();
  assert.ok(children[0].killed);
  await assert.rejects(getQuota(), { name: "AbortError" });
  assert.equal(children.length, 1);
});

test("RPC errors retry on the same server and keep the actual error", async t => {
  const { getQuota, children } = setup(t, (child, reply) => {
    child.stderr.write("unrelated model refresh error");
    reply({ error: { message: "quota unavailable" } });
  });
  await assert.rejects(getQuota(), /quota unavailable/);
  assert.equal(children.length, 1);
  assert.equal(children[0].calls.length, 5);
});

test("broken pipe during a read reconnects without reusing the dead server", async t => {
  const { getQuota, children } = setup(t, (child, reply) => {
    if (child.pid === 1) child.stdout.emit("error", new Error("broken pipe"));
    else reply(quota);
  });
  assert.equal((await getQuota()).remainingPercent, 68);
  assert.ok(children[0].killed);
  assert.equal(children.length, 2);
});

test("a stuck read is terminated and retried on a new server", async t => {
  const timeout = setTimeout;
  t.mock.method(global, "setTimeout", fn => timeout(fn, 15));
  const { getQuota, children } = setup(t, (child, reply) => {
    if (child.pid > 1) reply(quota);
  });
  assert.equal((await getQuota()).remainingPercent, 68);
  assert.ok(children[0].killed);
  assert.equal(children.length, 2);
});

test("shutdown interrupts a pending read without restarting", async t => {
  const { getQuota, shutdownQuota, children } = setup(t, () => {});
  const pending = getQuota();
  await timers.setImmediate();
  shutdownQuota();
  await assert.rejects(pending, /stopped/);
  assert.ok(children[0].killed);
  assert.equal(children.length, 1);
});
