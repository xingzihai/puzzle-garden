"""Offline tests for the field tooling. No game, model or network access."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
import zipfile

from analyze import paired, read, require_menus, summary
from field import pack_for
from matrix import check_cover, collision_row, tables


class MenuRequirements(unittest.TestCase):
    def test_no_targets_is_not_a_successful_required_interaction(self):
        empty = dict(id="A001", review=False, access=[], services={"kinds": 0})
        other = dict(id="A002", review=False, access=[], services={"kinds": 0})
        require_menus([empty, other], ["A001=brewing_stand"])
        self.assertTrue(empty["review"])
        self.assertEqual(empty["unverifiedMenus"], ["brewing_stand"])
        self.assertFalse(other["review"])
        self.assertNotIn("requiredMenus", other)

    def test_mixed_outcomes_and_existing_failures(self):
        samples = [dict(kind="barrel", outcome="passed"), dict(kind="chest", outcome="no_hit")]
        row = dict(id="A001", review=False, access=samples, services={"kinds": 2})
        require_menus([row], ["A001=barrel", "A001=barrel"])
        self.assertFalse(row["review"])
        require_menus([row], ["A001=barrel", "A001=chest"])
        self.assertEqual(row["unverifiedMenus"], ["chest"])
        self.assertTrue(row["review"])
        row = dict(id="A001", review=True, access=samples, services={"kinds": 2})
        require_menus([row], ["A001=barrel"])
        self.assertTrue(row["review"])

    def test_unknown_case_bad_spec_and_missing_evidence(self):
        for spec in ["B002=barrel", "A001=", "A002=chest", "A001=chest"]:
            with self.subTest(spec=spec), self.assertRaises(ValueError):
                require_menus([dict(id="A001", review=False, access=[])], [spec])


class VettedZip(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name) / 'A003'
        self.folder.mkdir()
        pgar = b'archive placeholder'
        (self.folder / 'building.pgar').write_bytes(pgar)
        self.ns = 'pg_' + sha256(pgar).hexdigest()[:12]
        self.name = self.folder / (self.ns + '.zip')
        self.command = f'place template {self.ns}:building ~-1 ~ ~12'

    def write(self, content, extra=False):
        with zipfile.ZipFile(self.name, 'w') as archive:
            archive.writestr('pack.mcmeta', json.dumps({'pack': {'pack_format': 15}}))
            archive.writestr(f'data/{self.ns}/functions/place.mcfunction', content)
            archive.writestr(f'data/{self.ns}/structures/building.nbt', b'NBT placeholder')
            if extra:
                archive.writestr('data/minecraft/tags/functions/load.json', '{}')

    def test_only_the_declared_placement_command_is_permitted(self):
        self.write(self.command)
        self.assertEqual(pack_for(self.folder), self.name)
        for command in ('', self.command + '\nsay unexpected', self.command.replace('~-1', '1'),
                        self.command.replace(self.ns, 'other'), self.command + '\n' + self.command):
            self.write(command)
            with self.assertRaises(ValueError):
                pack_for(self.folder)

    def test_load_events_and_changed_archive_are_rejected(self):
        self.write(self.command, extra=True)
        with self.assertRaises(ValueError):
            pack_for(self.folder)
        self.write(self.command)
        (self.folder / 'building.pgar').write_bytes(b'changed')
        with self.assertRaises(ValueError):
            pack_for(self.folder)


class Reports(unittest.TestCase):
    def test_top_support_has_complete_and_consistent_data(self):
        shared = ['lantern[hanging=true,waterlogged=false]', 'oak_hanging_sign']
        labels = ['dirt_path', 'farmland', *map(str, range(11)), *shared]
        check_cover({'air': '1' * 13 + '00'}, labels, {'air': '00'}, shared)
        for data in ({}, {'air': '0' * 14}, {'air': '1' * 15}):
            with self.assertRaises(ValueError):
                check_cover(data, labels, {'air': '00'}, shared)

    @unittest.skipUnless(os.environ.get("PG_FIELD_MATRIX_LOG"), "optional measured 1.20.1 log")
    def test_measured_data_compiles_and_rejects_tampered_cover_and_lids(self):
        measured = tables(Path(os.environ["PG_FIELD_MATRIX_LOG"]).read_text())
        self.assertEqual(len(measured["collision-data.tsv"].splitlines()), 24136)
        with TemporaryDirectory() as workspace:
            folder = Path(workspace)
            for name, payload in measured.items():
                (folder / name).write_bytes(payload)
            root = Path(__file__).resolve().parents[3]
            dest = folder / "support.json"
            command = [sys.executable, "-I", "tools/field/compile-support.py",
                       str(folder / "support-data.tsv"), str(dest)]
            generated = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=60)
            self.assertEqual(generated.returncode, 0, generated.stderr)
            packed = json.loads(dest.read_text())
            self.assertEqual(len(packed["lookup"]), 1003)
            self.assertTrue({"dirt_path", "farmland", "chestClear"} <= packed["bits"].keys())
            self.assertEqual(packed, json.loads((root / "packages/analysis/src/support-1.20.1.json").read_text()))
            lids = measured["lid-data.tsv"].splitlines()
            self.assertEqual(len(lids), 24136)
            self.assertEqual(lids[0], b"state\tchestClear")
            self.assertEqual(sum(line.endswith(b"\t0") for line in lids), 2494)
            for name, digest, reason in [
                ("cover-data.tsv", "coverSha256", "overhead matrix"),
                ("lid-data.tsv", "lidSha256", "chest lid matrix"),
            ]:
                data = measured[name]
                self.assertEqual(packed[digest], sha256(data).hexdigest())
                (folder / name).write_bytes(data + b"\n")
                rejected = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(rejected.returncode, 0)
                self.assertIn(reason, rejected.stderr)
                (folder / name).write_bytes(data)

    def test_collision_measurements(self):
        for valid in ('0 -1 -1 -1 -1 -1 -1 0 0', '1 0.5 0 0.5 0.5 0.5 0.5 1 1',
                      '5 0.25 0 1 1 1 1 1 0'):
            self.assertEqual(collision_row(valid.split()), valid.split())
        for invalid in ('0 1 0 1 1 1 1 1 1', '1 NaN 0 1 1 1 1 0 0',
                        '2 1 0 0.5 1 1 1 1 0', '1 1 0 1 1 1 1 0 1'):
            with self.assertRaises(ValueError):
                collision_row(invalid.split())

    def sample(self):
        key = 'pg_001122334455'
        records = [
            f'INPUT A001 {key}.zip ' + '0' * 64,
            f'SOURCE {key} manifestSha256=' + 'a' * 64 + ' clientSha1=' + '1' * 40,
            f'START {key} cells=2',
            f'PLACED {key} result=1',
            f'GRID {key} tick=0 total=2 absent=0 changed=0 props=0 unstable=0',
            f'GRID {key} tick=160 total=2 absent=0 changed=0 props=1 unstable=0',
            f'DIFF {key} 1 props minecraft:oak_fence->minecraft:oak_fence 1,2,3 state',
        ]
        for direction in range(2):
            records.append(f'WALK {key} dir={direction} steps=5 jumps=1 invalidStand=0 blocked=0 frames=30 ticks=30 hp=20.0')
        records.extend([f'DONE {key} elapsed_ms=1000', 'FINISHED 1', 'required tests passed', 'Game test server shutting down'])
        return '\n'.join(records)

    def parse(self, text):
        with TemporaryDirectory() as workspace:
            log = Path(workspace) / 'test.log'
            log.write_text(text)
            return summary(read(log, require_ticks=True))

    def test_changed_properties_are_not_missing_blocks(self):
        report = self.parse(self.sample())
        self.assertEqual(report['review'], 0)
        self.assertEqual(report['properties'], 1)
        self.assertEqual(report['steps'], 10)
        self.assertEqual(report['worldTicks'], 60)

    def test_abort_on_incomplete_or_conflicting_evidence(self):
        for change in ('FINISHED 1', 'ticks=30', '1 props', 'manifestSha256='):
            with self.assertRaises(ValueError):
                self.parse(self.sample().replace(change, ''))
        with self.assertRaises(ValueError):
            tables('MATRIX 24135 targets=45 gravity=1\nrequired tests passed')

    def test_failed_step_never_counts_as_a_roundtrip(self):
        report = self.parse(self.sample().replace('blocked=0', 'blocked=1', 1))
        self.assertEqual(report['passed'], 1)
        self.assertEqual(report['roundTrips'], 0)
        self.assertEqual(report['review'], 1)

    def test_contact_keeps_the_full_block_state(self):
        touch = 'side@4,5,8:minecraft:lantern[hanging=true,waterlogged=false]'
        head = 'head@3,7,8:minecraft:stone_slab[type=bottom,waterlogged=false]|' + touch
        text = self.sample().replace('blocked=0', 'blocked=1', 1).replace(
            'WALK ', 'BLOCKED pg_001122334455 dir=0 step=1 touch=' + touch +
            ' headFrame=1 headTouch=' + head + '\nWALK ', 1)
        with TemporaryDirectory() as workspace:
            log = Path(workspace) / 'test.log'
            log.write_text(text)
            event = read(log)[0]['blocked'][0]
            self.assertEqual(event['touch'], touch)
            self.assertEqual(event['headFrame'], 1)
            self.assertEqual(event['headTouch'], head)
            log.write_text(text.replace(' headFrame=1 headTouch=' + head, ''))
            self.assertNotIn('headFrame', read(log)[0]['blocked'][0])

    def test_flooding_requires_review_even_when_passable(self):
        report = self.parse(self.sample().replace('blocked=0', 'blocked=0 flooded=3', 1))
        self.assertEqual(report['flooded'], 3)
        self.assertEqual(report['roundTrips'], 1)
        self.assertEqual(report['review'], 1)

    def test_pairing_uses_anonymous_id_and_identical_pack_digest(self):
        base = dict(id='A001', sha256='a' * 64, pack='pg_001122334455.zip', walks=[], start=dict(cells=7))
        ground = dict(logSha256='b' * 64, results=[dict(**base, ground={'surface': -60})])
        lifted = dict(logSha256='c' * 64, results=[dict(**base, ground=False)])
        self.assertEqual(paired([lifted, ground])['A001']['ground']['logSha256'], 'b' * 64)
        with self.assertRaises(ValueError):
            paired([ground, ground])
        lifted['results'][0]['source'] = {'manifestSha256': 'b' * 64}
        with self.assertRaises(ValueError):
            paired([ground, lifted])
        del lifted['results'][0]['source']
        lifted['results'][0]['sha256'] = 'd' * 64
        with self.assertRaises(ValueError):
            paired([ground, lifted])


if __name__ == '__main__':
    unittest.main()
