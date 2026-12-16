import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { panelPage } from './studio-panel-page.ts';

test('panel accepts only a nonempty list of unique anonymous paths', () => {
  for (const ids of [
    [],
    ['J000', 'J000'],
    ['J011/../a'],
    ['J004.png'],
    ['J000\n'],
    ['J00'],
    ['J0012'],
    ['J001</script>'],
  ]) {
    assert.throws(() => panelPage(ids), /anonymous IDs/);
  }
  const page = panelPage(['J999', 'J000']);
  assert.match(page, /\["J999","J000"\]/);
  assert.doesNotMatch(page, /https?:|<link |<script src/);
  assert.match(page, /default-src 'none'/);
  assert.doesNotMatch(page, /innerHTML|eval\(|localStorage/);
});

// Evaluate the shipped inline script without reading files or opening a browser.
// Its declarations are shared by the on-page form and the JSON importer.
function checkPage(source: string) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(panelPage(['J003']))?.[1];
  assert.ok(script);
  new Script(script);
  const declarations = script.slice(0, script.indexOf("$('prev').onclick"));
  const importer = script.slice(script.indexOf('function restore('), script.indexOf("$('load').onclick"));
  const execute = new Script(declarations + importer + source);
  execute.runInNewContext({ assert }, { timeout: 1500, contextCodeGeneration: { strings: false, wasm: false } });
}

test('draft restore validates the batch, ordered IDs, views and stages', () => {
  checkPage(`
    const draft=JSON.parse(JSON.stringify(state));
    assert.equal(restore(draft).records[0].id,'J003');
    assert.throws(()=>restore({...draft,batch:'unrelated'}));
    assert.throws(()=>restore({...draft,stage:2}));
    const row=draft.records[0];
    row.id='../';
    assert.throws(()=>restore(draft));
    row.id='J003';
    row.seen=['east'];
    assert.throws(()=>restore(draft));
    row.seen=['iso-se'];
    row.scores[0].score=2.5;
    assert.throws(()=>restore(draft));
    row.scores[0].score=null;
    row.scores[0].view='__proto__';
    assert.throws(()=>restore(draft));
    row.scores[0].view='';
    row.purpose='<span>text</span>';
    row.extra=true;
    const safe=restore(draft).records[0];
    assert.equal(safe.extra,undefined);
    assert.equal(safe.purpose,row.purpose);
  `);
});

test('sealed review needs first impressions, eight views, and evidence per score. Pending items suppress totals', () => {
  checkPage(`
    Object.assign(state,{role:roles[0],mode:modes[0],reviewer:'QA',stage:3});
    const row=current();
    Object.assign(row,{entry:'?',purpose:'?',seen:angles,best:'?',weakest:'?',pending:'无'});
    for(const score of row.scores)Object.assign(score,{score:4,view:'top',evidence:'text'});
    assert.throws(()=>restore(state));
    row.confidence=certainty[0];
    row.total=88;
    assert.equal(total(restore(state).records[0]),20);
    row.pending='待核';
    assert.equal(total(restore(state).records[0]),null);
    row.seen=angles.slice(1);
    assert.throws(()=>restore(state));
    row.seen=angles;
    row.scores[1].evidence='   ';
    assert.throws(()=>restore(state));
    row.scores[1].evidence='x';
    row.scores[1].score=0;
    row.pending='无';
    assert.equal(total(restore(state).records[0]),16);
  `);
});
