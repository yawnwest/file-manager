/**
 * Returns a function that runs tasks with at most `max` of them at a time; the others wait in order.
 * Used to keep the number of spawned processes (and their pipes) bounded.
 */
export function createLimiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      // hand the slot straight to the next task, so a new caller cannot take it in between
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
