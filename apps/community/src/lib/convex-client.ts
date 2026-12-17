export interface ClosableClient {
  close(): Promise<void>;
}

export interface ManagedClient<T extends ClosableClient> {
  readonly client: T;
  attach(): () => void;
}

// Defers disposal to a macrotask so React StrictMode's synchronous mount -> cleanup -> remount
// replay cancels the pending close and keeps the client open, while real unmounts still dispose it.
export function createManagedClient<T extends ClosableClient>(
  create: () => T,
  scheduleClose: (close: () => void) => () => void = (close) => {
    const timer = setTimeout(close, 0);
    return () => clearTimeout(timer);
  },
): ManagedClient<T> {
  const client = create();
  let cancelPendingClose: (() => void) | undefined;
  let closed = false;

  return {
    client,
    attach() {
      if (cancelPendingClose) {
        cancelPendingClose();
        cancelPendingClose = undefined;
      }
      return () => {
        if (closed || cancelPendingClose) return;
        cancelPendingClose = scheduleClose(() => {
          cancelPendingClose = undefined;
          closed = true;
          void client.close();
        });
      };
    },
  };
}
