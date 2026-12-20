export type Disposer = () => void | Promise<void>;

/**
 * Tracks resources that must be torn down (SSE connections, in-flight jobs,
 * background timers) when the server receives SIGINT/SIGTERM.
 */
export class ShutdownController {
  readonly #disposers = new Set<Disposer>();
  #closing = false;

  get closing(): boolean {
    return this.#closing;
  }

  /** Returns an unregister function. */
  register(disposer: Disposer): () => void {
    if (this.#closing) {
      try {
        void disposer();
      } catch {
        // ignore disposal errors during shutdown
      }
      return () => undefined;
    }
    this.#disposers.add(disposer);
    return () => {
      this.#disposers.delete(disposer);
    };
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    const disposers = [...this.#disposers];
    this.#disposers.clear();
    await Promise.allSettled(
      disposers.map(async (dispose) => {
        try {
          await dispose();
        } catch {
          // shutdown best effort
        }
      }),
    );
  }
}
