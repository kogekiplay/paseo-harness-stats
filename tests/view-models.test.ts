import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildMobilePillLabels,
  buildSessionActivityRows,
  buildSessionUsageModel,
  buildTurnBreakdownModel,
} from "../client/view-models";
import { emptyStats, formatDuration, type Stats, type TurnUsage } from "../shared/stats";

const sessionUsageCopy = {
  cache: (percent: string) => `缓存命中 ${percent}%`,
  cacheLabel: "缓存命中",
  uncached: "未缓存输入",
  cacheRead: "缓存读取",
  cacheWrite: "缓存写入",
  output: "输出",
  costOfficialHint: "按官方 API 标准定价",
  costPartialHint: "按官方 API 定价（不含未定价模型）",
};

const turnCopy = {
  turnTitle: "本轮用量",
  turnConsumed: (total: string) => `用量 ${total}`,
  turnModel: "提供方 / 模型",
  turnCacheHit: "缓存命中",
  turnInput: "未缓存输入",
  turnCacheRead: "缓存读取",
  turnCacheWrite: "缓存写入",
  turnOutput: "输出",
  turnReasoning: (tokens: string) => `（其中推理 ${tokens}）`,
  costOfficialHint: "按官方 API 标准定价",
  costPartialHint: "按官方 API 定价（不含未定价模型）",
};

test("buildSessionActivityRows formats durations, TTFT, TPS, and null placeholders", () => {
  const stats: Stats = {
    ...emptyStats("codex"),
    modelMs: 75_000,
    toolMs: 5_400,
    ttftMs: 2_400,
    ttftSteps: 2,
    timedOutputTokens: 1_500,
  };

  const rows = buildSessionActivityRows(stats, {
    modelTime: "模型用时",
    toolTime: "工具调用用时",
    ttft: "TTFT",
    speed: "TPS",
    duration: (ms) => formatDuration(ms, "zh-CN"),
  });
  assert.deepEqual(rows, [
    { label: "模型用时", value: "1分15秒" },
    { label: "工具调用用时", value: "5.4秒" },
    { label: "TTFT", value: "1.2秒" },
    { label: "TPS", value: "20 tok/s" },
  ]);

  const empty: Stats = {
    ...emptyStats("codex"),
    modelMs: null,
    toolMs: null,
    ttftMs: 0,
    ttftSteps: 0,
    timedOutputTokens: 0,
  };
  const emptyRows = buildSessionActivityRows(empty, {
    modelTime: "Model time",
    toolTime: "Tool time",
    ttft: "TTFT",
    speed: "TPS",
  });
  assert.deepEqual(emptyRows, [
    { label: "Model time", value: "—" },
    { label: "Tool time", value: "—" },
    { label: "TTFT", value: "—" },
    { label: "TPS", value: "—" },
  ]);
});

test("buildSessionUsageModel handles complete pricing, partial pricing, and unpriced sessions with stable exact tokens", () => {
  const priced: Stats = {
    ...emptyStats("claude"),
    turns: 3,
    steps: 9,
    inputTokens: 1_000_000,
    cachedTokens: 600_000,
    cacheWriteTokens: 100_000,
    outputTokens: 50_000,
    cost: {
      currency: "USD",
      totalUsd: 2.18,
      uncachedInputUsd: 0.9,
      cachedInputUsd: 0.18,
      cacheWriteUsd: 0.35,
      outputUsd: 0.75,
      complete: true,
      ratesPerMillion: {
        uncachedInput: 3,
        cachedInput: 0.3,
        cacheWrite: 3.75,
        output: 15,
      },
    },
  };

  const pricedModel = buildSessionUsageModel(priced, sessionUsageCopy);
  assert.equal(pricedModel.totalTokens, 1_050_000);
  assert.equal(pricedModel.exactTotalText, "1,050,000 tok");
  assert.equal(pricedModel.compactTotalText, "1.1M tok");
  assert.equal(pricedModel.cacheHit, "60");
  assert.equal(pricedModel.cacheHitText, "60%");
  assert.equal(pricedModel.uncachedTokens, 300_000);
  assert.equal(pricedModel.cost?.detailUsd, "$2.18");
  assert.equal(pricedModel.cost?.compactUsd, "$2.18");
  assert.equal(pricedModel.cost?.hint, "按官方 API 标准定价");
  assert.equal(pricedModel.cost?.partialHint, undefined);
  assert.equal(pricedModel.rows.length, 4);
  assert.equal(pricedModel.rows[0].tokens, "300,000 tok");
  assert.equal(pricedModel.rows[0].usdFormatted, "$0.9000");
  assert.equal(pricedModel.rows[0].rateFormatted, "$3 / 1M");
  assert.equal(pricedModel.rows[2].label, "缓存写入");
  assert.equal(pricedModel.rows[2].rateFormatted, "$3.75 / 1M");
  assert.equal(pricedModel.desktopLabel, "1.1M tok · 缓存命中 60% · $2.18");
  assert.equal(
    pricedModel.desktopTitle,
    "1.1M tok · 缓存命中 60% · $2.18\n1,050,000 tok · $2.18",
  );
  assert.equal(pricedModel.mobileLabel, "1.1M tok · $2.18");

  const partial: Stats = {
    ...priced,
    cacheWriteTokens: 0,
    cost: {
      ...priced.cost!,
      complete: false,
      ratesPerMillion: undefined,
    },
  };
  const partialModel = buildSessionUsageModel(partial, sessionUsageCopy);
  assert.equal(partialModel.cost?.complete, false);
  assert.equal(partialModel.cost?.hint, "按官方 API 定价（不含未定价模型）");
  assert.equal(partialModel.cost?.partialHint, "按官方 API 定价（不含未定价模型）");
  assert.equal(partialModel.rows.length, 3);
  assert.equal(partialModel.rows[0].rate, undefined);
  assert.equal(partialModel.rows[0].rateFormatted, undefined);

  const unpriced: Stats = {
    ...emptyStats("codex"),
    inputTokens: 12_500,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 500,
  };
  const unpricedModel = buildSessionUsageModel(unpriced, sessionUsageCopy);
  assert.equal(unpricedModel.cost, undefined);
  assert.equal(unpricedModel.exactTotalText, "13,000 tok");
  assert.equal(unpricedModel.rows.length, 3);
  assert.equal(unpricedModel.rows[0].usd, undefined);
  assert.equal(unpricedModel.desktopLabel, "13K tok · 缓存命中 0%");
  assert.equal(unpricedModel.mobileLabel, "13K tok · 0%");
});

