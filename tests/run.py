#!/usr/bin/env python3
"""pi-checklist validation runner: the static lint, then every manifest
suite through the pin-checked test kit. Zero dependencies (stdlib only).

The kit is vendored, so it is verified before any module of it - or any
suite that uses it - is imported. One pool then runs the lint and one job
per `*.test.ts` file in manifest order, never more at once than this host
has processors. `harness.ts` is declared in the manifest too: the list is
checked against every TypeScript file in the directory, and the harness is
the worker's import, not a suite of its own.

Usage:
    python3 tests/run.py
"""

import os
import shlex
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TESTS = os.path.join(REPO, "tests")
HARNESS = os.path.join(TESTS, "harness.ts")
MANIFEST = os.path.join(TESTS, "manifest.txt")
# Every TypeScript file in tests/ is declared; only suites become jobs.
DECLARED = ".ts"
SUFFIX = ".test.ts"
SCRATCH_TASK = "pi-checklist-tests"

sys.path.insert(0, TESTS)

from kit import verify  # noqa: E402

verify.verify(os.path.join(TESTS, "kit"))

from kit import configuration  # noqa: E402
from kit import manifest  # noqa: E402
from kit import pool as scheduler  # noqa: E402
from kit import process as supervisor  # noqa: E402
from kit import result  # noqa: E402
from kit import typescript  # noqa: E402


def host_scratch():
    """The host's scratch directory: a harness-provided TMPDIR first, else
    this suite's own directory under ~/.tmp (never /tmp, never ~/tmp)."""
    scratch = os.environ.get("TMPDIR") or os.path.join(
        os.path.expanduser("~/.tmp"), SCRATCH_TASK)
    os.makedirs(scratch, exist_ok=True)
    return scratch


def job_log(outcome):
    """A job's own output, and what the pool had to say about it."""
    text = ""
    if outcome.log_path:
        try:
            with open(outcome.log_path, "r", encoding="utf-8",
                      errors="replace") as handle:
                text = handle.read()
        except OSError:
            text = ""
    if outcome.error:
        text += "%s: %s\n" % (outcome.job.name, outcome.error)
    return text if not text or text.endswith("\n") else text + "\n"


class Step:
    """One command, judged by its own exit status."""

    def __init__(self, name, command):
        self.name = name
        self.command = tuple(command)
        self.jobs = ()
        self.held = ()
        self.returncode = 0
        self.problems = []
        self.failed = []
        self.ran = 0
        self.passed = 0
        self.skipped = []

    def prepare(self, pool, settings):
        """The jobs this step submits, numbered from zero."""
        self.jobs = (result.Job(
            index=0, name=self.name, command=self.command, cwd=REPO,
            timeout_seconds=settings.timeout),)
        return self.jobs

    def report(self, outcomes):
        """Print this step's own output, and read what it measured."""
        print("== %s ==" % (self.name,))
        owned = self.held + tuple(outcomes)
        for outcome in owned:
            print("command: " + shlex.join(outcome.job.command))
            sys.stdout.write(job_log(outcome))
        self.accept(outcomes)
        return owned

    def accept(self, outcomes):
        """Read every outcome, in job order, into this step's verdict."""
        self.returncode = next(
            (outcome.returncode or 1 for outcome in outcomes
             if outcome.failed), 0)
        for outcome in outcomes:
            if outcome.error:
                self.problems.append(
                    "%s: %s" % (outcome.job.name, outcome.error))

    def finish(self):
        """Judge this step once its trees are back in the pool."""
        ok = self.returncode == 0 and not self.failed and not self.problems
        print("%s: %s" % (self.name, "ok" if ok else "FAILED"))
        for note in self.problems:
            print("  problem: %s" % (note,))
        return ok

    @staticmethod
    def blocked_cases(skipped):
        """A case that reported itself blocked has not run here, so the
        step fails on it however the worker exited."""
        return ["blocked: %s: %s" % (entry.name, entry.reason)
                for entry in skipped if entry.kind == result.BLOCKED]


