"""Read and change Xfce's EWMH workspace layout over the local X11 display."""

import ctypes as c
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile
import time


P, I, L, Xid = c.c_void_p, c.c_int, c.c_long, c.c_ulong


class ClientMessage(c.Structure):
    _fields_ = [("type", I), ("serial", Xid), ("send_event", I), ("display", P),
                ("window", Xid), ("message_type", Xid), ("format", I), ("data", L * 5)]


class PropertyEvent(c.Structure):
    _fields_ = [("type", I), ("serial", Xid), ("send_event", I), ("display", P),
                ("window", Xid), ("atom", Xid), ("time", Xid), ("state", I)]


class Event(c.Union):
    _fields_ = [("message", ClientMessage), ("property", PropertyEvent), ("padding", L * 24)]


class Desktop:
    def __init__(self):
        self.x = c.CDLL("libX11.so.6")
        for name, (result, *arguments) in {
            "OpenDisplay": (P, c.c_char_p), "DefaultRootWindow": (Xid, P),
            "InternAtom": (Xid, P, c.c_char_p, I),
            "GetWindowProperty": (I, P, Xid, Xid, L, L, I, Xid, c.POINTER(Xid),
                                  c.POINTER(I), c.POINTER(Xid), c.POINTER(Xid), c.POINTER(P)),
            "ChangeProperty": (I, P, Xid, Xid, Xid, I, I, c.c_char_p, I),
            "SendEvent": (I, P, Xid, I, L, c.POINTER(Event)),
            "SelectInput": (I, P, Xid, L), "NextEvent": (I, P, c.POINTER(Event)),
            "Flush": (I, P), "Free": (I, P),
        }.items():
            function = getattr(self.x, "X" + name)
            function.restype, function.argtypes = result, arguments
        self.display = self.x.XOpenDisplay(None)
        if not self.display:
            raise RuntimeError("Cannot open the X11 display")
        self.root = self.x.XDefaultRootWindow(self.display)
        self.atoms = {}
        state = os.environ.get("AGENTIC_BROWSER_STATE_DIR")
        self.placements_file = Path(state) / "workspaces.json" if state else None
        # Windows may close during enumeration. Treat the missing property as absent.
        self.ignore_x_error = c.CFUNCTYPE(I, P, P)(lambda _display, _event: 0)
        self.x.XSetErrorHandler.argtypes = [type(self.ignore_x_error)]
        self.x.XSetErrorHandler.restype = P
        self.x.XSetErrorHandler(self.ignore_x_error)

    def atom(self, name):
        if name not in self.atoms:
            self.atoms[name] = self.x.XInternAtom(self.display, name.encode(), 0)
        return self.atoms[name]

    def prop(self, window, name):
        kind, size, count, remaining, value = Xid(), I(), Xid(), Xid(), P()
        self.x.XGetWindowProperty(self.display, window, self.atom(name), 0, 8192, 0, 0,
                                  kind, size, count, remaining, value)
        if not value:
            return ()
        try:
            if size.value == 8:
                return c.string_at(value, count.value)
            if size.value == 32:
                return tuple(c.cast(value, c.POINTER(Xid))[:count.value])
            return ()
        finally:
            self.x.XFree(value)

    def send(self, name, window, *values):
        message = Event()
        message.message = ClientMessage(33, 0, 1, self.display, window, self.atom(name), 32, (L * 5)(*values))
        self.x.XSendEvent(self.display, self.root, 0, (1 << 19) | (1 << 20), c.byref(message))
        self.x.XFlush(self.display)

    def wait_for(self, predicate, error):
        for _ in range(60):
            result = predicate()
            if result is not None:
                return result
            time.sleep(0.05)
        raise RuntimeError(error)

    def windows(self):
        return self.prop(self.root, "_NET_CLIENT_LIST")

    def workspace(self, window):
        return next(iter(self.prop(window, "_NET_WM_DESKTOP")), -1)

    def count(self):
        return next(iter(self.prop(self.root, "_NET_NUMBER_OF_DESKTOPS")), 0)

    def active(self):
        return next(iter(self.prop(self.root, "_NET_CURRENT_DESKTOP")), -1)

    def resize(self, count):
        self.send("_NET_NUMBER_OF_DESKTOPS", self.root, count)
        self.wait_for(lambda: True if self.count() == count else None, "Xfce did not resize the workspace list")

    def names(self):
        labels = self.prop(self.root, "_NET_DESKTOP_NAMES")
        saved = labels.split(b"\0") if labels else []
        return [saved[i] if i < len(saved) and saved[i] else f"Workspace {i + 1}".encode()
                for i in range(self.count())]

    def set_names(self, labels):
        data = b"\0".join(labels) + b"\0"
        self.x.XChangeProperty(self.display, self.root, self.atom("_NET_DESKTOP_NAMES"),
                               self.atom("UTF8_STRING"), 8, 0, data, len(data))
        self.x.XFlush(self.display)

    def move(self, window, index):
        if self.workspace(window) != index:
            self.send("_NET_WM_DESKTOP", window, index, 2)

    def window_pid(self, window):
        return next(iter(self.prop(window, "_NET_WM_PID")), None)

    def placements(self):
        if self.placements_file:
            try:
                return json.loads(self.placements_file.read_text())
            except FileNotFoundError:
                pass
        return {}

    def save_placements(self, placements):
        if self.placements_file:
            with NamedTemporaryFile(mode="w", dir=self.placements_file.parent,
                                    prefix=".workspaces-", delete=False) as handle:
                json.dump(placements, handle)
            os.replace(handle.name, self.placements_file)

    def remember(self, window, index):
        pid = self.window_pid(window)
        if pid is not None:
            placements = self.placements()
            placements[str(window)] = {"pid": pid, "workspace": index}
            self.save_placements(placements)

    def align(self, prune=True):
        placements = self.placements()
        windows = set(self.windows())
        active = {}
        count = self.count()
        for key, placement in placements.items():
            window = int(key)
            index = placement["workspace"]
            if window in windows and 0 <= index < count and self.window_pid(window) == placement["pid"]:
                self.move(window, index)
                active[key] = placement
        if prune and active != placements:
            self.save_placements(active)

    def watch(self):
        property_mask = 1 << 22
        clients = self.atom("_NET_CLIENT_LIST")
        active = self.atom("_NET_CURRENT_DESKTOP")
        workspace = self.atom("_NET_WM_DESKTOP")
        self.x.XSelectInput(self.display, self.root, property_mask)

        def watch_clients():
            for window in self.windows():
                self.x.XSelectInput(self.display, window, property_mask)

        event = Event()
        watch_clients()
        self.align(prune=False)
        print("refresh", flush=True)
        while True:
            self.x.XNextEvent(self.display, event)
            prop = event.property
            if prop.type != 28:
                continue
            if prop.window == self.root and prop.atom in (clients, active):
                if prop.atom == clients:
                    watch_clients()
                print("refresh", flush=True)
            elif prop.atom == workspace:
                self.align(prune=False)

    def sync(self, pins, allocated):
        floor = len(pins) + 1
        if self.count() < floor:
            self.resize(floor)
        instances = {}
        for index, pin in enumerate(pins, 1):
            labels = self.names()
            label = pin["label"].encode()
            if labels[index] != label:
                labels[index] = label
                self.set_names(labels)
                # Xfwm persists a name change per property event. Let it
                # publish the updated list before changing the next name.
                time.sleep(0.12)
            instances.update((instance.encode(), index) for instance in pin["instances"])
        present = set()
        for window in self.windows():
            window_class = self.prop(window, "WM_CLASS")
            index = instances.get(window_class.split(b"\0", 1)[0]) if window_class else None
            if index is not None:
                self.move(window, index)
                present.add(index)

        keep = {self.workspace(window) for window in self.windows()} | set(allocated) | {self.active()}
        labels = self.names()
        count = len(labels)
        while count > floor and count - 1 not in keep and labels[count - 1].startswith(b"Agent - "):
            count -= 1
        if count < len(labels):
            self.resize(count)
        self.align()
        return sorted(present)

    def place(self, data):
        marker = data["marker"].encode()

        def find_window():
            found = [window for window in self.windows() if marker in self.prop(window, "_NET_WM_NAME")]
            return found[0] if len(found) == 1 else None

        window = self.wait_for(find_window, "Chrome did not expose the new window title")
        if self.count() < data["floor"]:
            self.resize(data["floor"])
        labels = self.names()
        index = data["workspace"]
        if index is None:
            busy = {self.workspace(item) for item in self.windows()} | set(data["allocated"])
            index = next((i for i in range(data["floor"], len(labels)) if i not in busy
                          and labels[i].startswith(b"Agent - ")), len(labels))
        if index >= len(labels):
            self.resize(index + 1)
            labels = self.names()
        labels[index] = data["label"].encode()
        self.set_names(labels)
        self.move(window, index)
        self.wait_for(lambda: True if self.workspace(window) == index else None, "Xfce did not move the Chrome window")
        self.remember(window, index)
        return index

    def show(self, index):
        if not 0 <= index < self.count():
            raise RuntimeError("Workspace unavailable")
        self.align()
        self.send("_NET_CURRENT_DESKTOP", self.root, index, 0)
        self.wait_for(lambda: True if self.active() == index else None, "Xfce did not activate the workspace")


def main():
    action = sys.argv[1]
    desktop = Desktop()
    if action == "watch":
        desktop.watch()
        return
    data = json.load(sys.stdin)
    if action == "sync":
        result = desktop.sync(data["pins"], data["allocated"])
    elif action == "place":
        result = desktop.place(data)
    elif action == "show":
        result = desktop.show(data["index"])
    else:
        raise ValueError("Invalid workspace operation")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
