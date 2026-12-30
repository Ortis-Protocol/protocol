/**
 * Runs passes one at a time. A pass asked for while one is running starts right
 * after it, once, however often it was asked for: two passes writing the same
 * list at once could put an older result over a newer one.
 */
export function createRunner(pass: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await pass();
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}
