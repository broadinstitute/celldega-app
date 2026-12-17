"""The Clerk host, with Celldega's own workflow and stand-ins for the views and
the model. Run with a Python environment containing the pinned celldega.

Nothing here calls Claude, Enrichr or PubMed.
"""
from collections import deque
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "clerk_host", Path(__file__).parents[1] / "python/clerk_host.py"
)
host_module = importlib.util.module_from_spec(spec)
sys.modules["clerk_host"] = host_module
spec.loader.exec_module(host_module)


def actions(block: dict, text: str = "") -> str:
    return f"{text}\n\n```celldega-actions\n{json.dumps(block)}\n```"


class Views:
    """The window's views: what they show, and what they were asked."""

    def __init__(self):
        self.asked = []
        self.landscape = {
            "kind": "landscape",
            "space": "spatial",
            "view_state": {"target": [0, 0, 0], "zoom": 1},
            "color_by": "cluster",
            "selected_clusters": [],
            "selected_genes": [],
        }
        self.clusters = ["1", "2", "3"]
        self.fail = {}
        self.captures = 0

    def snapshot(self, widget, args):
        self.captures += 1
        options = args.get("state") or {}
        if widget == "landscape":
            observed = dict(self.landscape)
            if options.get("available"):
                observed["available"] = {
                    "spaces": ["spatial", "umap"],
                    "clusters": {"attribute": "", "names": self.clusters, "total": 3,
                                 "truncated": False},
                }
        else:
            rows = list(dict.fromkeys(["CD3E", "MS4A1", *options.get("extra_rows", [])]))
            observed = {
                "kind": "clustergram",
                "rows": {"names": rows, "added": list(options.get("extra_rows", []))},
                "cols": {"names": ["1", "2", "3"]},
                "cluster_markers": [
                    {"cluster": "2", "genes": [{"name": "MS4A1"}, {"name": "CD79A"}]}
                ] if options.get("markers") else None,
            }
        return {
            "schema": "celldega.view", "version": 2, "kind": widget,
            "state": {"space": "spatial"}, "observed_state": observed,
            "image": {"png": f"{widget}-png-{self.captures}", "thumb": f"{widget}-thumb"},
            "identity": {"cells": 10}, "viewport": {"width": 800, "height": 600},
            "capture": {"state": options},
        }

    def apply_state(self, widget, args):
        changes = args["changes"]
        if widget == "landscape" and "genes" in changes:
            self.landscape = {**self.landscape, "selected_genes": list(changes["genes"])}
        return [f"{key} -> {json.dumps(value)}" for key, value in changes.items()]

    def __call__(self, widget, method, args):
        self.asked.append((widget, method, args))
        if (widget, method) in self.fail:
            raise RuntimeError(self.fail[(widget, method)])
        return getattr(self, method)(widget, args)


class AppChannel:
    """The app's end of the connection: answers the host's requests from
    ``views`` and feeds it the lines in ``incoming``."""

    def __init__(self, views, incoming=()):
        self.views = views
        self.incoming = deque(incoming)
        self.events = []
        self.hang_up_on_request = False
        self.before_reply = []

    def send(self, event):
        event = json.loads(json.dumps(event, default=str))  # as it would travel
        self.events.append(event)
        if event.get("event") != "request":
            return
        if self.hang_up_on_request:
            return
        self.incoming.extend(self.before_reply)
        self.before_reply = []
        try:
            result = self.views(event["widget"], event["method"], event["args"])
            self.incoming.append({"op": "reply", "id": event["id"], "result": result})
        except RuntimeError as exc:
            self.incoming.append({"op": "reply", "id": event["id"], "error": str(exc)})

    def receive(self):
        return self.incoming.popleft() if self.incoming else None

    def of(self, kind):
        return [event for event in self.events if event.get("event") == kind]

    def messages(self, role=None):
        return [
            event["message"] for event in self.of("message")
            if role is None or event["message"].get("role") == role
        ]


class Session:
    opened = []

    def __init__(self):
        self.calls = 0
        self.usage = []
        self.closed = False
        Session.opened.append(self)

    @property
    def started(self):
        return self.calls > 0

    def totals(self, since=0):
        return {"calls": len(self.usage[since:]), "cost_usd": 0.0}

    def close(self):
        self.closed = True


