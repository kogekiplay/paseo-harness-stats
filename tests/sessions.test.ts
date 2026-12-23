import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, open, rm, stat, utimes, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { SessionFold } from "../server/fold";
import { SessionReader } from "../server/sessions";
import { statsSchema } from "../shared/stats";

const row = (response: string, input = 100) => JSON.stringify({
  type: "token_usage_record",
  payload: { response_id: response, turn_id: "t", usage: { input_tokens: input, output_tokens: 10 } },
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("Incremental reads wait for complete lines, share concurrent reads, and handle truncation", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const apply = t.mock.method(SessionFold.prototype, "apply");
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  try {
    const id = "11111111-2222-3333-4444-555555555555";
    const dir = join(root, "sessions", "2026", "11", "16");
    await mkdir(dir, { recursive: true });
    const path = join(dir, `rollout-2026-11-16T12-00-00-${id}.jsonl`);
    const first = row("r1");
    await writeFile(path, first.slice(0, 40));
    const reader = new SessionReader({ codex: root, claude: root });
    assert.equal((await reader.read("codex", id, "/x")).steps, 0);
    await appendFile(path, first.slice(40) + "\n");
    const results = await Promise.all([
      reader.read("codex", id, "/x", "fallback-a"),
      reader.read("codex", id, "/x", "fallback-b"),
    ]);
    assert.deepEqual(
      results.map((s) => s.steps),
      [1, 1],
    );
    assert.deepEqual(results.map((s) => s.turnUsages[0].routes[0].model), ["fallback-a", "fallback-b"]);
    assert.throws(() => results[0].turnUsages[0].messageIds.push("changed"), TypeError);
    assert.throws(() => { results[0].turnUsages[0].routes[0].model = "changed"; }, TypeError);
    results[0].turnUsages.push(results[0].turnUsages[0]);
    const latest = statsSchema.parse(await reader.read("codex", id, "/x", "fallback-c"));
    assert.deepEqual(latest.turnUsages[0].messageIds, ["r1"]);
    assert.deepEqual(latest.turnUsages[0].routes, [{ provider: "codex", model: "fallback-c" }]);
    assert.equal(latest.turnUsages.length, 1);
    assert.deepEqual((await reader.read("codex", id, "/x")).turnUsages[0].routes, []);

    const context = JSON.stringify({ type: "turn_context", payload: { turn_id: "t", model: "known" } });
    await appendFile(path, context + "\n" + row("r2") + "\n");
    const appended = statsSchema.parse(await reader.read("codex", id, "/x", "fallback-d"));
    assert.equal(appended.steps, 2);
    assert.deepEqual(appended.turnUsages[0].messageIds, ["r1", "r2"]);
    assert.deepEqual(appended.turnUsages[0].routes, [{ provider: "codex", model: "known" }]);
    assert.deepEqual(latest.turnUsages[0].messageIds, ["r1"]);
    assert.equal(latest.turnUsages[0].steps, 1);
    assert.deepEqual(results[1].turnUsages[0].messageIds, ["r1"]);
    assert.deepEqual(results[1].turnUsages[0].routes, [{ provider: "codex", model: "fallback-b" }]);
    await writeFile(path, row("r3") + "\n");
    const truncated = statsSchema.parse(await reader.read("codex", id, "/x", "fallback-e"));
    assert.equal(truncated.steps, 1);
    assert.deepEqual(truncated.turnUsages[0].messageIds, ["r3"]);
    assert.deepEqual(truncated.turnUsages[0].routes, [{ provider: "codex", model: "fallback-e" }]);
    const previousApplies = apply.mock.callCount();
    await appendFile(path, "invalid JSON\n" + row("r4") + "\n");
    const withBadLine = await Promise.all([
      reader.read("codex", id, "/x"),
      reader.read("codex", id, "/x"),
    ]);
    assert.deepEqual(withBadLine.map(({ steps }) => steps), [2, 2]);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(apply.mock.callCount(), previousApplies + 1);
    await appendFile(path, "second bad line\n");
    const recovered = statsSchema.parse(await reader.read("codex", id, "/x"));
    assert.deepEqual(recovered.turnUsages[0].messageIds, ["r3", "r4"]);
    assert.equal(recovered.steps, 2);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(apply.mock.callCount(), previousApplies + 1);
    assert.equal((await reader.read("codex", "../../outside", "/x")).source, "unavailable");
    assert.equal((await reader.read("other", id, "/x")).source, "unsupported");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a short read after truncation resets the fold and an equal-length rewrite replaces the same inode", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "projects", "-x");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "session.jsonl");
  const log = (id: string, input: number) => JSON.stringify({
    type: "assistant", message: { id, usage: { input_tokens: input, output_tokens: 10 } },
  }) + "\n";
  await writeFile(path, log("one", 100));
  const reader = new SessionReader({ codex: root, claude: root });
  assert.equal((await reader.read("claude", "session", "/x")).inputTokens, 100);
  const sample = await open(path, "r");
  const prototype = Object.getPrototypeOf(sample) as FileHandle;
  const read = prototype.read;
  await sample.close();
  let truncateOnRead = true;
  const mock = t.mock.method(prototype, "read", async function (
    this: FileHandle, buffer: Buffer, offset: number, length: number, position: number,
  ) {
    if (truncateOnRead && position === Buffer.byteLength(log("one", 100))) {
      truncateOnRead = false;
      await writeFile(path, log("two", 200));
    }
    return read.call(this, { buffer, offset, length, position });
  });
  await appendFile(path, log("old", 123));
  const short = await reader.read("claude", "session", "/x");
  assert.equal(truncateOnRead, false);
  assert.equal(short.inputTokens, 200);
  assert.deepEqual(short.turnUsages[0].messageIds, ["two"]);
  mock.mock.restore();

  const before = await stat(path, { bigint: true });
  await writeFile(path, log("new", 300));
  await utimes(path, 5, 5);
  const after = await stat(path, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  const replaced = await reader.read("claude", "session", "/x");
  assert.equal(replaced.inputTokens, 300);
  assert.deepEqual(replaced.turnUsages[0].messageIds, ["new"]);
});

test("an unfinished UTF-8 line spans multiple chunks and is parsed once when closed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "sessions");
  await mkdir(dir);
  const path = join(dir, "rollout-2026-12-02-fragment.jsonl");
  const id = `${"x".repeat(200_000)}🙂`;
  const line = Buffer.from(row(id) + "\n");
  const split = line.indexOf(Buffer.from("🙂")) + 2;
  const reader = new SessionReader({ codex: root, claude: root });
  const apply = t.mock.method(SessionFold.prototype, "apply");
  await writeFile(path, line.subarray(0, split));
  assert.equal((await reader.read("codex", "fragment", "/x")).steps, 0);
  await appendFile(path, line.subarray(split, -1));
  assert.equal((await reader.read("codex", "fragment", "/x")).steps, 0);
  assert.equal(apply.mock.callCount(), 0);
  await appendFile(path, "\n");
  assert.deepEqual((await reader.read("codex", "fragment", "/x")).turnUsages[0].messageIds, [id]);
  assert.equal(apply.mock.callCount(), 1);
});

test("a reader waiting for a busy file consumes bytes appended during that read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "rollout-2026-12-02-thread.jsonl");
  await writeFile(path, row("first") + "\n");
  const sample = await open(path, "r");
  const prototype = Object.getPrototypeOf(sample) as FileHandle;
  const read = prototype.read;
  await sample.close();
  const entered = gate();
  const release = gate();
  let first = true;
  t.mock.method(prototype, "read", async function (
    this: FileHandle, buffer: Buffer, offset: number, length: number, position: number,
  ) {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return read.call(this, { buffer, offset, length, position });
  });
  const reader = new SessionReader({ codex: root, claude: root });
  t.mock.method(reader, "locate", async () => path);
  const poll = reader.read("codex", "thread", "/x");
  await entered.promise;
  const completion = reader.read("codex", "thread", "/x");
  await appendFile(path, row("second") + "\n");
  release.resolve();
  assert.equal((await poll).steps, 1);
  assert.deepEqual((await completion).turnUsages[0].messageIds, ["first", "second"]);
});

test("concurrent cold reads leave only 32 idle cache entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "projects", "-x");
  await mkdir(dir, { recursive: true });
  const ids = Array.from({ length: 48 }, (_, i) => `session-${i}`);
  await Promise.all(ids.map((id) => writeFile(join(dir, `${id}.jsonl`), JSON.stringify({
    type: "assistant", message: { id, usage: { input_tokens: 1, output_tokens: 1 } },
  }) + "\n")));
  const sample = await open(join(dir, `${ids[0]}.jsonl`), "r");
  const prototype = Object.getPrototypeOf(sample) as FileHandle;
  const read = prototype.read;
  await sample.close();
  const full = gate();
  let waiting = 0;
  t.mock.method(prototype, "read", async function (
    this: FileHandle, buffer: Buffer, offset: number, length: number, position: number,
  ) {
    if (++waiting === ids.length) full.resolve();
    await full.promise;
    return read.call(this, { buffer, offset, length, position });
  });
  const reader = new SessionReader({ codex: root, claude: root });
  const results = await Promise.all(ids.map((id) => reader.read("claude", id, "/x")));
  assert.ok(results.every(({ steps }) => steps === 1));
  assert.equal((reader as unknown as { follower: { cache: Map<string, unknown> } }).follower.cache.size, 32);
});

