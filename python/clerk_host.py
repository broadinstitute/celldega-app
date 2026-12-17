"""Celldega App Clerk host.

Runs Clerk, Celldega's AI tool, for one app window. Clerk's workflow (what a
reply means, how many rounds of lookups and view changes a question may take,
what happens to a request that was refused) is Celldega's own: this process
drives ``celldega.clerk.run_turn`` and calls the model through
``celldega.clerk.ask`` / ``follow_up`` / ``next_question``, which reach Claude
with the ``claude`` command-line tool and the login it already has. No API key
passes through the app, and the app never sees the login.

The views are in the app's window, not here. Whenever the workflow needs one (a
screenshot and state to send the model, a change the model asked for), this
process asks the app, which asks the window, and waits for the answer.

Protocol
--------
One JSON object per line, in both directions. stdout is protocol only; anything
else, from here or from a library, goes to stderr.

From the app::

    {"op": "status"}
    {"op": "ask", "id": 1, "conversation": "c1", "question": "...",
     "history": [...], "views": ["landscape", "clustergram"],
     "names": {"rows": [...], "columns": [...], "genes": [...], "clusters": [...]},
     "model": "", "effort": "", "info": "", "gene_list": [], "enrichr_terms": []}
    {"op": "continue", "id": 2}           resume a question that paused
    {"op": "reply", "id": 7, "result": ...} | {"op": "reply", "id": 7, "error": "..."}
    {"op": "reset"}                        forget the conversation's model session
    {"op": "close"}

To the app::

    {"event": "status", "claude": {"available": true, "logged_in": true}}
    {"event": "message", "turn": 1, "message": {"role": "assistant", ...}}
    {"event": "question", "turn": 1, "fields": {"evidence": [...], "image": "..."}}
    {"event": "labels", "cluster_labels": {"4": "T cells (Clerk, tentative)"}}
    {"event": "request", "id": 7, "turn": 1, "widget": "landscape",
     "method": "snapshot" | "apply_state", "args": {...}}
    {"event": "done", "turn": 1, "paused": false, "failed": false, "usage": {...}}
    {"event": "busy", "id": 3}             a question arrived while one is answered

A question is answered start to finish before the next line is read, except for
the replies to its own requests. Stopping one is the app's job: it ends this
process (SIGTERM, which closes the model session on the way out) and starts
another for the next question, sending the conversation so far as ``history``.
"""

from __future__ import annotations

import argparse
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sys
from types import SimpleNamespace


VIEWS = ("landscape", "clustergram")

# Marks of the Claude Code session the app may have been started from (a
# terminal inside one, during development). Left in place they would tie
# Clerk's own model calls to that session. What configures the CLI itself --
# CLAUDE_CONFIG_DIR, ANTHROPIC_*, CLAUDE_CODE_USE_BEDROCK and the like -- stays.
SESSION_MARKS = (
    "CLAUDECODE",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
)

# What the app's panel cannot do yet, said to Clerk so that it does not promise it.
NOTE_NO_LABELS = (
    "This conversation is in the Celldega desktop app. The cell types you record are "
    "kept and shown in the conversation, but the app cannot label the Clustergram "
    'yet: don\'t offer to, and don\'t use "categories" or "annotations".'
)
NOTE_NO_NOTEBOOKS = (
    "Analysis notebooks cannot be drafted in the Celldega desktop app yet: don't "
    "suggest or write one; say what analysis would answer the question instead."
)
NOTE_SNAPSHOTS = (
    "A screenshot you take is kept in this conversation (the scientist can return to "
    "it there); it is not saved as a file."
)
LOGIN_NEEDED = (
    "Clerk could not ask Claude: Claude Code is not signed in. Open a terminal, run "
    "`claude auth login` and sign in through the page it opens, then ask again. The "
    "login stays with Claude Code: the app never sees or stores it."
)

LABELS_UNAVAILABLE = (
    "labelling the Clustergram is not available in the Celldega desktop app yet; "
    "the cell types you record are shown in the conversation instead"
)


def log(message: str) -> None:
    """Diagnostics only: stdout is reserved for the protocol."""
    print(f"[clerk] {message}", file=sys.stderr, flush=True)


class Stopped(BaseException):
    """The app ended the host, or the connection to it closed.

    Not an ``Exception``: a handler that turns a failed lookup or model call
    into a message must not swallow it.
    """


class ViewError(Exception):
    """A view could not do what was asked, or did not answer."""


class Refused(ValueError):
    """A request the views refused; ``applied`` lists what changed all the same."""

    def __init__(self, message: str, applied=()) -> None:
        super().__init__(message)
        self.applied = [str(change) for change in applied]


# --------------------------------------------------------------- the CLI


def claude_folders() -> list[Path]:
    """Where the ``claude`` CLI is usually installed, besides PATH.

    An app started from the Finder or the Dock gets a short PATH (no shell
    profile is read), so a CLI the terminal finds is not found there.
    """
    home = Path.home()
    folders = [
        home / ".local" / "bin",
        home / ".claude" / "local",
        home / ".claude" / "bin",
        Path("/opt/homebrew/bin"),
        Path("/usr/local/bin"),
        home / ".npm-global" / "bin",
        home / ".bun" / "bin",
        home / ".volta" / "bin",
        home / "bin",
    ]
    for variable in ("APPDATA", "LOCALAPPDATA"):
        if os.environ.get(variable):
            folders.append(Path(os.environ[variable]) / "npm")
    return folders


def find_claude() -> str | None:
    """The ``claude`` CLI: on PATH, else in one of the usual folders."""
    found = shutil.which("claude")
    if found:
        return found
    for folder in claude_folders():
        found = shutil.which("claude", path=str(folder))
        if found:
            return found
    return None


def prepare_environment() -> str | None:
    """Make the model calls this process's own, and the CLI reachable by name.

    Celldega runs ``claude`` by name, so its folder is put on PATH when it is
    not there (see :func:`claude_folders`). ``CELLDEGA_CLAUDE_DIR`` names a
    folder to look in first.

    Returns:
        str | None: The CLI's path, or ``None`` if there is none.
    """
    for name in SESSION_MARKS:
        os.environ.pop(name, None)
    first = os.environ.get("CELLDEGA_CLAUDE_DIR")
    if first:
        os.environ["PATH"] = first + os.pathsep + os.environ.get("PATH", "")
    found = find_claude()
    if found:
        folder = str(Path(found).parent)
        on_path = os.environ.get("PATH", "").split(os.pathsep)
        if folder not in on_path:
            os.environ["PATH"] = os.pathsep.join([*on_path, folder]) if on_path else folder
    return found


# ------------------------------------------------------------ the backend


def load_backend() -> SimpleNamespace:
    """Celldega's Clerk, as this host uses it (its public functions only)."""
    from celldega import clerk
    from celldega.clerk import engine, lookups, settings
    from celldega.viz.snapshots import restore_spec

    return SimpleNamespace(
        run_turn=clerk.run_turn,
        ask=clerk.ask,
        follow_up=clerk.follow_up,
        next_question=clerk.next_question,
        Session=clerk.Session,
        actions_help=clerk.actions_help,
        claude_available=clerk.claude_available,
        claude_auth_status=clerk.claude_auth_status,
        resolve_dendrogram_groups=clerk.resolve_dendrogram_groups,
        ClerkBackendError=clerk.ClerkBackendError,
        LOGIN_HELP=clerk.LOGIN_HELP,
        DEFAULT_TIMEOUT=clerk.DEFAULT_TIMEOUT,
        EFFORT_LEVELS=tuple(clerk.EFFORT_LEVELS),
        ACTION_KEYS=settings.ACTION_KEYS,
        LOOKUPS=tuple(engine.LOOKUPS),
        PROTOCOL_VERSION=engine.PROTOCOL_VERSION,
        lookups=lookups,
        restore_spec=restore_spec,
    )


