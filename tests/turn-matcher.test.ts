import { test } from "node:test";
import assert from "node:assert/strict";
import {
  baseMessageId,
  matchTurns,
  type CandidateRowSnapshot,
} from "../client/turn-matcher";
import type { TurnUsage } from "../shared/stats";

function makeTurn(overrides: Partial<TurnUsage> & { turnNumber: number }): TurnUsage {
  return {
    messageIds: [],
    startedAtMs: null,
    completedAtMs: null,
    routes: [],
    steps: 1,
    inputTokens: 1000,
    uncachedInputTokens: 600,
    cachedTokens: 400,
    outputTokens: 200,
    totalTokens: 1200,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<CandidateRowSnapshot> = {}): CandidateRowSnapshot {
  return {
    rowId: null,
    messageId: null,
    fallbackRows: [],
    isAuxiliary: false,
    isVirtualized: false,
    ...overrides,
  };
}

test("Pass 1 matches exact IDs, :segment: suffixes, auxiliary fallbackRows, and reuses WeakMap index", () => {
  const turns: TurnUsage[] = [
    makeTurn({ turnNumber: 1, messageIds: ["msg-1:segment:0"] }),
    makeTurn({ turnNumber: 2, messageIds: ["msg-2"] }),
    makeTurn({ turnNumber: 3, messageIds: ["msg-3"] }),
  ];
  const candidates: CandidateRowSnapshot[] = [
    makeCandidate({ rowId: "msg-1:segment:2" }),
    makeCandidate({
      isAuxiliary: true,
      fallbackRows: [
        { rowId: "unmatched", messageId: null },
        { rowId: null, messageId: "msg-2:segment:1" },
      ],
    }),
    makeCandidate({ messageId: "msg-3" }),
  ];

  assert.equal(baseMessageId("abc:segment:9"), "abc");
  const first = matchTurns(candidates, turns, { hasWorking: false, hasVirtualization: true });
  const second = matchTurns(candidates, turns, { hasWorking: false, hasVirtualization: true });
  assert.deepEqual(
    [...first.entries()],
    [
      [0, 0],
      [1, 1],
      [2, 2],
    ],
  );
  assert.deepEqual([...second.entries()], [...first.entries()]);
});

test("Pass 2 prefers inside-interval overflow 0 over ±5s buffer zone across adjacent short and long turns", () => {
  const base = 1_700_000_000_000;
  // Turn 1: short 2s turn [base + 10s, base + 12s]
  // Turn 2: long 47s turn [base + 13s, base + 60s]
  // assistant_<base + 13.5s>_row is inside Turn 2 (overflow 0, dist to startedAtMs 500ms),
  // whereas it is only in Turn 1's +5s buffer (overflow 1500ms, dist to completedAtMs 1500ms).
  // Previously scoring by |ts - completedAtMs| misattributed this row to Turn 1!
  const turns: TurnUsage[] = [
    makeTurn({
      turnNumber: 1,
      startedAtMs: base + 10_000,
      completedAtMs: base + 12_000,
    }),
    makeTurn({
      turnNumber: 2,
      startedAtMs: base + 13_000,
      completedAtMs: base + 60_000,
    }),
  ];
  const candidates: CandidateRowSnapshot[] = [
    makeCandidate({
      rowId: `assistant_${base + 13_500}_long`,
      isVirtualized: true,
    }),
  ];

  const matched = matchTurns(candidates, turns, {
    hasWorking: false,
    hasVirtualization: true,
  });
  assert.equal(matched.get(0), 1);
});

test("Pass 2 breaks ties inside overlapping intervals by smallest distance to startedAtMs", () => {
  const base = 1_700_000_100_000;
  const turns: TurnUsage[] = [
    makeTurn({
      turnNumber: 1,
      startedAtMs: base + 10_000,
      completedAtMs: base + 25_000,
    }),
    makeTurn({
      turnNumber: 2,
      startedAtMs: base + 14_000,
      completedAtMs: base + 30_000,
    }),
  ];
  // ts = base + 14_200 is inside BOTH [10s, 25s] and [14s, 30s] (both overflow = 0),
  // but much closer to Turn 2's startedAtMs (200ms vs 4200ms).
  const candidates: CandidateRowSnapshot[] = [
    makeCandidate({
      rowId: `assistant_${base + 14_200}_overlap`,
      isVirtualized: true,
    }),
  ];

  const matched = matchTurns(candidates, turns, {
    hasWorking: false,
    hasVirtualization: true,
  });
  assert.equal(matched.get(0), 1);
});

test("Pass 3 trailing alignment respects Pass 1 anchors and stops at virtualized rows", () => {
  const turns: TurnUsage[] = [
    makeTurn({ turnNumber: 1, messageIds: ["m1"] }),
    makeTurn({ turnNumber: 2 }),
    makeTurn({ turnNumber: 3 }),
    makeTurn({ turnNumber: 4 }),
  ];
  const candidates: CandidateRowSnapshot[] = [
    makeCandidate({ rowId: "unknown-virt", isVirtualized: true }),
    makeCandidate({ rowId: "m1" }),
    makeCandidate({ rowId: "tail-a" }),
    makeCandidate({ rowId: "tail-b" }),
  ];

  const matched = matchTurns(candidates, turns, {
    hasWorking: false,
    hasVirtualization: true,
  });
  assert.equal(matched.get(0), undefined);
  assert.equal(matched.get(1), 0);
  assert.equal(matched.get(2), 2);
  assert.equal(matched.get(3), 3);
});

test("Pass 4 protects completed turns during working state via previousTurnNumber and non-virtualized gap fill", () => {
  const turns: TurnUsage[] = [
    makeTurn({ turnNumber: 1 }),
    makeTurn({ turnNumber: 2 }),
    makeTurn({ turnNumber: 3 }), // partial usage logged for active working turn
  ];

  // Virtualized with previousTurnNumber keeps earlier completed matches and never steals turn 3
  const virtualizedMatched = matchTurns(
    [
      makeCandidate({ rowId: "row-1", isVirtualized: true, previousTurnNumber: 1 }),
      makeCandidate({ rowId: "row-2", isVirtualized: true, previousTurnNumber: 2 }),
    ],
    turns,
    { hasWorking: true, hasVirtualization: true },
  );
  assert.deepEqual(
    [...virtualizedMatched.entries()],
    [
      [0, 0],
      [1, 1],
    ],
  );

  // Non-virtualized without previousTurnNumber still aligns 2 completed rows to turns 1 & 2 (leaving partial turn 3 unattributed)
  const nonVirtMatched = matchTurns(
    [makeCandidate({ rowId: "row-1" }), makeCandidate({ rowId: "row-2" })],
    turns,
    { hasWorking: true, hasVirtualization: false },
  );
  assert.deepEqual(
    [...nonVirtMatched.entries()],
    [
      [0, 0],
      [1, 1],
    ],
  );
});

test("Matches a 200-turn conversation accurately across mixed exact ID, timestamp, and trailing passes", () => {
  const base = 1_700_000_000_000;
  const turns: TurnUsage[] = [];
  const candidates: CandidateRowSnapshot[] = [];

  for (let i = 0; i < 200; i++) {
    const start = base + i * 15_000;
    const end = start + (i % 2 === 0 ? 2_000 : 12_000);
    const hasId = i % 3 === 0;
    turns.push(
      makeTurn({
        turnNumber: i + 1,
        messageIds: hasId ? [`msg-${i + 1}`] : [],
        startedAtMs: start,
        completedAtMs: end,
      }),
    );
    candidates.push(
      makeCandidate({
        rowId: hasId
          ? `msg-${i + 1}`
          : i % 3 === 1
            ? `assistant_${start + 400}_r${i + 1}`
            : `plain-${i + 1}`,
      }),
    );
  }

  const matched = matchTurns(candidates, turns, {
    hasWorking: false,
    hasVirtualization: false,
  });
  assert.equal(matched.size, 200);
  for (let i = 0; i < 200; i++) {
    assert.equal(matched.get(i), i, `candidate ${i} should match turn ${i}`);
  }
});
