#!/usr/bin/env python3
"""Run a local, disposable Java 1.20.1 GameTestServer behind bubblewrap."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
MC = Path.home() / ".minecraft"
VER = MC / "versions" / "1.20.1"
EXPECTED = "0c3ec587af28e5a785c0b4a7b8a30f9a8f78f838"
LIBS = "1964a8ac6db1387208e8bfd243d9ae37daab3883ed5fb83284941abe08043006"
JAVA = "/usr/lib/jvm/java-21-openjdk-amd64/bin/java"


def checked(path, digest, base):
    target = path.resolve(strict=True)
    if not target.is_relative_to(base.resolve()) or not target.is_file() or target.suffix != ".jar":
        raise ValueError("invalid local jar location")
    with target.open("rb") as stream:
        if hashlib.file_digest(stream, "sha1").hexdigest() != digest:
            raise ValueError("local jar checksum mismatch " + target.name)
    return str(target)


def jars():
    meta = json.loads((VER / "1.20.1.json").read_text())
    if meta["id"] != "1.20.1" or meta["downloads"]["client"]["sha1"] != EXPECTED:
        raise ValueError("expected the local vanilla Java 1.20.1 version manifest")
    libs = [item["downloads"]["artifact"] for item in meta["libraries"]
            if "natives" not in item["name"] and not item["name"].startswith("ca.weblite:")]
    payload = json.dumps([(d["path"], d["sha1"]) for d in libs], separators=(",", ":")).encode()
    if hashlib.sha256(payload).hexdigest() != LIBS:
        raise ValueError("expected vanilla 1.20.1 runtime dependency list")
    yield checked(VER / "1.20.1.jar", EXPECTED, VER)
    base = MC / "libraries"
    for item in libs:
        yield checked(base / item["path"], item["sha1"], base)


def pack_for(folder):
    """Only accept Studio's placement-only ZIP layout, with no load or tick functions."""
    if folder.resolve().is_relative_to(MC.resolve()) or not re.fullmatch(r"A[0-9]+", folder.name):
        raise ValueError("expected an anonymous gallery entry outside the game directory")
    if folder.is_symlink() or any((folder / n).is_symlink() for n in ("building.pgar", "route.html")):
        raise ValueError("unexpected symlink")
    file, = folder.glob("pg_*.zip")
    if not re.fullmatch("pg_[0-9a-f]{12}", file.stem) or file.is_symlink() or file.stat().st_size > 5_000_000:
        raise ValueError("invalid data pack")
    with (folder / "building.pgar").open("rb") as stream:
        namespace = "pg_" + hashlib.file_digest(stream, "sha256").hexdigest()[:12]
    if file.stem != namespace:
        raise ValueError("namespace mismatch")
    with zipfile.ZipFile(file) as archive:
        function = f"data/{namespace}/functions/place.mcfunction"
        if sum(b.file_size for b in archive.infolist()) > 30_000_000:
            raise ValueError("oversized data pack")
        refs = {"pack.mcmeta", function}
        if json.loads(archive.read("pack.mcmeta"))["pack"]["pack_format"] != 15:
            raise ValueError("pack format mismatch")
        for line in archive.read(function).decode("ascii").splitlines():
            match = re.fullmatch(r"place template " + namespace + r":([a-z0-9_]+)( ~(-?[0-9]{1,3})?){3}", line)
            if not match:
                raise ValueError("only relative placement commands are permitted")
            path = f"data/{namespace}/structures/{match[1]}.nbt"
            if path in refs:
                raise ValueError("duplicate template")
            refs.add(path)
        if len(refs) < 3 or set(archive.namelist()) != refs or len(refs) != len(archive.namelist()):
            raise ValueError("missing or unexpected files in pack")
    return file.resolve(strict=True)


