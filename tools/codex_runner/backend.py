"""Direct Responses calls to the Codex subscription backend (chatgpt.com/backend-api/codex) with the
Codex CLI's own ChatGPT sign-in (~/.codex/auth.json), without the 4,264 input tokens `codex exec`
adds to every call (measured on Sol, 2026-10-25). The backend reuses its cache only within one
session (the session_id header) and only for a request that begins with an earlier request's whole
input: an identical repeat reads it, calls that merely share their opening (the same instructions,
the same page images first, even the same schema) do not."""
import base64
import json
import mimetypes
import os
import threading
import time
import uuid
from pathlib import Path

import httpx

URL = "https://chatgpt.com/backend-api/codex/responses"
REFRESH_URL = "https://auth.openai.com/oauth/token"
CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"  # the Codex CLI's public OAuth client
TRANSIENT = {408, 409, 429, 500, 502, 503, 504}
_lock = threading.Lock()


def _auth_path():
    return Path(os.environ.get("CODEX_HOME", "").strip() or Path.home() / ".codex") / "auth.json"


def _expiry(token):
    try:
        payload = token.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("exp")
    except (IndexError, ValueError):
        return None


def credentials():
    """(access token, account id), refreshed and written back when it is about to expire."""
    with _lock:
        path = _auth_path()
        auth = json.loads(path.read_text(encoding="utf-8"))
        tokens = auth.get("tokens") or {}
        if auth.get("auth_mode") != "chatgpt" or not tokens.get("access_token"):
            raise RuntimeError(f"{path} holds no ChatGPT sign-in: run codex login")
        expiry = _expiry(tokens["access_token"])
        if expiry is None or time.time() < expiry - 60:
            return tokens["access_token"], tokens.get("account_id")
        fresh = httpx.post(REFRESH_URL, json={"client_id": CLIENT_ID, "grant_type": "refresh_token",
                                              "refresh_token": tokens["refresh_token"]}, timeout=30).raise_for_status().json()
        tokens.update({k: fresh[k] for k in ("access_token", "refresh_token", "id_token") if fresh.get(k)})
        auth.update(tokens=tokens, last_refresh=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        temporary = path.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(auth, indent=2), encoding="utf-8")
        temporary.replace(path)
        return tokens["access_token"], tokens.get("account_id")


def image(path):
    """A page image at detail high, as `codex exec --image` sends it."""
    kind = mimetypes.guess_type(str(path))[0] or "image/png"
    return {"type": "input_image", "detail": "high", "image_url": f"data:{kind};base64," + base64.b64encode(Path(path).read_bytes()).decode()}


def text(value):
    return {"type": "input_text", "text": value}


def usage(response):
    """The call's token counts under the names `codex exec` reports."""
    u = response.get("usage") or {}
    details = u.get("input_tokens_details") or {}
    counts = {"input_tokens": u.get("input_tokens", 0), "cached_input_tokens": details.get("cached_tokens", 0),
              "output_tokens": u.get("output_tokens", 0), "reasoning_output_tokens": (u.get("output_tokens_details") or {}).get("reasoning_tokens", 0)}
    if details.get("cache_write_tokens") is not None:
        counts["cache_write_input_tokens"] = details["cache_write_tokens"]
    counts["total_tokens"] = counts["input_tokens"] + counts["output_tokens"]
    return counts


