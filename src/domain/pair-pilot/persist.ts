/**
 * Saves a Pair Pilot tile's config (ADR 051): coalesced, except what must
 * not be lost to a crash (the session id), which is written at once.
 */
import type { PairTileConfig } from "./types";

export class ConfigPersister {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: PairTileConfig | null = null;

  constructor(
    private readonly write: (cfg: PairTileConfig) => void,
    private readonly delayMs: number,
  ) {}

  save(cfg: PairTileConfig, urgent = false): void {
    this.pending = cfg;
    if (urgent) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const cfg = this.pending;
    this.pending = null;
    if (cfg) this.write(cfg);
  }
}
