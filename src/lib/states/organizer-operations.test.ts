import { describe, expect, it, vi } from "vitest";
import { withoutNameConflicts } from "./organizer-operations";
import type { Entry } from "./organizer-types";

vi.mock("@tauri-apps/plugin-fs", () => ({ readDir: vi.fn(), rename: vi.fn(), exists: vi.fn(), lstat: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const entry = (path: string): Entry => ({ path, isFile: true, ignored: false });

describe("withoutNameConflicts", () => {
  it("keeps entries with a target of their own, in order", () => {
    const [a, b] = [entry("a"), entry("b")];
    expect(
      withoutNameConflicts([
        [a, "/t/a"],
        [b, "/t/b"],
      ]),
    ).toEqual([
      [a, "/t/a"],
      [b, "/t/b"],
    ]);
    expect(a.status).toBeUndefined();
  });

  it("drops and marks every entry that shares its target, however many", () => {
    const [a, b, c, d] = [entry("x/a"), entry("y/a"), entry("z/a"), entry("d")];
    const kept = withoutNameConflicts([
      [a, "/t/a"],
      [b, "/t/a"],
      [d, "/t/d"],
      [c, "/t/a"],
    ]);
    expect(kept).toEqual([[d, "/t/d"]]);
    for (const e of [a, b, c]) expect(e.status).toEqual({ ok: false, message: "Name conflict with another entry" });
  });
});
