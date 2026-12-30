import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createDesktopEngine } from "../dist/index.js";

function enableAtSpiOnBus() {
  execFileSync("python3", [
    "-c",
    [
      "import gi",
      "from gi.repository import Gio, GLib",
      "bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)",
      "bus.call_sync('org.a11y.Bus', '/org/a11y/bus', 'org.freedesktop.DBus.Properties', 'Set',",
      "  GLib.Variant('(ssv)', ('org.a11y.Status', 'IsEnabled', GLib.Variant('b', True))),",
      "  None, Gio.DBusCallFlags.NONE, 3000, None)",
    ].join("\n"),
  ]);
}

const GTK_APP_CODE = `
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk

count = 0
win = Gtk.Window(title="DA11yE2EWindow")
win.set_default_size(480, 260)
win.move(120, 120)

box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
lbl = Gtk.Label(label="Count: 0")
btn = Gtk.Button(label="Increment")
def on_click(_b):
    global count
    count += 1
    lbl.set_text(f"Count: {count}")
btn.connect("clicked", on_click)

tv = Gtk.TextView()
tv.get_buffer().set_text("Initial")

box.pack_start(lbl, False, False, 4)
box.pack_start(btn, False, False, 4)
box.pack_start(tv, True, True, 4)
win.add(box)
win.connect("destroy", Gtk.main_quit)
win.show_all()
Gtk.main()
`;

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  enableAtSpiOnBus();
  const engine = createDesktopEngine();
  const appProc = spawn("python3", ["-c", GTK_APP_CODE], {
    env: { ...process.env, NO_AT_BRIDGE: "0" },
    stdio: "ignore",
  });

  try {
    // 1. status
    const st = await engine.status();
    assert.equal(st.ok, true, "status must succeed");
    assert.equal(st.data.backend, "linux-atspi-x11");
    assert.equal(
      st.data.backendReady,
      true,
      `backendReady must be true: ${JSON.stringify(st.data)}`,
    );
    assert.equal(st.data.permissions.accessibility.granted, true);
    assert.equal(st.data.capabilities?.sessionType, "x11");
    console.log(
      "[E2E] status OK:",
      JSON.stringify({
        backend: st.data.backend,
        backendReady: st.data.backendReady,
        a11yGranted: st.data.permissions.accessibility.granted,
        capabilities: st.data.capabilities,
      }),
    );

    // 2. Wait for test window in list_windows
    let targetWin = null;
    for (let i = 0; i < 40; i++) {
      const lw = await engine.listWindows({ includeMinimized: true });
      assert.equal(lw.ok, true);
      targetWin = lw.data.windows.find(
        (w) => w.title === "DA11yE2EWindow" && w.windowId.startsWith("linux-win-"),
      );
      if (targetWin) break;
      await sleep(150);
    }
    assert.ok(targetWin, "DA11yE2EWindow must appear in list_windows");
    console.log("[E2E] list_windows OK:", JSON.stringify(targetWin));

    // 3. focus_window
    const fw = await engine.focusWindow({ windowId: targetWin.windowId });
    assert.equal(fw.ok, true);
    assert.equal(fw.data.focused, true);
    await sleep(150);
    console.log("[E2E] focus_window OK");

    // 4. read_tree & find_elements
    const tree = await engine.readTree({
      windowId: targetWin.windowId,
      maxDepth: 8,
      maxElements: 100,
    });
    assert.equal(tree.ok, true);
    assert.ok(tree.data.elements.length > 0, "read_tree must return AT-SPI elements");

    const foundText = await engine.findElements({
      windowId: targetWin.windowId,
      role: "text_input",
    });
    assert.equal(foundText.ok, true);
    assert.ok(foundText.data.matches.length >= 1, "must find text_input");
    const textEl = foundText.data.matches[0];

    const foundBtn = await engine.findElements({
      windowId: targetWin.windowId,
      name: "Increment",
      role: "button",
    });
    assert.equal(foundBtn.ok, true);
    assert.ok(foundBtn.data.matches.length >= 1, "must find Increment button");
    const btnEl = foundBtn.data.matches[0];
    console.log("[E2E] read_tree & find_elements OK:", {
      textElId: textEl.elementId,
      btnElId: btnEl.elementId,
    });

    // 5. act(press) on button -> verify label updates to "Count: 1"
    const pressRes = await engine.act({ elementId: btnEl.elementId, action: "press" });
    assert.equal(pressRes.ok, true);
    assert.equal(pressRes.data.usedCursor, false);
    await sleep(100);
    const lbl1 = await engine.findElements({
      windowId: targetWin.windowId,
      name: "Count: 1",
      role: "text",
    });
    assert.equal(lbl1.ok, true);
    assert.ok(lbl1.data.matches.length >= 1, "Label should update to Count: 1 after act(press)");
    console.log("[E2E] act(press) OK -> Count: 1");

    // 6. type_text replace (set_value) -> "Hello World"
    const t1 = await engine.typeText({
      elementId: textEl.elementId,
      text: "Hello World",
      mode: "replace",
    });
    assert.equal(t1.ok, true, `replace failed: ${JSON.stringify(t1)}`);
    assert.equal(t1.data.method, "set_value");
    assert.equal(t1.data.verification?.matched, true);

    // 7. type_text insert right after set_value -> Korean + emoji at end!
    const t2 = await engine.typeText({
      elementId: textEl.elementId,
      text: " 한글😀",
      mode: "insert",
    });
    assert.equal(t2.ok, true, `insert failed: ${JSON.stringify(t2)}`);
    assert.equal(t2.data.method, "accessibility");
    assert.equal(t2.data.verification?.matched, true);
    const afterT2 = await engine.readElement({ elementId: textEl.elementId });
    assert.equal(afterT2.ok, true);
    assert.equal(afterT2.data.element.value, "Hello World 한글😀");

    // 8. press_keys(["Home"]) + type_text insert "[앞]" -> "[앞]Hello World 한글😀"
    const pk = await engine.pressKeys({ keys: ["Home"], elementId: textEl.elementId });
    assert.equal(pk.ok, true);
    await sleep(80);
    const t3 = await engine.typeText({ elementId: textEl.elementId, text: "[앞]", mode: "insert" });
    assert.equal(t3.ok, true, `insert at start failed: ${JSON.stringify(t3)}`);
    const afterT3 = await engine.readElement({ elementId: textEl.elementId });
    assert.equal(afterT3.ok, true);
    assert.equal(afterT3.data.element.value, "[앞]Hello World 한글😀");
    console.log(
      "[E2E] type_text (replace + Korean/emoji insert + Home key + start insert) OK:",
      afterT3.data.element.value,
    );

    // 9. screenshot (window + full)
    const shotWin = await engine.screenshot({ target: "window", windowId: targetWin.windowId });
    assert.equal(shotWin.ok, true);
    const pngBuf = Buffer.from(shotWin.data.base64Png, "base64");
    assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "must be valid PNG");
    assert.ok(shotWin.data.metadata.width > 100 && shotWin.data.metadata.height > 100);
    console.log("[E2E] screenshot(window) OK:", {
      width: shotWin.data.metadata.width,
      height: shotWin.data.metadata.height,
      bytes: pngBuf.length,
    });

    // 10. pointer click on Increment button -> Count: 2
    assert.ok(btnEl.bounds, "button must have bounds");
    const cx = btnEl.bounds.x + Math.floor(btnEl.bounds.width / 2);
    const cy = btnEl.bounds.y + Math.floor(btnEl.bounds.height / 2);
    const ptrRes = await engine.pointer({
      action: "click",
      x: cx,
      y: cy,
      coordinateSpace: "screen",
    });
    assert.equal(ptrRes.ok, true);
    await sleep(150);
    const lbl2 = await engine.findElements({
      windowId: targetWin.windowId,
      name: "Count: 2",
      role: "text",
    });
    assert.equal(lbl2.ok, true);
    assert.ok(lbl2.data.matches.length >= 1, "Label should update to Count: 2 after pointer click");
    console.log("[E2E] pointer(click) OK -> Count: 2");

    // 11. find_app
    const fa = await engine.findApp({ query: "mousepad" });
    assert.equal(fa.ok, true);
    console.log(
      "[E2E] find_app('mousepad') OK:",
      fa.data.apps.map((a) => ({ name: a.name, kind: a.kind, launchTarget: a.launchTarget })),
    );

    console.log("[E2E] ALL LINUX X11 + AT-SPI CHECKS PASSED!");
  } finally {
    appProc.kill("SIGTERM");
    await engine.dispose();
  }
}

main().catch((err) => {
  console.error("[E2E] FAILED:", err);
  process.exit(1);
});
