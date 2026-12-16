"""Compile vanilla GameTest measurements into property decisions, without game binaries."""
import csv
import hashlib
import json
import sys
import subprocess
from pathlib import Path

source = Path(sys.argv[1])
digest = hashlib.sha256(source.read_bytes()).hexdigest()
if digest != "dd812c7844abd79537b2a1839a5b66be0970d07647e2e3029dd47a5d6e892dab":
    raise ValueError("Expected the verified 1.20.1 support matrix")
side = source.with_name("wall-data.tsv")
fall = source.with_name("gravity-blocks.txt")
if hashlib.sha256(side.read_bytes()).hexdigest() != "a874c7288650d0ae937c9ebe7130155a7f98a5c6ebe2837a2c81cd048db9b7b1":
    raise ValueError("Expected four verified face directions")
if hashlib.sha256(fall.read_bytes()).hexdigest() != "188b82741f7f64e531e9715c0519266ed4ae9717b4e92869c22925c5e29addab":
    raise ValueError("Expected the verified falling block list")
cover = source.with_name("cover-data.tsv")
overhead_hash = hashlib.sha256(cover.read_bytes()).hexdigest()
if overhead_hash != "318230bed1f6d8dfee32e0b24b1328b61bfe777ba5b3ea48048b3b004013f126":
    raise ValueError("Expected verified overhead matrix")
lid = source.with_name("lid-data.tsv")
lid_hash = hashlib.sha256(lid.read_bytes()).hexdigest()
if lid_hash != "d7bb3cb360ccd61185a6e34a5273f4d36c53f953e13141965969ba04a9dfbd1b":
    raise ValueError("Expected verified chest lid matrix")
with lid.open() as f:
    lids = {row["state"]: row["chestClear"] for row in csv.DictReader(f, delimiter="\t")}
with cover.open() as f:
    above = {row["state"]: row for row in csv.DictReader(f, delimiter="\t")}
with side.open() as f:
    faces = {row["state"]: row for row in csv.DictReader(f, delimiter="\t")}
columns = ["lantern", "lantern[hanging=true,waterlogged=false]", "north", "east", "south", "west",
           "oak_door", "stone_pressure_plate", "oak_sign", "gravity", "red_carpet",
           "dandelion", "azalea", "dead_bush", "wither_rose", "bamboo", "dirt_path", "farmland", "hanging_roots", "spore_blossom",
           "weeping_vines", "weeping_vines_plant", "cave_vines", "cave_vines_plant", "chestClear"]
bits = {col: 1 << i for i, col in enumerate(columns)}
rows = {}
with source.open() as f:
    for row in csv.DictReader(f, delimiter="\t"):
        name, _, props = row["state"].partition("[")
        props = dict(item.split("=") for item in props.rstrip("]").split(",") if item)
        assert faces[row["state"]]["north"] == row["wall_torch"]
        row.update(faces[row["state"]])
        row["chestClear"] = lids[row["state"]]
        for col in columns:
            if col in above[row["state"]]:
                row[col] = above[row["state"]][col]
        mask = sum(bits[col] for col in columns if row[col] == "1")
        rows.setdefault(name, []).append((props, mask))
if len(rows) != 1003 or sum(map(len, rows.values())) != 24135:
    raise ValueError("Incomplete state coverage")


def tree(items, keys):
    if len({v for _, v in items}) == 1:
        return items[0][1]
    key, *rest = keys
    children = {}
    for props, value in items:
        children.setdefault(props[key], []).append((props, value))
    branches = {k: tree(v, rest) for k, v in children.items()}
    first = next(iter(branches.values()))
    if all(v == first for v in branches.values()):
        return first
    return [key, branches]


output = {"vanilla": "1.20.1", "sourceSha256": digest, "coverSha256": overhead_hash, "lidSha256": lid_hash,
          "bits": bits, "falling": fall.read_text().splitlines(), "trees": [], "lookup": {}}
for block, states in rows.items():
    node = tree(states, sorted(states[0][0]))
    if node not in output["trees"]:
        output["trees"].append(node)
    output["lookup"][block] = output["trees"].index(node)
    for props, mask in states:
        current = node
        while isinstance(current, list):
            current = current[1][props[current[0]]]
        if current != mask:
            raise ValueError("Property mismatch: " + block)
Path(sys.argv[2]).write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
subprocess.run(["node_modules/.bin/prettier", "--write", sys.argv[2]], check=True)
