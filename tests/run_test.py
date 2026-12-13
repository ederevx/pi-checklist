#!/usr/bin/env python3
"""Regressions for this repository's validation runner.

`run.py` judges a step by its own exit status and by what the suite
reported. Two behaviours are easy to lose and expensive to lose quietly:
a case that reports itself blocked must fail the gate even when every
worker exited zero, and a job tree the kit retained must stay on disk
instead of disappearing with the run's scratch directory.

Usage:
    python3 tests/run_test.py
"""

import contextlib
import importlib.util
import io
import os
import shutil
import sys
import tempfile
import unittest

TESTS = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(TESTS)

sys.path.insert(0, TESTS)


def load_runner():
    """The runner as a module, so its classes can be exercised directly."""
    spec = importlib.util.spec_from_file_location(
        "pi_checklist_runner", os.path.join(TESTS, "run.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class BlockedCaseTests(unittest.TestCase):
    """A blocked case is a failed step; an unsupported case is not."""

    def setUp(self):
        self.runner = load_runner()
        self.result = self.runner.result

    def step_with(self, skipped, returncode=0):
        """One step whose suite reported `skipped` and exited cleanly."""
        step = self.runner.Step("extension tests", (sys.executable,))
        step.returncode = returncode
        step.skipped = list(skipped)
        step.problems.extend(
            self.runner.Step.blocked_cases(step.skipped))
        return step

    def judged(self, step):
        """The step's verdict, without its report lines."""
        with contextlib.redirect_stdout(io.StringIO()):
            return step.finish()

    def test_a_blocked_case_with_a_zero_worker_exit_fails_the_step(self):
        blocked = self.result.Skipped(
            name="report agreement", reason="peer unresolved",
            kind=self.result.BLOCKED, executed=True)
        step = self.step_with([blocked])
        self.assertEqual(
            step.problems, ["blocked: report agreement: peer unresolved"])
        self.assertFalse(self.judged(step))

    def test_an_unsupported_case_remains_permissible(self):
        unsupported = self.result.Skipped(
            name="unsupported screen", reason="host lacks tmux")
        step = self.step_with([unsupported])
        self.assertEqual(step.problems, [])
        self.assertTrue(self.judged(step))


class ScratchTests(unittest.TestCase):
    """The run's own directory is removed only when it is empty."""

    def setUp(self):
        self.runner = load_runner()
        self.root = tempfile.mkdtemp(prefix="pi-checklist-scratch-test-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_a_tree_still_holding_a_job_is_retained(self):
        path = os.path.join(self.root, "run")
        os.mkdir(path)
        with open(os.path.join(path, "held.txt"), "w", encoding="utf-8") as f:
            f.write("kept\n")
        note = self.runner.Scratch(path).release()
        self.assertIn("scratch retained", note)
        self.assertTrue(os.path.isdir(path))

    def test_an_empty_tree_is_removed(self):
        path = os.path.join(self.root, "run")
        os.mkdir(path)
        self.assertIsNone(self.runner.Scratch(path).release())
        self.assertFalse(os.path.exists(path))


if __name__ == "__main__":
    unittest.main()
