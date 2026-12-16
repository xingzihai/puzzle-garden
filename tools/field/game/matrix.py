"""Extract anonymous support data for tools/field/compile-support.py."""
import argparse
from hashlib import sha256
from math import isfinite
from pathlib import Path


COLLISION = ["boxes", "floor", "bottom", "north", "east", "south", "west", "flatFeet", "flatCell"]


def collision_row(values):
    if len(values) != len(COLLISION) or not values[0].isdigit():
        raise ValueError("invalid collision columns")
    floor, bottom, *approaches = map(float, values[1:7])
    if not all(isfinite(n) for n in (floor, bottom, *approaches)):
        raise ValueError("non-finite collision heights")
    if bottom > floor or min(approaches) < floor:
        raise ValueError("inconsistent collision heights")
    if set(values[7:]) - {"0", "1"} or values[7] < values[8]:
        raise ValueError("invalid coverage flags")
    if values[0] == "0" and (floor != -1 or bottom != -1 or max(approaches) != -1 or values[7] != "0"):
        raise ValueError("unexpected empty shape")
    return values


def check_cover(cover, labels, rows, targets):
    if len(labels) != 15 or len(set(labels)) != 15 or labels[:2] != ["dirt_path", "farmland"]:
        raise ValueError("unexpected cover targets")
    if set(cover) != set(rows):
        raise ValueError("incomplete cover data")
    shared = ["lantern[hanging=true,waterlogged=false]", "oak_hanging_sign"]
    pairs = [(labels.index(s), targets.index(s)) for s in shared]
    for state, bits in cover.items():
        if len(bits) != len(labels) or set(bits) - {"0", "1"}:
            raise ValueError("invalid cover mask")
        if any(bits[a] != rows[state][b] for a, b in pairs):
            raise ValueError("inconsistent top support")


def tables(text):
    """Version-specific order. Each line describes a potential supporting state."""
    lines = text.splitlines()
    fixed = "MATRIX 24135 targets=45 gravity=1"
    if lines.count(fixed) != 1 or "required tests passed" not in text:
        raise ValueError("missing complete 1.20.1 probe")
    rows = {}
    sides = {}
    shapes = {}
    cover = {}
    lids = {}
    labels = []
    targets = []
    falling = []
    for line in lines:
        if line.startswith("TARGET "):
            _, index, label, _, _ = line.split()
            if int(index) != len(targets):
                raise ValueError("unexpected target order")
            targets.append(label)
        elif line.startswith(("SUPPORT ", "SIDES ")):
            tag, state, mask = line.split()
            store = rows if tag == "SUPPORT" else sides
            if state in store or set(mask) - {"0", "1"} or len(mask) != (46 if tag == "SUPPORT" else 4):
                raise ValueError("invalid support mask")
            store[state] = mask
        elif line.startswith("FALLING "):
            falling.extend(line.split()[1].split(","))
        elif line.startswith("COLLISION "):
            _, state, *measurements = line.split()
            if state in shapes:
                raise ValueError("duplicate collision state")
            shapes[state] = collision_row(measurements)
        elif line.startswith("COVER_TARGET "):
            _, index, label, _ = line.split()
            if int(index) != len(labels):
                raise ValueError("unexpected cover target order")
            labels.append(label)
        elif line.startswith("COVER "):
            _, state, mask = line.split()
            if state in cover:
                raise ValueError("duplicate cover state")
            cover[state] = mask
        elif line.startswith("LID "):
            _, state, blocked = line.split()
            if state in lids or blocked not in ("0", "1"):
                raise ValueError("invalid chest lid observation")
            # Query bits in support-1.20.1.json are positive. A 1 permits opening.
            lids[state] = "1" if blocked == "0" else "0"
    if len(rows) != 24135 or set(rows) != set(sides) or len(targets) != 45 or len(set(falling)) != 23:
        raise ValueError("unexpected column or state count")
    if any(sides[k][0] != row[targets.index("wall_torch")] for k, row in rows.items()):
        raise ValueError("unmatched north-facing wall torch")
    result = {
        "support-data.tsv": table(rows, [*targets, "gravity"]),
        "wall-data.tsv": table(sides, ["north", "east", "south", "west"]),
        "gravity-blocks.txt": ("\n".join(sorted(falling)) + "\n").encode("ascii"),
    }
    if shapes:
        if set(shapes) != set(rows):
            raise ValueError("missing collision states")
        result["collision-data.tsv"] = table(shapes, COLLISION)
    check_cover(cover, labels, rows, targets)
    result["cover-data.tsv"] = table(cover, labels)
    if set(lids) != set(rows):
        raise ValueError("incomplete chest lid observations, rerun --supports")
    result["lid-data.tsv"] = table(lids, ["chestClear"])
    return result


def table(values, labels):
    output = ["\t".join(["state", *labels])]
    for state, mask in sorted(values.items()):
        output.append("\t".join([state, *mask]))
    return ("\n".join(output) + "\n").encode("ascii")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", type=Path)
    parser.add_argument("output", type=Path, help="new output directory")
    args = parser.parse_args()
    result = tables(args.log.read_text())
    args.output.mkdir(parents=True, exist_ok=False)
    for name, payload in result.items():
        (args.output / name).write_bytes(payload)
        print(sha256(payload).hexdigest(), name)
