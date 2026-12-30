import { describe, expect, it } from "vitest";
import { LinuxBackend } from "./linux/linux-backend.js";
import { MacosBackend } from "./macos/macos-backend.js";
import { selectBackend } from "./select.js";
import { UnsupportedBackend } from "./unsupported.js";
import { WindowsBackend } from "./windows/windows-backend.js";

describe("selectBackend", () => {
  it("selects WindowsBackend on win32", () => {
    expect(selectBackend("win32")).toBeInstanceOf(WindowsBackend);
  });

  it("selects MacosBackend on darwin", () => {
    expect(selectBackend("darwin")).toBeInstanceOf(MacosBackend);
  });

  it("selects LinuxBackend on linux", () => {
    expect(selectBackend("linux")).toBeInstanceOf(LinuxBackend);
  });

  it("selects UnsupportedBackend on other platforms", () => {
    expect(selectBackend("freebsd")).toBeInstanceOf(UnsupportedBackend);
  });
});
