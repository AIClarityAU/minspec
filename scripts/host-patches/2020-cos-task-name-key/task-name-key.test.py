#!/usr/bin/env python3
"""Regression test for #2020: one standing task per visible name in `cos.py task`.

Drives the real cmd_task / overdue_tasks against a state file in a temp dir.
Target: COS_PY, else the cos.py one directory above this file's tests/ folder.
No network, and the live state file is never opened.
"""
import argparse
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
from importlib.machinery import SourceFileLoader

HERE = os.path.dirname(os.path.abspath(__file__))
COS_PY = os.environ.get("COS_PY") or os.path.join(HERE, "..", "cos.py")

sys.dont_write_bytecode = True
TMP = tempfile.mkdtemp()
os.environ["HOME"] = TMP
loader = SourceFileLoader("cos_under_test", COS_PY)
cos = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(cos)
cos.STATE = os.path.join(TMP, "state.json")

FAILED = []


def check(label, ok):
    print(("ok   " if ok else "FAIL ") + label)
    if not ok:
        FAILED.append(label)


def task(add=None, done=None, remove=None, every=2.0, note=""):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = cos.cmd_task(argparse.Namespace(
            add=add, done=done, remove=remove, every=every, note=note))
    return rc, out.getvalue()


def seed(tasks):
    with open(cos.STATE, "w") as fh:
        json.dump({"tasks": tasks, "other": 1}, fh)


def state():
    with open(cos.STATE) as fh:
        return json.load(fh)


def rows(output):
    return [ln.split()[0] for ln in output.splitlines()
            if ln.startswith("  ") and ln.rstrip().endswith(("OVERDUE", " ok"))]


# Writer: a name that prints the same is the same task.
seed({})
task(add="session-collisions", note="n")
for variant in ("session-collisions ", " session-collisions", "session-collisions\n",
                "session-​collisions"):
    task(add=variant, note="n")
check("add: look-alike names make one row", list(state()["tasks"]) == ["session-collisions"])
check("add: one overdue alert", len(cos.overdue_tasks()) == 1)
task(done="session-collisions ")
check("done: look-alike name discharges the task", cos.overdue_tasks() == [])
rc, _ = task(add="   ")
check("add: a blank name is refused", rc == 2 and list(state()["tasks"]) == ["session-collisions"])
task(remove="session-collisions\t")
check("remove: look-alike name removes the task", state()["tasks"] == {})

# Rows already stored: folded deliberately, nothing lost.
seed({"chore": {"every_h": 12, "last_done": 0, "note": "first", "added": 50},
      "chore ": {"every_h": 2, "last_done": 100, "note": "second", "added": 10},
      "chore  ": {"every_h": 6, "last_done": 70, "note": "first", "added": 90}})
check("stored duplicates: one overdue alert", [n for n, _ in cos.overdue_tasks()] == ["chore"])
check("stored duplicates: reading alone writes nothing", len(state()["tasks"]) == 3)
_, out = task()
check("stored duplicates: one printed row", rows(out) == ["chore"])
check("stored duplicates: the fold is reported", "folded 2 duplicate" in out)
check("stored duplicates: fields and notes survive", state()["tasks"] == {
    "chore": {"every_h": 2, "last_done": 100, "note": "first\n---\nsecond", "added": 10}})
check("stored duplicates: other state keys untouched", state()["other"] == 1)

# Renderer: distinct tasks never print as identical rows.
seed({})
long_a, long_b = "x" * 24 + "-a", "x" * 24 + "-b"
task(add=long_a)
_, out = task(add=long_b)
check("render: long names are printed in full", rows(out) == [long_a, long_b])

print(f"{len(FAILED)} failed")
sys.exit(1 if FAILED else 0)
