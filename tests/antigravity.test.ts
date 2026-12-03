import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtemp, mkdir, rm, utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Sqlite from "node:sqlite";
import { SessionReader } from "../server/sessions";
import { isTurnClosed } from "../server/turn-closure";
import { averageTtft, cachePercent, speed, statsSchema, totalTokens } from "../shared/stats";

function varint(n: number): number[] {
  return n < 128 ? [n] : [n % 128 + 128, ...varint(Math.floor(n / 128))];
}

function field(tag: number, value: number | Uint8Array): number[] {
  return typeof value === "number"
    ? [...varint(tag * 8), ...varint(value)]
    : [...varint(tag * 8 + 2), ...varint(value.length), ...value];
}

function message(...entries: [number, number | Uint8Array][]): Uint8Array {
  return Uint8Array.from(entries.flatMap(([tag, value]) => field(tag, value)));
}

test("Antigravity reads wrapped sessions, normalizes usage, and refreshes from the WAL", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof Sqlite | undefined;
  if (!sqlite) return t.skip("Node SQLite is unavailable");
  const root = await mkdtemp(join(tmpdir(), "harness-stats-agy-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const dir = join(root, "conversations");
  await mkdir(dir);
  const db = new sqlite.DatabaseSync(join(dir, `${id}.db`));
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`);
    const step = db.prepare("INSERT INTO steps VALUES (?,?,?)");
    const gen = db.prepare("INSERT INTO gen_metadata VALUES (?,?)");
    const sec = (n: number) => message([1, n]);
    const text = (value: string) => new TextEncoder().encode(value);
    const usage = (id: string) => message(
      [2, 100], [3, 20], [4, 10], [5, 40], [9, 15], [10, 5], [11, text(id)],
    );
    const generation = (index: number, id: string, model = "") => message(
      [1, message([4, usage(id)], [11, sec(1)], [12, sec(2)], [19, text(model)])],
      [2, Uint8Array.from(varint(index))],
    );
    step.run(0, 14, message([1, sec(95)]));
    step.run(1, 15, message([1, sec(96)], [7, sec(99)], [9, usage("planner-one")], [12, text("step-one")]));
    step.run(2, 132, message([4, new Uint8Array()], [32, sec(100)], [8, sec(102)]));
    step.run(3, 14, message([1, sec(103)]));
    step.run(4, 15, message([9, usage("two")], [1, sec(104)], [6, sec(105)], [7, sec(107)], [12, text("step-two")]));
    step.run(5, 132, message([4, new Uint8Array()], [32, sec(108)]));
    gen.run(0, generation(1, "one", "gemini-4-neon"));
    gen.run(1, generation(1, "one"));
    gen.run(2, message([1, message([4, message()])], [2, 4]));

    const reader = new SessionReader({ codex: root, claude: root }, root);
    const handle = `plugin:${JSON.stringify({ version: 1, data: { conversationId: id } })}`;
    const rawBefore = await reader.read("antigravity", handle, "/demo");
    const before = statsSchema.parse(rawBefore);
    assert.equal(before.source, "session");
    assert.equal(before.turns, 2);
    assert.equal(before.steps, 2);
    assert.equal(totalTokens(before), 340);
    assert.equal(before.cacheWriteTokens, 20);
    assert.equal(cachePercent(before), "27");
    assert.equal(before.modelMs, 6000);
    assert.equal(before.toolMs, 2000);
    assert.equal(averageTtft(before), 1000);
    assert.equal(speed(before), 40 / 6);
    assert.deepEqual(before.turnUsages, [
      {
        turnId: "0", turnNumber: 1, messageIds: ["step-one", "planner-one", "one"],
        startedAtMs: 95000, completedAtMs: 99000,
        routes: [{ provider: "antigravity", model: "gemini-4-neon" }],
        steps: 1, inputTokens: 150, uncachedInputTokens: 100, cachedTokens: 40,
        cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 15, totalTokens: 170,
        cost: {
          currency: "USD", totalUsd: 0.000636, complete: true,
          uncachedInputUsd: 0.0003, cachedInputUsd: 0.000006, cacheWriteUsd: 0.00003, outputUsd: 0.0003,
          ratesPerMillion: { uncachedInput: 3, cachedInput: 0.15, cacheWrite: 3, output: 15 },
        },
      },
      {
        turnId: "3", turnNumber: 2, messageIds: ["step-two", "two"], startedAtMs: 103000,
        completedAtMs: 107000, routes: [],
        steps: 1, inputTokens: 150, uncachedInputTokens: 100, cachedTokens: 40,
        cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 15, totalTokens: 170,
      },
    ]);
    assert.equal(before.cost?.totalUsd, 0.000636);
    assert.equal(before.cost?.complete, false);
    assert.equal(before.cost?.ratesPerMillion, undefined);
    assert.deepEqual(rawBefore.turnUsages.map(isTurnClosed), [false, false]);

    const sessionHandle = `plugin:${JSON.stringify({ version: 1, data: { sessionId: id } })}`;
    const realpath = t.mock.method(fs, "realpath");
    syncBuiltinESMExports();
    t.after(() => {
      realpath.mock.restore();
      syncBuiltinESMExports();
    });
    assert.equal(await reader.read("antigravity", sessionHandle, "/demo"), rawBefore);
    assert.equal(realpath.mock.callCount(), 0);
    const withFallback = await reader.read("antigravity", id, "/demo", "gemini-4-argon-trial");
    assert.equal(withFallback.turnUsages[0].routes[0].model, "gemini-4-neon");
    assert.equal(withFallback.turnUsages[1].routes[0].model, "gemini-4-argon-trial");
    assert.equal(withFallback.turnUsages[1].cost?.totalUsd, 0.000424);
    assert.equal(withFallback.cost?.totalUsd, 0.00106);
    assert.equal(withFallback.cost?.complete, true);
    assert.equal(withFallback.cost?.ratesPerMillion, undefined);
    assert.throws(() => { withFallback.turnUsages[0].routes[0].model = "changed"; }, TypeError);
    assert.throws(() => { withFallback.turnUsages[0].cost!.ratesPerMillion!.uncachedInput = 99; }, TypeError);
    assert.throws(() => withFallback.turnUsages[1].messageIds.push("changed"), TypeError);
    const newFallback = await reader.read("antigravity", id, "/demo", "gemini-4-hydrogen");
    assert.equal(newFallback.turnUsages[0].routes[0].model, "gemini-4-neon");
    assert.equal(newFallback.turnUsages[0].cost?.ratesPerMillion?.uncachedInput, 3);
    assert.equal(newFallback.turnUsages[1].routes[0].model, "gemini-4-hydrogen");
    assert.equal(newFallback.turnUsages[1].cost?.totalUsd, 0.000318);
    assert.equal(newFallback.cost?.totalUsd, 0.000954);
    assert.deepEqual(newFallback.turnUsages[1].messageIds, ["step-two", "two"]);
    assert.deepEqual(await reader.read("antigravity", id, "/demo"), before);

    const priceChangeMs = Date.UTC(2026, 11, 1);
    step.run(6, 15, message([1, sec(priceChangeMs / 1000 - 3)], [7, sec(priceChangeMs / 1000)]));
    gen.run(3, generation(4, "two", "gemini-4-argon-trial"));
    gen.run(4, generation(6, "three"));
    const rawAfter = await reader.read("antigravity", id, "/demo", "fallback-two");
    assert.equal(realpath.mock.callCount(), 2);
    assert.deepEqual(rawAfter.turnUsages.map(isTurnClosed), [false, true]);
    const after = statsSchema.parse(rawAfter);
    assert.equal(after.steps, 3);
    assert.equal(totalTokens(after), 510);
    assert.deepEqual(after.turnUsages[1], {
      ...before.turnUsages[1],
      messageIds: ["step-two", "two", "three"],
      completedAtMs: priceChangeMs,
      routes: [{ provider: "antigravity", model: "gemini-4-argon-trial" }],
      steps: 2, inputTokens: 300, uncachedInputTokens: 200, cachedTokens: 80,
      cacheWriteTokens: 20, outputTokens: 40, reasoningTokens: 30, totalTokens: 340,
      cost: {
        currency: "USD", totalUsd: 0.001272, complete: true,
        uncachedInputUsd: 0.0006, cachedInputUsd: 0.000012, cacheWriteUsd: 0.00006, outputUsd: 0.0006,
      },
    });
    assert.deepEqual(after.cost, {
      currency: "USD", totalUsd: 0.001908, complete: true,
      uncachedInputUsd: 0.0009, cachedInputUsd: 0.000018, cacheWriteUsd: 0.00009, outputUsd: 0.0009,
    });

    // A generator entry without a prompt index still carries billed usage.
    gen.run(5, message([1, message([4, message([2, 10], [9, 2], [10, 3], [11, text("no-index")])], [19, text("invalid\nmodel")])]));
    gen.run(6, message(
      [1, message([4, message([2, 5], [3, 4], [5, 0], [11, text("before-prompt")])])],
      [2, 0],
    ));
    const unassigned = statsSchema.parse(await reader.read("antigravity", id, "/demo", "fallback-two"));
    assert.equal(unassigned.turns, 3);
    assert.deepEqual(unassigned.turnUsages.map((turn) => turn.turnNumber), [1, 2, 3]);
    assert.deepEqual(unassigned.turnUsages[0], {
      turnId: "initial", turnNumber: 1, messageIds: ["no-index", "before-prompt"],
      startedAtMs: null, completedAtMs: null,
      routes: [{ provider: "antigravity", model: "fallback-two" }],
      steps: 2, inputTokens: 15, uncachedInputTokens: 15, cachedTokens: 0,
      outputTokens: 9, reasoningTokens: 2, totalTokens: 24,
    });
    assert.equal((await reader.read("antigravity", "plugin:{", "/demo")).source, "unavailable");
    assert.equal((await reader.read("antigravity", "../outside", "/demo")).source, "unavailable");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Antigravity skips broken protobuf rows and prefers indexed generator metadata before attribution", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof Sqlite | undefined;
  if (!sqlite) return t.skip("Node SQLite is unavailable");
  const root = await mkdtemp(join(tmpdir(), "harness-stats-agy-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const dir = join(root, "conversations");
  await mkdir(dir);
  const db = new sqlite.DatabaseSync(join(dir, `${id}.db`));
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const reader = new SessionReader({ codex: root, claude: root }, root);
  assert.equal((await reader.read("antigravity", id, "/demo")).source, "unavailable");

  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
  assert.equal((await reader.read("antigravity", id, "/demo")).source, "unavailable");
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  const step = db.prepare("INSERT INTO steps VALUES (?,?,?)");
  const gen = db.prepare("INSERT INTO gen_metadata VALUES (?,?)");
  const text = (value: string) => Buffer.from(value);
  const seconds = (value: number) => message([1, value]);
  const cutover = Date.UTC(2026, 11, 1);
  t.mock.method(Date, "now", () => cutover + 1000);
  step.run(1, 14, message([1, seconds(cutover / 1000 - 10)]));
  step.run(2, 15, Uint8Array.of(0xff));
  step.run(3, 132, message([4, new Uint8Array()]));
  step.run(4, 15, message([1, seconds(cutover / 1000 - 2)]));
  step.run(5, 14, Uint8Array.of(0x0b));
  gen.run(0, Uint8Array.of(0x0a, 0x40));
  gen.run(1, message([1, message(
    [4, message([2, 1], [3, 1], [11, text("reply")])],
    [11, seconds(1)], [12, seconds(2)], [19, text("gpt-5")],
  )]));
  gen.run(2, message([1, message([4, message([11, text("reply")])])], [2, 2]));
  gen.run(3, message([1, message(
    [4, message([2, 100], [3, 10], [11, text("reply")])],
    [11, seconds(1)], [12, seconds(2)], [19, text("gemini-4-argon")],
  )], [2, 2]));
  gen.run(4, message([1, message([4, message([2, 20], [3, 1], [11, text("later")])])], [2, 6]));

  const before = await reader.read("antigravity", id, "/demo");
  assert.equal(before.steps, 2);
  assert.equal(before.turns, 2);
  assert.equal(before.inputTokens, 120);
  assert.equal(before.outputTokens, 11);
  assert.equal(before.modelMs, 3000);
  assert.equal(before.turnUsages[0].turnId, "1");
  assert.deepEqual(before.turnUsages[0].messageIds, ["reply"]);
  assert.equal(before.turnUsages[0].cost?.totalUsd, 0.0003);
  assert.equal(isTurnClosed(before.turnUsages[0]), false);
  assert.equal(isTurnClosed(before.turnUsages[1]), true);
  // A planner row after the tool closes the turn only once its completion timestamp is present.
  db.prepare("UPDATE steps SET metadata = ? WHERE idx = 4")
    .run(message([7, seconds(cutover / 1000 - 1)]));
  const after = await reader.read("antigravity", id, "/demo");
  assert.equal(isTurnClosed(after.turnUsages[0]), true);
});

test("Antigravity reuses a cached SQLite snapshot while the writer holds an exclusive lock", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof Sqlite | undefined;
  if (!sqlite) return t.skip("Node SQLite is unavailable");
  const root = await mkdtemp(join(tmpdir(), "harness-stats-agy-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const dir = join(root, "conversations");
  await mkdir(dir);
  const path = join(dir, `${id}.db`);
  const db = new sqlite.DatabaseSync(path);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`);
  const reader = new SessionReader({ codex: root, claude: root }, root);
  const before = await reader.read("antigravity", id, "/demo");
  db.exec("BEGIN EXCLUSIVE");
  db.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(message([1, message([4, message([2, 10])])]));
  await utimes(path, 10, 10);
  assert.equal(await reader.read("antigravity", id, "/demo"), before);
  db.exec("COMMIT");
  assert.equal((await reader.read("antigravity", id, "/demo")).inputTokens, 10);
});
