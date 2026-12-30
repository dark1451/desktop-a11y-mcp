#!/usr/bin/env python3
"""
Linux accessibility (AT-SPI via PyGObject) and X11 (EWMH/XTEST/XGetImage)
native helper for desktop-a11y-mcp. Speaks NDJSON RPC over stdin/stdout.
"""

from __future__ import annotations

import base64
import ctypes
from datetime import datetime, timezone
import json
import os
import shutil
import struct
import subprocess
import sys
import time
import zlib
from typing import Any

# ---------------------------------------------------------------------------
# Optional dependency detection (status must always work even if deps missing)
# ---------------------------------------------------------------------------

APT_INSTALL_CMD = (
    "sudo apt install python3 python3-gi gir1.2-atspi-2.0 at-spi2-core libx11-6 libxtst6"
)

MISSING_DEPS: list[str] = []

Atspi = None
Gio = None
GLib = None

try:
    import gi  # type: ignore

    try:
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi as _Atspi  # type: ignore

        Atspi = _Atspi
    except Exception:
        MISSING_DEPS.append("gir1.2-atspi-2.0 (Atspi 2.0 typelib)")

    try:
        from gi.repository import Gio as _Gio, GLib as _GLib  # type: ignore

        Gio = _Gio
        GLib = _GLib
    except Exception:
        MISSING_DEPS.append("python3-gi (Gio/GLib)")
except Exception:
    MISSING_DEPS.append("python3-gi")
    MISSING_DEPS.append("gir1.2-atspi-2.0")


class HelperError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        hint: str | None = None,
        settings_location: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint
        self.settings_location = settings_location


# ---------------------------------------------------------------------------
# Session detection
# ---------------------------------------------------------------------------

def detect_session_type() -> str:
    xdg = os.environ.get("XDG_SESSION_TYPE", "").strip().lower()
    if xdg in ("x11", "wayland"):
        return xdg
    if os.environ.get("WAYLAND_DISPLAY"):
        return "wayland"
    if os.environ.get("DISPLAY"):
        return "x11"
    return "unknown"


# ---------------------------------------------------------------------------
# X11 ctypes wrapper (EWMH, XTEST, XGetImage)
# ---------------------------------------------------------------------------

class XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("xoffset", ctypes.c_int),
        ("format", ctypes.c_int),
        ("data", ctypes.c_void_p),
        ("byte_order", ctypes.c_int),
        ("bitmap_unit", ctypes.c_int),
        ("bitmap_bit_order", ctypes.c_int),
        ("bitmap_pad", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("bytes_per_line", ctypes.c_int),
        ("bits_per_pixel", ctypes.c_int),
        ("red_mask", ctypes.c_ulong),
        ("green_mask", ctypes.c_ulong),
        ("blue_mask", ctypes.c_ulong),
    ]


class XClientMessageEventData(ctypes.Union):
    _fields_ = [
        ("b", ctypes.c_char * 20),
        ("s", ctypes.c_short * 10),
        ("l", ctypes.c_long * 5),
    ]


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", XClientMessageEventData),
    ]


class XEvent(ctypes.Union):
    _fields_ = [
        ("type", ctypes.c_int),
        ("xclient", XClientMessageEvent),
        ("pad", ctypes.c_long * 24),
    ]


_X11_ERROR_HANDLER_TYPE = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
_x11_error_handler_ref = None
_last_x11_error = False


def _x11_error_handler(_display: Any, _event: Any) -> int:
    global _last_x11_error
    _last_x11_error = True
    return 0


