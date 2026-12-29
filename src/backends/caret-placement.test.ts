import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The native helpers cannot be driven from unit tests without a desktop, so these tests guard the
// caret placement that keeps a later insert at the real caret after set_value or an accessibility insert.
const win = readFileSync(
  new URL("../../native/windows/DesktopA11yWin.cs", import.meta.url),
  "utf8",
);
const mac = readFileSync(
  new URL("../../native/macos/DesktopA11yMac.swift", import.meta.url),
  "utf8",
);

function body(source: string, start: string): string {
  const i = source.indexOf(start);
  expect(i).toBeGreaterThanOrEqual(0);
  return source.slice(i);
}

describe("caret placement after accessibility writes", () => {
  it("Windows insert_text places the caret right after the inserted text", () => {
    const insert = body(win, "vp.SetValue(expected);");
    expect(insert.indexOf("PlaceCaretAt(el, expected, rawStart + insert.Length);")).toBeGreaterThan(
      0,
    );
    expect(insert.indexOf("PlaceCaretAt(el, expected, rawStart + insert.Length);")).toBeLessThan(
      insert.indexOf("catch (Exception ex)"),
    );
  });

  it("Windows set_value places the caret at the end of the new value", () => {
    const setValue = body(win, 'case "set_value":');
    const end = setValue.indexOf('case "select":');
    expect(setValue.slice(0, end)).toContain("PlaceCaretAt(el, newValue, newValue.Length);");
  });

  it("Windows caret placement selects a collapsed TextPattern range", () => {
    const fn = body(win, "private static void PlaceCaretAt(");
    expect(fn).toContain("TextPattern.Pattern");
    expect(fn).toContain("r.Select();");
  });

  it("macOS set_value places the caret at the end of the new value", () => {
    const setValue = body(mac, 'case "set_value":');
    const end = setValue.indexOf('case "select":');
    expect(setValue.slice(0, end)).toContain(
      "setSelectedRange(el, location: val.utf16.count, length: 0)",
    );
  });

  it("macOS AXSelectedText insert places the caret right after the inserted text", () => {
    const insert = body(mac, "func insertTextAtSelection(");
    expect(insert).toContain("caretAfterInsert = loc + text.utf16.count");
    expect(
      insert.indexOf("setSelectedRange(el, location: caretAfterInsert!, length: 0)"),
    ).toBeGreaterThan(insert.indexOf("Setting AXSelectedText failed"));
  });
});