class Model:
    """Stands in for Claude: replies in order, and keeps what it was sent."""

    def __init__(self, *replies):
        self.replies = deque(replies)
        self.calls = []

    def reply(self, how, session, sent):
        self.calls.append((how, sent))
        value = self.replies.popleft()
        if isinstance(value, Exception):
            raise value
        if session is not None:
            session.calls += 1
            session.usage.append({"input_tokens": 1})
        return value

    def ask(self, question, **sent):
        return self.reply("ask", sent.get("session"), {"question": question, **sent})

    def follow_up(self, session, **sent):
        return self.reply("follow_up", session, sent)

    def next_question(self, session, question, **sent):
        return self.reply("next_question", session, {"question": question, **sent})


class Lookups:
    DEFAULT_LIBRARIES = ("CellMarker_2024",)
    cache_dir = None

    def __init__(self):
        self.ran = []

    def enrichr(self, genes, libraries, top=8):
        self.ran.append(("enrichr", list(genes), tuple(libraries)))
        return {lib: [{"name": "B cell", "score": 12.5, "genes": list(genes)[:2]}]
                for lib in libraries}

    def enrichr_link(self, genes):
        return "https://example.org/enrichr"

    def format_enrichr(self, label, results, url=""):
        return f"Enrichr for {label}: " + ", ".join(results)

    def pubmed(self, query):
        self.ran.append(("pubmed", query))
        return [{"pmid": "1", "title": "A paper"}]

    def format_pubmed(self, query, articles):
        return f"PubMed {query}: {len(articles)} found"


def backend(model, lookups=None, *, available=True, logged_in=True):
    """Celldega's own workflow, guide and checks, with the model, the lookups
    and the CLI replaced."""
    real = host_module.load_backend()
    return SimpleNamespace(
        **{**vars(real),
           "ask": model.ask, "follow_up": model.follow_up,
           "next_question": model.next_question, "Session": Session,
           "lookups": lookups or Lookups(),
           "claude_available": lambda: available,
           "claude_auth_status": lambda: {
               "logged_in": logged_in, "auth_method": "claude.ai",
               "subscription_type": "max", "email": "someone@example.org"}}
    )


NAMES = {"rows": ["CD3E", "MS4A1", "CD79A", "EPCAM"], "columns": ["1", "2", "3"]}


def ask(question="What is cluster 2?", turn=1, **fields):
    return {"op": "ask", "id": turn, "conversation": "c1", "question": question,
            "history": [], "views": ["landscape", "clustergram"], "names": NAMES, **fields}


def run(model, *ops, views=None, lookups=None, setup=None, **status):
    """Send the host each of ``ops`` once the one before is dealt with, as the
    app does (it holds a question back while another is answered)."""
    views = views or Views()
    channel = AppChannel(views)
    host = host_module.Host(channel, backend(model, lookups, **status))
    if setup:
        setup(host, channel)
    for op in ops:
        channel.incoming.append(op)
        host.serve()
    return host, channel, views