class X11Client:
    ZPixmap = 2
    AllPlanes = 0xFFFFFFFFFFFFFFFF
    ClientMessage = 33
    SubstructureRedirectMask = 1 << 20
    SubstructureNotifyMask = 1 << 19
    RevertToParent = 2
    CurrentTime = 0
    AnyPropertyType = 0

    def __init__(self) -> None:
        self.libx11: ctypes.CDLL | None = None
        self.libxtst: ctypes.CDLL | None = None
        self.display: int | None = None
        self.root: int = 0
        self.screen: int = 0
        self._atoms: dict[str, int] = {}
        self.missing_libs: list[str] = []

        try:
            self.libx11 = ctypes.CDLL("libX11.so.6")
        except OSError:
            self.missing_libs.append("libx11-6")

        try:
            self.libxtst = ctypes.CDLL("libXtst.so.6")
        except OSError:
            self.missing_libs.append("libxtst6")

        if self.libx11 is not None:
            self._configure_prototypes()

    def _configure_prototypes(self) -> None:
        assert self.libx11 is not None
        x11 = self.libx11

        x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x11.XOpenDisplay.restype = ctypes.c_void_p

        x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
        x11.XCloseDisplay.restype = ctypes.c_int

        x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
        x11.XDefaultScreen.restype = ctypes.c_int

        x11.XRootWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XRootWindow.restype = ctypes.c_ulong

        x11.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XDisplayWidth.restype = ctypes.c_int

        x11.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XDisplayHeight.restype = ctypes.c_int

        x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x11.XInternAtom.restype = ctypes.c_ulong

        x11.XGetWindowProperty.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_ulong,
            ctypes.c_long,
            ctypes.c_long,
            ctypes.c_int,
            ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        x11.XGetWindowProperty.restype = ctypes.c_int

        x11.XFree.argtypes = [ctypes.c_void_p]
        x11.XFree.restype = ctypes.c_int

        x11.XSendEvent.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_int,
            ctypes.c_long,
            ctypes.POINTER(XEvent),
        ]
        x11.XSendEvent.restype = ctypes.c_int

        x11.XFlush.argtypes = [ctypes.c_void_p]
        x11.XFlush.restype = ctypes.c_int

        x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XSync.restype = ctypes.c_int

        x11.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x11.XMapRaised.restype = ctypes.c_int

        x11.XSetInputFocus.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_int,
            ctypes.c_ulong,
        ]
        x11.XSetInputFocus.restype = ctypes.c_int

        x11.XGetGeometry.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.c_uint),
        ]
        x11.XGetGeometry.restype = ctypes.c_int

        x11.XTranslateCoordinates.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_ulong,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong),
        ]
        x11.XTranslateCoordinates.restype = ctypes.c_int

        x11.XGetImage.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_uint,
            ctypes.c_uint,
            ctypes.c_ulong,
            ctypes.c_int,
        ]
        x11.XGetImage.restype = ctypes.POINTER(XImage)

        x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
        x11.XStringToKeysym.restype = ctypes.c_ulong

        x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x11.XKeysymToKeycode.restype = ctypes.c_ubyte

        x11.XDisplayKeycodes.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
        ]
        x11.XDisplayKeycodes.restype = ctypes.c_int

        x11.XGetKeyboardMapping.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ubyte,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_int),
        ]
        x11.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)

        x11.XChangeKeyboardMapping.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.c_int,
        ]
        x11.XChangeKeyboardMapping.restype = ctypes.c_int

        x11.XSetErrorHandler.argtypes = [_X11_ERROR_HANDLER_TYPE]
        x11.XSetErrorHandler.restype = ctypes.c_void_p

        if self.libxtst is not None:
            xtst = self.libxtst
            xtst.XTestFakeKeyEvent.argtypes = [
                ctypes.c_void_p,
                ctypes.c_uint,
                ctypes.c_int,
                ctypes.c_ulong,
            ]
            xtst.XTestFakeKeyEvent.restype = ctypes.c_int

            xtst.XTestFakeMotionEvent.argtypes = [
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.c_int,
                ctypes.c_int,
                ctypes.c_ulong,
            ]
            xtst.XTestFakeMotionEvent.restype = ctypes.c_int

            xtst.XTestFakeButtonEvent.argtypes = [
                ctypes.c_void_p,
                ctypes.c_uint,
                ctypes.c_int,
                ctypes.c_ulong,
            ]
            xtst.XTestFakeButtonEvent.restype = ctypes.c_int

    def ensure_connected(self) -> bool:
        global _x11_error_handler_ref
        if self.display:
            return True
        if self.libx11 is None:
            return False
        if not os.environ.get("DISPLAY"):
            return False
        if _x11_error_handler_ref is None:
            _x11_error_handler_ref = _X11_ERROR_HANDLER_TYPE(_x11_error_handler)
            self.libx11.XSetErrorHandler(_x11_error_handler_ref)
        dpy = self.libx11.XOpenDisplay(None)
        if not dpy:
            return False
        self.display = dpy
        self.screen = self.libx11.XDefaultScreen(dpy)
        self.root = self.libx11.XRootWindow(dpy, self.screen)
        return True

    def atom(self, name: str) -> int:
        if name not in self._atoms:
            assert self.libx11 is not None and self.display
            self._atoms[name] = int(self.libx11.XInternAtom(self.display, name.encode("ascii"), 0))
        return self._atoms[name]

    def get_property(self, window: int, prop_name: str, max_len: int = 1024) -> tuple[int, int, bytes] | None:
        if not self.ensure_connected() or self.libx11 is None:
            return None
        global _last_x11_error
        _last_x11_error = False
        prop = self.atom(prop_name)
        actual_type = ctypes.c_ulong()
        actual_format = ctypes.c_int()
        nitems = ctypes.c_ulong()
        bytes_after = ctypes.c_ulong()
        data_ptr = ctypes.c_void_p()
        status = self.libx11.XGetWindowProperty(
            self.display,
            window,
            prop,
            0,
            max_len,
            0,
            self.AnyPropertyType,
            ctypes.byref(actual_type),
            ctypes.byref(actual_format),
            ctypes.byref(nitems),
            ctypes.byref(bytes_after),
            ctypes.byref(data_ptr),
        )
        if status != 0 or _last_x11_error or not data_ptr.value or nitems.value == 0:
            if data_ptr.value:
                self.libx11.XFree(data_ptr)
            return None
        try:
            fmt = actual_format.value
            count = nitems.value
            if fmt == 8:
                raw = ctypes.string_at(data_ptr.value, count)
            elif fmt == 16:
                raw = ctypes.string_at(data_ptr.value, count * 2)
            elif fmt == 32:
                # Xlib returns format-32 properties as an array of C unsigned long.
                raw = ctypes.string_at(data_ptr.value, count * ctypes.sizeof(ctypes.c_ulong))
            else:
                return None
            return (actual_type.value, fmt, raw)
        finally:
            self.libx11.XFree(data_ptr)

    def get_ulong_list(self, window: int, prop_name: str) -> list[int]:
        res = self.get_property(window, prop_name, 4096)
        if not res or res[1] != 32:
            return []
        raw = res[2]
        sz = ctypes.sizeof(ctypes.c_ulong)
        fmt_char = "Q" if sz == 8 else "I"
        count = len(raw) // sz
        return list(struct.unpack(f"<{count}{fmt_char}", raw[: count * sz]))

    def get_string_prop(self, window: int, prop_name: str) -> str:
        res = self.get_property(window, prop_name, 4096)
        if not res or res[1] != 8:
            return ""
        return res[2].decode("utf-8", errors="replace").rstrip("\x00")

    def get_wm_class(self, window: int) -> tuple[str, str]:
        res = self.get_property(window, "WM_CLASS", 1024)
        if not res or res[1] != 8:
            return ("", "")
        parts = [p.decode("utf-8", errors="replace") for p in res[2].split(b"\x00") if p]
        if len(parts) >= 2:
            return (parts[0], parts[1])
        if len(parts) == 1:
            return (parts[0], parts[0])
        return ("", "")

    def get_window_bounds(self, window: int) -> dict[str, int] | None:
        if not self.ensure_connected() or self.libx11 is None:
            return None
        global _last_x11_error
        _last_x11_error = False
        root_ret = ctypes.c_ulong()
        x = ctypes.c_int()
        y = ctypes.c_int()
        w = ctypes.c_uint()
        h = ctypes.c_uint()
        bw = ctypes.c_uint()
        depth = ctypes.c_uint()
        ok = self.libx11.XGetGeometry(
            self.display,
            window,
            ctypes.byref(root_ret),
            ctypes.byref(x),
            ctypes.byref(y),
            ctypes.byref(w),
            ctypes.byref(h),
            ctypes.byref(bw),
            ctypes.byref(depth),
        )
        if not ok or _last_x11_error or w.value <= 0 or h.value <= 0:
            return None
        rx = ctypes.c_int()
        ry = ctypes.c_int()
        child = ctypes.c_ulong()
        ok2 = self.libx11.XTranslateCoordinates(
            self.display,
            window,
            self.root,
            0,
            0,
            ctypes.byref(rx),
            ctypes.byref(ry),
            ctypes.byref(child),
        )
        if not ok2 or _last_x11_error:
            return None
        return {"x": int(rx.value), "y": int(ry.value), "width": int(w.value), "height": int(h.value)}

    def list_ewmh_windows(self, include_minimized: bool) -> list[dict[str, Any]]:
        if not self.ensure_connected():
            return []
        xids = self.get_ulong_list(self.root, "_NET_CLIENT_LIST")
        if not xids:
            return []
        active_list = self.get_ulong_list(self.root, "_NET_ACTIVE_WINDOW")
        active_xid = active_list[0] if active_list else 0
        hidden_atom = self.atom("_NET_WM_STATE_HIDDEN")
        desktop_atom = self.atom("_NET_WM_WINDOW_TYPE_DESKTOP")
        dock_atom = self.atom("_NET_WM_WINDOW_TYPE_DOCK")

        out: list[dict[str, Any]] = []
        for xid in xids:
            wtypes = self.get_ulong_list(xid, "_NET_WM_WINDOW_TYPE")
            if desktop_atom in wtypes or dock_atom in wtypes:
                continue
            states = self.get_ulong_list(xid, "_NET_WM_STATE")
            is_minimized = hidden_atom in states
            if is_minimized and not include_minimized:
                continue
            title = self.get_string_prop(xid, "_NET_WM_NAME") or self.get_string_prop(xid, "WM_NAME")
            pids = self.get_ulong_list(xid, "_NET_WM_PID")
            pid = int(pids[0]) if pids else 0
            inst, cls = self.get_wm_class(xid)
            app_name = cls or inst or _proc_name(pid) or title or "unknown"
            bounds = self.get_window_bounds(xid)
            info: dict[str, Any] = {
                "windowId": f"linux-win-{xid}",
                "appName": app_name,
                "pid": pid,
                "title": title,
                "isFocused": xid == active_xid,
                "isMinimized": is_minimized,
            }
            if bounds:
                info["bounds"] = bounds
            out.append(info)
        return out

    def focus_window(self, xid: int) -> None:
        if not self.ensure_connected() or self.libx11 is None:
            raise HelperError("BACKEND_UNAVAILABLE", "X11 display is not available.")
        # Unminimize if hidden
        hidden_atom = self.atom("_NET_WM_STATE_HIDDEN")
        states = self.get_ulong_list(xid, "_NET_WM_STATE")
        if hidden_atom in states:
            ev = XEvent()
            ev.xclient.type = self.ClientMessage
            ev.xclient.window = xid
            ev.xclient.message_type = self.atom("_NET_WM_STATE")
            ev.xclient.format = 32
            ev.xclient.data.l[0] = 0  # _NET_WM_STATE_REMOVE
            ev.xclient.data.l[1] = hidden_atom
            ev.xclient.data.l[2] = 0
            ev.xclient.data.l[3] = 2  # pager/source indication
            ev.xclient.data.l[4] = 0
            self.libx11.XSendEvent(
                self.display,
                self.root,
                0,
                self.SubstructureRedirectMask | self.SubstructureNotifyMask,
                ctypes.byref(ev),
            )
        # Send _NET_ACTIVE_WINDOW client message
        ev = XEvent()
        ev.xclient.type = self.ClientMessage
        ev.xclient.window = xid
        ev.xclient.message_type = self.atom("_NET_ACTIVE_WINDOW")
        ev.xclient.format = 32
        ev.xclient.data.l[0] = 2  # source indication: pager/automation
        ev.xclient.data.l[1] = self.CurrentTime
        ev.xclient.data.l[2] = 0
        ev.xclient.data.l[3] = 0
        ev.xclient.data.l[4] = 0
        self.libx11.XSendEvent(
            self.display,
            self.root,
            0,
            self.SubstructureRedirectMask | self.SubstructureNotifyMask,
            ctypes.byref(ev),
        )
        self.libx11.XMapRaised(self.display, xid)
        self.libx11.XFlush(self.display)
        self.libx11.XSync(self.display, 0)

    def require_xtest(self) -> None:
        if not self.ensure_connected() or self.libx11 is None:
            raise HelperError(
                "BACKEND_UNAVAILABLE",
                "X11 display is not available for input simulation.",
                hint="X11 input requires DISPLAY and libx11-6.",
            )
        if self.libxtst is None:
            raise HelperError(
                "BACKEND_UNAVAILABLE",
                "libXtst.so.6 is not available.",
                hint=f"Install XTEST library: {APT_INSTALL_CMD}",
            )

    def _find_unused_keycode(self) -> int:
        assert self.libx11 is not None and self.display
        min_kc = ctypes.c_int()
        max_kc = ctypes.c_int()
        self.libx11.XDisplayKeycodes(self.display, ctypes.byref(min_kc), ctypes.byref(max_kc))
        kpk = ctypes.c_int()
        count = max_kc.value - min_kc.value + 1
        mapping = self.libx11.XGetKeyboardMapping(
            self.display, min_kc.value, count, ctypes.byref(kpk)
        )
        if not mapping:
            return 0
        try:
            stride = kpk.value
            for kc in range(max_kc.value, min_kc.value - 1, -1):
                idx = (kc - min_kc.value) * stride
                if all(mapping[idx + j] == 0 for j in range(stride)):
                    return kc
            return 0
        finally:
            self.libx11.XFree(mapping)

    def _keymap_level(self, keysym: int, keycode: int) -> int:
        """Returns 0 for unshifted, 1 for Shift, or -1 if only reachable via AltGr/higher level."""
        assert self.libx11 is not None and self.display
        kpk = ctypes.c_int()
        mapping = self.libx11.XGetKeyboardMapping(self.display, keycode, 1, ctypes.byref(kpk))
        if not mapping:
            return -1
        try:
            if kpk.value >= 1 and mapping[0] == keysym:
                return 0
            if kpk.value >= 2 and mapping[1] == keysym:
                return 1
            return -1
        finally:
            self.libx11.XFree(mapping)

    def press_keysym(self, keysym: int, modifiers: list[int] | None = None) -> None:
        self.require_xtest()
        assert self.libx11 is not None and self.libxtst is not None and self.display
        mod_codes: list[int] = []
        for m_sym in modifiers or []:
            mc = int(self.libx11.XKeysymToKeycode(self.display, m_sym))
            if mc:
                mod_codes.append(mc)

        kc = int(self.libx11.XKeysymToKeycode(self.display, keysym))
        temp_kc = 0
        needs_shift = False
        level = self._keymap_level(keysym, kc) if kc else -1
        if level == 0:
            needs_shift = False
        elif level == 1:
            needs_shift = True
        else:
            # Keysym is unmapped or requires AltGr/higher keymap levels; map it cleanly at level 0.
            temp_kc = self._find_unused_keycode()
            if not temp_kc:
                raise HelperError("ACTION_FAILED", f"No keycode available for keysym 0x{keysym:x}.")
            arr = (ctypes.c_ulong * 1)(keysym)
            self.libx11.XChangeKeyboardMapping(self.display, temp_kc, 1, arr, 1)
            self.libx11.XSync(self.display, 0)
            kc = temp_kc

        shift_kc = int(self.libx11.XKeysymToKeycode(self.display, 0xFFE1))  # XK_Shift_L
        if needs_shift and shift_kc and shift_kc not in mod_codes:
            mod_codes.append(shift_kc)

        try:
            for mc in mod_codes:
                self.libxtst.XTestFakeKeyEvent(self.display, mc, 1, 0)
            self.libxtst.XTestFakeKeyEvent(self.display, kc, 1, 0)
            self.libxtst.XTestFakeKeyEvent(self.display, kc, 0, 0)
            for mc in reversed(mod_codes):
                self.libxtst.XTestFakeKeyEvent(self.display, mc, 0, 0)
            self.libx11.XFlush(self.display)
            self.libx11.XSync(self.display, 0)
        finally:
            if temp_kc:
                clear = (ctypes.c_ulong * 1)(0)
                self.libx11.XChangeKeyboardMapping(self.display, temp_kc, 1, clear, 1)
                self.libx11.XSync(self.display, 0)

    def type_text_xtest(self, text: str) -> None:
        self.require_xtest()
        assert self.libx11 is not None and self.display
        for ch in text:
            if ch == "\n":
                self.press_keysym(0xFF0D)  # Return
                continue
            if ch == "\t":
                self.press_keysym(0xFF09)  # Tab
                continue
            cp = ord(ch)
            if 0x20 <= cp <= 0x7E:
                ks = cp
            else:
                # X11 Unicode keysym convention: 0x01000000 | codepoint
                ks = 0x01000000 | cp
            self.press_keysym(ks)
            time.sleep(0.005)

    def pointer_action(self, p: dict[str, Any]) -> None:
        self.require_xtest()
        assert self.libx11 is not None and self.libxtst is not None and self.display
        action = str(p.get("action") or "click")
        x = int(p.get("screenX", 0))
        y = int(p.get("screenY", 0))

        self.libxtst.XTestFakeMotionEvent(self.display, -1, x, y, 0)
        if action == "move":
            pass
        elif action == "click":
            self.libxtst.XTestFakeButtonEvent(self.display, 1, 1, 0)
            self.libxtst.XTestFakeButtonEvent(self.display, 1, 0, 0)
        elif action == "double_click":
            for _ in range(2):
                self.libxtst.XTestFakeButtonEvent(self.display, 1, 1, 0)
                self.libxtst.XTestFakeButtonEvent(self.display, 1, 0, 0)
                self.libx11.XFlush(self.display)
                time.sleep(0.04)
        elif action == "right_click":
            self.libxtst.XTestFakeButtonEvent(self.display, 3, 1, 0)
            self.libxtst.XTestFakeButtonEvent(self.display, 3, 0, 0)
        elif action == "drag":
            tx = int(p.get("toScreenX", x))
            ty = int(p.get("toScreenY", y))
            self.libxtst.XTestFakeButtonEvent(self.display, 1, 1, 0)
            self.libx11.XFlush(self.display)
            time.sleep(0.03)
            self.libxtst.XTestFakeMotionEvent(self.display, -1, tx, ty, 0)
            self.libx11.XFlush(self.display)
            time.sleep(0.03)
            self.libxtst.XTestFakeButtonEvent(self.display, 1, 0, 0)
        elif action == "scroll":
            direction = str(p.get("direction") or "down")
            amount = max(1, int(p.get("amount", 3)))
            btn_map = {"up": 4, "down": 5, "left": 6, "right": 7}
            btn = btn_map.get(direction, 5)
            for _ in range(amount):
                self.libxtst.XTestFakeButtonEvent(self.display, btn, 1, 0)
                self.libxtst.XTestFakeButtonEvent(self.display, btn, 0, 0)
        else:
            raise HelperError("INVALID_INPUT", f"Unknown pointer action: {action}")
        self.libx11.XFlush(self.display)
        self.libx11.XSync(self.display, 0)

    def capture_png(self, x: int, y: int, width: int, height: int) -> tuple[bytes, int, int, int, int]:
        if not self.ensure_connected() or self.libx11 is None:
            raise HelperError(
                "BACKEND_UNAVAILABLE",
                "X11 display is not available for screenshots.",
                hint="X11 screenshot capture requires DISPLAY and libx11-6.",
            )
        sw = int(self.libx11.XDisplayWidth(self.display, self.screen))
        sh = int(self.libx11.XDisplayHeight(self.display, self.screen))
        x1 = max(0, x)
        y1 = max(0, y)
        x2 = min(sw, x + width)
        y2 = min(sh, y + height)
        if x2 <= x1 or y2 <= y1:
            raise HelperError(
                "COORDINATE_OUT_OF_RANGE",
                "Requested capture region does not intersect the X11 screen.",
            )
        cx, cy, cw, ch = x1, y1, x2 - x1, y2 - y1

        global _last_x11_error
        _last_x11_error = False
        img_ptr = self.libx11.XGetImage(
            self.display,
            self.root,
            cx,
            cy,
            cw,
            ch,
            self.AllPlanes,
            self.ZPixmap,
        )
        if not img_ptr or _last_x11_error:
            raise HelperError("ACTION_FAILED", "XGetImage failed to capture screen region.")
        try:
            img = img_ptr.contents
            bpp = img.bits_per_pixel
            if bpp not in (24, 32):
                raise HelperError("ACTION_FAILED", f"Unsupported XImage bits_per_pixel: {bpp}")
            bpl = img.bytes_per_line
            raw = ctypes.string_at(img.data, bpl * ch)
            png_bytes = _encode_ximage_png(
                raw, cw, ch, bpp // 8, bpl, img.red_mask, img.green_mask, img.blue_mask
            )
            return (png_bytes, cx, cy, cw, ch)
        finally:
            self.libx11.XDestroyImage(img_ptr)

    def screen_size(self) -> tuple[int, int]:
        if not self.ensure_connected() or self.libx11 is None:
            raise HelperError("BACKEND_UNAVAILABLE", "X11 display is not available.")
        return (
            int(self.libx11.XDisplayWidth(self.display, self.screen)),
            int(self.libx11.XDisplayHeight(self.display, self.screen)),
        )


