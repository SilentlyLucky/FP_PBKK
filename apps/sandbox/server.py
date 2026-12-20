"""PromptLab code sandbox.

Runs model written code for the v4 agent: Python tool calls in math TIR,
example tests for coding in several languages, and symbolic answer comparison
with math-verify. The container has no network route out, no secrets, a
read-only root and a tmpfs /tmp. Every execution is a fresh child process with
CPU, memory, file size and process limits, killed with its whole process group
on timeout. Python limits follow the PromptLab pilot (common.py run_python).
"""

import json
import logging
import math
import os
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("SANDBOX_HOST", "0.0.0.0")
PORT = int(os.environ.get("SANDBOX_PORT", "8090"))
WORK_ROOT = os.environ.get("SANDBOX_WORK_DIR", "/tmp")
# Outside the container (local checks), children can be put in their own user
# and network namespace like the pilot did: SANDBOX_UNSHARE=1.
CHILD_PREFIX = ["unshare", "-rn"] if os.environ.get("SANDBOX_UNSHARE") == "1" else []
MAX_PARALLEL = int(os.environ.get("SANDBOX_MAX_PARALLEL", "4"))
MAX_BODY_BYTES = 2 * 1024 * 1024
MAX_CODE_CHARS = 100_000
MAX_TESTS = 16
CPU_SECONDS = 10
MEMORY_BYTES = 1 << 30
FILE_BYTES = 10 << 20
# Counts threads of the sandbox user. Node and the JVM start a few each.
MAX_PROCESSES = int(os.environ.get("SANDBOX_MAX_PROCESSES", "200"))
RUN_TIMEOUT_SECONDS = 15
TEST_TIMEOUT_SECONDS = 6
COMPILE_TIMEOUT_SECONDS = 30
MAX_OUTPUT_CHARS = 2000
CHILD_ENV = {
    "PATH": os.environ.get("SANDBOX_PATH", "/usr/local/bin:/usr/bin:/bin"),
    "OPENBLAS_NUM_THREADS": "1",
    "OMP_NUM_THREADS": "1",
    "MKL_NUM_THREADS": "1",
    "PYTHONDONTWRITEBYTECODE": "1",
    "LANG": "C.UTF-8",
}
SLOTS = threading.BoundedSemaphore(MAX_PARALLEL)
logging.getLogger("math_verify").setLevel(logging.ERROR)

# SQL runs in an in-memory SQLite database through Python's sqlite3 module.
# The setup script (CREATE and INSERT from the example) comes on stdin before
# the query. Rows print like the sqlite3 shell: columns joined with "|".
SQL_RUNNER = r"""
import sqlite3, sys
setup = sys.stdin.read()
query = open("main.sql", encoding="utf-8").read()
db = sqlite3.connect(":memory:")
script = (setup + "\n" + query).strip()
statements, buffer = [], ""
for line in script.splitlines(keepends=True):
    buffer += line
    if sqlite3.complete_statement(buffer):
        statements.append(buffer.strip())
        buffer = ""
if buffer.strip():
    statements.append(buffer.strip())
for statement in statements:
    cursor = db.execute(statement)
    if cursor.description:
        for row in cursor.fetchall():
            print("|".join("" if v is None else str(v) for v in row))
db.commit()
"""

# name: file, compile command or None, run command, memory limit or None.
# Node and the JVM reserve large virtual memory, so they get heap flags and
# rely on the container memory limit instead of RLIMIT_AS.
LANGUAGES = {
    "python": ("main.py", None, [sys.executable, "-I", "main.py"], MEMORY_BYTES),
    "c": ("main.c", ["gcc", "-O2", "-std=c17", "main.c", "-o", "main", "-lm"], ["./main"], MEMORY_BYTES),
    "cpp": ("main.cpp", ["g++", "-O2", "-std=c++17", "main.cpp", "-o", "main"], ["./main"], MEMORY_BYTES),
    "javascript": ("main.js", None, ["node", "--max-old-space-size=512", "main.js"], None),
    "typescript": (
        "main.ts",
        None,
        ["node", "--experimental-strip-types", "--no-warnings", "--max-old-space-size=512", "main.ts"],
        None,
    ),
    "sql": ("main.sql", None, [sys.executable, "-I", "-c", SQL_RUNNER], MEMORY_BYTES),
    "bash": ("main.sh", None, ["bash", "main.sh"], MEMORY_BYTES),
    "java": (
        "Main.java",
        ["javac", "-J-Xmx256m", "-J-XX:+UseSerialGC", "Main.java"],
        ["java", "-Xmx256m", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-XX:-UsePerfData", "-cp", ".", "Main"],
        None,
    ),
}
TOOLS = {
    "python": sys.executable,
    "c": "gcc",
    "cpp": "g++",
    "javascript": "node",
    "typescript": "node",
    "sql": sys.executable,
    "bash": "bash",
    "java": "javac",
}
# Languages whose examples can be checked as assert lines appended to the code.
ASSERT_LANGUAGES = {"python", "javascript", "typescript"}


def available_languages():
    path = CHILD_ENV["PATH"]
    return sorted(name for name, tool in TOOLS.items() if shutil.which(tool, path=path))


def _limits(memory):
    def apply():
        resource.setrlimit(resource.RLIMIT_CPU, (CPU_SECONDS, CPU_SECONDS))
        if memory is not None:
            resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        resource.setrlimit(resource.RLIMIT_FSIZE, (FILE_BYTES, FILE_BYTES))
        resource.setrlimit(resource.RLIMIT_NPROC, (MAX_PROCESSES, MAX_PROCESSES))
        os.setsid()

    return apply


def _spawn(command, work, stdin_data, timeout, memory):
    """One child process. Returns (ok, stdout, stderr, seconds, timed_out)."""
    started = time.monotonic()
    child = subprocess.Popen(
        [*CHILD_PREFIX, *command],
        cwd=work,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**CHILD_ENV, "HOME": work, "TMPDIR": work},
        preexec_fn=_limits(memory),
    )
    try:
        out, err = child.communicate(stdin_data, timeout=timeout)
        timed_out = False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        out, err = child.communicate()
        timed_out = True
    seconds = time.monotonic() - started
    if timed_out:
        return False, out or "", "TimeoutError: execution exceeded time limit", seconds, True
    ok = child.returncode == 0
    if not ok and not (err or "").strip():
        sig = -child.returncode if child.returncode < 0 else None
        err = (
            f"Process killed by signal {sig}: CPU or memory limit exceeded"
            if sig
            else f"Process exited with code {child.returncode}"
        )
    return ok, out or "", err or "", seconds, False


