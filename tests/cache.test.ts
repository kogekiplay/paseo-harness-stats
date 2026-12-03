import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bindActiveCache,
  peekCachedStats,
  readCachedStats,
  StatsCache,
} from "../client/cache";
import { emptyStats, type Stats } from "../shared/stats";

test("Prefetch is bounded, shares foreground requests and preserves stats across mounts", async () => {
  const finish = new Map<string, (stats: Stats) => void>();
  const calls: string[] = [];
  const cache = new StatsCache((id) => {
    calls.push(id);
    return new Promise((resolve) => {
      finish.set(id, resolve);
    });
  });
  cache.prefetch("a");
  cache.prefetch("b");
  cache.prefetch("c");
  assert.deepEqual(calls, ["a", "b"]);
  const visible = cache.read("a");
  assert.deepEqual(calls, ["a", "b"]);
  const stats = { ...emptyStats("codex"), turns: 5, steps: 66 };
  finish.get("a")!(stats);
  await visible;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cache.peek("a")?.steps, 66);
  assert.deepEqual(calls, ["a", "b", "c"]);
  cache.prefetch("a");
  assert.equal(calls.length, 3);
  finish.get("b")!(stats);
  finish.get("c")!(stats);
  await new Promise((resolve) => setImmediate(resolve));
  cache.clear();
  assert.equal(cache.peek("a"), undefined);
});

test("invalidate cancels queued prefetches and blocks stale in-flight responses from refilling cache", async () => {
  const resolvers = new Map<string, Array<(stats: Stats) => void>>();
  const calls: string[] = [];
  const cache = new StatsCache((id) => {
    calls.push(id);
    return new Promise((resolve) => {
      const list = resolvers.get(id) ?? [];
      list.push(resolve);
      resolvers.set(id, list);
    });
  });

  // Queue a, b (active workers) and c (queued)
  cache.prefetch("a");
  cache.prefetch("b");
  cache.prefetch("c");
  assert.deepEqual(calls, ["a", "b"]);

  // Invalidate queued "c" before it ever starts, and invalidate in-flight "a"
  cache.invalidate("c");
  cache.invalidate("a");

  // Resolve stale "a" and "b"
  const staleA = { ...emptyStats("codex"), turns: 1, steps: 10 };
  const statsB = { ...emptyStats("codex"), turns: 2, steps: 20 };
  resolvers.get("a")![0](staleA);
  resolvers.get("b")![0](statsB);
  await new Promise((resolve) => setImmediate(resolve));

  // "a" must not be backfilled, "c" must never have been fetched, "b" is cached
  assert.equal(cache.peek("a"), undefined);
  assert.equal(cache.peek("b")?.steps, 20);
  assert.deepEqual(calls, ["a", "b"]);

  // Re-reading "b" after invalidate while a new in-flight request overlaps an older stale one
  const pOld = cache.read("d");
  cache.invalidate("d");
  const pFresh = cache.read("d");
  assert.equal(calls.filter((id) => id === "d").length, 2);

  // Old request resolves AFTER fresh request started; fresh wins and old never overwrites
  const freshD = { ...emptyStats("codex"), turns: 9, steps: 99 };
  const oldD = { ...emptyStats("codex"), turns: 1, steps: 1 };
  resolvers.get("d")![1](freshD);
  await pFresh;
  assert.equal(cache.peek("d")?.steps, 99);

  resolvers.get("d")![0](oldD);
  await pOld;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cache.peek("d")?.steps, 99);

  cache.clear();
});

test("bindActiveCache routes readCachedStats and peekCachedStats through the bound cache and falls back after unbind", async () => {
  let cacheReads = 0;
  let fallbackReads = 0;
  const statsA = { ...emptyStats("codex"), turns: 3, steps: 12 };
  const statsFallback = { ...emptyStats("codex"), turns: 4, steps: 16 };
  const cache = new StatsCache(async () => {
    cacheReads++;
    return statsA;
  });

  const unbind = bindActiveCache(cache);
  try {
    const result = await readCachedStats("agent-1", async () => {
      fallbackReads++;
      return statsFallback;
    });
    assert.equal(result.steps, 12);
    assert.equal(cacheReads, 1);
    assert.equal(fallbackReads, 0);
    assert.equal(peekCachedStats("agent-1")?.steps, 12);
  } finally {
    unbind();
  }

  assert.equal(peekCachedStats("agent-1"), undefined);
  const fallbackResult = await readCachedStats("agent-1", async () => {
    fallbackReads++;
    return statsFallback;
  });
  assert.equal(fallbackResult.steps, 16);
  assert.equal(fallbackReads, 1);
});
