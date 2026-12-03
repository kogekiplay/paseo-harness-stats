import type { TurnUsage } from "../shared/stats";

export interface RowRef {
  rowId: string | null;
  messageId: string | null;
}

export interface CandidateRowSnapshot {
  rowId: string | null;
  messageId: string | null;
  fallbackRows: readonly RowRef[];
  isAuxiliary: boolean;
  isVirtualized: boolean;
  previousTurnNumber?: number;
}

export interface MatchTurnsOptions {
  hasWorking: boolean;
  hasVirtualization: boolean;
}

const TIMESTAMP_ROW_RE = /^(?:assistant|tool)_(\d+)_/;
const WINDOW_BUFFER_MS = 5_000;
const NEAR_WINDOW_MS = 30_000;

const turnIdIndexCache = new WeakMap<readonly TurnUsage[], Map<string, number[]>>();

export function baseMessageId(id: string): string {
  const index = id.indexOf(":segment:");
  return index >= 0 ? id.slice(0, index) : id;
}

function getTurnIdIndex(turns: readonly TurnUsage[]): Map<string, number[]> {
  const cached = turnIdIndexCache.get(turns);
  if (cached) return cached;

  const index = new Map<string, number[]>();
  const add = (key: string, turnIdx: number) => {
    let bucket = index.get(key);
    if (!bucket) {
      bucket = [turnIdx];
      index.set(key, bucket);
    } else if (bucket[bucket.length - 1] !== turnIdx) {
      bucket.push(turnIdx);
    }
  };

  for (let tIdx = 0; tIdx < turns.length; tIdx++) {
    const turn = turns[tIdx];
    for (let m = 0; m < turn.messageIds.length; m++) {
      const id = turn.messageIds[m];
      add(id, tIdx);
      const base = baseMessageId(id);
      if (base !== id) add(base, tIdx);
    }
  }

  turnIdIndexCache.set(turns, index);
  return index;
}

function candidateRowRefs(candidate: CandidateRowSnapshot): readonly RowRef[] {
  if (!candidate.isAuxiliary) {
    return candidate.rowId || candidate.messageId
      ? [{ rowId: candidate.rowId, messageId: candidate.messageId }]
      : [];
  }
  return candidate.fallbackRows;
}

function collectRowIds(row: RowRef): string[] {
  const ids: string[] = [];
  if (row.rowId) {
    ids.push(row.rowId);
    const base = baseMessageId(row.rowId);
    if (base !== row.rowId) ids.push(base);
  }
  if (row.messageId) {
    ids.push(row.messageId);
    const base = baseMessageId(row.messageId);
    if (base !== row.messageId) ids.push(base);
  }
  return ids;
}

function computeAnchorBefore(
  candidateCount: number,
  assigned: ReadonlyMap<number, number>,
): Int32Array {
  const before = new Int32Array(candidateCount);
  let lastBefore = -1;
  for (let i = 0; i < candidateCount; i++) {
    before[i] = lastBefore;
    const matched = assigned.get(i);
    if (matched !== undefined && matched > lastBefore) {
      lastBefore = matched;
    }
  }
  return before;
}

function computeAnchorAfter(
  candidateCount: number,
  turnCount: number,
  assigned: ReadonlyMap<number, number>,
): Int32Array {
  const after = new Int32Array(candidateCount);
  let nextAfter = turnCount;
  for (let i = candidateCount - 1; i >= 0; i--) {
    after[i] = nextAfter;
    const matched = assigned.get(i);
    if (matched !== undefined && matched < nextAfter) {
      nextAfter = matched;
    }
  }
  return after;
}

