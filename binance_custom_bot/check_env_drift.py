#!/usr/bin/env python3
"""
check_env_drift.py — Guard against drift between active config files and their
documented `.example` mirrors.

Checks:
  1. Root `.env` vs `.env.example` (Node.js full-stack console)
  2. `binance_custom_bot/config/creds.yaml` vs `creds.yaml.example` (Python bot)

Sensitive keys (SECRET, TOKEN, PASSCODE, API_KEY, JWT, PRIVATE_KEY) are ALWAYS
redacted and never flagged for value differences against template placeholders —
only key parity is enforced so templates never silently fall out of date.

Usage:
  python3 binance_custom_bot/check_env_drift.py          # human summary
  python3 binance_custom_bot/check_env_drift.py --quiet  # findings only (for pre-commit)
  python3 binance_custom_bot/check_env_drift.py --json   # machine-readable JSON
"""

import argparse
import json
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

SENSITIVE_RE = re.compile(r"(SECRET|TOKEN|PASSWORD|PASSCODE|PRIVATE_KEY|API_KEY|JWT)", re.IGNORECASE)
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def is_sensitive_key(key: str) -> bool:
    return bool(SENSITIVE_RE.search(key))


def redact_value(key: str, value: str) -> str:
    if not value:
        return ""
    if not is_sensitive_key(key):
        return value
    if len(value) <= 6:
        return "***REDACTED***"
    return f"{value[:3]}***{value[-2:]} (redacted)"


def parse_env_text(content: str) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for raw in content.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
            val = val[1:-1]
        if ENV_KEY_RE.match(key):
            out[key] = val
    return out


def parse_simple_yaml_keys(content: str) -> Dict[str, str]:
    out: Dict[str, str] = {}
    stack: List[tuple[int, str]] = []
    for raw in content.splitlines():
        trimmed = raw.strip()
        if not trimmed or trimmed.startswith("#") or trimmed.startswith("- ") or ":" not in trimmed:
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        key, val = trimmed.split(":", 1)
        key = key.strip()
        val = val.strip()
        if val and not val.startswith(('"', "'")):
            hash_idx = val.find(" #")
            if hash_idx >= 0:
                val = val[:hash_idx].strip()
        while stack and stack[-1][0] >= indent:
            stack.pop()
        if not val:
            stack.append((indent, key))
        else:
            full_key = ".".join([k for _, k in stack] + [key])
            if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
                val = val[1:-1]
            out[full_key] = val
    return out


def compare_pair(
    name: str,
    live_path: Path,
    example_path: Path,
    parser,
) -> Dict[str, Any]:
    if not example_path.exists():
        return {
            "name": name,
            "livePath": str(live_path),
            "examplePath": str(example_path),
            "status": "MISSING_EXAMPLE",
            "missingInExample": [],
            "missingInLive": [],
            "valueDiffs": [],
            "summary": f"Template {example_path.name} tidak ditemukan.",
        }
    example_map = parser(example_path.read_text(encoding="utf-8", errors="replace"))
    if not live_path.exists():
        return {
            "name": name,
            "livePath": str(live_path),
            "examplePath": str(example_path),
            "status": "NO_LIVE_FILE",
            "missingInExample": [],
            "missingInLive": sorted(example_map.keys()),
            "valueDiffs": [],
            "summary": f"File aktif {live_path.name} belum dibuat (mode sandbox / fresh clone).",
        }

    live_map = parser(live_path.read_text(encoding="utf-8", errors="replace"))
    live_keys = set(live_map.keys())
    ex_keys = set(example_map.keys())
    missing_in_example = sorted(live_keys - ex_keys)
    missing_in_live = sorted(ex_keys - live_keys)

    value_diffs: List[Dict[str, str]] = []
    for key in sorted(live_keys & ex_keys):
        if is_sensitive_key(key):
            continue
        if live_map[key] != example_map[key]:
            value_diffs.append(
                {
                    "key": key,
                    "liveValue": redact_value(key, live_map[key]),
                    "exampleValue": redact_value(key, example_map[key]),
                }
            )

    has_drift = bool(missing_in_example or missing_in_live)
    summary = (
        f"Terdeteksi drift kunci: {len(missing_in_example)} belum ada di template, {len(missing_in_live)} belum ada di file aktif."
        if has_drift
        else (
            f"Seluruh kunci sinkron ({len(value_diffs)} nilai non-rahasia berbeda dari default template)."
            if value_diffs
            else "Seluruh kunci & default sinkron penuh."
        )
    )
    return {
        "name": name,
        "livePath": str(live_path),
        "examplePath": str(example_path),
        "status": "DRIFT" if has_drift else "IN_SYNC",
        "missingInExample": missing_in_example,
        "missingInLive": missing_in_live,
        "valueDiffs": value_diffs,
        "summary": summary,
    }


def evaluate_repo_drift(repo_root: Optional[Path] = None) -> Dict[str, Any]:
    bot_dir = Path(__file__).resolve().parent
    root = repo_root or bot_dir.parent
    files = [
        compare_pair(
            "Node.js Console (.env)",
            root / ".env",
            root / ".env.example",
            parse_env_text,
        ),
        compare_pair(
            "Python Bot Credentials (creds.yaml)",
            bot_dir / "config" / "creds.yaml",
            bot_dir / "config" / "creds.yaml.example",
            parse_simple_yaml_keys,
        ),
    ]
    has_drift = any(f["status"] in ("DRIFT", "MISSING_EXAMPLE") for f in files)
    return {
        "status": "DRIFT" if has_drift else "IN_SYNC",
        "checkedAt": int(time.time() * 1000),
        "files": files,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Check config/template key drift with secret redaction.")
    parser.add_argument("--root", default="", help="Override repository root directory.")
    parser.add_argument("--quiet", action="store_true", help="Only print findings when drift is found.")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON.")
    args = parser.parse_args()

    repo_root = Path(args.root).resolve() if args.root else None
    report = evaluate_repo_drift(repo_root)

    if args.json:
        print(json.dumps(report, indent=2))
    elif not args.quiet or report["status"] != "IN_SYNC":
        print(f"=== Config Drift Check: {report['status']} ===")
        for item in report["files"]:
            print(f"  [{item['status']}] {item['name']}: {item['summary']}")
            if item["missingInExample"]:
                print(f"      Belum ada di template : {', '.join(item['missingInExample'])}")
            if item["missingInLive"]:
                print(f"      Belum ada di file live: {', '.join(item['missingInLive'])}")

    return 0 if report["status"] == "IN_SYNC" else 1


if __name__ == "__main__":
    sys.exit(main())
