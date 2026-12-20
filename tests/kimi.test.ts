import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionFold } from "../server/fold";
import { SessionReader } from "../server/sessions";
import { normalizeModelId } from "../shared/pricing";
import { averageTtft, cachePercent, speed, statsSchema, totalTokens } from "../shared/stats";
import { isTurnClosed } from "../server/turn-closure";

const model = "llmat186/deepseek-v4.1-flash-400K";

const usage = (input: number, output: number, cached = 0, write = 0) =>
  ({ inputOther: input, output, inputCacheRead: cached, inputCacheCreation: write });

function prompt(turnId: number, time: number) {
  return JSON.stringify({ type: "turn.prompt", agentId: "main", turnId, time, promptId: `p${turnId}` });
}

function record(time: number, value = usage(10, 10)) {
  return JSON.stringify({ type: "usage.record", agentId: "main", model, usage: value, usageScope: "turn", time });
}

function begin(turnId: number, step: number, time: number) {
  return JSON.stringify({
    type: "context.append_loop_event", agentId: "main", time,
    event: { type: "step.begin", turnId: String(turnId), step },
  });
}

function end(turnId: number, step: number, time: number, value = usage(10, 10), ttft = 1000, decode = 3000) {
  return JSON.stringify({
    type: "context.append_loop_event", agentId: "main", time,
    event: {
      type: "step.end", turnId: String(turnId), step, finishReason: "end_turn",
      usage: value, llmFirstTokenLatencyMs: ttft, llmServerDecodeMs: decode, messageId: `msg-${turnId}-${step}`,
    },
  });
}

function ended(turnId: number, time: number) {
  return JSON.stringify({
    type: "turn.ended", agentId: "main", turnId, reason: "completed", durationMs: 10_000,
    replyModel: { provider: "openai", model: "deepseek-v4.1-flash" },
    modelSteps: [{ model: "deepseek-v4.1-flash", step: 1 }], time,
  });
}

function session(lines: string[]) {
  return lines.join("\n") + "\n";
}

test("Kimi steps count once, keep cache reads and price the context-suffixed model", () => {
  const fold = new SessionFold("kimi");
  for (const line of [
    prompt(0, 1_000),
    record(1_500, usage(100, 200, 900, 50)),
    begin(0, 1, 1_000),
    end(0, 1, 2_000, usage(100, 200, 900, 50), 1_000, 3_000),
    ended(0, 2_000),
  ]) fold.apply(JSON.parse(line));
  const stats = fold.stats;
  assert.equal(stats.source, "session");
  assert.equal(stats.turns, 1);
  assert.equal(stats.steps, 1);
  assert.equal(stats.inputTokens, 1_050);
  assert.equal(stats.cachedTokens, 900);
  assert.equal(stats.cacheWriteTokens, 50);
  assert.equal(stats.outputTokens, 200);
  assert.equal(stats.modelMs, 4_000);
  assert.equal(stats.timedOutputTokens, 200);
  assert.equal(stats.ttftMs, 1_000);
  assert.equal(stats.ttftSteps, 1);
  assert.equal(cachePercent(stats), "86");
  assert.equal(totalTokens(stats), 1_250);
  assert.equal(speed(stats), 50);
  assert.equal(averageTtft(stats), 1_000);
  const [turn] = stats.turnUsages;
  assert.equal(turn.turnId, "0");
  assert.deepEqual(turn.messageIds, ["msg-0-1"]);
  assert.deepEqual(turn.routes, [{ provider: "kimi", model: "deepseek-v4.1-flash" }]);
  assert.equal(turn.cost?.complete, true);
  assert.equal(isTurnClosed(turn), true);
  assert.equal(normalizeModelId(model), "deepseek-v4.1-flash");
});

test("turns without usage and interrupted steps stay out of the counters", () => {
  const fold = new SessionFold("kimi");
  for (const line of [
    prompt(0, 1_000),
    begin(0, 1, 1_000),
    JSON.stringify({
      type: "context.append_loop_event", agentId: "main", time: 2_000,
      event: { type: "step.end", turnId: "0", step: 1, finishReason: "interrupted" },
    }),
    ended(0, 2_000),
    prompt(1, 3_000),
    begin(1, 1, 3_000),
    end(1, 1, 4_000, usage(5, 7), 500, 500),
    ended(1, 4_000),
  ]) fold.apply(JSON.parse(line));
  assert.equal(fold.stats.turns, 1);
  assert.equal(fold.stats.steps, 1);
  assert.equal(fold.stats.turnUsages[0].turnId, "1");
});

