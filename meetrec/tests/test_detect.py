import json
import unittest
from unittest import mock

from meetrec.detect import (
    DEFAULT_APPS,
    Graph,
    Node,
    find_meeting,
    match_app,
    parse_apps,
    parse_dump,
    run_pw_dump,
)


def node(obj_id, media_class, *, name="", app_name="", binary="", pid=None, state=""):
    return {
        "id": obj_id,
        "type": "PipeWire:Interface:Node",
        "info": {
            "state": state,
            "props": {
                "media.class": media_class,
                "node.name": name,
                "application.name": app_name,
                "application.process.binary": binary,
                "application.process.id": pid,
            },
        },
    }


def link(obj_id, out, inp):
    return {
        "id": obj_id,
        "type": "PipeWire:Interface:Link",
        "info": {"output-node-id": out, "input-node-id": inp, "state": "linked"},
    }


def metadata_default(sink_value, source_value):
    return {
        "type": "PipeWire:Interface:Metadata",
        "props": {"metadata.name": "default"},
        "metadata": [
            {"subject": 0, "key": "default.audio.sink", "type": "Spa:String:JSON", "value": sink_value},
            {"subject": 0, "key": "default.audio.source", "type": "Spa:String:JSON", "value": source_value},
        ],
    }


class ParseAppsTests(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(parse_apps(" Zoom, ,chrome "), ("zoom", "chrome"))

    def test_empty_string(self):
        self.assertEqual(parse_apps(""), DEFAULT_APPS)

    def test_none(self):
        self.assertEqual(parse_apps(None), DEFAULT_APPS)

    def test_only_separators(self):
        self.assertEqual(parse_apps(" , "), DEFAULT_APPS)


class ParseDumpTests(unittest.TestCase):
    def test_defaults_dict_value(self):
        dump = [metadata_default({"name": "sink.a"}, {"name": "src.a"})]
        graph = parse_dump(dump)
        self.assertEqual(graph.default_sink, "sink.a")
        self.assertEqual(graph.default_source, "src.a")

    def test_defaults_json_string_value(self):
        dump = [metadata_default(json.dumps({"name": "sink.b"}), json.dumps({"name": "src.b"}))]
        graph = parse_dump(dump)
        self.assertEqual(graph.default_sink, "sink.b")
        self.assertEqual(graph.default_source, "src.b")

    def test_decoy_keys_and_other_metadata(self):
        dump = [
            {
                "type": "PipeWire:Interface:Metadata",
                "props": {"metadata.name": "default"},
                "metadata": [
                    {"key": "default.configured.audio.sink", "value": {"name": "WRONG"}},
                    {"key": "default.audio.sink", "value": {"name": "sink.ok"}},
                    {"key": "default.video.source", "value": {"name": "WRONG"}},
                ],
            },
            {
                "type": "PipeWire:Interface:Metadata",
                "props": {"metadata.name": "settings"},
                "metadata": [
                    {"key": "default.audio.sink", "value": {"name": "WRONG"}},
                    {"key": "default.audio.source", "value": {"name": "WRONG"}},
                ],
            },
        ]
        graph = parse_dump(dump)
        self.assertEqual(graph.default_sink, "sink.ok")
        self.assertIsNone(graph.default_source)

    def test_null_info_and_missing_props(self):
        dump = [
            {"id": 1, "type": "PipeWire:Interface:Node", "info": None},
            {"id": 2, "type": "PipeWire:Interface:Node", "info": {"state": "idle"}},
            {"id": 3, "type": "PipeWire:Interface:Link", "info": None},
        ]
        graph = parse_dump(dump)
        self.assertEqual(set(graph.nodes), {1, 2})
        self.assertEqual(graph.nodes[1].media_class, "")
        self.assertEqual(graph.links, [])

    def test_non_list_raises(self):
        with self.assertRaises(ValueError):
            parse_dump("x")

    def test_link_missing_id_ignored(self):
        dump = [
            {"id": 9, "type": "PipeWire:Interface:Link", "info": {"output-node-id": 1}},
            {"id": 10, "type": "PipeWire:Interface:Link", "info": {"input-node-id": 2}},
        ]
        graph = parse_dump(dump)
        self.assertEqual(graph.links, [])

    def test_string_ids_coerced(self):
        dump = [
            node("78", "Audio/Sink", name="s"),
            link("90", "72", "74"),
        ]
        graph = parse_dump(dump)
        self.assertIn(78, graph.nodes)
        self.assertEqual(graph.links, [(72, 74)])

    def test_other_types_ignored(self):
        dump = [{"type": "PipeWire:Interface:Core", "id": 1}]
        graph = parse_dump(dump)
        self.assertEqual(graph.nodes, {})
        self.assertEqual(graph.links, [])


class MatchAppTests(unittest.TestCase):
    def test_binary_match(self):
        n = Node(1, "Stream/Input/Audio", "", "", "zoom", None, "running")
        self.assertEqual(match_app(n, DEFAULT_APPS), "zoom")

    def test_app_name_match(self):
        n = Node(1, "Stream/Input/Audio", "", "Google Chrome", "", None, "running")
        self.assertEqual(match_app(n, DEFAULT_APPS), "chrome")

    def test_no_match(self):
        n = Node(1, "Stream/Input/Audio", "", "spotify", "spotify", None, "running")
        self.assertIsNone(match_app(n, DEFAULT_APPS))


class FindMeetingTests(unittest.TestCase):
    def test_no_streams(self):
        graph = parse_dump([node(1, "Audio/Sink", name="s")])
        self.assertIsNone(find_meeting(graph, DEFAULT_APPS))

    def test_internal_stream_not_counted(self):
        graph = parse_dump([node(1, "Stream/Input/Audio/Internal", binary="zoom")])
        self.assertIsNone(find_meeting(graph, DEFAULT_APPS))

    def test_zoom_linked(self):
        dump = [
            node(10, "Audio/Source", name="alsa_input.scarlett"),
            node(20, "Stream/Input/Audio", binary="zoom", pid=100, state="running"),
            node(30, "Stream/Output/Audio", binary="zoom", pid=100, state="running"),
            node(40, "Audio/Sink", name="alsa_output.arctis"),
            link(50, 10, 20),
            link(60, 30, 40),
        ]
        graph = parse_dump(dump)
        m = find_meeting(graph, DEFAULT_APPS)
        self.assertIsNotNone(m)
        self.assertEqual(m.app, "zoom")
        self.assertEqual(m.stream.id, 20)
        self.assertEqual(m.source, "alsa_input.scarlett")
        self.assertEqual(m.sink, "alsa_output.arctis")

    def test_chrome_falls_back_to_defaults(self):
        dump = [
            node(20, "Stream/Input/Audio", binary="chrome", pid=7, state="running"),
            metadata_default({"name": "def.sink"}, {"name": "def.src"}),
        ]
        graph = parse_dump(dump)
        m = find_meeting(graph, DEFAULT_APPS)
        self.assertEqual(m.source, "def.src")
        self.assertEqual(m.sink, "def.sink")

    def test_discord_default_vs_custom(self):
        dump = [node(20, "Stream/Input/Audio", binary="Discord", pid=5, state="running")]
        graph = parse_dump(dump)
        self.assertIsNone(find_meeting(graph, DEFAULT_APPS))
        m = find_meeting(graph, parse_apps("discord"))
        self.assertEqual(m.app, "discord")

    def test_lowest_id_wins(self):
        dump = [
            node(30, "Stream/Input/Audio", binary="zoom", pid=1, state="running"),
            node(20, "Stream/Input/Audio", binary="zoom", pid=1, state="running"),
        ]
        graph = parse_dump(dump)
        m = find_meeting(graph, DEFAULT_APPS)
        self.assertEqual(m.stream.id, 20)

    def test_error_state_skipped(self):
        dump = [node(20, "Stream/Input/Audio", binary="zoom", pid=1, state="error")]
        graph = parse_dump(dump)
        self.assertIsNone(find_meeting(graph, DEFAULT_APPS))

    def test_idle_state_matches(self):
        dump = [node(20, "Stream/Input/Audio", binary="zoom", pid=1, state="idle")]
        graph = parse_dump(dump)
        m = find_meeting(graph, DEFAULT_APPS)
        self.assertIsNotNone(m)
        self.assertEqual(m.stream.id, 20)

    def test_output_link_to_non_sink_falls_back(self):
        dump = [
            node(20, "Stream/Input/Audio", binary="zoom", pid=1, state="running"),
            node(30, "Stream/Output/Audio", binary="zoom", pid=1, state="running"),
            node(40, "Stream/Input/Audio", name="weird"),
            link(50, 30, 40),
            metadata_default({"name": "def.sink"}, {"name": "def.src"}),
        ]
        graph = parse_dump(dump)
        m = find_meeting(graph, DEFAULT_APPS)
        self.assertEqual(m.sink, "def.sink")


class RunPwDumpTests(unittest.TestCase):
    def test_returns_parsed_list(self):
        payload = json.dumps([{"id": 1, "type": "PipeWire:Interface:Core"}])
        with mock.patch("meetrec.detect.subprocess.run") as run:
            run.return_value = mock.Mock(stdout=payload)
            result = run_pw_dump()
        self.assertEqual(result, [{"id": 1, "type": "PipeWire:Interface:Core"}])
        run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