# ---------------------------------------------------------- the channel


class Channel:
    """JSON lines to and from the app."""

    def __init__(self, reader, writer) -> None:
        self.reader = reader
        self.writer = writer

    def send(self, event: dict) -> None:
        self.writer.write(json.dumps(event, default=str) + "\n")
        self.writer.flush()

    def receive(self) -> dict | None:
        """The next message, or ``None`` once the app has closed the connection."""
        while True:
            line = self.reader.readline()
            if not line:
                return None
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                log(f"unreadable line: {line[:200]}")
                continue
            if isinstance(message, dict):
                return message


# ------------------------------------------------------------ small parts

GENE_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9._-]+")
# "[MYH11]" (brackets without a link target): Markdown leaves the brackets.
BRACKETED = re.compile(r"\[([A-Za-z0-9][A-Za-z0-9._/-]*)\](?!\()")
# Cap on lookup results carried into one prompt (characters, newest kept).
MAX_LOOKUP_CHARS = 24_000
# Most names an error lists (the clusters a Landscape has, say).
MAX_NAMES_IN_ERROR = 60


def find_names(texts, names, limit: int) -> list[str]:
    """Names from ``names`` mentioned in ``texts``, in order.

    Matched exactly, or whatever the case when the word is in capitals or holds
    a digit (``Muc2`` is MUC2; ``was`` is not WAS), so that plain words that
    happen to be gene symbols are not picked up.
    """
    names = [str(name) for name in names or []]
    if not names:
        return []
    exact = set(names)
    by_upper: dict[str, str] = {}
    for name in names:
        by_upper.setdefault(name.upper(), name)
    found: list[str] = []
    for text in texts:
        for raw in GENE_TOKEN.findall(text or ""):
            # Dots and dashes occur inside symbols (HLA-DRA), not at the end of one.
            token = raw.rstrip("._-")
            name = token if token in exact else None
            if name is None and (token.isupper() or any(c.isdigit() for c in token)):
                name = by_upper.get(token.upper())
            if name and name not in found:
                found.append(name)
    return found[:limit]


def describe_changes(by_widget: dict) -> list[str]:
    """View changes as the conversation lists them: ``the Landscape: ...``."""
    return [
        f"the {name.title()}: {change}" for name in VIEWS for change in by_widget.get(name) or []
    ]


def describe_reads(reads: dict) -> list[str]:
    """Short descriptions of the lookups, for the conversation."""
    out = []
    genes = reads.get("genes") or []
    if genes:
        shown = ", ".join(genes) if len(genes) <= 8 else f"{len(genes)} genes"
        out.append(f"Looked up {shown} in the Clustergram (view unchanged)")
    markers = reads.get("markers")
    if markers:
        which = (
            "clusters " + ", ".join(markers["clusters"])
            if markers.get("clusters")
            else "all clusters"
        )
        out.append(f"Read the top {markers['n']} ranked markers of {which}")
    for spec in reads.get("enrichr") or []:
        source = (
            f"cluster {spec['cluster']}'s top {spec['n']} markers"
            if spec["cluster"]
            else f"{len(spec['genes'])} genes"
        )
        libraries = ", ".join(spec["libraries"] or ["default libraries"])
        out.append(f"Ran Enrichr ({libraries}) on {source}")
    out.extend(f"Searched PubMed: {query!r}" for query in reads.get("pubmed") or [])
    if reads.get("snapshot") is not None:
        out.append("Took a screenshot")
    return out


def markers_needed(reads: dict) -> dict | None:
    """One Clustergram markers request covering ``lookup.markers`` and any
    ``enrichr`` specs that name a cluster."""
    spec = reads.get("markers")
    clusters: list[str] = []
    n = 0
    every = False
    if spec:
        n = spec["n"]
        if spec["clusters"] is None:
            every = True
        else:
            clusters.extend(spec["clusters"])
    for entry in reads.get("enrichr") or []:
        if entry["cluster"]:
            clusters.append(entry["cluster"])
            n = max(n, entry["n"])
    if not every and not clusters:
        return None
    return {"clusters": None if every else list(dict.fromkeys(clusters)), "n": n or 25}


def keep_recent(results: list[str], limit: int = MAX_LOOKUP_CHARS) -> list[str]:
    """The newest lookup results that fit in ``limit`` characters, in order."""
    kept: list[str] = []
    total = 0
    for text in reversed(results):
        if kept and total + len(text) > limit:
            break
        kept.append(text)
        total += len(text)
    return kept[::-1]


def done_note(call: dict) -> str:
    """What Clerk has done for the question so far, as a note for its next round."""
    return (
        "For this question you have so far: " + "; ".join(call["done"]) + ". The "
        "evidence and lookup results reflect this. Continue answering the "
        "scientist's question without repeating what you already said or "
        "requesting any of these again."
    )


# What a question sent Clerk, compared with the next question's.
SENT_KEYS = (
    "clustergram_state",
    "landscape_state",
    "image_b64",
    "gene_list",
    "enrichr_terms",
    "info",
    "actions_help",
    "notes",
)
VIEW_NAMES = {"landscape_state": "Landscape", "clustergram_state": "Clustergram"}


def unchanged_views(sent: dict, call: dict) -> list[str]:
    """Names of the views whose state is what Clerk was last sent."""
    return [
        name
        for key, name in VIEW_NAMES.items()
        if call.get(key) and call.get(key) == sent.get(key)
    ]


def views_since(sent: dict, call: dict) -> dict:
    """The evidence for a new question in a continuing session: only what
    differs from what Clerk was last sent.

    A view's state is sent when it changed; the Landscape's screenshot only
    with a changed Landscape (its state holds the camera, selection and
    layers), since a new capture of the same view can differ by a few pixels.
    """
    out: dict = {}
    unchanged = set(unchanged_views(sent, call))
    for key, name in VIEW_NAMES.items():
        if call.get(key) and name not in unchanged:
            out[key] = call[key]
    if call.get("image_b64") and ("landscape_state" in out or not sent.get("image_b64")):
        out["image_b64"] = call["image_b64"]
    for key in ("gene_list", "enrichr_terms", "actions_help"):
        if call.get(key) and call.get(key) != sent.get(key):
            out[key] = call[key]
    seen = set(sent.get("notes") or [])
    out["notes"] = [note for note in call.get("notes") or [] if note not in seen]
    return out


def changed_views(call: dict, views: dict) -> dict:
    """The views (and screenshot) that differ from what Clerk was last sent."""
    changed = {
        key: views.get(key)
        for key in VIEW_NAMES
        if views.get(key) and views.get(key) != call.get(key)
    }
    if views.get("image_fresh") and views.get("image") and views["image"] != call.get("image_b64"):
        changed["image_b64"] = views["image"]
    return changed


def summary_view(text) -> str:
    """The view a summary line or view name is about: its first word."""
    return str(text).split(" ")[0].rstrip(":")