def _mask_byte_index(mask: int) -> int:
    # Little-endian byte index for 8-bit channel mask
    if mask == 0x0000FF:
        return 0
    if mask == 0x00FF00:
        return 1
    if mask == 0xFF0000:
        return 2
    if mask == 0xFF000000:
        return 3
    shift = 0
    m = mask
    while m and (m & 1) == 0:
        m >>= 1
        shift += 1
    return shift // 8


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _encode_ximage_png(
    raw: bytes,
    width: int,
    height: int,
    pixel_bytes: int,
    bytes_per_line: int,
    red_mask: int,
    green_mask: int,
    blue_mask: int,
) -> bytes:
    r_idx = _mask_byte_index(red_mask)
    g_idx = _mask_byte_index(green_mask)
    b_idx = _mask_byte_index(blue_mask)

    row_bytes = width * pixel_bytes
    scanlines = bytearray()
    for row in range(height):
        start = row * bytes_per_line
        line = raw[start : start + row_bytes]
        scanlines.append(0)  # PNG filter type None
        if pixel_bytes == 4 and (r_idx, g_idx, b_idx) == (2, 1, 0):
            # Fast path for standard X11 32-bit BGRX
            out_row = bytearray(width * 3)
            out_row[0::3] = line[2::4]
            out_row[1::3] = line[1::4]
            out_row[2::3] = line[0::4]
            scanlines.extend(out_row)
        elif pixel_bytes == 4 and (r_idx, g_idx, b_idx) == (0, 1, 2):
            out_row = bytearray(width * 3)
            out_row[0::3] = line[0::4]
            out_row[1::3] = line[1::4]
            out_row[2::3] = line[2::4]
            scanlines.extend(out_row)
        else:
            out_row = bytearray(width * 3)
            out_row[0::3] = line[r_idx::pixel_bytes]
            out_row[1::3] = line[g_idx::pixel_bytes]
            out_row[2::3] = line[b_idx::pixel_bytes]
            scanlines.extend(out_row)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(scanlines), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def _proc_name(pid: int) -> str:
    if pid <= 0:
        return ""
    try:
        with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return ""


