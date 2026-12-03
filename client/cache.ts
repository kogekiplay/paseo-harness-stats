import type { Stats } from "../shared/stats";

/** Shared across composer mounts; visible reads take priority over background prefetch. */
export class StatsCache {
  private values = new Map<string, Stats>();
  private inFlight = new Map<string, Promise<Stats>>();
  private queue = new Set<string>();
  private generations = new Map<string, number>();
  private pendingById = new Map<string, number>();
  private workers = 0;
  private stopped = false;

  constructor(private fetch: (id: string) => Promise<Stats>) {}

  private generation(id: string): number {
    return this.generations.get(id) ?? 0;
  }

  peek(id: string) {
    return this.values.get(id);
  }

  read(id: string): Promise<Stats> {
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    this.queue.delete(id);
    const gen = this.generation(id);
    this.pendingById.set(id, (this.pendingById.get(id) ?? 0) + 1);
    const result = this.fetch(id)
      .then((stats) => {
        if (!this.stopped && this.generation(id) === gen) {
          this.values.delete(id);
          this.values.set(id, stats);
          if (this.values.size > 200) this.values.delete(this.values.keys().next().value!);
        }
        return stats;
      })
      .finally(() => {
        if (this.inFlight.get(id) === result) {
          this.inFlight.delete(id);
        }
        const remaining = (this.pendingById.get(id) ?? 1) - 1;
        if (remaining <= 0) {
          this.pendingById.delete(id);
          this.generations.delete(id);
        } else {
          this.pendingById.set(id, remaining);
        }
      });
    this.inFlight.set(id, result);
    return result;
  }

  invalidate(id: string) {
    this.queue.delete(id);
    this.values.delete(id);
    this.inFlight.delete(id);
    if ((this.pendingById.get(id) ?? 0) > 0) {
      this.generations.set(id, this.generation(id) + 1);
    }
  }

  prefetch(id: string) {
    if (this.stopped || this.values.has(id) || this.inFlight.has(id)) return;
    this.queue.add(id);
    this.pump();
  }

  private pump() {
    while (!this.stopped && this.workers < 2 && this.queue.size) {
      const id = this.queue.values().next().value!;
      this.queue.delete(id);
      this.workers++;
      void this.read(id)
        .catch(() => {
          // A foreground read reports failures; prefetch never replaces cached data with an error.
        })
        .finally(() => {
          this.workers--;
          this.pump();
        });
    }
  }

  clear() {
    this.stopped = true;
    this.queue.clear();
    this.values.clear();
    this.inFlight.clear();
    this.generations.clear();
    this.pendingById.clear();
  }
}

let activeCache: StatsCache | null = null;

export function bindActiveCache(cache: StatsCache): () => void {
  activeCache = cache;
  return () => {
    if (activeCache === cache) {
      activeCache = null;
    }
  };
}

export function peekCachedStats(agentId: string): Stats | undefined {
  return activeCache?.peek(agentId);
}

export function readCachedStats(
  agentId: string,
  fallbackRpc: (input: { agentId: string }) => Promise<Stats>,
): Promise<Stats> {
  if (activeCache) return activeCache.read(agentId);
  return fallbackRpc({ agentId });
}