def respond(*, instructions, content, schema, model, effort, cache_key, timeout_seconds, log):
    """One structured answer. content: the user message's parts in order (text() and image());
    cache_key: the cache's key and the session. Returns the answer's text; its events go to log."""
    body = {"model": model, "instructions": instructions, "store": False, "stream": True,
            "input": [{"type": "message", "role": "user", "content": content}],
            "reasoning": {"effort": effort}, "prompt_cache_key": cache_key,
            "text": {"format": {"type": "json_schema", "name": "answer", "strict": True, "schema": schema}}}
    for attempt in range(5):
        if attempt:
            time.sleep(min(60, 5 * 2 ** attempt))
        token, account = credentials()
        headers = {"Authorization": "Bearer " + token, "OpenAI-Beta": "responses=experimental", "originator": "codex_cli_rs",
                   "Accept": "text/event-stream", "session_id": cache_key, **({"ChatGPT-Account-ID": account} if account else {})}
        try:
            with httpx.stream("POST", URL, headers=headers, json=body, timeout=httpx.Timeout(timeout_seconds, connect=30)) as response:
                if response.status_code in TRANSIENT:
                    log.write(json.dumps({"type": "http.retry", "status": response.status_code}) + "\n")
                    continue
                if response.status_code != 200:
                    raise RuntimeError(f"backend answered {response.status_code}: {response.read().decode(errors='replace')[:2000]}")
                answer = []
                for line in response.iter_lines():
                    if not line.startswith("data: "):
                        continue
                    event = json.loads(line[6:])
                    kind = event.get("type", "")
                    if kind == "response.output_item.done" and event["item"].get("type") == "message":
                        answer += [part.get("text", "") for part in event["item"].get("content", []) if part.get("type") == "output_text"]
                    elif kind == "response.completed":
                        completed = event["response"]
                        log.write(json.dumps({"type": "turn.completed", "usage": usage(completed), "response_id": completed.get("id")}) + "\n")
                        return "".join(answer)
                    elif kind == "response.incomplete":
                        cut = event["response"]
                        log.write(json.dumps({"type": "turn.completed", "usage": usage(cut), "response_id": cut.get("id")}) + "\n")
                        raise ValueError(f"the answer was cut off ({(cut.get('incomplete_details') or {}).get('reason')})")
                    elif kind in ("response.failed", "error"):
                        raise RuntimeError(f"backend stream ended with {kind}: {json.dumps(event)[:2000]}")
                log.write(json.dumps({"type": "stream.retry", "reason": "ended without response.completed"}) + "\n")
        except httpx.TransportError as exc:
            log.write(json.dumps({"type": "transport.retry", "error": str(exc)[:500]}) + "\n")
    raise RuntimeError("backend gave no answer after 5 tries")


# A model named "opencode-go/<id>" is OpenCode Go's (the opencode CLI's subscription): its OpenAI-compatible chat
# completions endpoint, with the key `opencode auth login` stored (or OPENCODE_API_KEY).
GO_PREFIX = "opencode-go/"
GO_URL = "https://opencode.ai/zen/go/v1/chat/completions"


_go_key = []


def go_key():
    """The OpenCode Go key: OPENCODE_API_KEY, else the one `opencode auth login` keeps (read with `opencode auth
    export`: a list of credentials, each with its integrationID and value.key)."""
    if os.environ.get("OPENCODE_API_KEY", "").strip():
        return os.environ["OPENCODE_API_KEY"].strip()
    if not _go_key:
        import shutil, subprocess
        cli = shutil.which("opencode") or shutil.which("opencode.cmd")
        exported = subprocess.run([cli, "auth", "export"], capture_output=True, text=True, timeout=60).stdout if cli else "[]"
        for credential in json.loads(exported or "[]"):
            if credential.get("integrationID") in ("opencode-go", "opencode") and (credential.get("value") or {}).get("key"):
                _go_key.append(credential["value"]["key"]); break
    if not _go_key:
        raise RuntimeError("no OpenCode Go key in OPENCODE_API_KEY or opencode's sign-in: run opencode auth login")
    return _go_key[0]


def go_usage(response):
    """A chat completion's token counts under the names `codex exec` reports."""
    u = response.get("usage") or {}
    counts = {"input_tokens": u.get("prompt_tokens", 0), "cached_input_tokens": (u.get("prompt_tokens_details") or {}).get("cached_tokens", 0),
              "output_tokens": u.get("completion_tokens", 0),
              "reasoning_output_tokens": (u.get("completion_tokens_details") or {}).get("reasoning_tokens", 0)}
    counts["total_tokens"] = counts["input_tokens"] + counts["output_tokens"]
    return counts