# ---------------------------------------------------------------- the host


class Host:
    """One window's Clerk: its conversation, and the question being answered."""

    #: Rounds of lookups or view changes Clerk may make for one question; each
    #: is another model call.
    MAX_ACTION_ROUNDS = 6
    #: Questions asked in one model session before a new one starts (each adds
    #: to what every later call reads again).
    MAX_SESSION_QUESTIONS = 10
    HISTORY_QUESTIONS = 10
    HISTORY_CHARS = 40_000
    MAX_LOOKUP_GENES = 200
    MAX_ENRICHR_REQUESTS = 4
    MAX_PUBMED_QUERIES = 3
    #: Terms per library in an Enrichr result shown in the conversation; Clerk
    #: itself reads the top ``ENRICHMENT_PROMPT_TERMS``.
    ENRICHMENT_TERMS = 20
    ENRICHMENT_PROMPT_TERMS = 8
    #: Which of a Clustergram's rows and columns are described with a question.
    CLUSTERGRAM_OPTIONS = {"rows": "viewport", "cols": "viewport", "max_rows": 40, "max_cols": 30}

    def __init__(self, channel: Channel, backend: SimpleNamespace, cache_dir=None) -> None:
        self.channel = channel
        self.clerk = backend
        self.cache_dir = Path(cache_dir) if cache_dir else None
        self.messages: list[dict] = []
        self.views: tuple[str, ...] = ()
        self.names: dict[str, list[str]] = {}
        self.turn = None
        self.request_id = 0
        # The latest Landscape screenshot, kept while the Landscape does not answer.
        self.image = ""
        self.image_thumb = ""
        # The model session questions continue in, and what it was last sent.
        self.conversation: dict | None = None
        self.paused: dict | None = None
        # Problems shown to the scientist that Clerk has not been told of.
        self.untold: list[str] = []
        self.findings: list[dict] = []
        self.last_enrichment = None

    # ------------------------------------------------------------ serving

    def serve(self) -> None:
        """Answer the app until it closes the connection."""
        while True:
            message = self.channel.receive()
            if message is None:
                return
            op = message.get("op")
            if op == "status":
                self.report_status()
            elif op == "ask":
                self.answer(message)
            elif op == "continue":
                self.resume(message)
            elif op == "reset":
                self.reset()
            elif op == "close":
                return
            # A reply nobody waits for (its request was given up) is dropped.

    def close(self) -> None:
        """Close the model sessions: their transcripts are deleted."""
        self.reset()

    def reset(self) -> None:
        self.end_conversation()
        paused, self.paused = self.paused, None
        if paused is not None:
            self.close_session(paused["call"].pop("session", None))
        self.untold = []
        self.findings = []

    def report_status(self) -> None:
        status: dict = {"available": bool(self.clerk.claude_available())}
        if status["available"]:
            auth = self.clerk.claude_auth_status()
            # Only whether it is signed in: nothing about the account.
            status["logged_in"] = bool(auth.get("logged_in"))
            if auth.get("error"):
                status["error"] = str(auth["error"])
        self.channel.send(
            {"event": "status", "claude": status, "engine": self.clerk.PROTOCOL_VERSION}
        )

    # ----------------------------------------------------- the conversation

    def append(self, message: dict) -> None:
        self.messages.append(message)
        self.channel.send({"event": "message", "turn": self.turn, "message": message})

    def amend_question(self, fields: dict) -> None:
        """Add to the question being answered (what it was sent with)."""
        for message in reversed(self.messages):
            if message.get("role") == "user":
                message.update(fields)
                break
        self.channel.send({"event": "question", "turn": self.turn, "fields": fields})

    def request(self, widget: str, method: str, args: dict | None = None):
        """Ask one of the window's views for something, and wait for the answer.

        The app always answers, with an error when the view has gone or took
        too long, so this ends.

        Raises:
            ViewError: The view could not do it.
            Stopped: The app closed the connection instead.
        """
        self.request_id += 1
        request_id = self.request_id
        self.channel.send(
            {
                "event": "request",
                "id": request_id,
                "turn": self.turn,
                "widget": widget,
                "method": method,
                "args": args or {},
            }
        )
        while True:
            message = self.channel.receive()
            if message is None or message.get("op") == "close":
                raise Stopped
            op = message.get("op")
            if op == "reply" and message.get("id") == request_id:
                if message.get("error"):
                    raise ViewError(str(message["error"]))
                return message.get("result")
            if op == "status":
                self.report_status()
            elif op in ("ask", "continue"):
                self.channel.send({"event": "busy", "id": message.get("id")})

    # ---------------------------------------------------------------- names

    def known_genes(self) -> list[str]:
        """Gene names the panel can link: the Clustergram's rows, else the Landscape's."""
        return self.names.get("rows") or self.names.get("genes") or []

    def known_clusters(self) -> list[str]:
        return self.names.get("columns") or self.names.get("clusters") or []

    def links_for(self, text: str, genes=()) -> dict:
        """Genes in ``text`` the panel can make clickable (``{"genes": [...]}`` or ``{}``)."""
        found = find_names([text], self.known_genes(), limit=500)
        found += [str(gene) for gene in genes if str(gene) not in found]
        return {"genes": found} if found else {}

    def unbracket_names(self, text: str, genes=()) -> str:
        """Drop brackets Clerk put around gene or cluster names ("[MYH11]"): the
        panel links those names itself. Figure links and other brackets stay."""
        known = {str(g).upper() for g in genes} | {str(c).upper() for c in self.known_clusters()}
        if not known or "[" not in (text or ""):
            return text

        def plain(match):
            name = match.group(1)
            return name if name.upper() in known else match.group(0)

        return BRACKETED.sub(plain, text)

    # ---------------------------------------------------------------- views

    def refresh_views(self, question: str = "", extra_rows=(), markers: dict | None = None) -> dict:
        """Capture the window's views as they are now.

        A view that does not answer is left out with a note; the question still
        goes ahead.

        Returns:
            dict: The views' states, images and saved views, ``notes`` for the
            prompt and ``summary`` lines for the panel.
        """
        result: dict = {
            "clustergram_image": "",
            "clustergram_thumb": "",
            "snapshots": {},
            "clustergram_state": None,
            "landscape_state": None,
            "landscape_available": None,
            "image": "",
            "image_thumb": "",
            "image_fresh": False,
            "notes": [],
            "summary": [],
        }
        if not self.views:
            result["notes"].append(
                "No Landscape or Clustergram is open with Clerk; only the text evidence "
                "below is available."
            )
            return result
        if "landscape" in self.views:
            try:
                # With the names its settings can be given (see actions_help).
                shot = self.request("landscape", "snapshot", {"state": {"available": True}})
                image = (shot or {}).get("image") or {}
                if not image.get("png"):
                    raise ViewError("no image")
            except ViewError as exc:
                log(f"Landscape capture failed: {exc}")
                result["notes"].append(
                    "The Landscape did not return a screenshot this time (it may be "
                    "loading); any image attached is from an earlier view."
                )
                result["summary"].append("Landscape: no new screenshot")
            else:
                self.image = result["image"] = str(image["png"])
                self.image_thumb = result["image_thumb"] = str(image.get("thumb") or "")
                result["image_fresh"] = True
                result["summary"].append("Landscape view")
                state = deepcopy(shot.get("observed_state") or {})
                # What the Landscape offers is guidance for Clerk's requests, not
                # part of what it shows: kept apart, so views compare without it.
                result["landscape_available"] = state.pop("available", None)
                (shot.get("observed_state") or {}).pop("available", None)
                result["landscape_state"] = state
                result["snapshots"]["landscape"] = shot
        if "clustergram" in self.views:
            last_answer = next(
                (
                    str(m.get("content") or "")
                    for m in reversed(self.messages)
                    if m.get("role") == "assistant"
                ),
                "",
            )
            mentioned = find_names([question, last_answer], self.names.get("rows") or [], 40)
            options = {
                **self.CLUSTERGRAM_OPTIONS,
                "extra_rows": list(dict.fromkeys([*(str(g) for g in extra_rows), *mentioned])),
            }
            if markers:
                options["markers"] = markers
            try:
                shot = self.request("clustergram", "snapshot", {"state": options})
                state = deepcopy((shot or {}).get("observed_state") or None)
                if not state:
                    raise ViewError("no state")
            except ViewError as exc:
                log(f"Clustergram capture failed: {exc}")
                result["notes"].append(
                    "The Clustergram did not return a snapshot this time (it may be loading)."
                )
                result["summary"].append("Clustergram: no snapshot")
            else:
                image = shot.get("image") or {}
                result["clustergram_image"] = str(image.get("png") or "")
                result["clustergram_thumb"] = str(image.get("thumb") or "")
                result["clustergram_state"] = state
                result["snapshots"]["clustergram"] = shot
                rows = state.get("rows") or {}
                cols = state.get("cols") or {}
                line = (
                    f"Clustergram: {len(rows.get('names') or [])} rows x "
                    f"{len(cols.get('names') or [])} columns"
                )
                if rows.get("added"):
                    line += f" (incl. {len(rows['added'])} asked about)"
                result["summary"].append(line)
        return result

    def use_views(self, call: dict, views: dict) -> None:
        call["clustergram_state"] = views["clustergram_state"]
        call["landscape_state"] = views["landscape_state"]
        # Kept from the last reply while the Landscape does not answer.
        call["landscape_available"] = views.get("landscape_available") or call.get(
            "landscape_available"
        )
        call["notes"] = [*views["notes"], *self.app_notes()]
        call["image_b64"] = self.image or None

    def app_notes(self) -> list[str]:
        """What this panel cannot do yet, for Clerk (once per model session)."""
        notes = [NOTE_NO_NOTEBOOKS]
        if "clustergram" in self.views:
            notes.insert(0, NOTE_NO_LABELS)
        if self.views:
            notes.append(NOTE_SNAPSHOTS)
        return notes

    def record_evidence(self, summary: list[str], views: dict, unchanged=()) -> None:
        """Attach what was sent to the question: previews of the views, the views
        to return to, and a summary line. Views Clerk was not sent again get no
        preview."""
        skip = {summary_view(name).lower() for name in unchanged}
        landscape_thumb = (
            self.image_thumb if views.get("image_fresh") and "landscape" not in skip else ""
        )
        clustergram_thumb = (
            "" if "clustergram" in skip else views.get("clustergram_thumb") or ""
        )
        if not summary and not (landscape_thumb or clustergram_thumb):
            return
        fields: dict = {}
        if landscape_thumb:
            fields["image"] = landscape_thumb
        if clustergram_thumb:
            fields["clustergram_image"] = clustergram_thumb
        if landscape_thumb or clustergram_thumb:
            fields["snapshots"] = {
                name: self.clerk.restore_spec(snapshot)
                for name, snapshot in (views.get("snapshots") or {}).items()
                if name not in skip
            }
        fields["evidence"] = list(summary)
        self.amend_question(fields)

    def append_view(self, views: dict, widgets: list[str], label: str) -> None:
        """Show the views Clerk just changed in the conversation: their previews,
        each with a way back to it."""
        thumbs = {
            "landscape": self.image_thumb if views.get("image_fresh") else "",
            "clustergram": views.get("clustergram_thumb", ""),
        }
        keys = {"landscape": "image", "clustergram": "clustergram_image"}
        message: dict = {"role": "view", "content": label}
        snapshots = {}
        for widget in widgets:
            if thumbs.get(widget):
                message[keys[widget]] = thumbs[widget]
                snapshot = (views.get("snapshots") or {}).get(widget)
                if snapshot:
                    snapshots[widget] = self.clerk.restore_spec(snapshot)
        if len(message) == 2:
            return  # no preview came back
        message["snapshots"] = snapshots
        self.append(message)

    def keep_snapshot(self, views: dict, spec: dict) -> None:
        """A screenshot Clerk took (its ``snapshot`` action): kept in the conversation."""
        title = str(spec.get("title") or "").strip()
        description = str(spec.get("description") or "").strip()
        label = ": ".join(part for part in (title, description) if part) or "Screenshot"
        before = len(self.messages)
        self.append_view(views, [w for w in VIEWS if w in self.views], label)
        if len(self.messages) == before:
            self.append(
                {"role": "error", "content": "Couldn't take a screenshot: no view sent an image."}
            )

    # ------------------------------------------------------------ questions

    def answer(self, message: dict) -> None:
        """Answer one question, following any lookups and view changes Clerk asks for."""
        self.turn = message.get("id")
        question = str(message.get("question") or "")
        history = [dict(m) for m in message.get("history") or [] if isinstance(m, dict)]
        self.views = tuple(v for v in VIEWS if v in (message.get("views") or []))
        names = message.get("names") if isinstance(message.get("names"), dict) else {}
        self.names = {
            key: [str(name) for name in names.get(key) or []]
            for key in ("rows", "columns", "genes", "clusters")
        }
        if self.paused is not None:  # a new question drops a paused one
            self.close_session(self.paused["call"].pop("session", None))
            self.paused = None
        self.messages = [*history, {"role": "user", "content": question}]
        question_index = len(history)
        call: dict = {
            "history": history,
            "gene_list": [str(g) for g in message.get("gene_list") or []],
            "enrichr_terms": list(message.get("enrichr_terms") or []),
            "enrichr_library": str(message.get("enrichr_library") or ""),
            "info": str(message.get("info") or ""),
            "model": str(message.get("model") or ""),
            "effort": str(message.get("effort") or ""),
            "timeout": int(message.get("timeout") or self.clerk.DEFAULT_TIMEOUT),
            "history_questions": self.HISTORY_QUESTIONS,
            "history_chars": self.HISTORY_CHARS,
            "conversation": str(message.get("conversation") or ""),
            "image_b64": None,
            "notes": [],
        }
        try:
            views = self.refresh_views(question)
            self.use_views(call, views)
            # What the panel told the scientist after Clerk's last reply (a request
            # it couldn't carry out, say), which Clerk has not heard.
            call["notes"] += self.take_untold()
            call["actions_help"] = self.clerk.actions_help(
                clustergram="clustergram" in self.views,
                landscape="landscape" in self.views,
                available=self.available_names(call),
            )
            # Continuing the conversation's session, Clerk is sent only what changed.
            conversation = self.take_conversation(call, len(history))
            unchanged = unchanged_views(conversation["sent"], call) if conversation else []
            shown_unchanged = {summary_view(name) for name in unchanged}
            summary = [
                f"{line} (unchanged)" if summary_view(line) in shown_unchanged else line
                for line in views["summary"]
            ]
            if call["gene_list"]:
                summary.append(f"{len(call['gene_list'])} selected genes")
            if call["enrichr_terms"]:
                summary.append(f"{len(call['enrichr_terms'])} Enrichr terms")
            if call["info"]:
                summary.append("context")
            self.record_evidence(summary, views, unchanged)
            if call["enrichr_terms"]:
                # The panel's own Enrichr results for the selected genes, shown once
                # per gene list rather than with every question about it.
                n = len(call["gene_list"])
                self.append_enrichment(
                    f"{n} selected genes",
                    call["gene_list"],
                    {call["enrichr_library"] or "CellMarker_2024": call["enrichr_terms"]},
                    once=True,
                    title=f"{n} selected gene{'s' if n != 1 else ''}",
                )
                # The chart scrolls through them all; Clerk reads the top few.
                call["enrichr_terms"] = call["enrichr_terms"][: self.ENRICHMENT_PROMPT_TERMS]
            reply = None
            if conversation is not None:
                reply = self.ask_next(question, call, conversation)
            if reply is None:
                call["session"] = self.clerk.Session()
                call["session_questions"] = 1
                reply = self.ask(question, call)
            self.work(question, call, question_index, answer=reply)
        except Stopped:
            self.close_session(call.pop("session", None))
            raise
        except Exception as exc:  # every failure shows in the panel, not only the log
            call["failed"] = True
            self.report_failure(exc, call)
        self.finish_question(call)

    def resume(self, message: dict) -> None:
        """Continue a paused question with a new budget of rounds."""
        paused, self.paused = self.paused, None
        self.turn = message.get("id")
        if not paused:
            self.channel.send({"event": "done", "turn": self.turn, "paused": False, "failed": False})
            return
        call = paused["call"]
        try:
            self.work(
                paused["question"],
                call,
                paused["question_index"],
                pending_actions=paused["actions"],
            )
        except Stopped:
            self.close_session(call.pop("session", None))
            raise
        except Exception as exc:
            call["failed"] = True
            self.report_failure(exc, call)
        self.finish_question(call)

    def report_failure(self, exc: Exception, call: dict) -> None:
        known = isinstance(exc, self.clerk.ClerkBackendError)
        if not known:
            log(f"unexpected error: {exc!r}")
        if call.get("login"):
            # Celldega's own words are for a notebook ("where the kernel runs")
            content = LOGIN_NEEDED
        else:
            content = str(exc) if known else f"Unexpected error: {exc}"
        self.append({"role": "error", "content": content})

    def finish_question(self, call: dict) -> None:
        """Say the question is done; keep its model session for the next one, or
        close it. A paused question keeps its own until it is continued."""
        paused = self.paused is not None and self.paused["call"] is call
        session = None if paused else call.pop("session", None)
        usage = {}
        if session is not None:
            usage = session.totals(since=call.get("usage_from", 0)) if session.usage else {}
            if session.started and not call.get("failed"):
                self.conversation = {
                    "key": call.get("conversation") or "",
                    "session": session,
                    "sent": {key: deepcopy(call.get(key)) for key in SENT_KEYS},
                    "questions": call.get("session_questions", 1),
                    "messages": len(self.messages),
                }
            else:
                self.close_session(session)
        self.channel.send(
            {
                "event": "done",
                "turn": self.turn,
                "paused": paused,
                "failed": bool(call.get("failed")),
                # Whether the failure is a missing login, so the app can say how to sign in.
                "login": bool(call.get("login")),
                "usage": usage,
            }
        )

    @staticmethod
    def close_session(session) -> None:
        if session is not None:
            try:
                session.close()
            except Exception as exc:  # cleaning up must not hide what happened
                log(f"could not close a session: {exc}")

    def end_conversation(self) -> None:
        conversation, self.conversation = self.conversation, None
        if conversation is not None:
            self.close_session(conversation["session"])

    def take_conversation(self, call: dict, history_length: int) -> dict | None:
        """The conversation's session, if this question can continue it (else it
        is closed): the same conversation, nothing added to it since, the same
        context, and room for another question."""
        conversation, self.conversation = self.conversation, None
        if conversation is None:
            return None
        if (
            conversation["session"].started
            and conversation["key"] == call.get("conversation")
            and conversation["messages"] == history_length
            and conversation["questions"] < self.MAX_SESSION_QUESTIONS
            # The context is part of a session's first message.
            and call.get("info") == conversation["sent"].get("info")
        ):
            return conversation
        self.close_session(conversation["session"])
        return None

    def available_names(self, call: dict) -> dict:
        """The names Clerk's requests may use, for its guide."""
        return {
            "landscape": dict(call.get("landscape_available") or {}),
            "clustergram": {"columns": list(self.names.get("columns") or [])},
        }

    # ------------------------------------------------------------ the model

    ASK_KEYS = (
        "gene_list",
        "enrichr_terms",
        "info",
        "image_b64",
        "model",
        "timeout",
        "effort",
        "history",
        "clustergram_state",
        "landscape_state",
        "notes",
        "actions_help",
        "lookups",
        "session",
        "history_questions",
        "history_chars",
    )

    def call_model(self, call: dict, run):
        """Run a model call, noting a missing login for the app."""
        try:
            return run()
        except self.clerk.ClerkBackendError as exc:
            if str(exc) == self.clerk.LOGIN_HELP:
                call["login"] = True
            raise

    def ask(self, question: str, call: dict) -> str:
        """A question with all its evidence, starting the call's session."""
        return self.call_model(
            call,
            lambda: self.clerk.ask(
                question, **{key: call[key] for key in self.ASK_KEYS if key in call}
            ),
        )

    def ask_next(self, question: str, call: dict, conversation: dict) -> str | None:
        """Ask in the conversation's session, sending only what changed since Clerk
        last saw it. ``None`` if the session cannot be resumed (start a new one)."""
        sent = conversation["sent"]
        session = conversation["session"]
        call["session"] = session
        call["usage_from"] = len(session.usage)
        call["session_questions"] = conversation["questions"] + 1
        try:
            return self.call_model(
                call,
                lambda: self.clerk.next_question(
                    session,
                    question,
                    unchanged=unchanged_views(sent, call),
                    model=call.get("model") or "",
                    effort=call.get("effort") or "",
                    timeout=call.get("timeout") or self.clerk.DEFAULT_TIMEOUT,
                    **views_since(sent, call),
                ),
            )
        except self.clerk.ClerkBackendError as exc:
            if str(exc) == self.clerk.LOGIN_HELP:
                raise
            log(f"session could not be resumed ({exc}); all the evidence is sent again")
            self.close_session(session)
            call.pop("session", None)
            call.pop("usage_from", None)
            return None

    def continue_turn(self, question, call, changed: dict, found, notes, correction: str = ""):
        """The next round: resume the question's session with only what is new.
        Falls back to a new call with all the evidence if it cannot be resumed."""
        session = call.get("session")
        if session is not None and session.started:
            try:
                return self.call_model(
                    call,
                    lambda: self.clerk.follow_up(
                        session,
                        notes=notes,
                        lookups=found,
                        correction=correction,
                        model=call.get("model") or "",
                        effort=call.get("effort") or "",
                        timeout=call.get("timeout") or self.clerk.DEFAULT_TIMEOUT,
                        **changed,
                    ),
                )
            except self.clerk.ClerkBackendError as exc:
                if str(exc) == self.clerk.LOGIN_HELP:
                    raise
                log(f"session could not be resumed ({exc}); all the evidence is sent again")
                self.close_session(session)
                call["session"] = self.clerk.Session()
                call.pop("usage_from", None)
        return self.ask(question, call)

    # ------------------------------------------------------------- the turn

    def work(self, question, call, question_index, answer=None, pending_actions=None) -> None:
        """Drive Celldega's Clerk workflow for one question."""
        workflow = self.clerk.run_turn(
            answer, max_rounds=self.MAX_ACTION_ROUNDS, pending_actions=pending_actions
        )
        response = None
        reread = False
        while True:
            try:
                event = workflow.send(response)
            except StopIteration:
                return
            response = None
            kind = event["kind"]
            if kind == "answer":
                text = event["text"]
                views, problems = self.clerk.resolve_dendrogram_groups(
                    event["views"], call.get("clustergram_state"), None
                )
                if problems:
                    self.append(
                        {
                            "role": "error",
                            "content": "Some cited views were changed: " + "; ".join(problems),
                        }
                    )
                links = self.links_for(text)
                text = self.unbracket_names(text, links.get("genes", ()))
                message = {"role": "assistant", "content": text, **links}
                if views:
                    message["views"] = views
                self.append(message)
            elif kind == "findings":
                self.record_findings(event["findings"], question)
            elif kind == "notebook":
                title = str((event.get("notebook") or {}).get("title") or "Analysis")
                self.append(
                    {
                        "role": "note",
                        "content": f"Clerk suggested an analysis notebook ({title}); "
                        "drafting notebooks is not available in the app yet.",
                    }
                )
            elif kind == "error":
                self.append({"role": "error", "content": event["text"]})
                # Clerk hasn't been told: its next message carries it.
                self.untold.append(event["text"])
            elif kind == "pause":
                self.paused = {
                    "question": question,
                    "call": call,
                    "question_index": question_index,
                    "actions": event["actions"],
                }
                self.append(
                    {
                        "role": "pause",
                        "content": f"Clerk has made {event['rounds']} "
                        "lookups or view changes for this question and paused. Continue?",
                    }
                )
            elif kind == "apply":
                # A request refused when checked changed nothing; one a view refused
                # may have changed part of it, so the views are read again before
                # Clerk is told (see correct).
                reread = False
                try:
                    settings, reads = self.check_actions(event["actions"], call)
                    reread = True
                    response = {"changes": self.apply_changes(settings), "reads": reads}
                except ValueError as exc:
                    applied = list(getattr(exc, "applied", None) or [])
                    if applied:
                        # Part of the request went through: the conversation says so.
                        label = "Changed " + "; ".join(applied)
                        self.append({"role": "action", "content": label, **self.links_for(label)})
                        call.setdefault("done", []).append(label[0].lower() + label[1:])
                    response = {"error": str(exc), "applied": applied}
            elif kind == "correct":
                response = self.correct(question, call, question_index, event, reread)
            elif kind == "observe":
                changes, reads = event["changes"], event["reads"]
                did = (["Changed " + "; ".join(changes)] if changes else []) + describe_reads(reads)
                if not did:
                    did = ["Nothing needed changing (the views already showed it)"]
                involved = list(reads.get("genes") or [])
                for spec in reads.get("enrichr") or []:
                    involved += [g for g in spec["genes"] if g not in involved]
                label = ". ".join(did)
                self.append({"role": "action", "content": label, **self.links_for(label, involved)})
                options = (
                    {"extra_rows": reads.get("genes") or [], "markers": markers_needed(reads)}
                    if event["continue"]
                    else {}
                )
                views = self.refresh_views(question, **options)
                shown = [w for w in VIEWS if (event["actions"] or {}).get(w)]
                if changes and shown:
                    self.append_view(views, shown, "; ".join(changes))
                if reads.get("snapshot") is not None:
                    self.keep_snapshot(views, reads["snapshot"])
                if event["continue"]:
                    found = self.run_lookups(reads, views["clustergram_state"])
                    response = {"views": views, "found": found, "did": did}
            elif kind == "follow_up":
                views, found, did = (event["evidence"][key] for key in ("views", "found", "did"))
                changed = changed_views(call, views)
                self.use_views(call, views)
                call["lookups"] = keep_recent([*(call.get("lookups") or []), *found])
                call.setdefault("done", []).extend(d[0].lower() + d[1:] for d in did)
                note = done_note(call)
                call["notes"].append(note)
                untold = self.take_untold()
                call["notes"] += untold
                call["history"] = [
                    dict(m) for i, m in enumerate(self.messages) if i != question_index
                ]
                response = self.continue_turn(
                    question, call, changed, found, [*views["notes"], note, *untold]
                )

    def take_untold(self) -> list[str]:
        """Problems the panel showed the scientist that Clerk hasn't been told of
        (a malformed block, a request it repeated), as one note for its next
        message; then they count as told."""
        untold, self.untold = self.untold, []
        if not untold:
            return []
        return [
            "The panel reported to the scientist, about your earlier reply: " + " | ".join(untold)
        ]

    def correct(self, question, call, question_index, event, reread: bool) -> str | None:
        """Tell Clerk that a request was not carried out, and return its next reply.

        Clerk is told what went wrong and what did change, so it can send a
        corrected request or say what couldn't be done, rather than the turn
        ending with a view it believes it changed. When a view refused the
        request (``reread``), the views are read again and those that differ
        from what Clerk last saw are sent too: a refused change may be partly made.
        """
        applied = list(event.get("applied") or [])
        error = str(event["error"])
        # The engine has shown this one, and the correction tells Clerk.
        self.untold = [text for text in self.untold if text != f"Couldn't do that: {error}"]
        correction = f"Not carried out: {error.rstrip('.')}."
        if applied:
            correction += " Carried out from the same request: " + "; ".join(applied) + "."
        changed: dict = {}
        notes: list[str] = []
        if reread:
            views = self.refresh_views(question)
            changed = changed_views(call, views)
            self.use_views(call, views)
            notes = list(views["notes"])
            correction += (
                " A view named in the error may be partly changed: the views are as "
                "described in this message, or as you last saw them."
            )
            if call.get("done"):
                call["notes"].append(done_note(call))
                notes.append(call["notes"][-1])
        elif not applied:
            correction += " Nothing was changed."
        if (event.get("actions") or {}).get("lookup"):
            # A request is carried out whole or refused whole: its lookups' results
            # were never sent, and Clerk must not take them as run.
            correction += (
                " The lookups in the same request were not run either: ask for them "
                "again, in a request of their own when a change depends on what they find."
            )
        untold = self.take_untold()
        notes += untold
        # For a call that starts over with all the evidence (see continue_turn).
        call["notes"] = [*(call.get("notes") or []), *untold, correction]
        call["history"] = [dict(m) for i, m in enumerate(self.messages) if i != question_index]
        return self.continue_turn(question, call, changed, [], notes, correction=correction)

    # -------------------------------------------------------------- actions

    def check_actions(self, actions: dict, seen: dict) -> tuple[dict, dict]:
        """Check a whole ``celldega-actions`` request before anything changes.

        Returns:
            tuple: ``(settings, reads)``: the view changes to apply per view, and
            the validated lookups (run after the views are read again).

        Raises:
            ValueError: For something Clerk can't do here, or an invalid request.
                Nothing has changed.
        """
        if not isinstance(actions, dict):
            raise ValueError("the request must be an object of actions")
        if "yearbook" in actions:
            raise ValueError("no Yearbook is open with Clerk")
        unknown = sorted(set(actions) - {"clustergram", "landscape", "lookup", "snapshot"})
        if unknown:
            raise ValueError(
                f"unknown action(s) {unknown}; use 'lookup', 'clustergram', 'landscape' "
                "and/or 'snapshot'"
            )
        for name in VIEWS:
            if actions.get(name) is not None and not isinstance(actions[name], dict):
                raise ValueError(f"'{name}' must be an object of settings")
        snapshot = actions.get("snapshot")
        if snapshot is not None and not isinstance(snapshot, dict):
            raise ValueError("'snapshot' must be like {'title': ..., 'description': ...}")
        landscape_settings = actions.get("landscape")
        if landscape_settings is not None and "landscape" not in self.views:
            raise ValueError("no Landscape is open with Clerk")
        lookup = actions.get("lookup") or {}
        settings = dict(actions.get("clustergram") or {})
        if not isinstance(lookup, dict):
            raise ValueError("'lookup' must be an object")
        if lookup.get("regions") is not None:
            raise ValueError("looking for regions is not available in the Celldega desktop app")

        def names(value, what):
            if value is None:
                return []
            if isinstance(value, str) or not isinstance(value, (list, tuple)):
                raise ValueError(f"{what} must be a list of names")
            return [str(v) for v in value][: self.MAX_LOOKUP_GENES]

        def count(value, what):
            if value is None:
                return 25
            try:
                if isinstance(value, bool) or not float(value).is_integer():
                    raise ValueError
                number = int(value)
            except (TypeError, ValueError):
                raise ValueError(f"{what} must be a whole number") from None
            if number <= 0:
                raise ValueError(f"{what} must be positive")
            return number

        reads: dict = {
            "genes": names(settings.pop("lookup_genes", None), "lookup_genes")
            + names(lookup.get("genes"), "lookup.genes"),
            "markers": None,
            "enrichr": [],
            "pubmed": [],
            "snapshot": dict(snapshot) if snapshot is not None else None,
        }
        markers = lookup.get("markers")
        if markers is not None:
            if not isinstance(markers, dict):
                raise ValueError("lookup.markers must be like {'clusters': ['4'], 'n': 25}")
            reads["markers"] = {
                "clusters": None
                if markers.get("clusters") is None
                else names(markers["clusters"], "markers.clusters"),
                "n": count(markers.get("n"), "lookup.markers.n"),
            }
        enrichr = lookup.get("enrichr")
        if enrichr is not None and not isinstance(enrichr, (dict, list, tuple)):
            raise ValueError("lookup.enrichr must be a spec or a list of specs")
        specs = [enrichr] if isinstance(enrichr, dict) else list(enrichr or [])
        for spec in specs[: self.MAX_ENRICHR_REQUESTS]:
            if not isinstance(spec, dict) or not (spec.get("genes") or spec.get("cluster")):
                raise ValueError("each lookup.enrichr needs 'genes' or 'cluster'")
            reads["enrichr"].append(
                {
                    "genes": names(spec.get("genes"), "enrichr.genes"),
                    "cluster": None if spec.get("cluster") is None else str(spec["cluster"]),
                    "n": count(spec.get("n"), "lookup.enrichr.n"),
                    "libraries": names(spec.get("libraries"), "enrichr.libraries") or None,
                }
            )
        pubmed = lookup.get("pubmed")
        if pubmed is not None and not isinstance(pubmed, (str, list, tuple)):
            raise ValueError("lookup.pubmed must be a query or a list of queries")
        queries = [pubmed] if isinstance(pubmed, str) else list(pubmed or [])
        reads["pubmed"] = [str(q) for q in queries if str(q).strip()][: self.MAX_PUBMED_QUERIES]

        needs_clustergram = (
            settings
            or reads["genes"]
            or reads["markers"]
            or any(spec["cluster"] for spec in reads["enrichr"])
        )
        if needs_clustergram and "clustergram" not in self.views:
            raise ValueError("no Clustergram is open with Clerk")
        # Only the settings Clerk is offered: the views take others, to reopen a
        # saved view say, that aren't Clerk's.
        for name, given in (("clustergram", settings), ("landscape", landscape_settings or {})):
            other = sorted(set(given) - set(self.clerk.ACTION_KEYS[name]))
            if other:
                raise ValueError(
                    f"unknown {name.title()} setting(s) {other}; "
                    f"its settings are {list(self.clerk.ACTION_KEYS[name])}"
                )
        if "categories" in settings or "annotations" in settings:
            raise ValueError(LABELS_UNAVAILABLE)
        if "dendrogram_group" in settings:
            settings = self.select_dendrogram_group(settings, seen)
        for key in ("zoom_to", "selected_cells"):
            value = (landscape_settings or {}).get(key)
            if isinstance(value, dict) and "region" in value:
                raise ValueError(
                    "regions are not available in the Celldega desktop app; name clusters "
                    "or cells instead"
                )
        if landscape_settings:
            self.check_landscape_clusters(landscape_settings, seen)
        return {"clustergram": settings, "landscape": dict(landscape_settings or {})}, reads

    def select_dendrogram_group(self, settings: dict, seen: dict) -> dict:
        """Clustergram settings with ``dendrogram_group`` (a group as Clerk was
        shown it) turned into the cut it was seen at and a selection of that group."""
        for key in ("selection", "dendrogram"):
            if settings.get(key) is not None and not isinstance(settings[key], dict):
                raise ValueError(f"{key} must be an object")
        if "dendrogram" in (settings.get("selection") or {}):
            raise ValueError("use dendrogram_group or selection.dendrogram, not both")
        resolved, problems = self.clerk.resolve_dendrogram_groups(
            {"request": {"clustergram": settings}}, (seen or {}).get("clustergram_state"), None
        )
        if problems:
            raise ValueError(
                problems[0].removeprefix("view request: ")
                + "; name a dendrogram group listed for the Clustergram"
            )
        return dict(resolved["request"]["clustergram"])

    def check_landscape_clusters(self, settings: dict, seen: dict) -> None:
        """Refuse Landscape cluster names it doesn't have, where they are all
        known (it highlights nothing for a name it doesn't know, without an error)."""
        zoom_to = settings.get("zoom_to")
        named = [
            *(settings.get("clusters") or []),
            *((zoom_to.get("clusters") or []) if isinstance(zoom_to, dict) else []),
        ]
        if not named or not all(isinstance(name, (str, int, float)) for name in named):
            return
        attribute = str(settings.get("cell_attribute") or "")
        listed = ((seen or {}).get("landscape_available") or {}).get("clusters") or {}
        if (
            not isinstance(listed, dict)
            or listed.get("truncated")
            # The list is of what cells were shown by when Clerk last looked.
            or str(listed.get("attribute") or "") != attribute
        ):
            return
        known = [str(name) for name in listed.get("names") or []]
        if not known:
            return
        unknown = [name for name in dict.fromkeys(map(str, named)) if name not in set(known)]
        if not unknown:
            return
        more = len(known) - MAX_NAMES_IN_ERROR
        what = f"categories of {attribute}" if attribute else "clusters"
        raise ValueError(
            f"the Landscape has no cluster {', '.join(unknown[:10])}; its {what} are: "
            + ", ".join(known[:MAX_NAMES_IN_ERROR])
            + (f", +{more} more" if more > 0 else "")
        )

    def apply_changes(self, settings: dict) -> list[str]:
        """Apply checked view changes, the Clustergram's first (its focus or
        selection can change a linked Landscape, which then gets its own last).

        Every view is heard out before a failure is raised, so the failure is
        reported with what the other did change.

        Returns:
            list[str]: The changes made, in each view's own words.

        Raises:
            Refused: A view reported an error, or did not answer in time.
        """
        done: dict[str, list[str]] = {}
        problems = []
        for name in ("clustergram", "landscape"):
            changes = settings.get(name)
            if not changes:
                continue
            try:
                reply = self.request(name, "apply_state", {"changes": changes})
            except ViewError as exc:
                problems.append(f"{name.title()} view change failed: {exc}")
                continue
            done[name] = [str(change) for change in reply] if isinstance(reply, list) else []
        described = describe_changes(done)
        if problems:
            raise Refused("; ".join(problems), applied=described)
        return described

    # -------------------------------------------------------------- lookups

    def run_lookups(self, reads: dict, clustergram_state: dict | None) -> list[str]:
        """Run the Enrichr and PubMed lookups; returns text for the prompt.

        Results are cached (in memory, and on disk in the app's own folder), so
        a repeated lookup doesn't ask Enrichr or PubMed again, and an Enrichr
        result already shown in the conversation isn't drawn again.
        """
        lookups = self.clerk.lookups
        lookups.cache_dir = self.cache_dir
        shown = {
            (tuple(m.get("genes") or []), tuple(sorted(m.get("libraries") or {})))
            for m in self.messages
            if m.get("role") == "enrichment"
        }
        results = []
        by_cluster = {
            str(entry.get("cluster")): [g["name"] for g in entry.get("genes") or []]
            for entry in (clustergram_state or {}).get("cluster_markers") or []
        }
        for spec in reads.get("enrichr") or []:
            if spec["cluster"]:
                genes = by_cluster.get(spec["cluster"], [])[: spec["n"]]
                label = f"cluster {spec['cluster']}'s top {len(genes)} markers"
                # Ranked markers are the cluster's upregulated genes.
                title = f"Cluster {spec['cluster']} upregulated"
            else:
                genes, label = spec["genes"], f"{len(spec['genes'])} genes"
                title = label[:1].upper() + label[1:]
            if not genes:
                results.append(f"Enrichr for {label}: no genes to test.")
                continue
            try:
                found = lookups.enrichr(
                    genes, spec["libraries"] or lookups.DEFAULT_LIBRARIES, top=self.ENRICHMENT_TERMS
                )
                url = lookups.enrichr_link(genes)
                # Clerk reads the top few terms; the panel's chart scrolls through more.
                brief = {lib: terms[: self.ENRICHMENT_PROMPT_TERMS] for lib, terms in found.items()}
                results.append(lookups.format_enrichr(label, brief, url=url))
            except Exception as exc:  # network or service problems become a note
                results.append(f"Enrichr for {label} failed: {exc}")
                continue
            drawn = (
                tuple(str(g) for g in dict.fromkeys(genes)),
                tuple(sorted(lib for lib, terms in found.items() if terms)),
            )
            if drawn not in shown:
                self.append_enrichment(label, genes, found, url=url, title=title)
                shown.add(drawn)
        for query in reads.get("pubmed") or []:
            try:
                results.append(lookups.format_pubmed(query, lookups.pubmed(query)))
            except Exception as exc:
                results.append(f"PubMed search {query!r} failed: {exc}")
        return results

    def append_enrichment(
        self, label: str, genes, results: dict, *, once: bool = False, url: str = "", title: str = ""
    ) -> None:
        """Show Enrichr results in the conversation: the panel draws the top terms
        per library as bars, with the genes tested linked to the views."""

        def number(value):
            try:
                return float(value)
            except (TypeError, ValueError):
                return None

        libraries = {}
        for library, terms in (results or {}).items():
            rows = []
            for term in list(terms or [])[: self.ENRICHMENT_TERMS]:
                if not isinstance(term, dict):
                    continue
                row = {
                    "name": str(term.get("name", "")),
                    "score": number(term.get("score")) or 0.0,
                    "genes": [str(g) for g in term.get("genes") or []],
                }
                for key in ("adjusted_p", "odds_ratio"):
                    if number(term.get(key)) is not None:
                        row[key] = number(term.get(key))
                rows.append(row)
            if rows:
                libraries[str(library)] = rows
        if not libraries:
            return
        genes = [str(g) for g in dict.fromkeys(genes or []) if str(g)]
        if once:
            key = (tuple(genes), json.dumps(libraries, sort_keys=True))
            if key == self.last_enrichment:
                return
            self.last_enrichment = key
        message = {
            "role": "enrichment",
            "content": f"Enrichr results for {label}",
            # The panel folds the results under this title.
            "title": title or label,
            "label": label,
            "genes": genes,
            "libraries": libraries,
        }
        if url:
            message["url"] = url
        self.append(message)

    # ------------------------------------------------------------- findings

    def record_findings(self, findings: dict, question: str) -> None:
        """Keep the cell types Clerk proposed, and note them in the conversation."""
        recorded = []
        for item in (findings or {}).get("cell_types") or []:
            if not isinstance(item, dict) or item.get("cluster") is None or not item.get("label"):
                continue
            entry = {
                "cluster": str(item["cluster"]),
                "label": str(item["label"]),
                "confidence": str(item.get("confidence") or ""),
                "markers": [str(g) for g in item.get("markers") or []],
                "question": question,
            }
            self.findings.append(entry)
            confidence = f" ({entry['confidence']})" if entry["confidence"] else ""
            recorded.append(f"{entry['cluster']} → {entry['label']}{confidence}")
        if not recorded:
            return
        n = len(recorded)
        self.append(
            {
                "role": "action",
                "content": f"Recorded tentative cell types for {n} cluster{'s' if n != 1 else ''}",
                # The panel folds the list under the line.
                "detail": "Recorded cell types: " + ", ".join(recorded),
            }
        )
        # The latest proposal per cluster, shown when a cluster's link is hovered.
        labels = {f["cluster"]: f"{f['label']} (Clerk, tentative)" for f in self.findings}
        self.channel.send({"event": "labels", "cluster_labels": labels})


# ---------------------------------------------------------------- running


def protocol_streams():
    """stdin and stdout as the protocol's own, in UTF-8 whatever the platform's
    default; anything printed from here on goes to stderr."""
    writer = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", newline="\n")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    reader = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8")
    return reader, writer


def stop(_signal, _frame):
    raise Stopped


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--cache-dir", help="Folder keeping Enrichr and PubMed results")
    args = parser.parse_args(argv)

    reader, writer = protocol_streams()
    channel = Channel(reader, writer)
    signal.signal(signal.SIGTERM, stop)
    prepare_environment()
    try:
        backend = load_backend()
    except Exception as exc:
        log(f"Celldega's Clerk could not be loaded: {exc!r}")
        channel.send({"event": "fatal", "error": f"Celldega's Clerk could not be loaded: {exc}"})
        return 1
    host = Host(channel, backend, cache_dir=args.cache_dir)
    try:
        host.report_status()
        host.serve()
    except (Stopped, KeyboardInterrupt):
        pass
    finally:
        host.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
