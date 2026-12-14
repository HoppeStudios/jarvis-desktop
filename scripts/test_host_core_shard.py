#!/usr/bin/env python3
"""Run an exhaustive, balanced partition of the host-core libtest inventory."""
import argparse
import json
from pathlib import Path
import subprocess
import re
import sys


def partition(names, index, count):
    if not 1 <= count <= 32 or not 0 <= index < count:
        raise ValueError("Invalid shard index/count")
    if not names or len(set(names)) != len(names):
        raise ValueError("Test inventory must be nonempty and unique")
    selected = sorted(names)[index::count]
    if not selected:
        raise ValueError("Empty shard; reduce the shard count")
    return selected


def inventory(text):
    names = [line.removesuffix(": test") for line in text.splitlines() if line.endswith(": test")]
    summaries = re.findall(r"^(\d+) tests?, (\d+) benchmarks?$", text, re.MULTILINE)
    if summaries != [(str(len(names)), "0")]:
        raise ValueError("Incomplete or unsupported libtest inventory")
    partition(names, 0, 1)  # Reject empty/duplicate discovery, never silently pass.
    return names


def checked(args, capture=False):
    return subprocess.run(args, check=True, text=True, encoding="utf-8",
                          stdout=subprocess.PIPE if capture else None).stdout


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index", type=int, required=True)
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--list-only", action="store_true")
    args = parser.parse_args(argv)
    if not 1 <= args.count <= 32 or not 0 <= args.index < args.count:
        parser.error("Invalid shard index/count")
    metadata = json.loads(checked(["cargo", "metadata", "--no-deps", "--format-version=1", "--locked"], True))
    package = next(p for p in metadata["packages"] if p["name"] == "host-core")
    # Fail closed if new targets require extending the coverage strategy.
    if len(package["targets"]) != 1 or package["targets"][0]["kind"] != ["bin"]:
        raise ValueError("host-core targets changed; extend sharding to preserve complete cargo test coverage")
    output = checked(["cargo", "test", "-p", "host-core", "--locked", "--no-run", "--message-format=json"], True)
    artifacts = [json.loads(line) for line in output.splitlines() if line.strip()]
    executables = sorted({item["executable"] for item in artifacts
                          if item.get("reason") == "compiler-artifact" and item.get("profile", {}).get("test")
                          and item.get("executable")})
    if len(executables) != 1:
        raise ValueError("Expected exactly one host-core test executable")
    executable = str(Path(executables[0]).resolve(strict=True))
    names = inventory(checked([executable, "--list"], True))
    selected = partition(names, args.index, args.count)
    print(json.dumps({"index": args.index, "count": args.count, "total": len(names), "selected": len(selected)}), flush=True)
    if not args.list_only:
        # Multiple exact filters are ORed by libtest. Default ignored-test semantics
        # are unchanged; there are no --skip/--ignored or error-swallowing flags.
        checked([executable, "--exact", *selected])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode or 1)