test("Codex selects the latest active rollout and can find a new session after one second", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "sessions");
  await mkdir(dir);
  const old = join(dir, "rollout-2026-12-01-thread.jsonl");
  const active = join(dir, "rollout-2026-12-02-thread_rollout-2.jsonl");
  await writeFile(old, row("old") + "\n");
  await writeFile(active, row("active") + "\n");
  await utimes(old, 1, 1);
  await utimes(active, 2, 2);
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const reader = new SessionReader({ codex: root, claude: root });
  assert.equal(await reader.locate("codex", "thread", "/x"), active);
  assert.equal((await reader.read("codex", "thread", "/x")).turnUsages[0].messageIds[0], "active");
  await utimes(old, 3, 3);
  assert.equal(await reader.locate("codex", "thread", "/x"), old);
  await utimes(active, 4, 4);
  assert.equal(await reader.locate("codex", "thread", "/x"), active);
  await rm(active);
  assert.equal(await reader.locate("codex", "thread", "/x"), old);
  assert.equal((await reader.read("codex", "pending", "/x")).source, "unavailable");
  const pending = join(dir, "rollout-2026-12-02-pending.jsonl");
  await writeFile(pending, row("new") + "\n");
  now += 999;
  assert.equal((await reader.read("codex", "pending", "/x")).source, "unavailable");
  now++;
  assert.equal((await reader.read("codex", "pending", "/x")).turnUsages[0].messageIds[0], "new");
});

test("Codex reads zstd rollouts when supported and refreshes rewritten archives", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "sessions");
  await mkdir(dir);
  const path = join(dir, "rollout-2026-12-02-thread_attempt.jsonl.zst");
  const reader = new SessionReader({ codex: root, claude: root });
  if (typeof zlib.createZstdDecompress !== "function") {
    await writeFile(path, "");
    assert.equal((await reader.read("codex", "thread", "/x")).source, "unavailable");
    return;
  }
  await writeFile(path, zlib.zstdCompressSync(Buffer.from(row("one") + "\n")));
  assert.deepEqual((await reader.read("codex", "thread", "/x")).turnUsages[0].messageIds, ["one"]);
  await writeFile(path, zlib.zstdCompressSync(Buffer.from(row("two") + "\n" + row("three") + "\n")));
  assert.deepEqual((await reader.read("codex", "thread", "/x")).turnUsages[0].messageIds, ["two", "three"]);
});
