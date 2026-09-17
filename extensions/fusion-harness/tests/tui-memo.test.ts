import { describe, expect, test } from "bun:test";
import { MemoComponent } from "../modules/memo-component.ts";

// pi-tui re-renders every transcript child on every keystroke; an uncached grid re-parses
// its markdown each time (~100 ms per panel). This pins the memo so that never regresses.
// (tui.ts itself is not imported here: it pulls pi packages the test runner does not have.)
class Counting extends MemoComponent {
  builds = 0;
  protected layout(width: number): string[] {
    this.builds++;
    return [`w=${width}`];
  }
}

describe("MemoComponent", () => {
  test("builds once per width, again on resize, again after invalidate()", () => {
    const c = new Counting();
    expect(c.render(120)).toEqual(["w=120"]);
    c.render(120); c.render(120);
    expect(c.builds).toBe(1);
    expect(c.render(80)).toEqual(["w=80"]);
    c.render(80);
    expect(c.builds).toBe(2);
    c.invalidate();
    c.render(80);
    expect(c.builds).toBe(3);
  });

  test("returns the identical array from the memo (no per-frame allocation)", () => {
    const c = new Counting();
    expect(c.render(100)).toBe(c.render(100));
  });
});
