#!/usr/bin/env python3
"""Minimal POSIX PTY bridge for Node.js using Python stdlib only.

FD 0: raw bytes -> PTY master
FD 1: raw bytes <- PTY master
FD 3: JSON lines for control messages ({"type":"resize","cols":120,"rows":36})
"""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_winsize(fd: int, cols: int, rows: int) -> None:
    cols = max(10, min(500, int(cols)))
    rows = max(4, min(200, int(rows)))
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def main() -> int:
    if len(sys.argv) < 4:
        sys.stderr.write("Usage: pty_bridge.py <cols> <rows> <cmd> [args...]\n")
        return 2

    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    cmd = sys.argv[3:]

    pid, master_fd = pty.fork()
    if pid == 0:
        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        os.execvpe(cmd[0], cmd, env)
        return 127

    set_winsize(master_fd, cols, rows)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    ctrl_fd = 3
    has_ctrl = True
    try:
        os.fstat(ctrl_fd)
    except OSError:
        has_ctrl = False

    ctrl_buf = b""
    watch_fds = [master_fd, stdin_fd] + ([ctrl_fd] if has_ctrl else [])

    def cleanup(_signum, _frame):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)

    try:
        while watch_fds:
            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.25)
            except InterruptedError:
                continue

            if master_fd in readable:
                try:
                    data = os.read(master_fd, 16384)
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        data = b""
                    else:
                        raise
                if not data:
                    break
                os.write(stdout_fd, data)

            if stdin_fd in readable:
                data = os.read(stdin_fd, 16384)
                if not data:
                    break
                os.write(master_fd, data)

            if has_ctrl and ctrl_fd in readable:
                chunk = os.read(ctrl_fd, 4096)
                if not chunk:
                    watch_fds.remove(ctrl_fd)
                    has_ctrl = False
                else:
                    ctrl_buf += chunk
                    while b"\n" in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b"\n", 1)
                        try:
                            msg = json.loads(line.decode("utf-8"))
                            if msg.get("type") == "resize":
                                set_winsize(master_fd, msg.get("cols", cols), msg.get("rows", rows))
                        except Exception:
                            pass

            done_pid, status = os.waitpid(pid, os.WNOHANG)
            if done_pid == pid:
                # Drain any remaining PTY output
                while True:
                    try:
                        r, _, _ = select.select([master_fd], [], [], 0.02)
                        if not r:
                            break
                        tail = os.read(master_fd, 16384)
                        if not tail:
                            break
                        os.write(stdout_fd, tail)
                    except OSError:
                        break
                return os.waitstatus_to_exitcode(status)
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass

    return 0


if __name__ == "__main__":
    sys.exit(main())
