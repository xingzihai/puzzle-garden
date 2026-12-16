"""Offline light protocol receipts, not game or model evidence."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from analyze import paired, read


class LightSamples(unittest.TestCase):
    ns = "pg_001122334455"

    def lines(self):
        ns = self.ns
        return [
            f"INPUT A001 {ns}.zip " + "0" * 64,
            f"START {ns} cells=1",
            f"PLACED {ns} result=1",
            *[f"GRID {ns} tick={n} total=1 absent=0 changed=0 props=0 unstable=0" for n in (0, 160)],
            *[f"LIGHT_STEP {ns} tick={n} changed={int(n == 160)} dim=0" for n in range(160, 241, 20)],
            f"LIGHTS {ns} schema=2 baseline=140 tick=240 points=2 sources=1",
            f"LIGHT {ns} edge1 0 240 -1,2,0 13 15 0 minecraft:air 0 15",
            f"LIGHT {ns} source 1 240 0,2,1 15 14 15 minecraft:lantern[hanging=true,waterlogged=false] 15 14",
            f"LIGHT {ns} feet0 1 245 0,1,0 13 15 0 minecraft:air - -",
            f"LIGHT {ns} eyes0 1 245 0,2,0 14 15 0 minecraft:air - -",
            f"WALK {ns} dir=0 steps=1 jumps=0 invalidStand=0 blocked=0 frames=5 ticks=5 hp=20.0",
            f"LIGHT_MISS {ns} dir=1 step=1 tick=305",
            f"WALK {ns} dir=1 steps=1 jumps=0 invalidStand=0 blocked=1 frames=60 ticks=60 hp=20.0",
            f"DONE {ns} elapsed_ms=1000", "FINISHED 1", "required tests passed", "Game test server shutting down",
        ]

    def rows(self, text, required=True):
        with TemporaryDirectory() as root:
            log = Path(root) / "sample.log"
            log.write_text(text)
            return read(log, require_ticks=True, require_lighting=required)

    def test_failed_step_is_preserved_without_an_invented_brightness(self):
        row = self.rows("\n".join(self.lines()))[0]
        data = row["lighting"]
        self.assertEqual(data["changed"], 1)
        self.assertEqual(len(data["samples"]), 4)
        self.assertEqual(data["samples"][0]["at"], [-1, 2, 0])
        self.assertEqual(data["misses"], [{"dir": 1, "step": 1, "tick": 305}])
        self.assertFalse(row["roundTrip"])
        self.assertTrue(row["review"])

    def test_invalid_or_missing_observations_are_rejected(self):
        valid = "\n".join(self.lines())
        for old, new in [("13 15 0", "-1 15 0"), ("13 15 0", "3 16 0"), ("feet0", "eyes0"),
                         ("240 changed=0", "240 changed=1"), ("220 changed=0 dim=0", "220 changed=0 dim=1"),
                         (" 245 0,2,0", " 245 0,5,0"), (" 245 0,2,0", " 246 0,2,0"),
                         ("sources=1", "sources=2"), (" 15 14 15 ", " 0 14 15 "), ("tick=305", "tick=306"),
                         ("-1,2,0", "0,2,1"), ("dir=1 step=1", "dir=1 step=0")]:
            with self.subTest(old=old, new=new), self.assertRaises(ValueError):
                self.rows(valid.replace(old, new))
        for i, line in enumerate(self.lines()):
            if line.startswith(("LIGHT ", "LIGHT_STEP ", "LIGHT_MISS ")):
                with self.subTest(line=i), self.assertRaises(ValueError):
                    self.rows(valid.replace(line, ""))

    def test_legacy_logs_are_optional_but_cannot_pair_with_lighting(self):
        legacy = "\n".join(s for s in self.lines() if not s.startswith("LIGHT"))
        rows = self.rows(legacy, required=False)
        self.assertNotIn("lighting", rows[0])
        with self.assertRaisesRegex(ValueError, "missing lighting"):
            self.rows(legacy)
        measurements = self.rows("\n".join(self.lines()))
        measurements[0]["ground"] = {"surface": -60}
        with self.assertRaisesRegex(ValueError, "different lighting"):
            paired([{"logSha256": "a" * 64, "results": rows}, {"logSha256": "b" * 64, "results": measurements}])


if __name__ == "__main__":
    unittest.main()