x11 = X11Client()

# ---------------------------------------------------------------------------
# Element / Window caches
# ---------------------------------------------------------------------------

element_cache: dict[str, Any] = {}
element_cache_order: list[str] = []
a11y_window_cache: dict[str, tuple[int, Any]] = {}
next_element_seq = 1
next_a11y_win_seq = 1
next_screenshot_seq = 1


def cache_element(node: Any) -> str:
    global next_element_seq
    eid = f"linux-el-{next_element_seq}"
    next_element_seq += 1
    element_cache[eid] = node
    element_cache_order.append(eid)
    if len(element_cache_order) > 5000:
        evict = len(element_cache_order) - 4000
        for old_id in element_cache_order[:evict]:
            element_cache.pop(old_id, None)
        del element_cache_order[:evict]
    return eid


def require_atspi() -> None:
    if Atspi is None:
        raise HelperError(
            "BACKEND_UNAVAILABLE",
            f"AT-SPI Python bindings are missing ({', '.join(MISSING_DEPS)}).",
            hint=f"Install required packages: {APT_INSTALL_CMD}",
        )


# ---------------------------------------------------------------------------
# AT-SPI role & state mapping
# ---------------------------------------------------------------------------

def map_role(role: Any) -> tuple[str, str]:
    if Atspi is None:
        return ("other", "unknown")
    try:
        native_name = Atspi.role_get_name(role) or str(role)
    except Exception:
        native_name = str(role)

    R = Atspi.Role
    mapping = {
        R.FRAME: "window",
        R.WINDOW: "window",
        R.APPLICATION: "window",
        R.DIALOG: "dialog",
        R.ALERT: "dialog",
        R.FILE_CHOOSER: "dialog",
        R.PUSH_BUTTON: "button",
        R.TOGGLE_BUTTON: "button",
        R.SPIN_BUTTON: "text_input",
        R.CHECK_BOX: "checkbox",
        R.CHECK_MENU_ITEM: "checkbox",
        R.RADIO_BUTTON: "radio",
        R.RADIO_MENU_ITEM: "radio",
        R.TEXT: "text_input",
        R.ENTRY: "text_input",
        R.PASSWORD_TEXT: "text_input",
        R.DOCUMENT_TEXT: "text_input",
        R.LIST: "list",
        R.LIST_BOX: "list",
        R.LIST_ITEM: "list_item",
        R.TABLE: "table",
        R.TREE_TABLE: "table",
        R.TABLE_ROW: "row",
        R.TREE: "tree",
        R.TREE_ITEM: "tree_item",
        R.MENU: "menu",
        R.MENU_BAR: "menu",
        R.POPUP_MENU: "menu",
        R.MENU_ITEM: "menu_item",
        R.PAGE_TAB: "tab",
        R.PAGE_TAB_LIST: "tab_list",
        R.LINK: "link",
        R.IMAGE: "image",
        R.ICON: "image",
        R.LABEL: "text",
        R.STATIC: "text",
        R.PARAGRAPH: "text",
        R.HEADING: "text",
        R.STATUS_BAR: "text",
        R.TOOL_BAR: "toolbar",
        R.SCROLL_BAR: "scroll_bar",
        R.COMBO_BOX: "combo_box",
        R.SLIDER: "slider",
        R.PANEL: "group",
        R.FILLER: "group",
        R.GROUPING: "group",
        R.SCROLL_PANE: "group",
        R.SPLIT_PANE: "group",
        R.FORM: "group",
        R.SECTION: "group",
    }
    return (mapping.get(role, "other"), native_name)


def node_interfaces(node: Any) -> set[str]:
    try:
        return set(node.get_interfaces() or [])
    except Exception:
        return set()


def read_states(node: Any) -> list[str]:
    if Atspi is None:
        return []
    S = Atspi.StateType
    states: list[str] = []
    try:
        ss = node.get_state_set()
        if ss is None:
            return []
        if ss.contains(S.ENABLED) or ss.contains(S.SENSITIVE):
            states.append("enabled")
        else:
            states.append("disabled")
        if ss.contains(S.FOCUSED):
            states.append("focused")
        if ss.contains(S.SELECTED):
            states.append("selected")
        if ss.contains(S.CHECKED):
            states.append("checked")
        if ss.contains(S.EXPANDED):
            states.append("expanded")
        elif ss.contains(S.EXPANDABLE):
            states.append("collapsed")
        if not ss.contains(S.SHOWING) or not ss.contains(S.VISIBLE):
            states.append("offscreen")
        if ss.contains(S.READ_ONLY):
            states.append("readonly")
        if ss.contains(S.PASSWORD_TEXT) if hasattr(S, "PASSWORD_TEXT") else False:
            states.append("password")
    except Exception:
        pass
    try:
        if node.get_role() == Atspi.Role.PASSWORD_TEXT and "password" not in states:
            states.append("password")
    except Exception:
        pass
    return states


def read_bounds(node: Any, ifaces: set[str]) -> dict[str, int] | None:
    if Atspi is None or "Component" not in ifaces:
        return None
    try:
        rect = Atspi.Component.get_extents(node, Atspi.CoordType.SCREEN)
        if rect and rect.width > 0 and rect.height > 0:
            return {
                "x": int(rect.x),
                "y": int(rect.y),
                "width": int(rect.width),
                "height": int(rect.height),
            }
    except Exception:
        pass
    return None


def read_value(node: Any, ifaces: set[str], states: list[str]) -> str | None:
    if Atspi is None or "password" in states:
        return None
    if "Text" in ifaces:
        try:
            count = Atspi.Text.get_character_count(node)
            if count >= 0:
                return Atspi.Text.get_text(node, 0, count)
        except Exception:
            pass
    if "Value" in ifaces:
        try:
            val = Atspi.Value.get_current_value(node)
            return str(val)
        except Exception:
            pass
    return None


def supported_actions(node: Any, ifaces: set[str], role: str, states: list[str]) -> list[str]:
    actions: list[str] = []
    if Atspi is None:
        return actions

    action_names: list[str] = []
    if "Action" in ifaces:
        try:
            n = Atspi.Action.get_n_actions(node)
            for i in range(n):
                nm = (Atspi.Action.get_action_name(node, i) or "").lower()
                if nm:
                    action_names.append(nm)
        except Exception:
            pass

    if any(k in nm for nm in action_names for k in ("click", "press", "activate", "open", "jump")):
        actions.append("press")
    elif role in ("button", "menu_item", "link") and action_names:
        actions.append("press")

    if "EditableText" in ifaces and "readonly" not in states:
        actions.append("set_value")
    elif "Value" in ifaces and role in ("slider", "text_input"):
        actions.append("set_value")

    if role in ("checkbox", "radio") or any("toggle" in nm for nm in action_names):
        if "toggle" not in actions:
            actions.append("toggle")

    if "Selection" in ifaces or role in ("list_item", "tree_item", "tab", "radio"):
        actions.append("select")

    if "expanded" in states or "collapsed" in states or role in ("combo_box", "tree_item"):
        actions.append("expand")
        actions.append("collapse")

    try:
        ss = node.get_state_set()
        if ss and ss.contains(Atspi.StateType.FOCUSABLE) and "Component" in ifaces:
            actions.append("focus")
    except Exception:
        pass

    return actions


