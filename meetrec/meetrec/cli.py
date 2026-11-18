"""Command line front end: run the daemon, or talk to it over the control socket."""

from __future__ import annotations

import json
import logging
import os
import socket
import sys
import time

from meetrec.daemon import config_from_env, serve, socket_path

SOCKET_TIMEOUT = 10.0
COMMANDS = ("run", "start", "stop", "discard", "status")


def ask(cmd: str, timeout: float = SOCKET_TIMEOUT) -> dict | None:
    try:
        conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.settimeout(timeout)
        conn.connect(str(socket_path()))
    except (OSError, ValueError):
        return None
    try:
        conn.sendall((json.dumps({"cmd": cmd}) + "\n").encode("utf-8"))
        line = conn.makefile("rb").readline()
    except OSError:
        return None
    finally:
        try:
            conn.close()
        except OSError:
            pass
    if not line:
        return None
    try:
        reply = json.loads(line.decode("utf-8"))
    except ValueError:
        return None
    return reply if isinstance(reply, dict) else None


def format_reply(reply: dict) -> str:
    if reply.get("state") == "recording":
        since = reply.get("since")
        stamp = "?"
        if isinstance(since, (int, float)):
            stamp = time.strftime("%H:%M", time.localtime(since / 1000))
        return (
            f"recording {reply.get('id')} "
            f"({reply.get('app')}, {reply.get('trigger')}) since {stamp}"
        )
    if reply.get("state") == "idle":
        return "idle"
    return str(reply.get("error") or "error")


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] not in COMMANDS:
        print("usage: python3 -m meetrec run|start|stop|discard|status", file=sys.stderr)
        return 2
    if args[0] == "run":
        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
        serve(config_from_env(os.environ))
        return 0
    reply = ask(args[0])
    if reply is None:
        print("meetrec is not running")
        return 1
    if not reply.get("ok"):
        print(format_reply(reply))
        return 1
    print(format_reply(reply))
    return 0
