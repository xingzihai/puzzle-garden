"""Offline receipt and staging fixtures only. No model, game, or network access."""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from analyze import paired, read, summary
from batch import stage


class Staging(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def entry(self, key, payload):
        folder = self.root / key / "gallery" / "A001"
        folder.mkdir(parents=True)
        (folder / "building.pgar").write_bytes(payload)
        (folder / "route.html").write_bytes(b"route")
        (folder / "building.ts").write_bytes(b"not an input")
        (folder / ("pg_" + sha256(payload).hexdigest()[:12] + ".zip")).write_bytes(b"zip placeholder")
        return folder

    def test_labels_and_byte_identity_without_source_or_output_overwrite(self):
        sources = [self.entry("a", b"first"), self.entry("b", b"second")]
        out = self.root / "results"
        labels = stage(sources, out)
        self.assertEqual(list(labels), ["A001", "A002"])
        self.assertEqual(json.loads((out / "inputs.json").read_text())["inputs"], labels)
        for name, record in labels.items():
            folder = out / "input" / name
            self.assertFalse((folder / "building.ts").exists())
            for filename, digest in record["sha256"].items():
                data = (sources[record["argument"] - 1] / filename).read_bytes()
                self.assertEqual(sha256(data).hexdigest(), digest)
                self.assertEqual((folder / filename).read_bytes(), data)
        with self.assertRaises(FileExistsError):
            stage(sources, out)

    def test_duplicate_packs_and_linked_input_fail_closed(self):
        entry = self.entry("a", b"same")
        with self.assertRaises(ValueError):
            stage([entry, self.entry("b", b"same")], self.root / "dup")
        (entry / "route.html").unlink()
        (entry / "route.html").symlink_to(entry / "building.ts")
        with self.assertRaises(ValueError):
            stage([entry], self.root / "linked")


class Probes(unittest.TestCase):
    ns = "pg_001122334455"
    header = f"SERVICES {ns} mode=SURVIVAL stations=6 kinds=1"
    hit = "station=0,2,-3 target=1,2,-3 reach=1.5 opened=true"
    barrel = [
        header,
        f"MENU_HIT {ns} kind=barrel {hit} result=CONSUME",
        f"EXCHANGE {ns} step=0 valid=true",
        f"EXCHANGE {ns} step=1 valid=true",
        f"ACCESS {ns} kind=barrel targets=2 tries=1 hits=1 outcome=passed {hit} valid=true closed=true exchange=true",
    ]

    def rows(self, lines, required=True):
        ns = self.ns
        records = [
            f"INPUT A001 {ns}.zip " + "0" * 64,
            f"START {ns} cells=1",
            f"PLACED {ns} result=1",
            *[f"GRID {ns} tick={n} total=1 absent=0 changed=0 props=0 unstable=0" for n in (0, 160)],
            *[f"WALK {ns} dir={n} steps=2 jumps=0 invalidStand=0 blocked=0 frames=8 ticks=8 hp=20.0" for n in (0, 1)],
            *lines,
            f"DONE {ns} elapsed_ms=1000", "FINISHED 1", "required tests passed", "Game test server shutting down",
        ]
        with TemporaryDirectory() as tmp:
            log = Path(tmp) / "test.log"
            log.write_text("\n".join(records))
            return read(log, require_ticks=True, require_interactions=required)

    def test_legacy_logs_no_supported_targets_and_verified_exchange_are_distinct(self):
        self.assertEqual(summary(self.rows([], required=False))["interactionRuns"], 0)
        with self.assertRaisesRegex(ValueError, "missing interaction"):
            self.rows([])
        empty = summary(self.rows([self.header.replace("kinds=1", "kinds=0")]))
        self.assertEqual((empty["interactionRuns"], empty["menuKinds"]), (1, 0))
        result = summary(self.rows(self.barrel))
        self.assertEqual((result["menuPassed"], result["barrelExchanges"], result["review"]), (1, 1, 0))

    def test_failed_native_open_flags_review_despite_valid_walks_and_hit(self):
        hit = self.hit.replace("opened=true", "opened=false")
        lines = [self.header, f"MENU_HIT {self.ns} kind=chest {hit} result=CONSUME",
                 f"ACCESS {self.ns} kind=chest targets=2 tries=8 hits=1 outcome=no_open {hit}"]
        result = summary(self.rows(lines))
        self.assertEqual((result["roundTrips"], result["menuPassed"], result["review"]), (1, 0, 1))
        missed = [self.header, f"ACCESS {self.ns} kind=chest targets=1 tries=0 hits=0 outcome=no_pair"]
        self.assertEqual(summary(self.rows(missed))["review"], 1)

    def test_incomplete_or_inconsistent_probes_are_rejected(self):
        for i in range(len(self.barrel)):
            with self.assertRaises(ValueError):
                self.rows(self.barrel[:i] + self.barrel[i+1:])
        for old, new in [("reach=1.5", "reach=4.6"), ("SURVIVAL", "CREATIVE"), ("closed=true", "closed=false"),
                         ("step=1", "step=0"), ("hits=1", "hits=2"), ("opened=true", "opened=false")]:
            with self.assertRaises(ValueError):
                self.rows([line.replace(old, new) for line in self.barrel])

    def test_pairing_cannot_mix_interaction_and_legacy_runs(self):
        ground = self.rows(self.barrel)
        ground[0]["ground"] = {"surface": -60}
        with self.assertRaisesRegex(ValueError, "different interaction settings"):
            paired([dict(logSha256="a" * 64, results=ground),
                    dict(logSha256="b" * 64, results=self.rows([], required=False))])


if __name__ == "__main__":
    unittest.main()