def build_summary(node: Any, eid: str | None = None) -> dict[str, Any]:
    ifaces = node_interfaces(node)
    role_enum = node.get_role()
    role, _native = map_role(role_enum)
    states = read_states(node)
    bounds = read_bounds(node, ifaces)
    val = read_value(node, ifaces, states)
    acts = supported_actions(node, ifaces, role, states)
    name = node.get_name() or ""
    if not eid:
        eid = cache_element(node)
    out: dict[str, Any] = {
        "elementId": eid,
        "name": name,
        "role": role,
        "states": states,
        "supportedActions": acts,
    }
    if val is not None:
        out["value"] = val
    if bounds is not None:
        out["bounds"] = bounds
    return out


# ---------------------------------------------------------------------------
# AT-SPI <-> X11 window resolution
# ---------------------------------------------------------------------------

def _iter_atspi_windows() -> list[tuple[dict[str, Any], Any]]:
    require_atspi()
    assert Atspi is not None
    desktop = Atspi.get_desktop(0)
    if not desktop:
        return []
    results: list[tuple[dict[str, Any], Any]] = []
    app_count = desktop.get_child_count()
    for i in range(app_count):
        app = desktop.get_child_at_index(i)
        if not app:
            continue
        try:
            app_name = app.get_name() or ""
            pid = int(app.get_process_id() or 0)
            child_count = app.get_child_count()
        except Exception:
            continue
        for j in range(child_count):
            win = app.get_child_at_index(j)
            if not win:
                continue
            try:
                role = win.get_role()
                if role not in (Atspi.Role.FRAME, Atspi.Role.DIALOG, Atspi.Role.WINDOW, Atspi.Role.ALERT):
                    continue
                title = win.get_name() or ""
                ss = win.get_state_set()
                is_focused = bool(ss and ss.contains(Atspi.StateType.ACTIVE))
                is_minimized = bool(ss and ss.contains(Atspi.StateType.ICONIFIED))
                ifaces = node_interfaces(win)
                bounds = read_bounds(win, ifaces)
                info: dict[str, Any] = {
                    "appName": app_name or _proc_name(pid) or "unknown",
                    "pid": pid,
                    "title": title,
                    "isFocused": is_focused,
                    "isMinimized": is_minimized,
                }
                if bounds:
                    info["bounds"] = bounds
                results.append((info, win))
            except Exception:
                continue
    return results


def _find_atspi_window_for_x11(win_info: dict[str, Any]) -> Any | None:
    if Atspi is None:
        return None
    target_pid = int(win_info.get("pid") or 0)
    target_title = str(win_info.get("title") or "")
    a11y_wins = _iter_atspi_windows()

    # 1. Exact PID + exact title
    if target_pid > 0:
        pid_matches = [(info, node) for info, node in a11y_wins if info["pid"] == target_pid]
        for info, node in pid_matches:
            if info["title"] == target_title:
                return node
        for info, node in pid_matches:
            if target_title and info["title"].lower() == target_title.lower():
                return node
        if len(pid_matches) == 1:
            return pid_matches[0][1]
        target_bounds = win_info.get("bounds")
        if pid_matches and isinstance(target_bounds, dict):
            best_node = None
            best_dist = 10**9
            for info, node in pid_matches:
                b = info.get("bounds")
                if not isinstance(b, dict):
                    continue
                dist = (
                    abs(int(b.get("x", 0)) - int(target_bounds.get("x", 0)))
                    + abs(int(b.get("y", 0)) - int(target_bounds.get("y", 0)))
                    + abs(int(b.get("width", 0)) - int(target_bounds.get("width", 0)))
                    + abs(int(b.get("height", 0)) - int(target_bounds.get("height", 0)))
                )
                if dist < best_dist:
                    best_dist = dist
                    best_node = node
            if best_node is not None and best_dist <= 120:
                return best_node
        if pid_matches:
            raise HelperError(
                "WINDOW_NOT_FOUND",
                f"Multiple AT-SPI windows share PID {target_pid} and none uniquely matches X11 window '{target_title}'.",
                hint="Focus the target window or ensure it has a distinct title, then retry.",
            )

    # 2. Title match across all AT-SPI apps
    if target_title:
        for info, node in a11y_wins:
            if info["title"] == target_title:
                return node
        for info, node in a11y_wins:
            if info["title"].lower() == target_title.lower():
                return node

    return None


def _get_or_alloc_a11y_window_id(pid: int, node: Any) -> str:
    global next_a11y_win_seq
    for existing_id, (cached_pid, cached_node) in list(a11y_window_cache.items()):
        if cached_pid != pid:
            continue
        try:
            if cached_node == node:
                return existing_id
        except Exception:
            continue
    wid = f"linux-a11y-win-{next_a11y_win_seq}"
    next_a11y_win_seq += 1
    a11y_window_cache[wid] = (pid, node)
    return wid


def list_windows(include_minimized: bool) -> list[dict[str, Any]]:
    is_wayland = detect_session_type() == "wayland"
    if not is_wayland:
        x11_wins = x11.list_ewmh_windows(include_minimized)
        if x11_wins:
            return x11_wins

    # On Wayland (where XWayland _NET_CLIENT_LIST omits native Wayland windows)
    # or when no EWMH window manager is present, enumerate via AT-SPI with stable IDs.
    if Atspi is None:
        return x11.list_ewmh_windows(include_minimized) if is_wayland else []
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for info, node in _iter_atspi_windows():
        pid = int(info["pid"])
        wid = _get_or_alloc_a11y_window_id(pid, node)
        seen_ids.add(wid)
        if info["isMinimized"] and not include_minimized:
            continue
        entry = dict(info)
        entry["windowId"] = wid
        out.append(entry)
    for cached_id, (_cpid, cnode) in list(a11y_window_cache.items()):
        if cached_id in seen_ids:
            continue
        still_alive = False
        try:
            _ = cnode.get_role()
            ss = cnode.get_state_set()
            still_alive = bool(ss is not None and not ss.contains(Atspi.StateType.DEFUNCT))
        except Exception:
            still_alive = False
        if not still_alive:
            a11y_window_cache.pop(cached_id, None)
    return out


def resolve_window(window_id: str | None) -> tuple[dict[str, Any], Any | None, int | None]:
    """Returns (WindowInfo, atspi_node_or_None, xid_or_None)."""
    if window_id:
        if window_id.startswith("linux-a11y-win-"):
            cached = a11y_window_cache.get(window_id)
            if cached is None:
                raise HelperError("WINDOW_NOT_FOUND", f"Window not found: {window_id}")
            pid, node = cached
            try:
                _ = node.get_role()
                title = node.get_name() or ""
                ss = node.get_state_set()
                is_focused = bool(ss and Atspi is not None and ss.contains(Atspi.StateType.ACTIVE))
                is_minimized = bool(ss and Atspi is not None and ss.contains(Atspi.StateType.ICONIFIED))
                bounds = read_bounds(node, node_interfaces(node))
            except Exception as err:
                a11y_window_cache.pop(window_id, None)
                raise HelperError("WINDOW_NOT_FOUND", f"Window is no longer available: {window_id}") from err
            info: dict[str, Any] = {
                "windowId": window_id,
                "appName": _proc_name(pid) or "unknown",
                "pid": pid,
                "title": title,
                "isFocused": is_focused,
                "isMinimized": is_minimized,
            }
            if bounds:
                info["bounds"] = bounds
            return (info, node, None)
        if window_id.startswith("linux-win-"):
            try:
                xid = int(window_id.removeprefix("linux-win-"))
            except ValueError as err:
                raise HelperError("WINDOW_NOT_FOUND", f"Invalid windowId: {window_id}") from err
            wins = list_windows(True)
            for w in wins:
                if w["windowId"] == window_id:
                    return (w, _find_atspi_window_for_x11(w), xid)
            raise HelperError("WINDOW_NOT_FOUND", f"Window not found: {window_id}")
        raise HelperError("WINDOW_NOT_FOUND", f"Window not found: {window_id}")
    wins = list_windows(True)

    # Default: focused window, else first non-minimized window
    focused = next((w for w in wins if w.get("isFocused")), None)
    if focused is None:
        focused = next((w for w in wins if not w.get("isMinimized")), None)
    if focused is None and wins:
        focused = wins[0]
    if focused is None:
        raise HelperError("WINDOW_NOT_FOUND", "No desktop window is currently available.")

    wid = focused["windowId"]
    if wid.startswith("linux-win-"):
        xid = int(wid.removeprefix("linux-win-"))
        return (focused, _find_atspi_window_for_x11(focused), xid)
    if wid in a11y_window_cache:
        return (focused, a11y_window_cache[wid][1], None)
    return (focused, None, None)


