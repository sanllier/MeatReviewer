#!/usr/bin/env python3
"""Run a command inside a pseudo-terminal, mirror it to the MeatReviewer server.

The user's terminal stays the primary interface: keystrokes go to the program and its output comes back
unchanged. In parallel the raw output stream is sent to the local MeatReviewer server (which shows it in the
browser) and input coming from the browser is written into the same PTY.

Usage: ptyhost.py --server-info <path to server.json> -- <command> [args...]

Bridge protocol (newline-delimited JSON over TCP to 127.0.0.1:<termPort>):
  -> {"t": "hello", "token", "key", "pid", "cols", "rows", "cwd", "cmd"}
  -> {"t": "out", "d": <base64>}          program output (first one after hello replays recent output)
  -> {"t": "size", "cols", "rows"}
  -> {"t": "exit", "code"}
  <- {"t": "in", "d": <base64>}           bytes to type into the program
"""

import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import socket
import struct
import sys
import termios
import time
import tty
import uuid

REPLAY_LIMIT = 2 * 1024 * 1024      # output kept locally to replay after (re)connecting
SEND_LIMIT = 8 * 1024 * 1024        # pending bytes to the server before giving up on that connection
RECONNECT_SECONDS = 2.0


def window_size(fd):
    try:
        rows, cols, _, _ = struct.unpack('HHHH', fcntl.ioctl(fd, termios.TIOCGWINSZ, b'\0' * 8))
        if rows and cols:
            return cols, rows
    except OSError:
        pass
    # No terminal (tests, pipes): MEATREVIEW_PTY_SIZE=COLSxROWS, else a sane default.
    try:
        cols, rows = (int(v) for v in os.environ.get('MEATREVIEW_PTY_SIZE', '').split('x'))
        return cols, rows
    except ValueError:
        return 100, 30


def set_window_size(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    except OSError:
        pass


def write_all(fd, data):
    while data:
        try:
            n = os.write(fd, data)
        except InterruptedError:
            continue
        except BlockingIOError:
            select.select([], [fd], [], 1.0)
            continue
        data = data[n:]


class Bridge:
    """Best-effort, non-blocking link to the server; the terminal never waits for it."""

    def __init__(self, info_path, key, cmd):
        self.info_path = info_path
        self.key = key
        self.cmd = cmd
        self.sock = None
        self.out = bytearray()
        self.inbuf = bytearray()
        self.next_attempt = 0.0

    def connect(self, cols, rows, replay):
        if self.sock or time.monotonic() < self.next_attempt:
            return
        self.next_attempt = time.monotonic() + RECONNECT_SECONDS
        try:
            with open(self.info_path) as f:
                info = json.load(f)
            port, token = info['termPort'], info['token']
            sock = socket.create_connection(('127.0.0.1', port), timeout=0.5)
        except (OSError, ValueError, KeyError):
            return
        sock.setblocking(False)
        self.sock = sock
        self.out = bytearray()
        self.inbuf = bytearray()
        self.send({'t': 'hello', 'token': token, 'key': self.key, 'pid': os.getpid(),
                   'cols': cols, 'rows': rows, 'cwd': os.getcwd(), 'cmd': self.cmd})
        if replay:
            self.send({'t': 'out', 'd': base64.b64encode(bytes(replay)).decode(), 'replay': True})

    def send(self, msg):
        if not self.sock:
            return
        self.out += (json.dumps(msg) + '\n').encode()
        if len(self.out) > SEND_LIMIT:
            self.close()

    def flush(self):
        if not self.sock or not self.out:
            return
        try:
            n = self.sock.send(self.out)
            del self.out[:n]
        except BlockingIOError:
            pass
        except OSError:
            self.close()

    def read_messages(self):
        try:
            data = self.sock.recv(65536)
        except BlockingIOError:
            return []
        except OSError:
            data = b''
        if not data:
            self.close()
            return []
        self.inbuf += data
        messages = []
        while b'\n' in self.inbuf:
            line, _, rest = self.inbuf.partition(b'\n')
            self.inbuf = bytearray(rest)
            try:
                messages.append(json.loads(line))
            except ValueError:
                pass
        return messages

    def close(self):
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = None
        self.out = bytearray()


def main():
    argv = sys.argv[1:]
    if '--' not in argv or argv[0] != '--server-info':
        sys.stderr.write('usage: ptyhost.py --server-info <server.json> -- <command> [args...]\n')
        return 2
    info_path = argv[1]
    cmd = argv[argv.index('--') + 1:]
    if not cmd:
        sys.stderr.write('ptyhost.py: no command given\n')
        return 2

    stdin_fd, stdout_fd = sys.stdin.fileno(), sys.stdout.fileno()
    interactive = os.isatty(stdin_fd)
    cols, rows = window_size(stdin_fd if interactive else stdout_fd)

    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(cmd[0], cmd)
        except OSError as err:
            sys.stderr.write(f'ptyhost.py: cannot run {cmd[0]}: {err}\n')
            os._exit(127)
    set_window_size(master, cols, rows)

    saved_tty = None
    if interactive:
        saved_tty = termios.tcgetattr(stdin_fd)
        tty.setraw(stdin_fd)

    resized = [False]
    signal.signal(signal.SIGWINCH, lambda *_: resized.__setitem__(0, True))

    bridge = Bridge(info_path, uuid.uuid4().hex, cmd)
    replay = bytearray()
    stdin_open = True
    exit_code = 0
    try:
        while True:
            if resized[0] and interactive:
                resized[0] = False
                cols, rows = window_size(stdin_fd)
                set_window_size(master, cols, rows)
                bridge.send({'t': 'size', 'cols': cols, 'rows': rows})
            bridge.connect(cols, rows, replay)

            readers = [master] + ([stdin_fd] if stdin_open else []) + ([bridge.sock] if bridge.sock else [])
            writers = [bridge.sock] if bridge.sock and bridge.out else []
            try:
                ready, writable, _ = select.select(readers, writers, [], RECONNECT_SECONDS)
            except InterruptedError:
                continue

            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError as err:
                    if err.errno != errno.EIO:
                        raise
                    data = b''
                if not data:
                    break
                write_all(stdout_fd, data)
                replay += data
                if len(replay) > REPLAY_LIMIT:
                    del replay[:len(replay) - REPLAY_LIMIT]
                bridge.send({'t': 'out', 'd': base64.b64encode(data).decode()})

            if stdin_open and stdin_fd in ready:
                data = os.read(stdin_fd, 65536)
                if data:
                    write_all(master, data)
                else:
                    stdin_open = False

            if bridge.sock and bridge.sock in ready:
                for msg in bridge.read_messages():
                    if msg.get('t') == 'in':
                        write_all(master, base64.b64decode(msg.get('d', '')))

            if bridge.sock and bridge.sock in writable:
                bridge.flush()
            elif bridge.out:
                bridge.flush()
    finally:
        if saved_tty is not None:
            termios.tcsetattr(stdin_fd, termios.TCSAFLUSH, saved_tty)
        _, status = os.waitpid(pid, 0)
        exit_code = os.waitstatus_to_exitcode(status)
        bridge.send({'t': 'exit', 'code': exit_code})
        if bridge.sock:
            bridge.sock.setblocking(True)
            try:
                bridge.sock.sendall(bridge.out)
            except OSError:
                pass
        bridge.close()
    return exit_code if exit_code >= 0 else 128 - exit_code


if __name__ == '__main__':
    sys.exit(main())