class SuiteStep(Step):
    """The manifest's Node files, as one suite of structured results."""

    def __init__(self, name, root, directory, harness, timeout_seconds):
        super().__init__(name, ())
        self.directory = directory
        self.suite = typescript.TypeScriptSuite(
            root, harness, timeout_seconds)
        names = manifest.load(
            os.path.join(directory, "manifest.txt"), directory, DECLARED)
        self.files = tuple(
            entry for entry in names if entry.endswith(SUFFIX))
        if not self.files:
            raise manifest.ManifestError(
                "%s declares no %s files" % (MANIFEST, SUFFIX))

    def prepare(self, pool, settings):
        """Ask the suite once, then submit one job per test file."""
        self.held = tuple(pool.run((self.suite.preflight_job(),)))
        if not self._may_run(self.held[0]):
            return ()
        self.jobs = self.suite.jobs(self.files)
        return self.jobs

    def _may_run(self, outcome):
        """Whether this host may run the suite: any problem refuses it."""
        if outcome.failed:
            self.problems.append(
                "%s: %s" % (outcome.job.name,
                            outcome.error or "preflight failed"))
            return False
        try:
            reason = typescript.read_preflight(outcome)
        except ValueError as error:
            self.problems.append(str(error))
            return False
        if reason:
            self.problems.append("suite blocked: %s" % (reason,))
            return False
        return True

    def accept(self, outcomes):
        """Every file's document, combined in manifest order."""
        super().accept(outcomes)
        measured = []
        for outcome in outcomes:
            try:
                measured.append(result.read_result(outcome))
            except ValueError as error:
                self.problems.append(str(error))
        if not measured:
            return
        total = result.combine(measured)
        self.ran = total.ran
        self.passed = total.passed
        self.failed = list(total.failed)
        self.skipped = list(total.skipped)
        self.problems.extend(Step.blocked_cases(self.skipped))


class Gate:
    """Plan every step, run one shared queue, and report in plan order."""

    def __init__(self, plan, pool):
        self.plan = tuple(plan)
        self.pool = pool
        self.shared = ()
        self.slices = {}
        self.pending = {}
        self.released = set()

    def run(self):
        """Plan, run, read back, and leave no job tree behind."""
        failed = []
        try:
            self.plan_jobs()
            shared = self.pool.run(self.shared)
            for step, (start, end) in self.slices.items():
                self.pending[step] = tuple(shared[start:end])
            for step in self.plan:
                owned = step.report(self.pending.get(step, ()))
                self.release(step, owned)
                if not step.finish():
                    failed.append(step)
        finally:
            for step in self.plan:
                self.release(step, self.pending.pop(step, ()) + step.held)
        return failed

    def plan_jobs(self):
        """Ask each step for its jobs, numbering the shared ones as they arrive."""
        shared = []
        for step in self.plan:
            try:
                planned = tuple(step.prepare(self.pool, self.pool.settings))
            except (ValueError, OSError) as error:
                step.problems.append(
                    "%s: %s" % (type(error).__name__, error))
                planned = ()
            start = len(shared)
            for job in planned:
                shared.append(result.Job(
                    index=len(shared), name=job.name, command=job.command,
                    cwd=job.cwd, timeout_seconds=job.timeout_seconds,
                    kind=job.kind))
            self.slices[step] = (start, len(shared))
        self.shared = tuple(shared)

    def release(self, step, outcomes):
        """One job's tree back to the pool; a failure is that step's, named."""
        for outcome in outcomes:
            if id(outcome) in self.released:
                continue
            self.released.add(id(outcome))
            try:
                self.pool.process.cleanup(outcome)
            except (OSError, ValueError) as error:
                step.problems.append(
                    "%s: cleanup: %s" % (outcome.job.name, error))


class Scratch:
    """This run's own directory, removed only when nothing is left inside:
    a tree the kit retained for an unconfirmed process stays on disk and
    fails the gate instead of disappearing with it."""

    def __init__(self, path):
        self.path = path

    def release(self):
        """Remove an empty tree, or report what stopped it."""
        try:
            os.rmdir(self.path)
        except OSError as error:
            return "scratch retained: %s: %s" % (self.path, error)
        return None


def main(arguments):
    """Run the lint and the suite, and report what they measured."""
    if arguments:
        print("usage: python3 tests/run.py", file=sys.stderr)
        return 1
    settings = configuration.Configuration.from_environment()
    tree = Scratch(tempfile.mkdtemp(
        prefix="pi-checklist-run-", dir=host_scratch()))
    pool = scheduler.TestPool(
        process=supervisor.Process(tree.path, settings), settings=settings)
    status = 1
    try:
        plan = [
            Step("OOP + format lint",
                 (sys.executable, os.path.join(TESTS, "oop_lint.py"))),
            Step("gate regressions",
                 (sys.executable, os.path.join(TESTS, "run_test.py"))),
            SuiteStep("extension tests", REPO, TESTS, HARNESS,
                      settings.timeout),
        ]
        failed = Gate(plan, pool).run()
        suite = plan[-1]
        print("== validation report ==")
        print("command: " + shlex.join([sys.executable] + sys.argv))
        print("tests: %d ran, %d passed, %d failed, %d skipped"
              % (suite.ran, suite.passed, len(suite.failed),
                 len(suite.skipped)))
        for name in suite.failed:
            print("  failed: %s" % (name,))
        status = 1 if failed else 0
    finally:
        note = tree.release()
        if note:
            print(note, file=sys.stderr)
            status = 1

    print()
    print("validation failed" if status else
          "every step passed on this host")
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