def launch(options, temp):
    files = [pack_for(folder) for folder in options.sources]
    if len(files) > 12 or len({p.name for p in files}) != len(files):
        raise ValueError("up to 12 distinct packs per world")
    safe_env = {"PATH": "/usr/bin:/bin", "HOME": temp, "LANG": "C.UTF-8"}
    if files:
        subprocess.run([shutil.which("node") or "node", str(HERE / "manifest.ts"), temp,
                        *[str(file.parent) for file in files]], check=True, cwd=HERE, env=safe_env, timeout=180)
    (Path(temp) / "hosts").write_text("127.0.0.1 localhost\n::1 localhost\n")
    subprocess.run([shutil.which("javac") or "javac", "--release", "17", "-proc:none",
                    "-J-XX:-UsePerfData", "-J-Djava.io.tmpdir=" + temp, "-J-Duser.home=" + temp,
                    "-d", temp, str(HERE / "Field.java")],
                   cwd=temp, env=safe_env, check=True, timeout=90)
    # Only local dependencies, anonymous reference tables and vetted test packs enter the sandbox.
    # Keep all world saves and game configuration in volatile memory.
    args = ["bwrap", "--unshare-all", "--hostname", "localhost", "--die-with-parent", "--new-session", "--clearenv",
            "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
            "--ro-bind", "/etc/java-21-openjdk", "/etc/java-21-openjdk",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp",
            "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8", "--ro-bind", temp, "/classes"]
    cp = ["/classes"]
    for index, source in enumerate(jars()):
        dest = f"/jar/{index}.jar"
        cp.append(dest)
        args.extend(["--ro-bind", source, dest])
    args.extend(["--dir", "/packs"])
    inputs = ["--supports"] if options.supports else []
    for index, file in enumerate(files):
        args.extend(["--ro-bind", str(file), "/packs/" + file.name])
        inputs.append(file.name)
        print("INPUT", file.parent.name, file.name, hashlib.sha256(file.read_bytes()).hexdigest(), flush=True)
        reference = Path(temp) / (str(index) + ".manifest")
        print("SOURCE", file.stem, "manifestSha256=" + hashlib.sha256(reference.read_bytes()).hexdigest(),
              "clientSha1=" + EXPECTED, flush=True)
    args.extend(["--", JAVA, "-Xmx1800m", "-XX:ActiveProcessorCount=2", "-XX:-UsePerfData",
                 "-Dpg.ticked=" + str(options.ticked).lower(), "-Dpg.ground=" + str(options.ground).lower(),
                 "-Dpg.closed=" + str(options.closed).lower(),
                 "-Dpg.interactions=" + str(options.interactions).lower(),
                 "-Dpg.lighting=" + str(options.lighting).lower(),
                 "-Djava.awt.headless=true", "-Duser.home=/tmp",
                 "-Djava.io.tmpdir=/tmp", "-Djdk.net.hosts.file=/classes/hosts", "-Dlog4j2.disableJmx=true",
                 "-cp", os.pathsep.join(cp), "mcvalidate.Field", *inputs])
    result = subprocess.run(args, cwd=HERE, env=safe_env, stdin=subprocess.DEVNULL, timeout=180+130*len(inputs))
    return result.returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, nargs="*")
    parser.add_argument("--supports", action="store_true", help="measure the block-state support matrix")
    parser.add_argument("--ground", action="store_true", help="place on the game's flat surface, default Y=64")
    parser.add_argument("--closed", action="store_true", help="skip door interaction")
    parser.add_argument("--ticked", action="store_true", help="advance one world tick per motion input")
    parser.add_argument("--interactions", action="store_true", help="sample survival menu access from route poses after walking")
    parser.add_argument("--lighting", action="store_true", help="sample native block and sky light before and during ticked walks")
    options = parser.parse_args()
    if options.lighting and (options.supports or not options.ticked):
        parser.error("--lighting needs --ticked and gallery entries")
    if options.supports == bool(options.sources):
        parser.error("use either --supports or one or more gallery entries")
    if options.supports and options.interactions:
        parser.error("--interactions needs gallery entries")
    with tempfile.TemporaryDirectory(prefix="pg-field-") as temp:
        return launch(options, temp)


if __name__ == "__main__":
    raise SystemExit(main())