class Program:
    """Source written to a fresh directory and compiled once, then run per test."""

    def __init__(self, language, code):
        self.language = language
        self.file, self.compile_command, self.run_command, self.memory = LANGUAGES[language]
        self.code = code
        self.work = None
        self.compile_error = None

    def __enter__(self):
        SLOTS.acquire()
        try:
            self.work = tempfile.mkdtemp(dir=WORK_ROOT)
            self._write(self.code)
        except BaseException:
            if self.work:
                shutil.rmtree(self.work, ignore_errors=True)
            SLOTS.release()
            raise
        if self.compile_command:
            ok, _, err, _, _ = _spawn(
                self.compile_command, self.work, "", COMPILE_TIMEOUT_SECONDS, None
            )
            if not ok:
                self.compile_error = "CompileError: " + err.strip()[-1200:]
        return self

    def _write(self, source):
        with open(os.path.join(self.work, self.file), "w", encoding="utf-8") as handle:
            handle.write(source)

    def run(self, stdin_data, timeout):
        return _spawn(self.run_command, self.work, stdin_data, timeout, self.memory)

    def run_with_assert(self, line, timeout):
        """Appends one assert to an interpreted program and runs it."""
        if self.language == "python":
            self._write(self.code + "\n\n" + line + "\n")
        else:
            self._write(
                self.code
                + "\n;{ const assert = process.getBuiltinModule('node:assert');\n"
                + line
                + "\n}\n"
            )
        try:
            return self.run("", timeout)
        finally:
            self._write(self.code)

    def __exit__(self, *_exc):
        shutil.rmtree(self.work, ignore_errors=True)
        SLOTS.release()
        return False


def _clip(text, limit=MAX_OUTPUT_CHARS):
    if len(text) <= limit:
        return text
    half = limit // 2
    return text[:half] + "\n...[truncated]...\n" + text[-half:]


def run_code(code, stdin_data="", language="python", timeout=RUN_TIMEOUT_SECONDS):
    with Program(language, code) as program:
        if program.compile_error:
            return {"ok": False, "output": _clip(program.compile_error), "seconds": 0}
        ok, out, err, seconds, _ = program.run(stdin_data, timeout)
    text = out if ok else (out + ("\n" if out else "") + err.strip()[-1200:])
    return {"ok": ok, "output": _clip(text), "seconds": round(seconds, 3)}


def _tokens_match(expected, actual):
    """Line by line, whitespace insensitive, numbers compared with tolerance."""
    want = [line.split() for line in expected.strip().splitlines()]
    got = [line.split() for line in actual.strip().splitlines()]
    if len(want) != len(got):
        return False
    for left, right in zip(want, got):
        if len(left) != len(right):
            return False
        for a, b in zip(left, right):
            if a == b:
                continue
            try:
                x, y = float(a), float(b)
            except ValueError:
                return False
            if not math.isclose(x, y, rel_tol=1e-6, abs_tol=1e-6):
                return False
    return True


def _syntax_error(language, code):
    if language != "python":
        return None
    try:
        compile(code, "main.py", "exec")
    except (SyntaxError, ValueError) as error:
        return f"SyntaxError: {error}"
    return None


