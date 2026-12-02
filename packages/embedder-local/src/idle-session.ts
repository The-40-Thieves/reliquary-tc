/** Share a session lease across every provider using the same idle policy. */
export class IdleSession<T extends { dispose?: () => Promise<void> }> {
  private pending: Promise<T> | undefined;
  private disposing: Promise<void> | undefined;
  private active = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly load: () => Promise<T>,
    private readonly idleMs: number,
  ) {}

  async use<R>(run: (session: T) => Promise<R>): Promise<R> {
    this.active += 1;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      await this.disposing;
      if (!this.pending) {
        this.pending = this.load();
        this.pending.catch(() => {
          this.pending = undefined;
        });
      }
      return await run(await this.pending);
    } finally {
      this.active -= 1;
      if (this.active === 0 && this.pending) {
        this.timer = setTimeout(() => this.release(), this.idleMs);
        this.timer.unref();
      }
    }
  }

  private release(): void {
    this.timer = undefined;
    if (this.active !== 0 || !this.pending) return;
    const old = this.pending;
    this.pending = undefined;
    this.disposing = old
      .then((session) => session.dispose?.())
      .catch(() => {
        console.error("embedder-local: idle session release failed");
      })
      .finally(() => {
        this.disposing = undefined;
      });
  }
}