class AnswerTest(unittest.TestCase):
    def setUp(self):
        Session.opened = []

    def test_a_question_is_sent_with_the_views_and_answered(self):
        model = Model("Cluster 2 expresses MS4A1 and [CD79A], so B cells.")
        host, channel, views = run(model, ask())

        self.assertEqual([(w, m) for w, m, _ in views.asked],
                         [("landscape", "snapshot"), ("clustergram", "snapshot")])
        self.assertEqual(views.asked[0][2], {"state": {"available": True}})
        self.assertEqual(views.asked[1][2]["state"]["rows"], "viewport")

        how, sent = model.calls[0]
        self.assertEqual(how, "ask")
        self.assertEqual(sent["image_b64"], "landscape-png-1")
        # What the Landscape offers guides Clerk's requests; it is not what it shows
        self.assertNotIn("available", sent["landscape_state"])
        self.assertIn("Its clusters (3): 1, 2, 3", sent["actions_help"])
        self.assertIn("Its columns (3", sent["actions_help"])
        self.assertEqual(sent["history"], [])
        self.assertTrue(any("cannot label the Clustergram" in note for note in sent["notes"]))
        self.assertTrue(any("notebooks cannot be drafted" in note for note in sent["notes"]))

        question = channel.of("question")[0]["fields"]
        self.assertEqual(question["evidence"], ["Landscape view", "Clustergram: 2 rows x 3 columns"])
        self.assertEqual(question["image"], "landscape-thumb")
        self.assertEqual(question["clustergram_image"], "clustergram-thumb")
        # A saved view to return to holds its settings, never the image
        self.assertEqual(sorted(question["snapshots"]), ["clustergram", "landscape"])
        self.assertNotIn("image", question["snapshots"]["landscape"])
        self.assertEqual(question["snapshots"]["landscape"]["state"], {"space": "spatial"})

        reply = channel.messages("assistant")[0]
        self.assertEqual(reply["content"], "Cluster 2 expresses MS4A1 and CD79A, so B cells.")
        self.assertEqual(reply["genes"], ["MS4A1", "CD79A"])
        done = channel.of("done")[0]
        self.assertEqual((done["turn"], done["paused"], done["failed"]), (1, False, False))
        self.assertFalse(Session.opened[0].closed)  # kept for the next question

    def test_a_view_that_does_not_answer_is_left_out_with_a_note(self):
        views = Views()
        views.fail[("landscape", "snapshot")] = "The Landscape did not answer in time"
        model = Model("An answer.")
        _, channel, _ = run(model, ask(), views=views)
        sent = model.calls[0][1]
        self.assertIsNone(sent["image_b64"])
        self.assertIsNone(sent["landscape_state"])
        self.assertTrue(any("did not return a screenshot" in note for note in sent["notes"]))
        self.assertEqual(channel.of("question")[0]["fields"]["evidence"][0],
                         "Landscape: no new screenshot")
        self.assertFalse(channel.of("done")[0]["failed"])

    def test_a_window_with_a_landscape_alone(self):
        model = Model("An answer about GENE9.")
        _, channel, views = run(model, ask(views=["landscape"], names={"genes": ["GENE9"]}))
        self.assertEqual([(w, m) for w, m, _ in views.asked], [("landscape", "snapshot")])
        sent = model.calls[0][1]
        self.assertIsNone(sent["clustergram_state"])
        self.assertNotIn("markers", sent["actions_help"].split("pubmed")[0])
        self.assertEqual(channel.messages("assistant")[0]["genes"], ["GENE9"])
        self.assertFalse(any("label the Clustergram" in note for note in sent["notes"]))