def go_respond(*, instructions, content, schema, model, effort, timeout_seconds, log, session):
    """One structured answer from OpenCode Go: the same parts as respond() sends, in chat form."""
    parts = [{"type": "image_url", "image_url": {"url": part["image_url"]}} if part["type"] == "input_image"
             else {"type": "text", "text": part["text"]} for part in content]
    body = {"model": model[len(GO_PREFIX):], "stream": False,
            **({"reasoning_effort": effort} if effort and effort != "none" else {}),
            "messages": [*([{"role": "system", "content": instructions}] if instructions else []), {"role": "user", "content": parts}],
            "response_format": {"type": "json_schema", "json_schema": {"name": "answer", "strict": True, "schema": schema}}}
    for attempt in range(5):
        if attempt:
            time.sleep(min(60, 5 * 2 ** attempt))
        try:
            # OpenCode Go routes a request by its session (x-opencode-session): the call's cache key, as Codex's session_id.
            response = httpx.post(GO_URL, headers={"Authorization": "Bearer " + go_key(), "x-opencode-session": session}, json=body,
                                  timeout=httpx.Timeout(timeout_seconds, connect=30))
        except httpx.TransportError as exc:
            log.write(json.dumps({"type": "transport.retry", "error": str(exc)[:500]}) + "\n")
            continue
        if response.status_code in TRANSIENT:
            log.write(json.dumps({"type": "http.retry", "status": response.status_code}) + "\n")
            continue
        if response.status_code != 200:
            raise RuntimeError(f"OpenCode Go answered {response.status_code}: {response.text[:2000]}")
        completed = response.json()
        log.write(json.dumps({"type": "turn.completed", "usage": go_usage(completed), "response_id": completed.get("id"),
                              "served_model": completed.get("model")}) + "\n")
        choice = (completed.get("choices") or [{}])[0]
        if choice.get("finish_reason") == "length":
            raise ValueError("the answer was cut off (length)")
        return (choice.get("message") or {}).get("content") or ""
    raise RuntimeError("OpenCode Go gave no answer after 5 tries")


# A model named "claude/<id>" is Claude Code's (`claude -p`, the signed-in claude.ai subscription), spawned through the
# repo's one CLI choke point (benchmarks/harvey-labs/utils/claude_cli.py: no inherited third-party routing, the served
# model checked): the images and the prompt as one user message, the schema as its structured output, no tools.
CLAUDE_PREFIX = "claude/"
_claude_cli = []


def claude_cli():
    if not _claude_cli:
        import importlib.util
        spec = importlib.util.spec_from_file_location("claude_cli", Path(__file__).resolve().parents[2] / "benchmarks/harvey-labs/utils/claude_cli.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _claude_cli.append(module)
    return _claude_cli[0]


class UsageLimit(RuntimeError):
    """The subscription's usage limit answered instead of the model: a run stops here rather than meet it on every call."""


def claude_respond(*, instructions, image_paths, prompt, schema, model, effort, timeout_seconds, log):
    """One structured answer from `claude -p`: the same images and prompt respond() sends, as one stream-json message,
    the schema in the session's initialize request (as the Agent SDK sends it), all on stdin."""
    cli = claude_cli()
    content = [*({"type": "image", "source": {"type": "base64", "media_type": mimetypes.guess_type(str(p))[0] or "image/png",
                                                "data": base64.b64encode(Path(p).read_bytes()).decode()}} for p in image_paths),
               {"type": "text", "text": prompt}]
    name = model[len(CLAUDE_PREFIX):]
    args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", name,
            "--system-prompt", instructions, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
            *(["--effort", effort] if effort else [])]
    stdin = [{"type": "control_request", "request_id": "initialize", "request": {"subtype": "initialize", "jsonSchema": schema}},
             {"type": "user", "message": {"role": "user", "content": content}}]
    done = cli.run(args, input="".join(json.dumps(m) + "\n" for m in stdin), timeout=timeout_seconds)
    result = next((e for e in map(json.loads, filter(str.strip, reversed(done.stdout.splitlines()))) if e.get("type") == "result"), None)
    if result is None:
        raise RuntimeError(f"claude -p exit {done.returncode} with no result: {done.stderr.strip()[-1000:]}")
    if result.get("is_error") and "limit" in str(result.get("result")).lower():
        raise UsageLimit(f"claude -p: {result.get('result')}")
    cli.verify_served_model(result, name)
    u = result.get("usage") or {}
    counts = {"input_tokens": u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0),
              "cached_input_tokens": u.get("cache_read_input_tokens", 0), "cache_write_input_tokens": u.get("cache_creation_input_tokens", 0),
              "output_tokens": u.get("output_tokens", 0)}
    counts["total_tokens"] = counts["input_tokens"] + counts["output_tokens"]
    log.write(json.dumps({"type": "turn.completed", "usage": counts, "session_id": result.get("session_id"),
                          "served": list(result.get("modelUsage") or {}), "cost_usd": result.get("total_cost_usd")}) + "\n")
    if result.get("is_error") or result.get("structured_output") is None:
        # A usage limit is not a rejected answer: it stops the call (RuntimeError is never retried as feedback).
        raise RuntimeError(f"claude -p: {str(result.get('result') or result.get('subtype'))[:500]}")
    return json.dumps(result["structured_output"])


