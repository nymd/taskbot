"""Parse PipeWire graph and detect an active meeting app using the mic."""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass

DEFAULT_APPS = ("zoom", "chrome", "chromium", "firefox", "brave")


@dataclass(frozen=True)
class Node:
    id: int
    media_class: str
    name: str
    app_name: str
    binary: str
    pid: int | None
    state: str


@dataclass(frozen=True)
class Graph:
    nodes: dict[int, Node]
    links: list[tuple[int, int]]
    default_sink: str | None
    default_source: str | None


@dataclass(frozen=True)
class Meeting:
    app: str
    stream: Node
    source: str | None
    sink: str | None


def parse_apps(value: str | None) -> tuple[str, ...]:
    if not value:
        return DEFAULT_APPS
    tokens = tuple(t for t in (s.strip().lower() for s in value.split(",")) if t)
    return tokens or DEFAULT_APPS


def _extract_name(value: object) -> str | None:
    if isinstance(value, dict):
        name = value.get("name")
        return name if isinstance(name, str) else None
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (ValueError, TypeError):
            return None
        if isinstance(parsed, dict):
            name = parsed.get("name")
            return name if isinstance(name, str) else None
    return None


def _as_int(value: object) -> int | None:
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def parse_dump(dump: list) -> Graph:
    if not isinstance(dump, list):
        raise ValueError("dump must be a list")
    nodes: dict[int, Node] = {}
    links: list[tuple[int, int]] = []
    default_sink: str | None = None
    default_source: str | None = None
    for obj in dump:
        if not isinstance(obj, dict):
            continue
        obj_type = obj.get("type")
        if obj_type == "PipeWire:Interface:Node":
            nid = _as_int(obj.get("id"))
            if nid is None:
                continue
            info = obj.get("info") or {}
            props = info.get("props") or {}
            nodes[nid] = Node(
                id=nid,
                media_class=props.get("media.class") or "",
                name=props.get("node.name") or "",
                app_name=props.get("application.name") or "",
                binary=props.get("application.process.binary") or "",
                pid=_as_int(props.get("application.process.id")),
                state=info.get("state") or "",
            )
        elif obj_type == "PipeWire:Interface:Link":
            info = obj.get("info") or {}
            out = _as_int(info.get("output-node-id"))
            inp = _as_int(info.get("input-node-id"))
            if out is None or inp is None:
                continue
            links.append((out, inp))
        elif obj_type == "PipeWire:Interface:Metadata":
            props = obj.get("props") or {}
            if props.get("metadata.name") != "default":
                continue
            for entry in obj.get("metadata") or []:
                if not isinstance(entry, dict):
                    continue
                key = entry.get("key")
                if key == "default.audio.sink":
                    default_sink = _extract_name(entry.get("value"))
                elif key == "default.audio.source":
                    default_source = _extract_name(entry.get("value"))
    return Graph(
        nodes=nodes,
        links=links,
        default_sink=default_sink,
        default_source=default_source,
    )


def match_app(node: Node, apps: tuple[str, ...]) -> str | None:
    binary = node.binary.lower()
    app_name = node.app_name.lower()
    for token in apps:
        if token in binary or token in app_name:
            return token
    return None


def find_meeting(graph: Graph, apps: tuple[str, ...]) -> Meeting | None:
    candidates: list[tuple[int, str, Node]] = []
    for node in graph.nodes.values():
        if node.media_class != "Stream/Input/Audio":
            continue
        if node.state == "error":
            continue
        token = match_app(node, apps)
        if token is None:
            continue
        candidates.append((node.id, token, node))
    if not candidates:
        return None
    candidates.sort(key=lambda c: c[0])
    _, token, stream = candidates[0]

    source = graph.default_source
    for out, inp in graph.links:
        if inp == stream.id:
            src = graph.nodes.get(out)
            if src is not None and src.media_class == "Audio/Source":
                source = src.name
                break

    sink = graph.default_sink
    out_streams: list[Node] = []
    for node in graph.nodes.values():
        if node.media_class != "Stream/Output/Audio":
            continue
        otoken = match_app(node, apps)
        if otoken is None:
            continue
        if stream.pid is not None and node.pid is not None:
            if node.pid != stream.pid:
                continue
        elif otoken != token:
            continue
        out_streams.append(node)
    out_streams.sort(key=lambda n: n.id)
    for out_node in out_streams:
        for out, inp in graph.links:
            if out == out_node.id:
                snk = graph.nodes.get(inp)
                if snk is not None and snk.media_class == "Audio/Sink":
                    sink = snk.name
                    break
        else:
            continue
        break

    return Meeting(app=token, stream=stream, source=source, sink=sink)


def run_pw_dump(timeout: float = 5.0) -> list:
    result = subprocess.run(
        ["pw-dump"],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=True,
    )
    return json.loads(result.stdout)