# ---------------------------------------------------------------------------
# RPC handlers
# ---------------------------------------------------------------------------

def handle_read_tree(p: dict[str, Any]) -> dict[str, Any]:
    require_atspi()
    window_id = p.get("windowId")
    root_el_id = p.get("rootElementId")
    max_depth = max(1, int(p.get("maxDepth", 8)))
    max_elements = max(1, int(p.get("maxElements", 300)))
    visible_only = bool(p.get("visibleOnly", True))

    win_info, win_node, _xid = resolve_window(window_id)
    start_node = win_node
    if root_el_id:
        start_node = element_cache.get(root_el_id)
        if start_node is None:
            raise HelperError("ELEMENT_STALE", f"Root element not found: {root_el_id}")

    if start_node is None:
        return {"window": win_info, "elements": []}

    visited = 0

    def walk(node: Any, depth: int) -> dict[str, Any] | None:
        nonlocal visited
        if visited >= max_elements:
            return None
        try:
            ifaces = node_interfaces(node)
            role_enum = node.get_role()
            role, native_role = map_role(role_enum)
            states = read_states(node)
            if visible_only and "offscreen" in states and depth > 0:
                return None
            bounds = read_bounds(node, ifaces)
            val = read_value(node, ifaces, states)
            acts = supported_actions(node, ifaces, role, states)
            name = node.get_name() or ""
            eid = cache_element(node)
            visited += 1

            el: dict[str, Any] = {
                "elementId": eid,
                "name": name,
                "role": role,
                "nativeRole": native_role,
                "states": states,
                "supportedActions": acts,
            }
            if val is not None:
                el["value"] = val
            if bounds is not None:
                el["bounds"] = bounds

            if depth < max_depth and visited < max_elements:
                children: list[dict[str, Any]] = []
                n_children = node.get_child_count()
                for i in range(n_children):
                    if visited >= max_elements:
                        break
                    ch = node.get_child_at_index(i)
                    if not ch:
                        continue
                    built = walk(ch, depth + 1)
                    if built is not None:
                        children.append(built)
                if children:
                    el["children"] = children
            return el
        except Exception:
            return None

    root_built = walk(start_node, 0)
    return {
        "window": win_info,
        "elements": [root_built] if root_built is not None else [],
    }


def handle_find_elements(p: dict[str, Any]) -> dict[str, Any]:
    require_atspi()
    window_id = p.get("windowId")
    name_query = (p.get("name") or "").strip().lower()
    role_query = p.get("role")
    max_results = max(1, int(p.get("maxResults", 50)))

    win_info, win_node, _xid = resolve_window(window_id)
    if win_node is None:
        return {"windowId": win_info["windowId"], "matches": [], "truncated": False}

    matches: list[dict[str, Any]] = []
    truncated = False
    visited = 0
    max_visit = 5000

    stack = [win_node]
    while stack and visited < max_visit:
        node = stack.pop()
        visited += 1
        try:
            role_enum = node.get_role()
            role, _native = map_role(role_enum)
            node_name = node.get_name() or ""
            role_ok = not role_query or role == role_query
            name_ok = not name_query or name_query in node_name.lower()
            if role_ok and name_ok:
                if len(matches) >= max_results:
                    truncated = True
                    break
                matches.append(build_summary(node))
            n_children = node.get_child_count()
            for i in range(n_children - 1, -1, -1):
                ch = node.get_child_at_index(i)
                if ch is not None:
                    stack.append(ch)
        except Exception:
            continue

    if stack:
        truncated = True
    return {
        "windowId": win_info["windowId"],
        "matches": matches,
        "truncated": truncated,
    }


def _get_cached_element(element_id: str) -> Any:
    if not element_id:
        raise HelperError("INVALID_INPUT", "elementId is required.")
    node = element_cache.get(element_id)
    if node is None:
        raise HelperError("ELEMENT_STALE", f"Element not found in cache: {element_id}")
    try:
        # Verify the accessible is still alive
        _ = node.get_role()
    except Exception as err:
        element_cache.pop(element_id, None)
        raise HelperError("ELEMENT_STALE", f"Element is no longer available: {element_id}") from err
    return node


def handle_read_element(p: dict[str, Any]) -> dict[str, Any] | None:
    require_atspi()
    element_id = str(p.get("elementId") or "")
    node = element_cache.get(element_id)
    if node is None:
        return None
    try:
        _ = node.get_role()
        return build_summary(node, element_id)
    except Exception:
        element_cache.pop(element_id, None)
        return None


def _do_named_action(node: Any, keywords: tuple[str, ...]) -> bool:
    assert Atspi is not None
    n = Atspi.Action.get_n_actions(node)
    for i in range(n):
        nm = (Atspi.Action.get_action_name(node, i) or "").lower()
        if any(k in nm for k in keywords):
            return bool(Atspi.Action.do_action(node, i))
    if n > 0:
        return bool(Atspi.Action.do_action(node, 0))
    return False


def handle_act(p: dict[str, Any]) -> dict[str, Any]:
    require_atspi()
    assert Atspi is not None
    element_id = str(p.get("elementId") or "")
    action = str(p.get("action") or "")
    node = _get_cached_element(element_id)
    ifaces = node_interfaces(node)
    states = read_states(node)

    if "disabled" in states and action != "focus":
        raise HelperError("ELEMENT_DISABLED", f"Element {element_id} is disabled.")

    if action == "focus":
        if "Component" in ifaces:
            ok = bool(Atspi.Component.grab_focus(node))
            if ok:
                return {"usedCursor": False}
        raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} does not support focus.")

    if action == "press":
        if "Action" in ifaces and _do_named_action(node, ("click", "press", "activate", "open", "jump")):
            return {"usedCursor": False}
        raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} does not support press.")

    if action == "toggle":
        if "Action" in ifaces and _do_named_action(node, ("toggle", "click", "press", "activate")):
            return {"usedCursor": False}
        raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} does not support toggle.")

    if action == "set_value":
        val = p.get("value")
        if val is None:
            raise HelperError("INVALID_INPUT", "value is required for set_value.")
        text_val = str(val)
        if "EditableText" in ifaces:
            if "readonly" in states:
                raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} is read-only.")
            ok = bool(Atspi.EditableText.set_text_contents(node, text_val))
            if not ok:
                raise HelperError("ACTION_FAILED", f"Failed to set text contents on {element_id}.")
            # Keep caret at the end of the written text, matching Windows/macOS behavior.
            if "Text" in ifaces:
                try:
                    Atspi.Text.set_caret_offset(node, len(text_val))
                except Exception:
                    pass
            return {"usedCursor": False}
        if "Value" in ifaces:
            try:
                num = float(text_val)
            except ValueError as err:
                raise HelperError("INVALID_INPUT", f"Numeric value required for {element_id}.") from err
            if Atspi.Value.set_current_value(node, num):
                return {"usedCursor": False}
            raise HelperError("ACTION_FAILED", f"Failed to set numeric value on {element_id}.")
        raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} does not support set_value.")

    if action in ("select", "expand", "collapse"):
        if "Action" in ifaces and _do_named_action(node, (action, "activate", "click", "press")):
            return {"usedCursor": False}
        if action == "select":
            try:
                parent = node.get_parent()
                if parent and "Selection" in node_interfaces(parent):
                    idx = node.get_index_in_parent()
                    if idx >= 0 and Atspi.Selection.select_child(parent, idx):
                        return {"usedCursor": False}
            except Exception:
                pass
        raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} does not support {action}.")

    if action == "scroll":
        bounds = read_bounds(node, ifaces)
        if bounds is None:
            raise HelperError("ACTION_NOT_SUPPORTED", f"Element {element_id} has no visible bounds to scroll.")
        cx = bounds["x"] + bounds["width"] // 2
        cy = bounds["y"] + bounds["height"] // 2
        x11.pointer_action(
            {
                "action": "scroll",
                "screenX": cx,
                "screenY": cy,
                "direction": p.get("direction", "down"),
                "amount": p.get("amount", 3),
            }
        )
        return {"usedCursor": True}

    raise HelperError("INVALID_INPUT", f"Unknown action: {action}")