GEMINI_PREFIX = "gemini/"


def gemini_respond(*, instructions, image_paths, prompt, schema, model, timeout_seconds, log):
    """One structured answer from `gemini` CLI (signed-in Gemini subscription): attaches page images via @path
    and requests strict JSON matching `schema`."""
    import shutil, subprocess, tempfile
    cli = shutil.which("gemini") or shutil.which("gemini.cmd")
    if not cli:
        raise RuntimeError("gemini CLI not found in PATH")
    name = model[len(GEMINI_PREFIX):]
    img_refs = " ".join(f"@{Path(p).resolve()}" for p in image_paths)
    full_prompt = (
        f"{instructions}\n\n"
        f"Attached page images: {img_refs}\n\n"
        f"{prompt}\n\n"
        f"Return ONLY valid JSON matching this schema (no markdown fences, no commentary):\n"
        f"{json.dumps(schema, separators=(',', ':'))}"
    )
    with tempfile.TemporaryDirectory(prefix="gemini_call_") as tmpdir:
        inc_dirs = sorted({str(Path(p).resolve().parent) for p in image_paths})
        args = [cli, "-m", name, "-o", "json", "--approval-mode", "plan", "-p", "Follow the instructions on stdin."]
        for d in inc_dirs:
            args += ["--include-directories", d]
        done = subprocess.run(args, input=full_prompt, capture_output=True, text=True, cwd=tmpdir, timeout=timeout_seconds)
    if done.returncode != 0:
        raise RuntimeError(f"gemini CLI exit {done.returncode}: {(done.stderr or done.stdout)[-800:]}")
    raw = done.stdout.strip()
    start = raw.find("{")
    if start < 0:
        raise ValueError(f"gemini CLI returned non-JSON: {raw[:400]}")
    payload = json.loads(raw[start:])
    resp_text = (payload.get("response") or "").strip()
    if resp_text.startswith("```"):
        lines = resp_text.splitlines()
        resp_text = "\n".join(lines[1:-1] if lines[-1].strip().startswith("```") else lines[1:]).strip()
    log.write(json.dumps({"type": "turn.completed", "stats": payload.get("stats")}) + "\n")
    return resp_text


def invoke(*, prompt, schema_path, image_paths, model, effort, work_dir, timeout_seconds, extra_args=(), instructions="", cache_key=None):
    """The `codex_runner.transport.invoke` contract over the direct backend: the images, then the
    prompt, as `codex exec` sends them; the answer parsed, the last message and the events (with the
    usage `calls.event_usage` reads) in work_dir. extra_args (codex exec's flags) have no meaning here.
    A model named opencode-go/<id> is answered by OpenCode Go, one named claude/<id> by Claude Code,
    and one named gemini/<id> by Gemini CLI."""
    content = [*(image(p) for p in image_paths), text(prompt)]
    work_dir = Path(work_dir)
    schema = json.loads(Path(schema_path).read_text(encoding="utf-8"))
    with open(work_dir / "events.jsonl", "w", encoding="utf-8") as log:
        if model.startswith(CLAUDE_PREFIX):
            answer = claude_respond(instructions=instructions, image_paths=image_paths, prompt=prompt, schema=schema, model=model, effort=effort,
                                    timeout_seconds=timeout_seconds, log=log)
        elif model.startswith(GEMINI_PREFIX):
            answer = gemini_respond(instructions=instructions, image_paths=image_paths, prompt=prompt, schema=schema, model=model,
                                    timeout_seconds=timeout_seconds, log=log)
        elif model.startswith(GO_PREFIX):
            answer = go_respond(instructions=instructions, content=content, schema=schema, model=model, effort=effort, timeout_seconds=timeout_seconds, log=log,
                                session=cache_key or str(uuid.uuid4()))
        else:
            answer = respond(instructions=instructions, content=content, schema=schema,
                             model=model, effort=effort, cache_key=cache_key or str(uuid.uuid4()), timeout_seconds=timeout_seconds, log=log)
    (work_dir / "last-message.json").write_text(answer, encoding="utf-8")
    try:
        return json.loads(answer)
    except json.JSONDecodeError as exc:
        raise ValueError(f"backend response is not valid JSON: {exc}") from exc