test("buildTurnBreakdownModel handles priced turns with reasoning/routes and minimal unpriced turns", () => {
  const pricedTurn: TurnUsage = {
    turnNumber: 4,
    messageIds: ["msg-4"],
    startedAtMs: 1000,
    completedAtMs: 3000,
    routes: [
      { provider: "anthropic", model: "claude-sonnet-4-6" },
      { provider: "openai", model: "gpt-5.4" },
    ],
    steps: 2,
    inputTokens: 10_000,
    uncachedInputTokens: 2_000,
    cachedTokens: 7_000,
    cacheWriteTokens: 1_000,
    outputTokens: 800,
    reasoningTokens: 300,
    totalTokens: 10_800,
    cost: {
      currency: "USD",
      totalUsd: 0.025,
      uncachedInputUsd: 0.006,
      cachedInputUsd: 0.0021,
      cacheWriteUsd: 0.00375,
      outputUsd: 0.01315,
      complete: false,
    },
  };

  const model = buildTurnBreakdownModel(pricedTurn, turnCopy);
  assert.equal(model.title, "本轮用量");
  assert.equal(model.exactTotalText, "10,800 tok");
  assert.equal(model.triggerText, "用量 10.8K tok · $0.025");
  assert.equal(model.buttonTitle, "用量 10.8K tok · $0.025\n10,800 tok · $0.0250");
  assert.equal(model.cardSummaryText, "10,800 tok · $0.0250");
  assert.equal(model.cost?.partialHint, "按官方 API 定价（不含未定价模型）");
  assert.deepEqual(model.metaRows, [
    { label: "提供方 / 模型", value: "anthropic/claude-sonnet-4-6, openai/gpt-5.4" },
    { label: "缓存命中", value: "70%" },
  ]);
  assert.equal(model.rows.length, 4);
  assert.equal(model.rows[3].suffix, "（其中推理 300 tok）");
  assert.equal(model.rows[3].usdFormatted, "$0.0132");

  const minimalTurn: TurnUsage = {
    turnNumber: 1,
    messageIds: [],
    startedAtMs: null,
    completedAtMs: null,
    routes: [],
    steps: 1,
    inputTokens: 500,
    uncachedInputTokens: 500,
    outputTokens: 120,
    totalTokens: 620,
  };
  const minimalModel = buildTurnBreakdownModel(minimalTurn);
  assert.equal(minimalModel.title, "Turn usage");
  assert.equal(minimalModel.triggerText, "Usage 620 tok");
  assert.equal(minimalModel.cardSummaryText, "620 tok");
  assert.equal(minimalModel.cost, undefined);
  assert.deepEqual(minimalModel.metaRows, []);
  assert.deepEqual(
    minimalModel.rows.map((row) => [row.label, row.tokens]),
    [
      ["Uncached input", "500 tok"],
      ["Output", "120 tok"],
    ],
  );
});

test("buildMobilePillLabels formats activity and usage labels for priced, unpriced, and zero-input sessions", () => {
  const counts = (turns: number | string, steps: number | string) => `${turns} 轮 ${steps} 步`;

  const unpriced: Stats = {
    ...emptyStats("codex"),
    turns: 2,
    steps: 7,
    inputTokens: 4_000,
    cachedTokens: 3_000,
    outputTokens: 1_000,
  };
  assert.deepEqual(buildMobilePillLabels(unpriced, { counts }), {
    activity: "2 轮 7 步",
    usage: "5K tok · 75%",
  });

  const priced: Stats = {
    ...unpriced,
    cost: {
      currency: "USD",
      totalUsd: 0.042,
      uncachedInputUsd: 0.01,
      cachedInputUsd: 0.002,
      cacheWriteUsd: 0,
      outputUsd: 0.03,
      complete: true,
    },
  };
  assert.deepEqual(buildMobilePillLabels(priced, { counts }), {
    activity: "2 轮 7 步",
    usage: "5K tok · $0.042",
  });

  const noInput: Stats = {
    ...emptyStats("codex"),
    turns: 1,
    steps: 1,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 320,
  };
  assert.deepEqual(buildMobilePillLabels(noInput, { counts }), {
    activity: "1 轮 1 步",
    usage: "320 tok",
  });
});
