"""Run two isolated vanilla worlds on a batch of Studio exports, preserving every attempt."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys


HERE = Path(__file__).resolve().parent


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def save(path, data):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, indent=2)
        stream.write("\n")


def stage(sources, out):
    """Re-label by argument order. A001 from two galleries must not collide."""
    if not 1 <= len(sources) <= 12:
        raise ValueError("expected 1–12 distinct gallery entries")
    out.mkdir(exist_ok=False)
    labels = {}
    seen = set()
    for index, source in enumerate(sources, 1):
        if (source.is_symlink() or not re.fullmatch(r"A[0-9]+", source.name)
                or source.resolve().is_relative_to((Path.home() / ".minecraft").resolve())):
            raise ValueError("expected an anonymous gallery entry outside the game directory")
        pack, = source.glob("pg_*.zip")
        if not re.fullmatch(r"pg_[0-9a-f]{12}\.zip", pack.name) or pack.name in seen:
            raise ValueError("expected distinct Studio exports")
        seen.add(pack.name)
        files = [source / "building.pgar", pack]
        route = source / "route.html"
        if route.exists() or route.is_symlink():
            files.append(route)
        label = f"A{index:03d}"
        entry = out / "input" / label
        entry.mkdir(parents=True)
        hashes = {}
        for file in files:
            if file.is_symlink() or not file.is_file():
                raise ValueError("unexpected link or non-file in input")
            target = entry / file.name
            with file.open("rb") as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst)
            hashes[file.name] = digest(target)
            if hashes[file.name] != digest(file):
                raise ValueError("input changed while staging")
            target.chmod(0o444)
        if pack.stem != "pg_" + hashes["building.pgar"][:12]:
            raise ValueError("pack does not match archive")
        labels[label] = dict(argument=index, original=source.name, sha256=hashes)
    save(out / "inputs.json", dict(inputs=labels, tools={name: digest(HERE / name) for name in
         ("batch.py", "field.py", "manifest.ts", "Field.java", "analyze.py")}))
    return labels


def run(path, script, *args):
    print(path, flush=True)
    with path.open("xb") as log:
        return subprocess.run([sys.executable, "-I", HERE / script, *args], stdin=subprocess.DEVNULL,
                              stdout=log, stderr=subprocess.STDOUT).returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, nargs="+")
    parser.add_argument("--out", type=Path, required=True, help="new directory, must not exist")
    parser.add_argument("--interactions", action="store_true", help="include sampled menu probes in strict checks")
    parser.add_argument("--require-menu", action="append", default=[], metavar="A001=TYPE",
                        help="require this menu to open in both worlds, implies --interactions, repeatable")
    parser.add_argument("--lighting", action="store_true", help="include native light measurements")
    args = parser.parse_args()
    for spec in args.require_menu:
        match = re.fullmatch(r"A([0-9]{3})=[a-z][a-z0-9_]*", spec)
        if not match or not 1 <= int(match[1]) <= len(args.sources):
            parser.error("expected --require-menu A001=menu_type with a valid input number")
    args.interactions |= bool(args.require_menu)
    out = args.out
    labels = stage(args.sources, out)
    folders = [out / "input" / label for label in labels]
    status = {}
    for mode in ("ground", "lifted"):
        flags = ["--ticked"]
        if mode == "ground":
            flags.append("--ground")
        if args.lighting:
            flags.append("--lighting")
        if args.interactions:
            flags.append("--interactions")
        status[mode] = run(out / (mode + ".log"), "field.py", *flags, *folders)
        if status[mode]:
            save(out / "status.json", status)
            return 2
    flags = ["--require-interactions"] if args.interactions else []
    for spec in args.require_menu:
        flags.extend(["--require-menu", spec])
    if args.lighting:
        flags.append("--require-lighting")
    status["analysis"] = run(out / "analyze.log", "analyze.py", "--strict", "--require-ticks", *flags,
                             "--cases", out / "cases", out / "ground.log", out / "lifted.log")
    print((out / "analyze.log").read_text(), end="")
    save(out / "status.json", status)
    review = False
    for label, staged in labels.items():
        receipt = out / "cases" / (label + ".json")
        if not receipt.is_file():
            return 2
        pair = json.loads(receipt.read_text())
        for mode in ("ground", "lifted"):
            row = pair[mode]["result"]
            if not row.get("source") or row["sha256"] != staged["sha256"].get(row["pack"]):
                raise ValueError("input receipt mismatch")
            review |= row["review"]
            status_text = "review" if row["review"] else "pass"
            if args.interactions and not row["access"]:
                status_text += " (no menus sampled)"
            print(label, row["pack"], mode, status_text)
    return int(review) if status["analysis"] == int(review) else 2


if __name__ == "__main__":
    raise SystemExit(main())
