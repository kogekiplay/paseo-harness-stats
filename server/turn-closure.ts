import type { TurnUsage } from "../shared/stats";

const closures = new WeakMap<TurnUsage, boolean>();

export function setTurnClosed(turn: TurnUsage, closed: boolean): void {
  closures.set(turn, closed);
}

export function isTurnClosed(turn: TurnUsage): boolean | undefined {
  return closures.get(turn);
}