class ActionTest(unittest.TestCase):
    def setUp(self):
        Session.opened = []

    def test_a_view_change_is_applied_shown_and_followed_up(self):
        model = Model(
            actions({"landscape": {"genes": ["MS4A1"]}, "continue": True}, "Coloring by it."),
            "MS4A1 marks cluster 2.",
        )
        _, channel, views = run(model, ask())
        applied = [(w, a) for w, m, a in views.asked if m == "apply_state"]
        self.assertEqual(applied, [("landscape", {"changes": {"genes": ["MS4A1"]}})])

        action = channel.messages("action")[0]
        self.assertEqual(action["content"], 'Changed the Landscape: genes -> ["MS4A1"]')
        self.assertEqual(action["genes"], ["MS4A1"])
        shown = channel.messages("view")[0]
        self.assertEqual(shown["image"], "landscape-thumb")
        self.assertEqual(list(shown["snapshots"]), ["landscape"])

        how, sent = model.calls[1]
        self.assertEqual(how, "follow_up")
        # Only what changed goes back: the Landscape, and its new screenshot
        self.assertEqual(sent["landscape_state"]["selected_genes"], ["MS4A1"])
        self.assertNotIn("clustergram_state", sent)
        self.assertEqual(sent["image_b64"], "landscape-png-3")
        self.assertTrue(any("For this question you have so far" in n for n in sent["notes"]))
        self.assertEqual([m["content"] for m in channel.messages("assistant")],
                         ["Coloring by it.", "MS4A1 marks cluster 2."])

    def test_a_cluster_the_landscape_does_not_have_is_refused_and_corrected(self):
        model = Model(actions({"landscape": {"clusters": ["99"]}}), "There is no cluster 99.")
        _, channel, views = run(model, ask())
        self.assertFalse([m for _, m, _ in views.asked if m == "apply_state"])
        error = channel.messages("error")[0]["content"]
        self.assertIn("the Landscape has no cluster 99; its clusters are: 1, 2, 3", error)
        how, sent = model.calls[1]
        self.assertEqual(how, "follow_up")
        self.assertIn("Not carried out: the Landscape has no cluster 99", sent["correction"])
        self.assertIn("Nothing was changed.", sent["correction"])
        self.assertEqual(channel.messages("assistant")[-1]["content"], "There is no cluster 99.")

    def test_a_change_a_view_refuses_is_reported_with_what_did_change(self):
        views = Views()
        views.fail[("landscape", "apply_state")] = "genes not in this dataset: NOPE"
        model = Model(
            actions({"clustergram": {"mode": "heatmap"}, "landscape": {"genes": ["NOPE"]}}),
            "I could not color by NOPE.",
        )
        _, channel, _ = run(model, ask(), views=views)
        self.assertEqual(channel.messages("action")[0]["content"],
                         'Changed the Clustergram: mode -> "heatmap"')
        correction = model.calls[1][1]["correction"]
        self.assertIn("Landscape view change failed: genes not in this dataset: NOPE", correction)
        self.assertIn('Carried out from the same request: the Clustergram: mode -> "heatmap"',
                      correction)
        # The views were read again before Clerk was told
        self.assertEqual([m for _, m, _ in views.asked].count("snapshot"), 4)

    def test_labels_and_unknown_settings_are_refused_before_anything_changes(self):
        for block, expected in (
            ({"clustergram": {"categories": {"values": {"1": "T cells"}}}},
             "labelling the Clustergram is not available"),
            ({"landscape": {"dataset": 1}}, "unknown Landscape setting(s) ['dataset']"),
            ({"yearbook": {"cluster": "1"}}, "no Yearbook is open"),
            ({"lookup": {"regions": {"query": {}}}}, "regions is not available"),
            ({"landscape": {"zoom_to": {"region": "R1"}}}, "regions are not available"),
        ):
            with self.subTest(block=block):
                model = Model(actions(block), "Understood.")
                _, channel, views = run(model, ask())
                self.assertFalse([m for _, m, _ in views.asked if m == "apply_state"])
                self.assertIn(expected, channel.messages("error")[0]["content"])

    def test_lookups_run_and_their_results_go_back(self):
        lookups = Lookups()
        model = Model(
            actions({"lookup": {"markers": {"clusters": ["2"], "n": 10}, "genes": ["EPCAM"],
                                "enrichr": [{"cluster": "2", "n": 2}],
                                "pubmed": "B cell markers"}}),
            "Cluster 2 is B cells.",
        )
        _, channel, views = run(model, ask(), lookups=lookups)
        capture = [a for w, m, a in views.asked if (w, m) == ("clustergram", "snapshot")][-1]
        self.assertEqual(capture["state"]["extra_rows"], ["EPCAM"])
        self.assertEqual(capture["state"]["markers"], {"clusters": ["2"], "n": 10})
        self.assertEqual(lookups.ran, [("enrichr", ["MS4A1", "CD79A"], ("CellMarker_2024",)),
                                       ("pubmed", "B cell markers")])
        drawn = channel.messages("enrichment")[0]
        self.assertEqual(drawn["title"], "Cluster 2 upregulated")
        self.assertEqual(drawn["genes"], ["MS4A1", "CD79A"])
        self.assertEqual(drawn["libraries"]["CellMarker_2024"][0]["name"], "B cell")
        self.assertEqual(drawn["url"], "https://example.org/enrichr")
        sent = model.calls[1][1]
        self.assertEqual(len(sent["lookups"]), 2)
        self.assertIn("Looked up EPCAM in the Clustergram", channel.messages("action")[0]["content"])

    def test_a_screenshot_clerk_takes_is_kept_in_the_conversation(self):
        model = Model(actions({"snapshot": {"title": "Cluster 2", "description": "B cells"}}))
        _, channel, _ = run(model, ask())
        kept = channel.messages("view")[0]
        self.assertEqual(kept["content"], "Cluster 2: B cells")
        self.assertEqual(sorted(kept["snapshots"]), ["clustergram", "landscape"])
        self.assertEqual(channel.messages("action")[0]["content"], "Took a screenshot")

    def test_proposed_cell_types_are_recorded(self):
        model = Model(
            "Cluster 2 is B cells.\n\n```celldega-findings\n"
            + json.dumps({"cell_types": [{"cluster": "2", "label": "B cells",
                                          "confidence": "high", "markers": ["MS4A1"]}]})
            + "\n```"
        )
        _, channel, _ = run(model, ask())
        recorded = channel.messages("action")[0]
        self.assertEqual(recorded["content"], "Recorded tentative cell types for 1 cluster")
        self.assertEqual(recorded["detail"], "Recorded cell types: 2 → B cells (high)")
        self.assertEqual(channel.of("labels")[0]["cluster_labels"],
                         {"2": "B cells (Clerk, tentative)"})

    def test_a_question_pauses_after_its_rounds_and_continues(self):
        def one_round(host, _channel):
            host.MAX_ACTION_ROUNDS = 1

        model = Model(
            actions({"landscape": {"genes": ["MS4A1"]}, "continue": True}),
            actions({"landscape": {"genes": ["CD3E"]}, "continue": True}),
            "Done.",
        )
        _, channel, views = run(model, ask(), {"op": "continue", "id": 2}, setup=one_round)
        self.assertIn("paused. Continue?", channel.messages("pause")[0]["content"])
        first, second = channel.of("done")
        self.assertEqual((first["turn"], first["paused"]), (1, True))
        self.assertEqual((second["turn"], second["paused"]), (2, False))
        applied = [a["changes"] for _, m, a in views.asked if m == "apply_state"]
        self.assertEqual(applied, [{"genes": ["MS4A1"]}, {"genes": ["CD3E"]}])
        self.assertEqual(channel.messages("assistant")[-1]["content"], "Done.")
        self.assertEqual(len(Session.opened), 1)


