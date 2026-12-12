"""Run one Claude Code CLI stream-json session (or quota query) on the accepted local socket as the logged-in desktop user."""
import json
import os
import select
import shutil
import socket
import subprocess
import sys
import tempfile

FORCED_DISALLOWED_TOOLS = [
    "Bash",
    "Edit",
    "Write",
    "Read",
    "Glob",
    "Grep",
    "WebFetch",
    "WebSearch",
    "NotebookEdit",
    "Task",
    "TodoWrite",
    "Agent",
    "Skill",
    "EnterWorktree",
    "ExitWorktree",
    "CronCreate",
    "CronDelete",
    "CronList",
    "ScheduleWakeup",
]


def resolve_claude_bin():
    candidates = [
        os.environ.get("CLAUDE_PATH", ""),
        "/home/desktop/.local/bin/claude",
        "/usr/local/bin/claude",
        shutil.which("claude") or "",
    ]
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return candidates[1]


def read_first_line(timeout_sec=10.0):
    sock = None
    try:
        sock = socket.fromfd(0, socket.AF_UNIX, socket.SOCK_STREAM)
        buf = b""
        deadline = timeout_sec
        while b"\n" not in buf and len(buf) < 65536:
            readable, _, _ = select.select([sock], [], [], deadline)
            if not readable:
                break
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        if not buf:
            return None
        line = buf.split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
        if not line:
            return None
        return json.loads(line)
    except Exception:
        return None
    finally:
        if sock is not None:
            sock.close()


def parse_json_output(stdout):
    text = (stdout or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        pass
    for line in reversed(text.splitlines()):
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            return json.loads(line)
        except Exception:
            continue
    return {"rawText": text[:4000]}


def read_quota(claude_bin):
    env = dict(os.environ)
    env["DISABLE_AUTOUPDATER"] = "1"
    env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    cmds = [
        [claude_bin, "--print", "/usage", "--output-format", "json"],
        [claude_bin, "-p", "/usage", "--output-format", "json"],
    ]
    last_err = ""
    for cmd in cmds:
        try:
            proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20, env=env)
        except FileNotFoundError:
            raise RuntimeError("CLAUDE_NOT_FOUND")
        except subprocess.TimeoutExpired:
            raise RuntimeError("CLAUDE_QUOTA_TIMEOUT")
        parsed = parse_json_output(proc.stdout)
        if proc.returncode == 0 and parsed is not None:
            return parsed
        last_err = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
    raise RuntimeError(last_err[:280] or "CLAUDE_QUOTA_FAILED")


def write_mcp_config_file(mcp_config):
    fd, path = tempfile.mkstemp(prefix="claude-mcp-", suffix=".json")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(mcp_config, fh)
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise
    return path


def main():
    os.environ["DISABLE_AUTOUPDATER"] = "1"
    os.environ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    claude_bin = resolve_claude_bin()

    msg = read_first_line()
    if isinstance(msg, dict) and msg.get("method") == "anywhere/quota":
        req_id = msg.get("id", 1)
        try:
            result = read_quota(claude_bin)
            resp = {"jsonrpc": "2.0", "id": req_id, "result": result}
        except Exception as err:
            resp = {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(err)}}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
        return

    params = msg.get("params", {}) if isinstance(msg, dict) and msg.get("method") == "anywhere/launch" else {}
    if not isinstance(params, dict):
        params = {}

    disallowed = list(FORCED_DISALLOWED_TOOLS)
    extra_disallowed = params.get("disallowedTools")
    if isinstance(extra_disallowed, list):
        for item in extra_disallowed:
            if isinstance(item, str) and item and item not in disallowed:
                disallowed.append(item)

    args = [
        claude_bin,
        "--print",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool", "stdio",
        "--strict-mcp-config",
        "--disallowedTools", ",".join(disallowed),
    ]

    mcp_config = params.get("mcpConfig")
    if isinstance(mcp_config, dict):
        mcp_path = write_mcp_config_file(mcp_config)
        args.extend(["--mcp-config", mcp_path])

    resume_id = params.get("resumeSessionId")
    if isinstance(resume_id, str) and resume_id.strip():
        args.extend(["--resume", resume_id.strip()])

    model = params.get("model")
    if isinstance(model, str) and model.strip():
        args.extend(["--model", model.strip()])

    effort = params.get("effort")
    if isinstance(effort, str) and effort.strip() in ("low", "medium", "high", "max"):
        args.extend(["--effort", effort.strip()])

    append_prompt = params.get("appendSystemPrompt")
    if isinstance(append_prompt, str) and append_prompt.strip():
        args.extend(["--append-system-prompt", append_prompt])

    os.execv(args[0], args)


if __name__ == "__main__":
    main()