export function matchTurns(
  candidates: readonly CandidateRowSnapshot[],
  turns: readonly TurnUsage[],
  options: MatchTurnsOptions,
): Map<number, number> {
  const assigned = new Map<number, number>();
  if (candidates.length === 0 || turns.length === 0) return assigned;

  const usedTurns = new Set<number>();

  // Pass 1: exact ID matching (rowId / messageId, with and without :segment: suffix)
  const turnIdIndex = getTurnIdIndex(turns);
  for (let i = 0; i < candidates.length; i++) {
    const rows = candidateRowRefs(candidates[i]);
    for (let r = 0; r < rows.length; r++) {
      const candidateIds = collectRowIds(rows[r]);
      if (candidateIds.length === 0) continue;
      let bestTurnIdx = turns.length;
      for (let c = 0; c < candidateIds.length; c++) {
        const bucket = turnIdIndex.get(candidateIds[c]);
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const tIdx = bucket[b];
          if (tIdx >= bestTurnIdx) break;
          if (!usedTurns.has(tIdx)) {
            bestTurnIdx = tIdx;
            break;
          }
        }
      }
      if (bestTurnIdx < turns.length) {
        assigned.set(i, bestTurnIdx);
        usedTurns.add(bestTurnIdx);
        break;
      }
    }
  }

  // Pass 2: timestamp matching for assistant_<ts>_ / tool_<ts>_ row IDs (monotonic)
  const pass2After = computeAnchorAfter(candidates.length, turns.length, assigned);
  let runningBefore = -1;
  for (let i = 0; i < candidates.length; i++) {
    const existing = assigned.get(i);
    if (existing !== undefined) {
      if (existing > runningBefore) runningBefore = existing;
      continue;
    }
    const rows = candidateRowRefs(candidates[i]);
    if (rows.length === 0) continue;

    const tBefore = runningBefore;
    const tAfter = pass2After[i];
    if (tBefore + 1 >= tAfter) continue;

    for (let r = 0; r < rows.length; r++) {
      const rowId = rows[r].rowId;
      if (!rowId) continue;
      const m = TIMESTAMP_ROW_RE.exec(rowId);
      if (!m) continue;
      const ts = Number(m[1]);
      if (!Number.isFinite(ts)) continue;

      let bestInWindow = -1;
      let bestInWindowOverflow = Infinity;
      let bestInWindowStartDist = Infinity;
      let bestInWindowEndDist = Infinity;
      let bestNear = -1;
      let bestNearDist = Infinity;

      for (let tIdx = tBefore + 1; tIdx < tAfter; tIdx++) {
        if (usedTurns.has(tIdx)) continue;
        const turn = turns[tIdx];
        if (turn.startedAtMs !== null && turn.completedAtMs !== null) {
          const start = Math.min(turn.startedAtMs, turn.completedAtMs);
          const end = Math.max(turn.startedAtMs, turn.completedAtMs);
          if (ts >= start - WINDOW_BUFFER_MS && ts <= end + WINDOW_BUFFER_MS) {
            const overflow = ts < start ? start - ts : ts > end ? ts - end : 0;
            const startDist = Math.abs(ts - turn.startedAtMs);
            const endDist = Math.abs(ts - turn.completedAtMs);
            const better =
              overflow < bestInWindowOverflow ||
              (overflow === bestInWindowOverflow &&
                (startDist < bestInWindowStartDist ||
                  (startDist === bestInWindowStartDist && endDist < bestInWindowEndDist)));
            if (better) {
              bestInWindowOverflow = overflow;
              bestInWindowStartDist = startDist;
              bestInWindowEndDist = endDist;
              bestInWindow = tIdx;
            }
          }
        }
        const nearStart = turn.startedAtMs !== null ? Math.abs(ts - turn.startedAtMs) : Infinity;
        const nearEnd = turn.completedAtMs !== null ? Math.abs(ts - turn.completedAtMs) : Infinity;
        const nearDist = Math.min(nearStart, nearEnd);
        if (nearDist <= NEAR_WINDOW_MS && nearDist < bestNearDist) {
          bestNearDist = nearDist;
          bestNear = tIdx;
        }
      }

      const chosen = bestInWindow >= 0 ? bestInWindow : bestNear;
      if (chosen >= 0) {
        assigned.set(i, chosen);
        usedTurns.add(chosen);
        if (chosen > runningBefore) runningBefore = chosen;
        break;
      }
    }
  }

  // Pass 3 / 4: unified trailing alignment (idle) and working-turn protection
  if (!options.hasWorking) {
    const pass3Before = computeAnchorBefore(candidates.length, assigned);
    let turnCursor = turns.length - 1;
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (candidates[i].isVirtualized) break;
      const existing = assigned.get(i);
      if (existing !== undefined) {
        turnCursor = Math.min(turnCursor, existing - 1);
        continue;
      }
      const minAllowed = pass3Before[i];
      while (turnCursor > minAllowed && usedTurns.has(turnCursor)) turnCursor--;
      if (turnCursor <= minAllowed) break;
      assigned.set(i, turnCursor);
      usedTurns.add(turnCursor);
      turnCursor--;
    }
  } else {
    let hasPrevious = false;
    for (let i = 0; i < candidates.length; i++) {
      if (candidates[i].previousTurnNumber !== undefined) {
        hasPrevious = true;
        break;
      }
    }
    if (hasPrevious) {
      const turnIndexByNumber = new Map<number, number>();
      for (let tIdx = 0; tIdx < turns.length; tIdx++) {
        turnIndexByNumber.set(turns[tIdx].turnNumber, tIdx);
      }
      const pass4After = computeAnchorAfter(candidates.length, turns.length, assigned);
      let pass4Before = -1;
      for (let i = 0; i < candidates.length; i++) {
        const existing = assigned.get(i);
        if (existing !== undefined) {
          if (existing > pass4Before) pass4Before = existing;
          continue;
        }
        const prevTurnNumber = candidates[i].previousTurnNumber;
        if (prevTurnNumber === undefined) continue;
        const tIdx = turnIndexByNumber.get(prevTurnNumber);
        if (tIdx === undefined || usedTurns.has(tIdx)) continue;
        const tBefore = pass4Before;
        const tAfter = pass4After[i];
        if (tIdx <= tBefore || tIdx >= tAfter) continue;
        assigned.set(i, tIdx);
        usedTurns.add(tIdx);
        if (tIdx > pass4Before) pass4Before = tIdx;
      }
    }

    if (!options.hasVirtualization) {
      const unmatchedCandidates: number[] = [];
      for (let i = 0; i < candidates.length; i++) {
        if (!assigned.has(i)) unmatchedCandidates.push(i);
      }
      const unmatchedTurns: number[] = [];
      for (let tIdx = 0; tIdx < turns.length; tIdx++) {
        if (!usedTurns.has(tIdx)) unmatchedTurns.push(tIdx);
      }
      if (
        unmatchedCandidates.length > 0 &&
        unmatchedCandidates.every((idx) => !candidates[idx].isVirtualized) &&
        (unmatchedCandidates.length === unmatchedTurns.length ||
          unmatchedCandidates.length === unmatchedTurns.length - 1)
      ) {
        const provisional = new Map(assigned);
        for (let k = 0; k < unmatchedCandidates.length; k++) {
          provisional.set(unmatchedCandidates[k], unmatchedTurns[k]);
        }
        let monotonic = true;
        let prevTurnIdx = -1;
        for (let i = 0; i < candidates.length; i++) {
          const tIdx = provisional.get(i);
          if (tIdx === undefined) continue;
          if (tIdx <= prevTurnIdx) {
            monotonic = false;
            break;
          }
          prevTurnIdx = tIdx;
        }
        if (monotonic) {
          for (let k = 0; k < unmatchedCandidates.length; k++) {
            assigned.set(unmatchedCandidates[k], unmatchedTurns[k]);
            usedTurns.add(unmatchedTurns[k]);
          }
        }
      }
    }
  }

  return assigned;
}
