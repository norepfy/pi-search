"""Run python3 bench/menu.py after npm ci. Requires Pi and a Unix PTY."""
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import subprocess
import tempfile
import time

root = Path(__file__).resolve().parents[1]


def run(folder):
    ext = folder / "extension"
    agent = folder / "agent"
    agent.mkdir()
    ext.mkdir()
    (ext / "node_modules").symlink_to(root / "node_modules")
    shutil.copytree(root / "src", ext / "src")
    shutil.copy(root / "package.json", ext)
    # Warm Pi's module cache with the release before menuRows was introduced.
    for name in ("index.ts", "src/settings.mjs"):
        (ext / name).write_bytes(subprocess.check_output(["git", "show", "c4ed9d5:" + name], cwd=root))

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(folder)
        env = dict(HOME=str(folder), PATH=os.environ["PATH"], TERM="xterm-256color", LANG="en_US.UTF-8",
                   PI_CODING_AGENT_DIR=str(agent), EXA_API_KEY="placeholder", PI_OFFLINE="1")
        os.execvpe("pi", ["pi", "-ne", "-e", str(ext / "index.ts"), "--offline", "--no-session",
                         "--no-mcp", "-ns", "-np", "-nc"], env)

    def expect(marker, keys=b""):
        os.write(fd, keys)
        end = time.monotonic() + 8
        data = b""
        while time.monotonic() < end:
            if not select.select([fd], [], [], max(0, end - time.monotonic()))[0]:
                break
            data += os.read(fd, 65536)
            plain = re.sub(rb"\x1b\[[0-9;:?<>]*[ -/]*[@-~]", b"", data).decode(errors="replace")
            if marker in plain:
                return plain
            if "uncaughtException" in plain:
                break
        raise AssertionError(f"Pi did not render {marker!r}: {data[-800:]!r}")

    def command(name, marker):
        os.write(fd, name.encode())
        time.sleep(0.15)
        return expect(marker, b"\r")

    try:
        import termios
        termios.tcsetwinsize(fd, (42, 132))
        expect("docs/models.md")
        shutil.copy(root / "index.ts", ext)
        shutil.copy(root / "src/settings.mjs", ext / "src")
        command("/reload", "Reloaded keybindings")
        menu = command("/scoped-search", "Esc Cancel")
        assert menu.index("[1] Exa MCP") < menu.index("[ ] Exa Lite") < menu.index("[ ] Keenable API")
        assert "j/k Select" in menu and "J/K Reorder" in menu
        expect("› [2] Parallel MCP", b"j")
        expect("› [1] Exa MCP", b"k")
        expect("› [2] Parallel MCP", b"\x1b[B")
        expect("› [1] Exa MCP", b"\x1b[A")
        expect("› [2] Exa MCP", b"J")
        expect("› [1] Exa MCP", b"K")
        expect("› [2] Exa MCP", b"\x1b[1;2B")
        expect("› [1] Exa MCP", b"\x1b[1;2A")
        expect("› [2] Exa MCP", b"J")
        expect("Local PDF (HTTP): On", b"\t")
        expect("Local PDF (HTTP): Off", b"p")
        expect("› [2] HTTP", b"\x1b[1;2B")
        expect("Saved:", b"\r")
        path = agent / "pi-search.json"
        saved = json.loads(path.read_text())
        assert saved["search"] == ["parallel-mcp", "exa-mcp", "keenable"]
        assert saved["read"] == ["jina", "http", "keenable"]
        assert saved["localPdf"] is False
        assert "[1] Parallel MCP" in command("/scoped-search", "Esc Cancel")
        expect("› [2] Parallel MCP", b"J")
        expect("Local PDF (HTTP): Off", b"\t")
        expect("Local PDF (HTTP): On", b"p")
        os.write(fd, b"\x1b")
        time.sleep(0.35)
        assert json.loads(path.read_text()) == saved
        print("PASS: Pi reload, selection and Shift reorder, save, reopen and cancel")
    finally:
        os.close(fd)
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)


with tempfile.TemporaryDirectory() as tmp:
    run(Path(tmp))
