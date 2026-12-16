/** 只合成最小协议记录。PGAR 里只有两个标记格，不执行、不提交任何建筑代码。 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { probeBuilding, type ProbePoint } from '@pg/agent/tools/probe';
import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import { hashGrid } from '@pg/core/hash';
import { serializeRequest, type ChatRequest, type ToolCall } from '@pg/llm/schema';
import { DEFAULT_REQUESTS } from '@pg/render/render';
import { deriveTrace } from '@pg/store/derive';
import { parseEvent, type Event, type Ref } from '@pg/store/events';
import { encodeRequest } from '@pg/store/request-codec';

const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const model = 'deepseek-flash';
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xtc8AAAAASUVORK5CYII=',
  'base64',
);
const grid = createGrid(loadRegistry().table);
grid.set(0, 0, 0, parseState(grid.table, 'stone'), 0, 0);
grid.set(1, 0, 0, parseState(grid.table, 'stone'), 0, 0);
const archive = writeArchive(grid, 1);
const world = hashGrid(grid);
const usage = {
  prompt_tokens: 10,
  completion_tokens: 3,
  total_tokens: 13,
  prompt_cache_hit_tokens: 0,
  prompt_cache_miss_tokens: 10,
};
const timing = { firstByteMs: 1, firstTokenMs: 2, totalMs: 3 };

export interface Options {
  note?: string;
  mode?: 'live' | 'replay' | 'script';
  preset?: 'code' | 'design' | 'sheet' | 'image';
  sameTurn?: boolean;
  noImage?: boolean;
  failed?: boolean;
  mock?: boolean;
  changed?: boolean;
  studio?: boolean;
  focus?: boolean;
  secondView?: 'iso-nw' | 'top' | 'interior' | 'iso-ne';
  firstView?: 'iso-sw' | 'iso-se';
  partial?: boolean;
  route?: 'passed' | 'invalid' | 'tampered';
  requireRoute?: boolean | 'built';
  clearPassage?: boolean | 'v2' | 'v3' | 'v4';
}

export function fixture(t: TestContext, options: Options = {}): { dir: string; events: Event[]; save: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'pg-evidence-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, 'blobs'));
  mkdirSync(join(dir, 'delivery', 'render'), { recursive: true });
  function blob(data: string | Uint8Array): Ref {
    const raw = Buffer.from(data);
    const sha256 = hash(raw);
    writeFileSync(join(dir, 'blobs', sha256), raw);
    return { sha256, bytes: raw.length };
  }
  const code = blob('draft');
  const design = blob('design');
  const png = blob(image);
  const pgar = blob(archive);
  const task = blob('task');
  const mode = options.mode ?? 'live';
  const events: Event[] = [];
  let turn = 0;
  function event(type: Event['type'], body: unknown) {
    events.push(
      parseEvent({
        v: 1,
        seq: events.length,
        runId: dir.split('/').at(-1),
        ts: '2026-01-01T00:00:00.000Z',
        turn: turn || null,
        type,
        body,
      }),
    );
  }
  event('run.start', {
    task: { sha256: task.sha256, fedSha256: task.sha256, fed: task, source: null },
    mode,
    seed: 0,
    versions: {
      git: { commit: 'abc', dirty: false, diff: null },
      node: '24.0.0',
      eventsSchema: 3,
      worldApi: 1,
      worldDts: world,
      precheck: 'x',
      sandbox: 'x',
      archiveFormat: 1,
      analysis: world,
      tools: world,
      prompt: world,
      factsFormat: 1,
      model,
      pricing: '1234567890ab',
      llmClient: 1,
    },
    limits: { maxCostCny: 1, maxTurns: null, wallMs: 60000, submitWindow: 2 },
    config: { baseUrl: 'https://api.deepseek.com/v1', timeoutMs: 1000 },
    guardConstants: { imageBytesSoft: 1, imageBytesHard: 2, contextTokens: 3, minMaxTokens: 4 },
    replayInputs: {
      model,
      variant: options.studio ? 'studio' : 'base',
      requireRoute: options.requireRoute ?? false,
      ...(options.preset === 'code' ? { initialDraft: code } : {}),
      ...(options.preset === 'design' ? { initialDesign: design } : {}),
      ...(options.preset === 'sheet' ? { initialBuildSheet: task } : {}),
      ...(options.preset === 'image' ? { initialImages: [{ name: 'reference', png }] } : {}),
    },
  });
  const route: ProbePoint[] = [
    [0, 1, 0],
    [1, options.route === 'invalid' ? 3 : 1, 0],
  ];
  const proof = probeBuilding(
    {
      archive,
      archiveVersion: 1,
      draftVersion: 1,
      route,
      builtOnly: options.requireRoute === 'built',
      clearPassage: options.clearPassage ?? false,
    },
    { registry: loadRegistry() },
  );
  const angles = options.secondView ? [options.firstView ?? 'iso-se', options.secondView] : ['iso-se'];
  const tools = {
    write_code: { code: 'draft' },
    write_design: { content: 'design' },
    probe: { route },
    view_building: { views: angles, ...(options.focus ? { focus: { min: [0, 0, 0], max: [2, 3, 2] } } : {}) },
    submit: { note: options.note ?? '' },
    read_code: {},
    check_code: {},
    edit_code: { edits: [{ find: 'draft', replace: 'draft2' }] },
  };
  type Name = keyof typeof tools;
  function call(name: Name): ToolCall {
    return { id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(tools[name]) } };
  }
  function request(names: Name[], sendImage = false) {
    turn++;
    const req: ChatRequest = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: 'disabled' },
      max_tokens: 2048,
      tools: names.map((name) => ({ type: 'function', function: { name, description: 'test', parameters: {} } })),
      messages: [
        { role: 'system', content: 'test' },
        { role: 'user', content: 'task' },
      ],
    };
    const count = sendImage ? (options.partial ? 1 : angles.length) : 0;
    if (sendImage) {
      req.messages.push(
        { role: 'tool', tool_call_id: 'call-view_building', content: 'ok' },
        {
          role: 'user',
          content: Array.from({ length: count }, () => ({
            type: 'image_url' as const,
            image_url: { url: 'data:image/png;base64,' + image.toString('base64') },
          })),
        },
      );
    }
    const encoded = encodeRequest(req, hash);
    for (const entry of encoded.blobs) blob(entry.bytes);
    const wire = serializeRequest(req);
    event('llm.request', {
      requestSha: hash(wire),
      manifest: blob(JSON.stringify(encoded.manifest)),
      messages: req.messages.length,
      bodyBytes: Buffer.byteLength(wire),
      images: count,
      imageBytes: count * image.toString('base64').length,
      reserve: { cny: 1, maxTokens: 1, inputUpper: 1 },
    });
    event('llm.attempt', {
      attempt: 1,
      outcome: 'ok',
      failure: null,
      charge: 'usage',
      usage,
      delayMs: null,
      timing: { firstByteMs: 1, totalMs: 3 },
      settledCny: 0.001,
    });
    const meta = { finishReason: 'tool_calls', model, systemFingerprint: null, usage, timing, usageMismatch: false };
    const response = blob(
      JSON.stringify({
        ...meta,
        id: options.mock ? 'mock-1' : 'provider-1',
        message: { role: 'assistant', content: null, tool_calls: names.map(call) },
        rawArguments: [],
      }),
    );
    event('llm.response', { ...meta, outcome: 'ok', response, cny: 0.001 });
  }
  function tool(name: Name, run?: () => void) {
    const current = call(name);
    event('tool.call', { name, callId: current.id, arguments: blob(current.function.arguments), parse: 'ok' });
    run?.();
    event('tool.result', {
      name,
      callId: current.id,
      text: blob(name === 'probe' && options.route !== 'tampered' ? proof.text : 'ok'),
      status: name === 'submit' ? 'accepted' : 'ok',
      wallMs: 1,
    });
  }
  function check(version: number, ref: Ref) {
    event('check.result', {
      codeVersion: version,
      codeSha: ref.sha256,
      seed: 0,
      status: 'ok',
      precheck: { kind: 'ok' },
      run: {
        kind: 'ok',
        cells: 2,
        hash: world,
        bounds: [0, 0, 0, 1, 0, 0],
        calls: 1,
        overlaps: { sameLayer: 0, crossLayer: 0 },
        console: 0,
        wallMs: 1,
      },
      archive: pgar,
    });
  }
  const view = (name: string) => ({ view: name, png, pixelsPerCell: 1, frameFill: 0.5 });
  if (options.preset === 'code') event('code.version', { version: 1, code, via: 'seed', lines: 1 });
  request([
    'write_code',
    'write_design',
    'check_code',
    'probe',
    'view_building',
    ...(options.sameTurn ? (['submit'] as const) : []),
  ]);
  if (options.preset !== 'design') tool('write_design');
  if (options.preset !== 'code')
    tool('write_code', () => {
      event('code.version', { version: 1, code, via: 'write_code', lines: 1 });
    });
  tool('check_code', () => {
    check(1, code);
  });
  if (options.route) tool('probe');
  tool('view_building', () => {
    event('render.result', { purpose: 'iterate', kind: 'ok', images: angles.map(view), wallMs: 1 });
  });
  let final = code;
  let version = 1;
  if (options.failed && options.secondView && !options.sameTurn) {
    request(['read_code'], !options.noImage);
    tool('read_code');
  }
  if (!options.failed) {
    if (!options.sameTurn) request(options.changed ? ['edit_code', 'submit'] : ['submit'], !options.noImage);
    if (options.changed) {
      final = blob('draft2');
      version++;
      tool('edit_code', () => {
        event('code.version', { version, code: final, via: 'edit_code', lines: 1 });
        check(version, final);
      });
    }
    tool('submit', () => {
      event('submit', { accepted: true, codeVersion: version, callId: 'call-submit' });
    });
    const renders = DEFAULT_REQUESTS.deliver.views.map((name) => ({ view: name, png }));
    event('render.result', {
      purpose: 'deliver',
      kind: 'ok',
      images: DEFAULT_REQUESTS.deliver.views.map(view),
      wallMs: 1,
    });
    const delivery = {
      ...(options.note ? { note: options.note } : {}),
      code: final,
      codeVersion: version,
      hash: world,
      archive: pgar,
      design,
      renders,
    };
    event('delivery', delivery);
    writeFileSync(join(dir, 'delivery', 'delivery.json'), JSON.stringify(delivery));
    writeFileSync(join(dir, 'delivery', 'building.ts'), options.changed ? 'draft2' : 'draft');
    writeFileSync(join(dir, 'delivery', 'building.pgar'), archive);
    writeFileSync(join(dir, 'delivery', 'design.md'), 'design');
    if (options.note) writeFileSync(join(dir, 'delivery', 'note.md'), options.note);
    for (const { view: name } of renders) writeFileSync(join(dir, 'delivery', 'render', name + '.png'), image);
  }
  event('run.end', {
    stopReason: options.failed ? 'cost-budget' : null,
    totals: {
      turns: turn,
      requests: turn,
      attempts: turn,
      promptTokens: turn * 10,
      hitTokens: 0,
      missTokens: turn * 10,
      completionTokens: turn * 3,
      reasoningTokens: 0,
      costCny: 0.001 * turn,
      wallMs: 10,
      images: 1,
      imageBytes: image.length,
    },
    lastArchive: pgar,
  });
  const save = () => {
    writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  };
  save();
  writeFileSync(join(dir, 'trace.json'), JSON.stringify(deriveTrace(events)));
  return { dir, events, save };
}
