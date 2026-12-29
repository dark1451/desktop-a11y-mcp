import { describe, expect, it } from "vitest";
import {
  deepEqualUnordered,
  diffElement,
  isSparseAccessibilityTree,
  pruneTree,
  summarizeElement,
} from "./tree.js";
import type { ElementNode } from "./types.js";

function makeSampleTree(): ElementNode[] {
  return [
    {
      elementId: "w1",
      name: "Sample Window",
      role: "window",
      states: ["enabled", "focused"],
      supportedActions: ["focus"],
      children: [
        {
          elementId: "g1",
          name: "Toolbar",
          role: "toolbar",
          states: ["enabled"],
          supportedActions: [],
          children: [
            {
              elementId: "b1",
              name: "Save",
              role: "button",
              states: ["enabled"],
              supportedActions: ["press", "focus"],
            },
            {
              elementId: "b2",
              name: "Hidden Button",
              role: "button",
              states: ["enabled", "offscreen"],
              supportedActions: ["press"],
            },
          ],
        },
        {
          elementId: "t1",
          name: "Editor",
          role: "text_input",
          value: "hello",
          states: ["enabled"],
          supportedActions: ["set_value", "focus"],
        },
      ],
    },
  ];
}

describe("pruneTree", () => {
  it("filters offscreen elements when visibleOnly is true", () => {
    const res = pruneTree(makeSampleTree(), {
      maxDepth: 5,
      maxElements: 50,
      visibleOnly: true,
    });
    expect(res.truncated).toBe(false);
    expect(res.returnedCount).toBe(4);
    const toolbar = res.elements[0]?.children?.[0];
    expect(toolbar?.children?.map((c) => c.elementId)).toEqual(["b1"]);
  });

  it("filters by roles while promoting matching descendants", () => {
    const res = pruneTree(makeSampleTree(), {
      maxDepth: 5,
      maxElements: 50,
      roles: ["button", "text_input"],
      visibleOnly: true,
    });
    expect(res.elements.map((e) => e.elementId)).toEqual(["b1", "t1"]);
    expect(res.returnedCount).toBe(2);
  });

  it("truncates and includes continueHint when maxElements is exceeded", () => {
    const res = pruneTree(makeSampleTree(), {
      maxDepth: 5,
      maxElements: 2,
      visibleOnly: true,
    });
    expect(res.truncated).toBe(true);
    expect(res.returnedCount).toBe(2);
    expect(res.continueHint).toContain("rootElementId");
  });

  it("truncates when maxDepth is reached", () => {
    const res = pruneTree(makeSampleTree(), {
      maxDepth: 2,
      maxElements: 50,
      visibleOnly: true,
    });
    expect(res.truncated).toBe(true);
    expect(res.elements[0]?.children?.[0]?.children).toBeUndefined();
  });
});

describe("isSparseAccessibilityTree", () => {
  it("flags empty or window-only trees as sparse", () => {
    expect(isSparseAccessibilityTree([]).sparse).toBe(true);
    expect(
      isSparseAccessibilityTree([
        {
          elementId: "w1",
          name: "Game Canvas",
          role: "window",
          states: ["enabled"],
          supportedActions: ["focus"],
        },
      ]).sparse,
    ).toBe(true);
  });

  it("does not flag normal interactive trees as sparse", () => {
    expect(isSparseAccessibilityTree(makeSampleTree()).sparse).toBe(false);
  });
});

describe("diffElement", () => {
  it("detects value and state changes", () => {
    const before = summarizeElement({
      elementId: "cb1",
      name: "Agree",
      role: "checkbox",
      value: "off",
      states: ["enabled"],
      supportedActions: ["toggle"],
    });
    const after = summarizeElement({
      elementId: "cb1",
      name: "Agree",
      role: "checkbox",
      value: "on",
      states: ["enabled", "checked"],
      supportedActions: ["toggle"],
    });
    const diff = diffElement(before, after);
    expect(diff.changed).toBe(true);
    expect(diff.changes.map((c) => c.field)).toEqual(["value", "states"]);
  });

  it("reports changed=false when identical", () => {
    const el = summarizeElement({
      elementId: "b1",
      name: "OK",
      role: "button",
      states: ["enabled"],
      supportedActions: ["press"],
    });
    expect(diffElement(el, el).changed).toBe(false);
  });
});

describe("diffElement bounds key order", () => {
  const base = {
    elementId: "w1",
    name: "Window",
    role: "window" as const,
    states: ["enabled" as const],
    supportedActions: [],
  };

  it("does not report bounds as changed when only the key order differs", () => {
    const before = { ...base, bounds: { x: 10, y: 20, width: 300, height: 200 } };
    const after = { ...base, bounds: { height: 200, width: 300, y: 20, x: 10 } };
    const diff = diffElement(before, after);
    expect(diff.changed).toBe(false);
    expect(diff.changes).toEqual([]);
  });

  it("reports bounds as changed when a numeric value differs", () => {
    const before = { ...base, bounds: { x: 10, y: 20, width: 300, height: 200 } };
    const after = { ...base, bounds: { height: 200, width: 301, y: 20, x: 10 } };
    const diff = diffElement(before, after);
    expect(diff.changed).toBe(true);
    expect(diff.changes.map((c) => c.field)).toEqual(["bounds"]);
  });

  it("reports bounds as changed when bounds appear or disappear", () => {
    const before = { ...base };
    const after = { ...base, bounds: { x: 0, y: 0, width: 1, height: 1 } };
    expect(diffElement(before, after).changed).toBe(true);
  });

  it("compares object values independently of key order", () => {
    expect(
      deepEqualUnordered(
        { a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } },
        { b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 },
      ),
    ).toBe(true);
    expect(deepEqualUnordered({ a: 1 }, { a: 2 })).toBe(false);
    expect(deepEqualUnordered([1, 2], [2, 1])).toBe(false);
  });
});