def handle_insert_text(p: dict[str, Any]) -> dict[str, Any]:
    require_atspi()
    assert Atspi is not None
    element_id = str(p.get("elementId") or "")
    text = str(p.get("text") or "")
    node = _get_cached_element(element_id)
    ifaces = node_interfaces(node)
    states = read_states(node)

    if "password" in states:
        return {"inserted": False, "reason": "Password fields are not written through accessibility insert"}
    if "readonly" in states:
        return {"inserted": False, "reason": "Element is read-only"}
    if "EditableText" not in ifaces or "Text" not in ifaces:
        return {"inserted": False, "reason": "Element does not implement EditableText and Text interfaces"}

    try:
        before_count = Atspi.Text.get_character_count(node)
        before = Atspi.Text.get_text(node, 0, before_count) if before_count >= 0 else ""
    except Exception:
        before = ""

    position = "caret"
    sel_start: int | None = None
    sel_end: int | None = None
    try:
        n_sel = Atspi.Text.get_n_selections(node)
        if n_sel > 0:
            rng = Atspi.Text.get_selection(node, 0)
            if rng and rng.end_offset > rng.start_offset >= 0:
                sel_start = int(rng.start_offset)
                sel_end = int(rng.end_offset)
    except Exception:
        pass

    if sel_start is not None and sel_end is not None and sel_end <= len(before):
        insert_pos = sel_start
        position = "selection"
        expected = before[:sel_start] + text + before[sel_end:]
        try:
            Atspi.EditableText.delete_text(node, sel_start, sel_end)
        except Exception as err:
            return {"inserted": False, "reason": f"Failed to replace selection: {err}"}
    else:
        try:
            caret = int(Atspi.Text.get_caret_offset(node))
        except Exception:
            caret = -1
        if 0 <= caret <= len(before):
            insert_pos = caret
            position = "caret"
        else:
            insert_pos = len(before)
            position = "end"
        expected = before[:insert_pos] + text + before[insert_pos:]

    byte_len = len(text.encode("utf-8"))
    ok = bool(Atspi.EditableText.insert_text(node, insert_pos, text, byte_len))
    if not ok:
        return {"inserted": False, "reason": "Atspi.EditableText.insert_text returned False"}

    # Explicitly place caret right after inserted text (character offset).
    try:
        Atspi.Text.set_caret_offset(node, insert_pos + len(text))
    except Exception:
        pass

    return {
        "inserted": True,
        "method": "accessibility",
        "position": position,
        "expectedValue": expected,
    }


def _focus_element_if_given(element_id: str | None) -> None:
    if not element_id:
        return
    require_atspi()
    assert Atspi is not None
    node = _get_cached_element(element_id)
    ifaces = node_interfaces(node)
    if "Component" in ifaces:
        Atspi.Component.grab_focus(node)
        time.sleep(0.05)


def handle_type_text(p: dict[str, Any]) -> dict[str, Any]:
    text = str(p.get("text") or "")
    element_id = p.get("elementId")
    if element_id:
        _focus_element_if_given(str(element_id))
    x11.type_text_xtest(text)
    return {"ok": True}


MODIFIER_KEYSYMS: dict[str, int] = {
    "ctrl": 0xFFE3,      # Control_L
    "control": 0xFFE3,
    "shift": 0xFFE1,     # Shift_L
    "alt": 0xFFE9,       # Alt_L
    "option": 0xFFE9,
    "meta": 0xFFEB,      # Super_L
    "super": 0xFFEB,
    "win": 0xFFEB,
    "cmd": 0xFFEB,
    "command": 0xFFEB,
}

SPECIAL_KEYSYMS: dict[str, int] = {
    "enter": 0xFF0D,
    "return": 0xFF0D,
    "tab": 0xFF09,
    "escape": 0xFF1B,
    "esc": 0xFF1B,
    "backspace": 0xFF08,
    "delete": 0xFFFF,
    "del": 0xFFFF,
    "space": 0x0020,
    "up": 0xFF52,
    "down": 0xFF54,
    "left": 0xFF51,
    "right": 0xFF53,
    "home": 0xFF50,
    "end": 0xFF57,
    "pageup": 0xFF55,
    "page_up": 0xFF55,
    "pagedown": 0xFF56,
    "page_down": 0xFF56,
    "insert": 0xFF63,
    "f1": 0xFFBE,
    "f2": 0xFFBF,
    "f3": 0xFFC0,
    "f4": 0xFFC1,
    "f5": 0xFFC2,
    "f6": 0xFFC3,
    "f7": 0xFFC4,
    "f8": 0xFFC5,
    "f9": 0xFFC6,
    "f10": 0xFFC7,
    "f11": 0xFFC8,
    "f12": 0xFFC9,
}


def _resolve_keysym(name: str) -> int:
    low = name.strip().lower()
    if low in SPECIAL_KEYSYMS:
        return SPECIAL_KEYSYMS[low]
    if low in MODIFIER_KEYSYMS:
        return MODIFIER_KEYSYMS[low]
    if len(name) == 1:
        cp = ord(name)
        return cp if 0x20 <= cp <= 0x7E else (0x01000000 | cp)
    if x11.libx11 is not None:
        ks = int(x11.libx11.XStringToKeysym(name.encode("ascii", errors="ignore")))
        if ks:
            return ks
    raise HelperError("INVALID_INPUT", f"Unknown key name: {name}")


def handle_press_keys(p: dict[str, Any]) -> dict[str, Any]:
    keys = p.get("keys") or []
    if not isinstance(keys, list) or not keys:
        raise HelperError("INVALID_INPUT", "keys must be a non-empty array.")
    element_id = p.get("elementId")
    if element_id:
        _focus_element_if_given(str(element_id))

    modifiers: list[int] = []
    main_keys: list[int] = []
    for k in keys:
        ks_name = str(k).strip()
        low = ks_name.lower()
        if low in MODIFIER_KEYSYMS and len(keys) > 1:
            modifiers.append(MODIFIER_KEYSYMS[low])
        else:
            main_keys.append(_resolve_keysym(ks_name))

    if not main_keys and modifiers:
        main_keys = [modifiers.pop()]

    for mk in main_keys:
        x11.press_keysym(mk, modifiers)
    return {"ok": True}


def handle_focus_window(p: dict[str, Any]) -> dict[str, Any]:
    window_id = str(p.get("windowId") or "")
    if not window_id:
        raise HelperError("INVALID_INPUT", "windowId is required.")
    win_info, _node, xid = resolve_window(window_id)
    if xid is None:
        raise HelperError(
            "ACTION_NOT_SUPPORTED",
            "Focusing windows by ID requires X11 EWMH support.",
            hint="On Wayland, compositors restrict programmatic window activation.",
        )
    x11.focus_window(xid)
    return {
        "windowId": window_id,
        "focused": True,
        "title": win_info.get("title", ""),
    }


def handle_screenshot(p: dict[str, Any]) -> dict[str, Any]:
    global next_screenshot_seq
    target = str(p.get("target") or "full")
    window_id = p.get("windowId")

    if target == "window":
        win_info, _node, _xid = resolve_window(window_id)
        bounds = win_info.get("bounds")
        if not bounds:
            raise HelperError("ACTION_FAILED", "Target window has no visible bounds.")
        png_bytes, ox, oy, w, h = x11.capture_png(
            bounds["x"], bounds["y"], bounds["width"], bounds["height"]
        )
        wid_out = win_info["windowId"]
    elif target == "region":
        reg = p.get("region") or {}
        png_bytes, ox, oy, w, h = x11.capture_png(
            int(reg.get("x", 0)),
            int(reg.get("y", 0)),
            max(1, int(reg.get("width", 1))),
            max(1, int(reg.get("height", 1))),
        )
        wid_out = None
    else:
        sw, sh = x11.screen_size()
        png_bytes, ox, oy, w, h = x11.capture_png(0, 0, sw, sh)
        wid_out = None

    sid = f"linux-shot-{next_screenshot_seq}"
    next_screenshot_seq += 1
    meta: dict[str, Any] = {
        "screenshotId": sid,
        "target": target,
        "width": w,
        "height": h,
        "originX": ox,
        "originY": oy,
        "scaleFactor": 1,
        "capturedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    if wid_out:
        meta["windowId"] = wid_out
    return {
        "metadata": meta,
        "mimeType": "image/png",
        "base64Png": base64.b64encode(png_bytes).decode("ascii"),
    }


def _spawn_detached(cmd: list[str]) -> int | None:
    return _spawn_detached_cwd(cmd, None)


def _spawn_detached_cwd(cmd: list[str], cwd: str | None) -> int | None:
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=cwd if (cwd and os.path.isdir(cwd)) else None,
        start_new_session=True,
    )
    return proc.pid