class ConversationTest(unittest.TestCase):
    def setUp(self):
        Session.opened = []

    def history(self, channel, question):
        return [{"role": "user", "content": question}, *channel.messages()]

    def test_the_next_question_continues_the_session_with_only_what_changed(self):
        model = Model("First answer.", "Second answer.")
        views = Views()
        channel = AppChannel(views, [ask("First?")])
        host = host_module.Host(channel, backend(model))
        host.serve()
        channel.incoming.append(ask("Second?", turn=2, history=self.history(channel, "First?")))
        host.serve()

        how, sent = model.calls[1]
        self.assertEqual(how, "next_question")
        self.assertEqual(sent["unchanged"], ["Landscape", "Clustergram"])
        self.assertNotIn("landscape_state", sent)
        self.assertNotIn("image_b64", sent)
        self.assertEqual(sent["notes"], [])  # the app's notes were sent once
        self.assertEqual(len(Session.opened), 1)
        evidence = channel.of("question")[-1]["fields"]
        self.assertEqual(evidence["evidence"], ["Landscape view (unchanged)",
                                                "Clustergram: 2 rows x 3 columns (unchanged)"])
        self.assertNotIn("image", evidence)

    def test_another_conversation_starts_a_new_session(self):
        model = Model("First answer.", "Second answer.")
        channel = AppChannel(Views(), [ask("First?")])
        host = host_module.Host(channel, backend(model))
        host.serve()
        channel.incoming.append(ask("Second?", turn=2, conversation="c2", history=[]))
        host.serve()
        self.assertEqual(model.calls[1][0], "ask")
        self.assertTrue(Session.opened[0].closed)
        self.assertFalse(Session.opened[1].closed)
        host.close()
        self.assertTrue(Session.opened[1].closed)

    def test_a_session_that_cannot_be_resumed_starts_over_with_the_history(self):
        model = Model("First answer.")
        channel = AppChannel(Views(), [ask("First?")])
        clerk = backend(model)
        host = host_module.Host(channel, clerk)
        host.serve()
        model.replies.extend([clerk.ClerkBackendError("claude exited with code 1"), "Second."])
        history = self.history(channel, "First?")
        channel.incoming.append(ask("Second?", turn=2, history=history))
        host.serve()
        self.assertEqual([how for how, _ in model.calls], ["ask", "next_question", "ask"])
        self.assertEqual(len(model.calls[2][1]["history"]), len(history))
        self.assertTrue(Session.opened[0].closed)
        self.assertFalse(channel.of("done")[-1]["failed"])