test("Kimi tool calls are timed separately from model generation", () => {
  const fold = new SessionFold("kimi");
  const tool = (type: string, id: string, time: number) => JSON.stringify({
    type: "context.append_loop_event", agentId: "main", time,
    event: { type, toolCallId: id, name: "Bash" },
  });
  for (const line of [
    prompt(0, 1_000),
    begin(0, 1, 1_000),
    end(0, 1, 2_000, usage(10, 20), 1_000, 1_000),
    tool("tool.call", "a", 2_050),
    tool("tool.result", "a", 7_050),
    begin(0, 2, 7_100),
    end(0, 2, 8_100, usage(10, 20), 500, 500),
    ended(0, 8_100),
  ]) fold.apply(JSON.parse(line));
  assert.equal(fold.stats.steps, 2);
  assert.equal(fold.stats.modelMs, 3_000);
  assert.equal(fold.stats.toolMs, 5_000);
});

test("Kimi sessions combine every agent log and merge appended bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-stats-kimi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "session_11111111-2222-3333-4444-555555555555";
  const main = join(root, "sessions", "wd_tmp_0dc8e9382adf", id, "agents", "main");
  const helper = join(root, "sessions", "wd_tmp_0dc8e9382adf", id, "agents", "agent-95");
  await mkdir(main, { recursive: true });
  await mkdir(helper, { recursive: true });
  await writeFile(join(main, "wire.jsonl"), session([
    prompt(0, 1_000),
    record(1_000),
    begin(0, 1, 1_000),
    end(0, 1, 2_000, usage(100, 200, 900)),
    ended(0, 2_000),
    prompt(1, 3_000),
    begin(1, 1, 3_000),
    end(1, 1, 5_000, usage(300, 400, 100), 2_000, 1_000),
    ended(1, 5_000),
  ]));
  await writeFile(join(helper, "wire.jsonl"), session([
    prompt(0, 6_000),
    begin(0, 1, 6_000),
    end(0, 1, 7_000, usage(50, 60), 900, 100),
    ended(0, 7_000),
  ]));
  const reader = new SessionReader({ codex: root, claude: root, kimi: root });
  const stats = statsSchema.parse(await reader.read("kimi", id, "/tmp"));
  assert.equal(stats.source, "session");
  assert.equal(stats.turns, 3);
  assert.equal(stats.steps, 3);
  assert.equal(stats.inputTokens, 100 + 900 + 300 + 100 + 50);
  assert.equal(stats.outputTokens, 660);
  assert.deepEqual(stats.turnUsages.map((turn) => turn.turnId), [
    "main:0", "main:1", "agent-95:0",
  ]);
  assert.deepEqual(stats.turnUsages.map((turn) => turn.turnNumber), [1, 2, 3]);
  assert.equal(stats.turnUsages[0].cost?.complete, true);

  await appendFile(join(helper, "wire.jsonl"), session([
    prompt(1, 8_000),
    begin(1, 1, 8_000),
    end(1, 1, 9_000, usage(10, 20), 400, 600),
    ended(1, 9_000),
  ]));
  const appended = await reader.read("kimi", id, "/tmp");
  assert.equal(appended.turns, 4);
  assert.equal(appended.steps, 4);
  assert.equal(appended.outputTokens, 680);
  assert.equal(appended.ttftSteps, 4);

  await mkdir(join(root, "sessions", "wd_other", id, "agents", "main"), { recursive: true });
  await writeFile(join(root, "sessions", "wd_other", id, "agents", "main", "wire.jsonl"), session([
    prompt(9, 1_000),
    begin(9, 1, 1_000),
    end(9, 1, 2_000, usage(999, 999), 500, 500),
    ended(9, 2_000),
  ]));
  const chosen = await reader.read("kimi", id, "/tmp");
  assert.equal(chosen.outputTokens, 680);
  assert.equal(chosen.turns, 4);

  assert.equal((await reader.read("kimi", "session_missing", "/tmp")).source, "unavailable");
  assert.equal((await reader.read("kimi", "../../outside", "/tmp")).source, "unavailable");
  assert.equal((await reader.read("muse", id, "/tmp")).source, "unsupported");
});