def check_code(code, io_tests, asserts, language="python"):
    """Example tests. Without examples, the code must compile and run."""
    if not code.strip():
        return {"ok": False, "passed": 0, "total": 0, "feedback": "No code returned"}
    syntax = _syntax_error(language, code)
    if syntax:
        return {"ok": False, "passed": 0, "total": 0, "feedback": syntax}
    if language not in ASSERT_LANGUAGES:
        asserts = []
    total = len(io_tests) + len(asserts)
    with Program(language, code) as program:
        if program.compile_error:
            return {"ok": False, "passed": 0, "total": total, "feedback": _clip(program.compile_error)}
        if total == 0:
            ok, _, err, _, timed_out = program.run("", TEST_TIMEOUT_SECONDS)
            tail = err.strip().splitlines()[-1:] if err.strip() else []
            # A program that waits for input fails on empty stdin. That is fine
            # when there is no example to feed it.
            input_only = (
                not ok
                and not timed_out
                and tail
                and any(
                    marker in tail[0]
                    for marker in ("EOFError", "NoSuchElementException", "no such table")
                )
            )
            if ok or input_only:
                return {"ok": True, "passed": 0, "total": 0, "feedback": None}
            return {"ok": False, "passed": 0, "total": 0, "feedback": _clip(err.strip()[-1200:])}
        passed = 0
        feedback = None
        for test in io_tests:
            # Typed input ends with a line break. Without it `wc -l` and line
            # readers miss the last line.
            stdin_data = test["input"]
            if stdin_data and not stdin_data.endswith("\n"):
                stdin_data += "\n"
            ok, out, err, _, _ = program.run(stdin_data, TEST_TIMEOUT_SECONDS)
            if ok and _tokens_match(test["output"], out):
                passed += 1
            elif feedback is None:
                feedback = json.dumps(
                    {
                        "input": test["input"][:600],
                        "expected": test["output"][:600],
                        "output": out[:600],
                        "error": err.strip()[-600:] or None,
                    },
                    ensure_ascii=False,
                )
        for line in asserts:
            ok, _, err, _, _ = program.run_with_assert(line, TEST_TIMEOUT_SECONDS)
            if ok:
                passed += 1
            elif feedback is None:
                feedback = json.dumps(
                    {"assert": line[:600], "error": err.strip()[-600:] or "AssertionError"},
                    ensure_ascii=False,
                )
    return {"ok": passed == total, "passed": passed, "total": total, "feedback": feedback}


_verify = None


def same_answer(a, b):
    """Symbolic equality of two boxed answers, as in the pilot."""
    global _verify
    if a is None or b is None:
        return False
    if _verify is None:
        from math_verify import parse, verify

        _verify = (parse, verify)
    parse, verify = _verify
    try:
        pa = parse("$\\boxed{" + a + "}$", parsing_timeout=None)
        pb = parse("$\\boxed{" + b + "}$", parsing_timeout=None)
        return bool(verify(pa, pb, timeout_seconds=None)) or bool(
            verify(pb, pa, timeout_seconds=None)
        )
    except Exception:
        return a.strip() == b.strip()


def _text(value, limit):
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError("invalid text field")
    return value


def _language(value):
    if value not in LANGUAGES or value not in available_languages():
        raise ValueError("unsupported language")
    return value


def _handle(path, body):
    if path == "/run":
        return run_code(
            _text(body.get("code"), MAX_CODE_CHARS),
            _text(body.get("stdin", ""), MAX_BODY_BYTES // 2),
            _language(body.get("language", "python")),
        )
    if path == "/check":
        io_tests = body.get("io_tests") or []
        asserts = body.get("asserts") or []
        if not isinstance(io_tests, list) or not isinstance(asserts, list):
            raise ValueError("tests must be lists")
        if len(io_tests) + len(asserts) > MAX_TESTS:
            raise ValueError("too many tests")
        io_clean = [
            {"input": _text(t.get("input"), 20_000), "output": _text(t.get("output"), 20_000)}
            for t in io_tests
            if isinstance(t, dict)
        ]
        assert_clean = [_text(line, 2_000) for line in asserts]
        return check_code(
            _text(body.get("code"), MAX_CODE_CHARS),
            io_clean,
            assert_clean,
            _language(body.get("language", "python")),
        )
    if path == "/same":
        a, b = body.get("a"), body.get("b")
        a = None if a is None else _text(a, 2_000)
        b = None if b is None else _text(b, 2_000)
        return {"same": same_answer(a, b)}
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "PromptLabSandbox/1"

    def log_message(self, *_args):
        return

    def _reply(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            self._reply(200, {"ok": True, "languages": available_languages()})
        else:
            self._reply(404, {"error": "not_found"})

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        if length <= 0 or length > MAX_BODY_BYTES:
            self._reply(413, {"error": "body_size"})
            return
        try:
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("body must be an object")
            result = _handle(self.path, body)
        except (ValueError, TypeError, json.JSONDecodeError):
            self._reply(400, {"error": "invalid_request"})
            return
        except Exception:
            self._reply(500, {"error": "sandbox_failure"})
            return
        if result is None:
            self._reply(404, {"error": "not_found"})
        else:
            self._reply(200, result)


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
