import { describe, expect, it, vi } from "vitest";
import { EXPORT_PAGE_SIZE, streamExport } from "./stream-export";

describe("account export stream", () => {
  it("preserves paginated sections, learner data and child profiles", async () => {
    const load = vi.fn(async (cursor: string | null) => cursor
      ? [{ cursor: "last", value: { number: EXPORT_PAGE_SIZE } }]
      : Array.from({ length: EXPORT_PAGE_SIZE }, (_, number) => ({ cursor: String(number), value: { number } })));
    const response = new Response(streamExport(
      new Date("2026-01-01T00:00:00Z"),
      {},
      [{ name: "history", load }],
      { name: "learner" },
      [],
      [{ metadata: { name: "child" }, sections: [] }],
    ));
    const result = await response.json();
    expect(result.account.history).toHaveLength(EXPORT_PAGE_SIZE + 1);
    expect(result.account.history.at(-1)).toEqual({ number: EXPORT_PAGE_SIZE });
    expect(load).toHaveBeenNthCalledWith(2, String(EXPORT_PAGE_SIZE - 1));
    expect(result.learner).toEqual({ name: "learner" });
    expect(result.childLearners).toEqual([{ name: "child" }]);
  });

  it("does not fetch further pages for a slow or cancelled reader", async () => {
    const load = vi.fn(async () => Array.from(
      { length: EXPORT_PAGE_SIZE },
      (_, number) => ({ cursor: String(number), value: { number } }),
    ));
    const reader = streamExport(new Date(), {}, [{ name: "history", load }], null, [], []).getReader();
    for (let index = 0; index < 10; index++) await reader.read();
    expect(load).toHaveBeenCalledTimes(1);
    await reader.cancel();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