def _parse_desktop_exec(desktop_path: str) -> tuple[list[str], str | None]:
    import shlex
    if not os.path.isfile(desktop_path):
        return ([], None)
    try:
        with open(desktop_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return ([], None)
    in_entry = False
    exec_val = ""
    cwd_val: str | None = None
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("[") and line.endswith("]"):
            in_entry = line == "[Desktop Entry]"
            continue
        if not in_entry or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k == "Exec":
            exec_val = v
        elif k == "Path" and v:
            cwd_val = v
    if not exec_val:
        return ([], cwd_val)
    try:
        tokens = shlex.split(exec_val)
    except ValueError:
        tokens = exec_val.split()
    cleaned: list[str] = []
    for tok in tokens:
        if len(tok) == 2 and tok[0] == "%" and tok[1] in "fFuUdDnNickvm":
            continue
        cleaned.append(tok.replace("%%", "%"))
    return (cleaned, cwd_val)


def handle_open(p: dict[str, Any]) -> dict[str, Any]:
    target = str(p.get("target") or "").strip()
    args = [str(a) for a in (p.get("args") or [])]
    if not target:
        raise HelperError("INVALID_INPUT", "target is required for open.")

    is_desktop = target.lower().endswith(".desktop")
    is_url = "://" in target and not target.startswith("/")

    if is_desktop:
        gio = shutil.which("gio")
        gtk_launch = shutil.which("gtk-launch")
        xdg_open = shutil.which("xdg-open")
        if gio and os.path.isfile(target):
            _spawn_detached([gio, "launch", target, *args])
            return {"target": target, "launched": True}
        if gtk_launch:
            desktop_id = os.path.basename(target)
            _spawn_detached([gtk_launch, desktop_id, *args])
            return {"target": target, "launched": True}
        exec_cmd, exec_cwd = _parse_desktop_exec(target)
        if exec_cmd:
            _spawn_detached_cwd([*exec_cmd, *args], exec_cwd)
            return {"target": target, "launched": True}
        raise HelperError(
            "BACKEND_UNAVAILABLE",
            "No desktop launcher (gio or gtk-launch) is installed and the .desktop file has no runnable Exec entry.",
            hint="Install libglib2.0-bin (gio) or libgtk-3-bin (gtk-launch).",
        )

    if is_url:
        gio = shutil.which("gio")
        xdg_open = shutil.which("xdg-open")
        if gio:
            _spawn_detached([gio, "open", target])
            return {"target": target, "launched": True}
        if xdg_open:
            _spawn_detached([xdg_open, target])
            return {"target": target, "launched": True}
        raise HelperError("BACKEND_UNAVAILABLE", "Neither gio nor xdg-open is installed.")

    # Executable path or command on PATH
    exe = target if (os.path.isfile(target) and os.access(target, os.X_OK)) else shutil.which(target)
    if exe:
        pid = _spawn_detached([exe, *args])
        return {"target": target, "launched": True, "launchedPid": pid}

    # Document / directory fallback via gio open or xdg-open
    if os.path.exists(target):
        gio = shutil.which("gio")
        xdg_open = shutil.which("xdg-open")
        if gio:
            _spawn_detached([gio, "open", target])
            return {"target": target, "launched": True}
        if xdg_open:
            _spawn_detached([xdg_open, target])
            return {"target": target, "launched": True}

    raise HelperError("ACTION_FAILED", f"Could not launch target: {target}")


def _check_a11y_bus_enabled() -> tuple[bool | None, str | None]:
    if Gio is None or GLib is None:
        return (None, "Gio/GLib bindings are unavailable.")
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        res = bus.call_sync(
            "org.a11y.Bus",
            "/org/a11y/bus",
            "org.freedesktop.DBus.Properties",
            "Get",
            GLib.Variant("(ss)", ("org.a11y.Status", "IsEnabled")),
            GLib.VariantType("(v)"),
            Gio.DBusCallFlags.NONE,
            2000,
            None,
        )
        return (bool(res.unpack()[0]), None)
    except Exception as err:
        return (None, str(err))


def handle_status() -> dict[str, Any]:
    session_type = detect_session_type()
    missing = list(MISSING_DEPS) + list(x11.missing_libs)
    x11_connected = x11.ensure_connected()
    is_enabled, dbus_err = _check_a11y_bus_enabled()

    atspi_ok = Atspi is not None and dbus_err is None
    ax_granted = bool(atspi_ok and is_enabled is True)

    if Atspi is None:
        ax_note = f"Missing Python AT-SPI bindings ({', '.join(MISSING_DEPS)}). Install with: {APT_INSTALL_CMD}"
    elif dbus_err is not None:
        ax_note = f"AT-SPI session bus (org.a11y.Bus) is not reachable: {dbus_err}. Ensure at-spi2-core is installed and a D-Bus session is running."
    elif is_enabled is False:
        ax_note = (
            "AT-SPI org.a11y.Status IsEnabled is false. Enable desktop accessibility with: "
            "gsettings set org.gnome.desktop.interface toolkit-accessibility true "
            "(or set org.a11y.Status.IsEnabled=true on the session D-Bus)."
        )
    else:
        ax_note = "AT-SPI org.a11y.Status IsEnabled is true."

    is_wayland = session_type == "wayland"
    x11_full = x11_connected and x11.libxtst is not None and not is_wayland
    capabilities: dict[str, Any] = {
        "sessionType": session_type,
        "accessibilityTree": atspi_ok,
        "textInput": atspi_ok,
        "appDiscovery": True,
        "windowManagement": x11_full,
        "keyboardAndPointer": x11_full,
        "screenshot": x11_connected and not is_wayland,
    }
    degraded: list[str] = []
    if is_wayland:
        degraded.append(
            "Wayland session detected: X11 window management, XTEST keyboard/pointer input, and X11 screenshots degrade or are unavailable. AT-SPI accessibility tree, actions, text editing, and .desktop app discovery remain available."
        )
    elif not x11_connected:
        degraded.append(
            "No X11 DISPLAY available: window management, keyboard/pointer simulation, and screenshots require an X11 session."
        )
    if x11.missing_libs:
        degraded.append(f"Missing X11 libraries: {', '.join(x11.missing_libs)}. Install with: {APT_INSTALL_CMD}")

    backend_ready = bool(atspi_ok and (x11_full or is_wayland) and not missing)

    result: dict[str, Any] = {
        "backendReady": backend_ready,
        "permissions": {
            "accessibility": {
                "granted": ax_granted,
                "required": True,
                "settingsLocation": "Desktop Settings > Accessibility (org.a11y.Status IsEnabled)",
                "note": ax_note,
            },
        },
        "capabilities": capabilities,
    }
    if missing:
        result["missingDependencies"] = missing
        result["installCommand"] = APT_INSTALL_CMD
    if degraded:
        result["elevationNote"] = " ".join(degraded)
    return result


# ---------------------------------------------------------------------------
# Main NDJSON RPC loop
# ---------------------------------------------------------------------------

def write_json(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def dispatch(method: str, params: dict[str, Any]) -> Any:
    if method == "status":
        return handle_status()
    if method == "list_windows":
        return list_windows(bool(params.get("includeMinimized", True)))
    if method == "read_tree":
        return handle_read_tree(params)
    if method == "find_elements":
        return handle_find_elements(params)
    if method == "read_element":
        return handle_read_element(params)
    if method == "act":
        return handle_act(params)
    if method == "insert_text":
        return handle_insert_text(params)
    if method == "type_text":
        return handle_type_text(params)
    if method == "press_keys":
        return handle_press_keys(params)
    if method == "open":
        return handle_open(params)
    if method == "focus_window":
        return handle_focus_window(params)
    if method == "screenshot":
        return handle_screenshot(params)
    if method == "pointer":
        x11.pointer_action(params)
        return {"ok": True}
    raise HelperError("INVALID_INPUT", f"Unknown method: {method}")


def main() -> None:
    for line in sys.stdin:
        trimmed = line.strip()
        if not trimmed:
            continue
        req_id = 0
        try:
            req = json.loads(trimmed)
            req_id = int(req.get("id", 0))
            method = str(req.get("method") or "")
            params = req.get("params") or {}
            if not isinstance(params, dict):
                params = {}
            data = dispatch(method, params)
            write_json({"id": req_id, "ok": True, "data": data})
        except HelperError as he:
            err_obj: dict[str, Any] = {"code": he.code, "message": he.message}
            if he.hint:
                err_obj["hint"] = he.hint
            if he.settings_location:
                err_obj["settingsLocation"] = he.settings_location
            write_json({"id": req_id, "ok": False, "error": err_obj})
        except Exception as exc:
            write_json(
                {
                    "id": req_id,
                    "ok": False,
                    "error": {"code": "ACTION_FAILED", "message": str(exc)},
                }
            )


if __name__ == "__main__":
    main()