class FailureTest(unittest.TestCase):
    def setUp(self):
        Session.opened = []

    def test_a_missing_login_is_reported_as_one(self):
        real = host_module.load_backend()
        model = Model(real.ClerkBackendError(real.LOGIN_HELP))
        _, channel, _ = run(model, ask())
        done = channel.of("done")[0]
        self.assertTrue(done["failed"])
        self.assertTrue(done["login"])
        # In the app's words: Celldega's are for a notebook and its kernel
        said = channel.messages("error")[0]["content"]
        self.assertEqual(said, host_module.LOGIN_NEEDED)
        self.assertIn("claude auth login", said)
        self.assertNotIn("kernel", said)
        self.assertTrue(Session.opened[0].closed)

    def test_an_unexpected_error_ends_the_question_not_the_host(self):
        model = Model(RuntimeError("boom"), "Fine now.")
        _, channel, _ = run(model, ask(), ask("Again?", turn=2))
        self.assertEqual(channel.messages("error")[0]["content"], "Unexpected error: boom")
        self.assertEqual([d["failed"] for d in channel.of("done")], [True, False])

    def test_the_app_hanging_up_stops_the_question_and_closes_its_session(self):
        model = Model(actions({"landscape": {"genes": ["MS4A1"]}}))
        views = Views()
        channel = AppChannel(views, [ask()])
        host = host_module.Host(channel, backend(model))
        original = channel.send

        def send(event):
            # The connection closes once Clerk asks for the change
            if event.get("event") == "request" and event.get("method") == "apply_state":
                channel.hang_up_on_request = True
            original(event)

        channel.send = send
        with self.assertRaises(host_module.Stopped):
            host.serve()
        self.assertTrue(Session.opened[0].closed)
        self.assertFalse(channel.of("done"))

    def test_a_stop_is_not_taken_for_a_failed_lookup(self):
        class Stopping(Lookups):
            def enrichr(self, genes, libraries, top=8):
                raise host_module.Stopped

        model = Model(actions({"lookup": {"enrichr": [{"genes": ["MS4A1"]}]}}))
        channel = AppChannel(Views(), [ask()])
        host = host_module.Host(channel, backend(model, Stopping()))
        with self.assertRaises(host_module.Stopped):
            host.serve()

    def test_a_question_that_arrives_while_one_is_answered_is_told_so(self):
        model = Model("An answer.")
        channel = AppChannel(Views(), [ask()])
        channel.before_reply = [ask("And this?", turn=9), {"op": "reply", "id": 404, "result": 1}]
        host = host_module.Host(channel, backend(model))
        host.serve()
        self.assertEqual(channel.of("busy"), [{"event": "busy", "id": 9}])
        self.assertEqual(len(channel.messages("assistant")), 1)


class StatusTest(unittest.TestCase):
    def test_status_says_whether_the_cli_is_there_and_signed_in_and_no_more(self):
        _, channel, _ = run(Model(), {"op": "status"})
        status = channel.of("status")[0]
        self.assertEqual(status["claude"], {"available": True, "logged_in": True})
        self.assertNotIn("example.org", json.dumps(status))

        _, channel, _ = run(Model(), {"op": "status"}, available=False)
        self.assertEqual(channel.of("status")[0]["claude"], {"available": False})


class EnvironmentTest(unittest.TestCase):
    def test_names_are_found_as_whole_words(self):
        find = host_module.find_names
        names = ["CD3E", "MS4A1", "HLA-DRA", "Was"]
        # A word with a digit, or in capitals, is a name whatever its case; a
        # plain word is one only as written
        self.assertEqual(find(["Is cd3e here? MS4A1, HLA-DRA. It was not."], names, 10),
                         ["CD3E", "MS4A1", "HLA-DRA"])
        self.assertEqual(find(["Was it? WAS it?"], names, 10), ["Was"])
        self.assertEqual(find(["CD3E MS4A1"], names, 1), ["CD3E"])

    def test_the_cli_is_found_off_the_path_and_session_marks_are_dropped(self):
        with tempfile.TemporaryDirectory() as folder:
            cli = Path(folder) / ("claude.cmd" if os.name == "nt" else "claude")
            cli.write_text("@echo off\n" if os.name == "nt" else "#!/bin/sh\n")
            cli.chmod(cli.stat().st_mode | stat.S_IEXEC)
            environment = {"PATH": os.defpath, "CELLDEGA_CLAUDE_DIR": folder,
                           "CLAUDECODE": "1", "CLAUDE_CODE_SESSION_ID": "abc",
                           "CLAUDE_CONFIG_DIR": "/somewhere", "ANTHROPIC_MODEL": "x"}
            with mock.patch.dict(os.environ, environment, clear=True):
                found = host_module.prepare_environment()
                self.assertEqual(Path(found).parent, Path(folder))
                self.assertIn(folder, os.environ["PATH"].split(os.pathsep))
                self.assertNotIn("CLAUDECODE", os.environ)
                self.assertNotIn("CLAUDE_CODE_SESSION_ID", os.environ)
                # What configures the CLI is the user's, and stays
                self.assertEqual(os.environ["CLAUDE_CONFIG_DIR"], "/somewhere")
                self.assertEqual(os.environ["ANTHROPIC_MODEL"], "x")


if __name__ == "__main__":
    unittest.main()
