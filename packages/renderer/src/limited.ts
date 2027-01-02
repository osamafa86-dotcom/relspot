/** What each item takes of something there is only so much of, and how much of it there is. */
export interface Weights<T> {
  of: (item: T) => number;
  room: number;
}

/**
 * Works through `items`, at most `limit` at the same time, and gives the results in their
 * order. With `weights`, one is begun only when there is room for it beside what is in hand;
 * one that is larger than the whole room is worked on by itself. After a failure nothing new
 * is begun, and it rejects once what was in hand has ended.
 */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  weights?: Weights<T>,
): Promise<R[]> {
  const results: R[] = [];
  const failures: unknown[] = [];
  let next = 0;
  let held = 0;
  let waiting: (() => void)[] = [];
  const worker = async (): Promise<void> => {
    while (next < items.length && failures.length === 0) {
      const weight = weights?.of(items[next] as T) ?? 0;
      if (weights !== undefined && held > 0 && held + weight > weights.room) {
        await new Promise<void>((resolve) => waiting.push(resolve));
        continue;
      }
      const index = next++;
      held += weight;
      try {
        results[index] = await fn(items[index] as T, index);
      } catch (error) {
        failures.push(error);
      }
      held -= weight;
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failures.length > 0) throw failures[0];
  return results;
}
