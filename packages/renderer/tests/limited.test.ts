import { expect, it } from "vitest";
import { mapLimited } from "../src/limited.ts";

/** Works through the weights, and says how many and how much there was at the same time. */
async function most(weights: number[], limit: number, room?: number) {
  let [count, weight] = [0, 0];
  const seen = { count: 0, weight: 0, order: [] as number[] };
  const work = async (own: number, index: number): Promise<number> => {
    count += 1;
    weight += own;
    seen.count = Math.max(seen.count, count);
    seen.weight = Math.max(seen.weight, weight);
    seen.order.push(index);
    await new Promise((resolve) => setTimeout(resolve, 5));
    count -= 1;
    weight -= own;
    return index;
  };
  const results = await mapLimited(
    weights,
    limit,
    work,
    room === undefined ? undefined : { of: (own) => own, room },
  );
  return { ...seen, results };
}

it("works on as many at a time as it is told", async () => {
  expect(await most([1, 1, 1, 1, 1], 2)).toMatchObject({ count: 2, results: [0, 1, 2, 3, 4] });
});

it("begins nothing there is no room for beside what is in hand", async () => {
  const seen = await most([3, 3, 1, 1, 1, 4, 1], 4, 5);
  expect(seen.weight).toBeLessThanOrEqual(5);
  expect(seen.count).toBeGreaterThan(1);
  expect(seen.order).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(seen.results).toEqual([0, 1, 2, 3, 4, 5, 6]);
});

it("works on what is larger than the whole room by itself", async () => {
  expect(await most([9, 1, 9], 3, 5)).toMatchObject({ count: 1, results: [0, 1, 2] });
});

it("begins nothing after a failure, and ends what waited for room", async () => {
  const begun: number[] = [];
  const working = mapLimited(
    [1, 2, 3, 4],
    4,
    async (item) => {
      begun.push(item);
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error(`no ${item}`);
    },
    { of: () => 1, room: 1 },
  );
  await expect(working).rejects.toThrow("no 1");
  expect(begun).toEqual([1]);
});
