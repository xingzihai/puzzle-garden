"""Check completeness of a disposable GameTestServer run and summarize evidence."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def fields(line):
    pairs = re.findall(r"(\w+)=([^ ]+)", line)
    return {k: int(v) if v.lstrip("-").isdigit() else v for k, v in pairs}


def require_menus(rows, specs):
    """Check explicitly requested menu types even when no blocks of that type were sampled."""
    expected = {}
    for spec in specs:
        label, _, kind = spec.partition("=")
        check(re.fullmatch(r"A[0-9]{3}", label) and re.fullmatch(r"[a-z][a-z0-9_]*", kind),
              "expected --require-menu A001=menu_type")
        expected.setdefault(label, set()).add(kind)
    check(set(expected) <= {row["id"] for row in rows}, "required menu refers to an unknown case")
    for row in rows:
        required = expected.get(row["id"])
        if not required:
            continue
        check(row.get("services") is not None, "missing interaction evidence for required menu")
        passed = {a["kind"] for a in row["access"] if a["outcome"] == "passed"}
        row["requiredMenus"] = sorted(required)
        row["unverifiedMenus"] = sorted(required - passed)
        row["review"] |= bool(row["unverifiedMenus"])


def verify_interactions(row, required):
    services = row.get("services")
    if services is None:
        check(not required and not any(row[key] for key in ("access", "hits", "exchanges")),
              "missing interaction evidence")
        return
    check(services.get("mode") == "SURVIVAL" and services.get("stations", -1) >= 0, "invalid interaction mode")
    samples = {a["kind"]: a for a in row["access"]}
    check(len(samples) == services.get("kinds") == len(row["access"]), "incomplete or duplicate interaction rows")
    check(all(h.get("kind") in samples for h in row["hits"]), "unexpected menu hit")
    for kind, sample in samples.items():
        hits = [h for h in row["hits"] if h["kind"] == kind]
        outcome = sample["outcome"]
        check(outcome in {"passed", "no_pair", "no_hit", "no_open", "invalid", "exchange_failed"}, "unknown outcome")
        check(sample["targets"] > 0 and len(hits) == sample["hits"] <= sample["tries"] <= 64,
              "inconsistent menu counts")
        check((sample["tries"] == 0) == (outcome == "no_pair") and (not hits) == (outcome in {"no_pair", "no_hit"}),
              "inconsistent menu outcome")
        if not hits:
            continue
        check(services["stations"] > 0, "missing station")
        for hit in hits:
            check(0 <= float(hit["reach"]) <= 4.5 and hit["opened"] in {"true", "false"}, "invalid reach or result")
            check(all(re.fullmatch(r"-?\d+,-?\d+,-?\d+", hit[k]) for k in ("station", "target")), "invalid menu position")
        check(all(sample[k] == hits[-1][k] for k in ("station", "target", "reach", "opened")), "mismatched hit")
        check(all(h["opened"] == "false" for h in hits[:-1]) and
              (sample["opened"] == "false") == (outcome == "no_open"), "inconsistent menu opening")
        if outcome == "passed":
            check(sample.get("valid") == sample.get("closed") == "true", "menu not validated and closed")
            check(sample.get("exchange") == ("true" if kind == "barrel" else "false"), "invalid exchange result")
    barrel = samples.get("barrel", {})
    if barrel.get("outcome") == "passed":
        check(row["exchanges"] == [{"step": i, "valid": "true"} for i in range(2)], "incomplete barrel exchange")
    elif row["exchanges"]:
        check(barrel.get("outcome") == "exchange_failed", "unexpected barrel exchange")


def parse_light(words):
    _, _, kind, index, tick, pos, block, sky, emission, state, before_block, before_sky = words
    check(re.fullmatch(r"-?\d+,-?\d+,-?\d+", pos) and re.fullmatch(r"minecraft:[a-z0-9_]+(?:\[[-a-z0-9_,=]+\])?", state),
          "invalid light sample")
    sample = dict(kind=kind, index=int(index), tick=int(tick), at=list(map(int, pos.split(","))),
                  block=int(block), sky=int(sky), emission=int(emission), state=state)
    if (before_block, before_sky) != ("-", "-"):
        sample.update(beforeBlock=int(before_block), beforeSky=int(before_sky))
    check(all(0 <= sample.get(k, 0) <= 15 for k in ("block", "sky", "emission", "beforeBlock", "beforeSky")),
          "brightness outside 0..15")
    return sample


def verify_lighting(row, required):
    data = row.get("lighting")
    if data is None:
        check(not required and not row.get("lightSteps"), "missing lighting evidence")
        return
    check(data["schema"] == 2 and 240 <= data["tick"] <= 1040 and data["tick"] % 20 == 0 and
          data["baseline"] == 140, "unknown lighting protocol")
    history = row.pop("lightSteps", [])
    check([s["tick"] for s in history] == list(range(160, data["tick"] + 1, 20)) and
          all(0 <= s[k] <= data["points"] for s in history for k in ("changed", "dim")) and
          all(s["changed"] == s["dim"] == 0 for s in history[-3:]), "incomplete light settlement")
    data["history"] = history
    check(0 < data["points"] <= 8192 and 0 <= data["sources"] <= row["start"]["cells"], "bad light counts")
    samples = data["samples"]
    static = samples[:data["points"]]
    kinds = {"edge1", "edge6", "edge14", "near", "source", "adjacent"}
    check(len({tuple(s["at"]) for s in static}) == data["points"] and
          all(s["kind"] in kinds and s["tick"] == data["tick"] and s["index"] == i and "beforeBlock" in s
              for i, s in enumerate(static)), "incomplete or duplicate static light samples")
    stride = 1 + max(0, data["sources"] - 1) // 256
    check(all(s["block"] >= s["emission"] for s in static), "unsettled light sources")
    check(sum(s["kind"] == "source" for s in static) == (data["sources"] + stride - 1) // stride,
          "missing source samples")
    data["changed"] = sum((s["block"], s["sky"]) != (s["beforeBlock"], s["beforeSky"]) for s in static)
    # Include every scheduled step in the ledger. An obstructed step cannot
    # supply a reading, even if the diagnostic walker later resumes by warp.
    moving = samples[data["points"]:]
    misses = {(m["dir"], m["step"]): m for m in data["misses"]}
    check(len(misses) == len(data["misses"]), "duplicate failed light sample")
    offset = 0
    start_tick = data["tick"]
    for direction, w in enumerate(row["walks"]):
        check(w["dir"] == direction < 2 and w["ticks"] == w["frames"], "lighting requires ticked walks")
        steps = w["steps"]
        stride = 1 + (steps - 1) // 2048
        count = 0
        prior = start_tick
        schedule = list(range(stride, steps, stride)) + [steps]
        for step in schedule:
            miss = misses.pop((direction, step), None)
            if miss:
                observed = miss["tick"]
                count += 1
            else:
                check(offset + 2 <= len(moving), "missing player light observation")
                a, b = moving[offset:offset + 2]
                offset += 2
                check((a["kind"], b["kind"]) == (f"feet{direction}", f"eyes{direction}") and
                      a["tick"] == b["tick"] and a["index"] == b["index"] == step and
                      a["at"][::2] == b["at"][::2] and b["at"][1] - a["at"][1] in (1, 2) and
                      "beforeBlock" not in a and "beforeBlock" not in b, "invalid player light pair")
                observed = a["tick"]
            check(prior < observed <= start_tick + w["ticks"], "bad light observation tick")
            prior = observed
        start_tick += w["ticks"]
        check(prior == start_tick and count <= w["blocked"] and (stride > 1 or count == w["blocked"]),
              "light observations do not match walk")
    check(not misses and offset == len(moving), "unexpected light observations")


def verify(row, require_ticks, require_interactions, require_lighting=False):
    check(row.get("placed", {}).get("result", 0) > 0 and row.get("done"), "missing command result")
    check([g["tick"] for g in row["grids"]] == [0, 160], "missing epoch")
    for grid in row["grids"]:
        check(grid["total"] == row["start"]["cells"], "different cell counts")
        counts = [("air", "absent"), ("replace", "changed"), ("props", "props"), ("unsupported", "unstable")]
        for label, key in counts:
            n = sum(d["count"] for d in grid["differences"] if d["kind"] == label)
            check(grid[key] == n, "malformed counts")
    walks = row["walks"]
    for w in walks:
        check(w["frames"] > 0 and w["steps"] > 0, "no movement measured")
        if require_ticks:
            check(w["frames"] == w.get("ticks"), "world tick evidence missing")
        w["passed"] = not w["invalidStand"] and not w["blocked"] and float(w["hp"]) > 0
    row["roundTrip"] = [w["dir"] for w in walks] == [0, 1] and all(w["passed"] for w in walks)
    row["occupancy"] = all(g["absent"] == g["changed"] == g["unstable"] == 0 for g in row["grids"])
    verify_interactions(row, require_interactions)
    verify_lighting(row, require_lighting)
    row["review"] = (not (row["roundTrip"] and row["occupancy"]) or any(w.get("flooded") for w in walks)
                     or any(a["outcome"] != "passed" for a in row["access"]))


def read(path, require_ticks=False, require_interactions=False, require_lighting=False):
    runs = {}
    completed = 0
    lines = path.read_text().splitlines()
    for line in lines:
        words = line.split()
        if not words:
            continue
        tag = words[0]
        if tag == "INPUT":
            _, label, pack, digest = words
            ns = pack.removesuffix(".zip")
            check(re.fullmatch("A[0-9]+", label) and all(r["id"] != label for r in runs.values()), "invalid label")
            check(ns not in runs and re.fullmatch("pg_[0-9a-f]{12}", ns) and pack.endswith(".zip"), "invalid input id")
            check(re.fullmatch("[0-9a-f]{64}", digest), "invalid digest")
            runs[ns] = dict(id=label, pack=pack, sha256=digest, grids=[], walks=[], doors=[],
                            blocked=[], flooded=[], ground=False, access=[], hits=[], exchanges=[])
        if tag == "SOURCE":
            _, ns, manifest, client = words
            check(re.fullmatch("manifestSha256=[0-9a-f]{64}", manifest), "invalid manifest digest")
            check(re.fullmatch("clientSha1=[0-9a-f]{40}", client), "invalid client digest")
            check("source" not in runs[ns], "duplicate source")
            runs[ns]["source"] = dict(v.split("=") for v in (manifest, client))
        if tag == "LIGHT_STEP":
            runs[words[1]].setdefault("lightSteps", []).append(fields(line))
        if tag in {"LIGHTS", "LIGHT", "LIGHT_MISS"}:
            row = runs[words[1]]
            if tag == "LIGHTS":
                check("lighting" not in row, "duplicate light header")
                row["lighting"] = dict(**fields(line), samples=[], misses=[])
            elif tag == "LIGHT":
                row["lighting"]["samples"].append(parse_light(words))
            else:
                row["lighting"]["misses"].append(fields(line))
        if tag in {"SERVICES", "ACCESS", "MENU_HIT", "EXCHANGE"}:
            row = runs[words[1]]
            if tag == "SERVICES":
                check("services" not in row, "duplicate interaction summary")
                row["services"] = fields(line)
            else:
                row[{"ACCESS": "access", "MENU_HIT": "hits", "EXCHANGE": "exchanges"}[tag]].append(fields(line))
        if tag in {"START", "GRID", "DIFF", "WALK", "DOOR", "BLOCKED", "BAD_STAND", "FLOODED", "PLACED", "GROUND", "DONE"}:
            row = runs[words[1]]
            if tag == "GRID":
                row["grids"].append(dict(**fields(line), differences=[]))
            elif tag == "DIFF":
                diff = dict(count=int(words[2]), kind=words[3], state=words[4], sample=" ".join(words[5:]))
                row["grids"][-1]["differences"].append(diff)
            elif tag == "WALK":
                row["walks"].append(fields(line))
            elif tag == "DOOR":
                row["doors"].append(fields(line))
            elif tag == "FLOODED":
                row["flooded"].append(fields(line))
            elif tag in {"BLOCKED", "BAD_STAND"}:
                row["blocked"].append(dict(kind=tag, **fields(line)))
            else:
                row[tag.lower()] = fields(line)
        if tag == "FINISHED":
            completed = int(words[1])
    check(completed == len(runs) and completed > 0, "incomplete log")
    check(any("required tests passed" in line for line in lines), "server did not finish")
    check(any("Game test server shutting down" in line for line in lines), "server did not shut down")
    for row in runs.values():
        verify(row, require_ticks, require_interactions, require_lighting)
    return list(runs.values())


def summary(rows):
    routes = [w for r in rows for w in r["walks"]]
    return dict(
        inputs=len(rows),
        templates=sum(r["placed"]["result"] for r in rows),
        blocks=sum(r["start"]["cells"] for r in rows),
        absent=sum(r["grids"][-1]["absent"] for r in rows),
        changed=sum(r["grids"][-1]["changed"] for r in rows),
        properties=sum(r["grids"][-1]["props"] for r in rows),
        unsupported=sum(r["grids"][-1]["unstable"] for r in rows),
        routes=len(routes),
        passed=sum(w["passed"] for w in routes),
        roundTrips=sum(r["roundTrip"] for r in rows),
        steps=sum(w["steps"] for w in routes),
        blocked=sum(w["blocked"] for w in routes),
        invalid=sum(w["invalidStand"] for w in routes),
        flooded=sum(w.get("flooded", 0) for w in routes),
        frames=sum(w["frames"] for w in routes),
        worldTicks=sum(w.get("ticks", 0) for w in routes),
        jumps=sum(w["jumps"] for w in routes),
        doors=sum(sum(d["changed"] == "true" for d in r["doors"]) for r in rows),
        interactionRuns=sum("services" in r for r in rows),
        menuKinds=sum(len(r["access"]) for r in rows),
        menuPassed=sum(a["outcome"] == "passed" for r in rows for a in r["access"]),
        barrelExchanges=sum(a["exchange"] == "true" for r in rows for a in r["access"] if a["outcome"] == "passed"),
        occupancy=sum(r["occupancy"] for r in rows),
        review=sum(r["review"] for r in rows),
    )


def paired(reports):
    """Bind two independent worlds to the same anonymous input by digest."""
    check(len(reports) == 2, "expected one ground and one lifted log")
    result = {}
    for report in reports:
        for row in report["results"]:
            entry = result.setdefault(row["id"], {})
            mode = "ground" if row["ground"] else "lifted"
            check(mode not in entry, "duplicate world mode")
            entry[mode] = {"logSha256": report["logSha256"], "result": row}
    for pair in result.values():
        check(len(pair) == 2, "missing comparison")
        a, b = [pair[k]["result"] for k in ("ground", "lifted")]
        check(a["sha256"] == b["sha256"] and a["pack"] == b["pack"], "different packs")
        check(a.get("source") == b.get("source"), "different input reference or game client")
        check(a["start"]["cells"] == b["start"]["cells"], "different reference sizes")
        for key in ("controller", "closed"):
            check(a["start"].get(key) == b["start"].get(key), "different movement settings")
        check([w["steps"] for w in a["walks"]] == [w["steps"] for w in b["walks"]], "different route lengths")
        check(("lighting" in a) == ("lighting" in b), "different lighting settings")
        if "lighting" in a:
            def perimeter(row):
                return [(s["kind"], s["at"]) for s in row["lighting"]["samples"] if s["kind"].startswith("edge")]
            check(perimeter(a) == perimeter(b), "different perimeter positions")
        check(a.get("services") == b.get("services"), "different interaction settings")
        check({s["kind"]: s["targets"] for s in a.get("access", [])} ==
              {s["kind"]: s["targets"] for s in b.get("access", [])}, "different interaction samples")
    return result


def save(path, content):
    with path.open("x") as stream:
        stream.write(json.dumps(content, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", nargs="+", type=Path)
    parser.add_argument("--require-ticks", action="store_true", help="require one world tick per frame")
    parser.add_argument("--require-interactions", action="store_true", help="require complete survival menu probe logs")
    parser.add_argument("--require-menu", action="append", default=[], metavar="A001=TYPE",
                        help="require a successful menu probe for this case, repeatable")
    parser.add_argument("--require-lighting", action="store_true", help="require native light measurements")
    parser.add_argument("--cases", type=Path, help="write paired ground/lifted receipts to a new directory")
    parser.add_argument("--strict", action="store_true",
                        help="fail on missing, blocked or flooded routes, changed block types or unsupported states")
    options = parser.parse_args()
    any_review = False
    reports = []
    for path in options.source:
        if path.suffix != ".log":
            parser.error("expected a .log file")
        rows = read(path, options.require_ticks, options.require_interactions, options.require_lighting)
        require_menus(rows, options.require_menu)
        for row in rows:
            if row.get("unverifiedMenus"):
                print(path.name, row["id"], "unverified menus", ", ".join(row["unverifiedMenus"]))
        stats = summary(rows)
        if options.require_lighting:
            stats["lightSamples"] = sum(len(row["lighting"]["samples"]) for row in rows)
            stats["lightMisses"] = sum(len(row["lighting"]["misses"]) for row in rows)
            stats["lightSettledBy"] = max(row["lighting"]["tick"] for row in rows)
            stats["lightChanged"] = sum(row["lighting"]["changed"] for row in rows)
        result = {"logSha256": hashlib.sha256(path.read_bytes()).hexdigest(), "summary": stats, "results": rows}
        reports.append(result)
        print(path.name, stats)
        any_review |= bool(stats["review"])
    if options.cases:
        receipts = paired(reports)
        options.cases.mkdir(parents=True, exist_ok=False)
        for label, pair in receipts.items():
            save(options.cases / (label + ".json"), pair)
    for path, result in zip(options.source, reports):
        save(path.with_suffix(".json"), result)
    if options.strict and any_review:
        sys.exit(1)
