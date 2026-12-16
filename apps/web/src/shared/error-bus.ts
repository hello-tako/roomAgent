/**
 * Zero-React, zero-motion background error bus.
 * Allows `main.tsx` to forward unhandled promise rejections to `ToastProvider`
 * without pulling `shared/ui.tsx` or `motion/react` into the initial entry chunk.
 */
const errorListeners = new Set<(message: string) => void>();

export function subscribeBackgroundErrors(listener: (message: string) => void): () => void {
  errorListeners.add(listener);
  return () => {
    errorListeners.delete(listener);
  };
}

export function reportBackgroundError(error: unknown): void {
  const message =
    error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
  for (const listener of errorListeners) {
    listener(message);
  }
}
