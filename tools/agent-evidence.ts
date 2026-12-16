/**
 * 离线核对体素运行。只读事件和内容寻址文件，不执行交付代码，不发起请求。
 * 用法  node tools/agent-evidence.ts [--json] [--require-autonomous] [--require-route] [--require-built-route] [--require-panorama] <run 目录或父目录>...
 * 退出码 0 表示核对无矛盾且满足所选门槛，1 表示证据异常或门槛未过，2 表示参数错误。
 * 证明范围限于本地记录的一致性。没有供应商签名，整套伪造及任务文本的创作来源无法凭此证明。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { conceptStep, type ConceptStage } from '@pg/agent/prompt/concepts';
import { parseInspection } from '@pg/agent/prompt/inspection';
import { constructionLight, mentionsNight } from '@pg/agent/tools/lighting';
import { visualPredictions } from '@pg/agent/prompt/studio';
import { combineVotes, screenMessages, screenResult } from '@pg/agent/prompt/screen';
import {
  observerMessages,
  aligned,
  alignmentMessages,
  reviewMessages,
  reviewPlan,
  type FrameSet,
  alignmentResult,
  blindReading,
  type Alignment,
} from '@pg/agent/prompt/observer';
import { editCode, lineCount } from '@pg/agent/tools/code-edit';
import {
  FIRST_STEP_RECEIPT,
  PASSAGE_RULE,
  PASSAGE_RULE_V2,
  PASSAGE_RULE_V3,
  PASSAGE_RULE_V4,
  PASSAGE_RULE_V6,
  PASSAGE_RULE_V7,
  probeBuilding,
  routePreflight,
  type ProbePoint,
} from '@pg/agent/tools/probe';
import { EditCodeArgs, ProbeArgs, ViewBuildingArgs, WriteCodeArgs, WriteDesignArgs } from '@pg/agent/tools/schemas';
import { loadRegistry } from '@pg/blocks/load';
import { measurePlacementRisks } from '@pg/analysis/placement';
import { measureRetention } from '@pg/analysis/retention';
import { readArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { ChatRequest, ChatResponseSchema, serializeRequest, type Message, type ToolCall } from '@pg/llm/schema';
import { DEFAULT_REQUESTS } from '@pg/render/render';
import { deriveTrace } from '@pg/store/derive';
import { parseEvent, visualRevision, type Event, type EventBody, type Ref } from '@pg/store/events';
import { decodeRequest, RequestManifest } from '@pg/store/request-codec';

type Start = EventBody<'run.start'>;
type Delivery = EventBody<'delivery'>;
type Version = EventBody<'code.version'>;
type Check = EventBody<'check.result'>;

function hasTwoSeats(protocol: string | undefined): boolean {
  return visualRevision(protocol) >= 6;
}

export function studioPassage(protocol: string | undefined | null): true | 'v6' | 'v7' {
  return visualRevision(protocol) >= 26 ? 'v7' : measuresAlignment(protocol) ? 'v6' : true;
}
export function measuresAlignment(protocol: string | undefined | null): boolean {
  return visualRevision(protocol) >= 8;
}
function hasDirector(protocol: string | undefined) {
  return visualRevision(protocol) >= 9;
}
function hasDetailedReview(protocol: string | undefined) {
  return visualRevision(protocol) >= 10;
}
function hasPreflight(protocol: string | undefined) {
  return visualRevision(protocol) >= 11;
}
function hasLighting(protocol: string | undefined) {
  return visualRevision(protocol) >= 13;
}
function hasIdentity(protocol: string | undefined) {
  return visualRevision(protocol) >= 16;
}
function hasFixtureAudit(protocol: string | undefined) {
  return visualRevision(protocol) >= 19;
}
function hasConcise(protocol: string | undefined) {
  return visualRevision(protocol) >= 17;
}
function hasNightReview(protocol: string | undefined) {
  return visualRevision(protocol) >= 14;
}
function hasFlatBallot(protocol: string | undefined) {
  return visualRevision(protocol) >= 12;
}
interface ViewRound {
  turn: number;
  version: number;
  callId: string;
  archiveSha256: string;
  archiveHash: string;
  archiveCells: number;
  archiveBytes: number;
  checked: boolean;
  focus: boolean;
  receipt: Ref | null;
  panorama: boolean;
  images: Delivery['renders'];
  requestTurn: number | null;
  sent: string[];
  attempted: boolean;
  responded: boolean;
}

interface RouteRound {
  turn: number;
  version: number;
  draftVersion: number;
  archiveSha256: string;
  points: readonly ProbePoint[];
  passed: boolean;
  builtPassed: boolean;
  proof: Ref;
  detail: string;
}

function panorama(angles: readonly string[]): boolean {
  const exterior = new Set(angles.filter((angle) => angle !== 'cutaway' && angle !== 'interior'));
  return exterior.size >= 2 && [...exterior].some((angle) => angle.startsWith('iso-'));
}

interface RequestImage {
  hash: string;
  caption: string;
}

/** 昼夜图按视角请求顺序发出。哈希相同的画面也必须各有一份正确的相邻图注。 */
export function matchesLightingReceipt(
  rendered: readonly { view: string; png: { sha256: string } }[],
  sent: readonly RequestImage[],
): boolean {
  return (
    sent.length === rendered.length &&
    rendered.every(({ view, png }, i) => {
      const image = sent[i];
      const label = constructionLight(view) === 'night' ? '夜景' : '日景';
      return image?.hash === png.sha256 && image.caption.startsWith(`${view}（${label}，`);
    })
  );
}

function sha(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireEvidence(ok: unknown, message: string): asserts ok {
  if (!ok) throw new EvidenceError(message);
}

class EvidenceError extends Error {}

function json(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

function readFile(path: string): Buffer {
  requireEvidence(lstatSync(path).isFile(), '缺少常规文件');
  return readFileSync(path);
}

function verify(bytes: Buffer, ref: Ref, label: string): void {
  requireEvidence(bytes.length === ref.bytes && sha(bytes) === ref.sha256, label + ' 字节数或 SHA-256 不符');
}

function deepSeekEndpoint(start: Start): boolean {
  return /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/u.test(start.config?.baseUrl ?? '');
}

function checked(check: Check | undefined, code: Version | undefined): boolean {
  return (
    code !== undefined &&
    check?.codeVersion === code.version &&
    check.codeSha === code.code.sha256 &&
    check.status === 'ok' &&
    check.precheck.kind === 'ok' &&
    check.run?.kind === 'ok' &&
    check.archive !== undefined
  );
}

/** 每个 run 独立缓存已核对的消息、版本和图片，批量核对时不会持有上一栋的原始内容。 */
class Audit {
  readonly dir: string;
  readonly issues: string[] = [];
  readonly messages = new Map<string, { message: Message; images: RequestImage[]; imageBytes: number }>();
  readonly blobs = new Map<string, Buffer>();
  readonly events: Event[] = [];
  readonly rounds: ViewRound[] = [];
  readonly routes: RouteRound[] = [];
  lastOk?: { version: number; archive: Ref; hash: string; cells: number; checked: boolean };
  readonly knownImages = new Set<string>();
  readonly versions: Version[] = [];
  readonly requests = new Set<number>();
  readonly attempts = new Set<number>();
  readonly responses = new Map<number, readonly ToolCall[]>();
  readonly responseModels = new Set<string>();
  readonly files: { path: string; sha256: string; bytes: number; verified: boolean }[] = [];
  readonly calls = new Set<string>();
  start?: Start;
  end?: EventBody<'run.end'>;
  design?: string;
  designWrites = 0;
  preflight?: { turn: number; points: readonly ProbePoint[] };
  observations = new Set<number>();
  sealed?: { turn: number; version: number; views: string[]; reading?: string };
  comparisons = new Set<number>();
  drawingTurns = new Set<number>();
  priorFrame?: FrameSet;
  currentFrame?: FrameSet;
  plan?: string;
  drawings: { version: number; turn: number; plan: unknown }[] = [];
  alignment?: { version: number; result: Alignment | undefined };
  comparisonsLog: { turn: number; version: number; reading: unknown; result: Alignment | null }[] = [];
  ballots = 0;
  pendingVersion?: number;
  ballotTurn?: number;
  ballotProposal?: number;
  ballot?: '甲' | '乙' | '重提';
  validBallots = 0;
  votes: {
    turn: number;
    seat: 'form' | 'use';
    choice: '甲' | '乙' | '重提' | null;
    decision: '甲' | '乙' | '重提' | null;
  }[] = [];
  concept?: ConceptStage;
  verifiedReviews: { turn: number; version: number; decision: string }[] = [];
  routeCamera = '';
  routeSince = 0;
  approvedVersion?: number;
  subruns = 0;
  checks = 0;
  successfulChecks = 0;
  lastCheck?: Check;
  submit?: { turn: number; version: number; confirmed: boolean };
  delivery?: Delivery;
  rendered?: Delivery['renders'];
  active: { turn: number; call: EventBody<'tool.call'>; args: string } | undefined;
  provider = true;
  unexpectedImages = false;

  constructor(dir: string) {
    this.dir = dir;
  }

  get latest(): Version | undefined {
    return this.versions.at(-1);
  }

  blob(ref: Ref | string): Buffer {
    const key = typeof ref === 'string' ? ref : ref.sha256;
    requireEvidence(/^[0-9a-f]{64}$/u.test(key), '非法 blob 标识');
    let data = this.blobs.get(key);
    if (data === undefined) {
      data = readFile(join(this.dir, 'blobs', key));
      requireEvidence(sha(data) === key, 'blob SHA-256 不符 ' + key);
      this.blobs.set(key, data);
    }
    if (typeof ref !== 'string') requireEvidence(data.length === ref.bytes, 'blob 字节数不符 ' + key);
    return data;
  }

  inspect(label: string, action: () => void): void {
    try {
      action();
    } catch (err) {
      this.issues.push(label + ' / ' + (err instanceof EvidenceError ? err.message : '文件缺失、无法解析或不符合协议'));
    }
  }

  begin(body: Start): void {
    requireEvidence(!this.start, '重复的启动记录');
    this.start = body;
    requireEvidence(body.versions.target !== 'modeling', '不支持草模运行');
    this.blob(body.task.fed);
    requireEvidence(body.task.fedSha256 === body.task.fed.sha256, '实际输入任务散列不符');
    const inputs = body.replayInputs;
    if (inputs?.gates) this.blob(inputs.gates);
    if (inputs?.initialDraft) this.blob(inputs.initialDraft);
    if (inputs?.initialDesign) this.design = this.blob(inputs.initialDesign).toString('utf8');
    if (inputs?.initialBuildSheet) this.blob(inputs.initialBuildSheet);
    for (const image of inputs?.initialImages ?? []) {
      this.blob(image.png);
      this.knownImages.add(image.png.sha256);
    }
  }

  request(turn: number, body: EventBody<'llm.request'>): void {
    requireEvidence(!this.requests.has(turn), '同轮请求重复');
    const manifest = RequestManifest.parse(json(this.blob(body.manifest)));
    // 历史消息会在每轮反复出现。按内容散列缓存解码结果，只还原新消息里的大图。
    const pending = manifest.messages.filter((key) => !this.messages.has(key));
    if (pending.length > 0) {
      // decodeRequest 的请求协议至少包含两条消息。
      if (pending.length === 1) pending.unshift(manifest.messages[0] ?? '');
      const decoded = decodeRequest({ ...manifest, messages: pending }, (key) => this.blob(key));
      for (const [index, message] of decoded.messages.entries()) {
        const attachments: RequestImage[] = [];
        let imageBytes = 0;
        if (Array.isArray(message.content)) {
          for (const [i, part] of message.content.entries()) {
            if (part.type !== 'image_url') continue;
            const prev = message.content[i - 1];
            const payload = part.image_url.url.slice('data:image/png;base64,'.length);
            imageBytes += payload.length;
            attachments.push({
              hash: sha(Buffer.from(payload, 'base64')),
              caption: prev?.type === 'text' ? prev.text : '',
            });
          }
        }
        this.messages.set(pending[index] ?? '', { message, images: attachments, imageBytes });
      }
    }
    const images: (RequestImage & { index: number })[] = [];
    let imageBytes = 0;
    const messages = manifest.messages.map((key, index) => {
      const cached = this.messages.get(key);
      requireEvidence(cached, '消息未恢复');
      imageBytes += cached.imageBytes;
      for (const image of cached.images) {
        images.push({ index, ...image });
        if (!this.knownImages.has(image.hash)) this.unexpectedImages = true;
      }
      return cached.message;
    });
    const request = ChatRequest.parse({ ...manifest.params, messages });
    const serialized = serializeRequest(request);
    requireEvidence(
      sha(serialized) === body.requestSha && Buffer.byteLength(serialized) === body.bodyBytes,
      '重建请求与 requestSha 或字节数不符',
    );
    requireEvidence(request.model === this.start?.versions.model, '请求模型与启动记录不符');
    requireEvidence(
      body.messages === request.messages.length && images.length === body.images && imageBytes === body.imageBytes,
      '请求消息数量或图片计量不符',
    );
    this.requests.add(turn);
    const protocol = this.start.replayInputs?.visualProtocol;
    if (protocol && protocol !== 'selection-v1' && request.tools.length === 0) {
      if (measuresAlignment(protocol) && this.latest && images.length === 0) {
        const sealed = this.sealed;
        requireEvidence(
          sealed?.reading && sealed.turn === turn - 1 && this.design && sealed.version === this.latest.version,
          '核对缺少当前稿封存的盲读回执',
        );
        const expected = alignmentMessages(
          this.blob(this.start.task.fed).toString('utf8'),
          visualPredictions(this.design),
          sealed.reading,
          hasIdentity(protocol),
        );
        requireEvidence(isDeepStrictEqual(expected, request.messages), '核对输入与原始任务、承诺或盲读记录不符');
        this.comparisons.add(turn);
        return;
      }
      if (protocol !== 'selection-v2' && images.length === 0) {
        const paired = hasTwoSeats(protocol);
        const reverse = paired && this.ballots % 2 === 1;
        requireEvidence(
          this.design && !this.latest && this.ballots < (paired ? 4 : 2) && this.concept && !this.concept.winner,
          '评委缺少施工前竞案',
        );
        if (paired) requireEvidence(reverse === (this.concept.turn === this.ballotProposal), '两席提案轮次不符');
        this.ballotProposal = this.concept.turn;
        const expected = screenMessages(
          this.blob(this.start.task.fed).toString('utf8'),
          this.design,
          this.ballots >= (paired ? 2 : 1),
          paired ? (reverse ? 'use' : 'form') : undefined,
          hasFlatBallot(protocol),
          hasIdentity(protocol),
          protocol === 'selection-v21' || protocol === 'selection-v22',
        );
        requireEvidence(isDeepStrictEqual(expected, request.messages), '评委输入与题面及提案不一致');
        this.ballots++;
        this.ballotTurn = turn;
        return;
      }
      if (hasDirector(protocol) && this.comparisons.has(turn - 1)) {
        const current = this.currentFrame;
        requireEvidence(
          current &&
            this.sealed?.reading &&
            this.latest?.version === current.version &&
            this.drawingTurns.size < 2 &&
            !aligned(this.alignment?.result),
          '对照评审缺少原始证据或超出上限',
        );
        const expected = reviewMessages({
          alignment: this.alignment?.version === current.version ? this.alignment.result : undefined,
          focusDesign: visualRevision(protocol) >= 21,
          identityReview: hasIdentity(protocol),
          detailed: hasDetailedReview(protocol),
          illumination: hasLighting(protocol),
          task: this.blob(this.start.task.fed).toString('utf8'),
          reading: this.sealed.reading,
          current,
          ...(this.priorFrame ? { prior: this.priorFrame } : {}),
          ...(this.plan ? { plan: this.plan } : {}),
        });
        requireEvidence(isDeepStrictEqual(request.messages, expected), '对照评审没有使用封存的同组镜头和改稿记录');
        this.drawingTurns.add(turn);
        this.priorFrame = current;
        delete this.plan;
        return;
      }
      const frames = this.rounds.filter((r) => r.version === this.latest?.version && !r.focus).flatMap((r) => r.images);
      const shots = images.map((im) => {
        const frame = frames.find((i) => i.png.sha256 === im.hash);
        requireEvidence(frame, '观察者引用其他版本或裁切图');
        return { view: frame.view, url: 'data:image/png;base64,' + this.blob(frame.png).toString('base64') };
      });
      requireEvidence(
        isDeepStrictEqual(
          observerMessages(shots, hasPreflight(protocol), hasLighting(protocol), hasIdentity(protocol)),
          request.messages,
        ),
        '独立看图混入题面或其他消息',
      );
      if (measuresAlignment(protocol)) {
        requireEvidence(
          this.latest && this.routeCamera && this.routeSince && this.observations.size < 3,
          '盲读缺少当前路线或超出次数',
        );
        const interior = shots.find((s) => s.view === 'interior');
        requireEvidence(
          interior &&
            this.rounds.some(
              (r) =>
                r.version === this.latest?.version &&
                !r.focus &&
                r.turn === this.routeSince &&
                r.images.some(
                  (i) => i.view === 'interior' && interior.url.endsWith(this.blob(i.png).toString('base64')),
                ),
            ),
          '盲读近景并非当前机位',
        );
        this.sealed = { turn, version: this.latest.version, views: shots.map((s) => s.view) };
        if (hasDirector(protocol)) this.currentFrame = { version: this.latest.version, shots };
        delete this.alignment;
      }
      this.observations.add(turn);
      return;
    }
    for (const round of this.rounds) {
      if (
        round.turn +
          (this.drawingTurns.has(turn - 1)
            ? 4
            : this.comparisons.has(turn - 1)
              ? 3
              : this.observations.has(turn - 1)
                ? 2
                : 1) !==
          turn ||
        this.submit
      )
        continue;
      // 旧图可能在上下文中多次出现，只有本次工具回执之后附上的实图才算。
      const index = request.messages.findLastIndex((m) => m.role === 'tool' && m.tool_call_id === round.callId);
      const receipt = request.messages[index];
      const matched = receipt?.role === 'tool' && sha(receipt.content) === round.receipt?.sha256;
      const lit = hasLighting(protocol);
      if (lit) requireEvidence(matched, '昼夜施工图缺少对应的工具回执');
      if (!matched) continue;
      const remaining = images.filter((image) => image.index > index);
      if (lit) {
        // 同轮可有其他工具回执，回图后还可能追加隔离评审的纯文本意见。
        const attached = request.messages.findIndex((m, i) => i > index && m.role === 'user');
        requireEvidence(
          remaining.every((image) => image.index === attached) && matchesLightingReceipt(round.images, remaining),
          '昼夜施工图的视角、光照图注、顺序或 PNG 与回图不符',
        );
      }
      if (round.version !== this.latest?.version) continue;
      if (lit) round.sent.push(...round.images.map((i) => i.view));
      else {
        for (const { view, png } of round.images) {
          const found = remaining.findIndex((image) => image.hash === png.sha256);
          if (found < 0) continue;
          remaining.splice(found, 1);
          round.sent.push(view);
        }
      }
      const times = new Set(round.sent.filter((v) => v !== 'interior' && v !== 'cutaway').map(constructionLight));
      round.panorama = !round.focus && panorama(round.sent) && (!lit || times.size === 2);
      if (round.sent.length > 0) round.requestTurn = turn;
    }
  }

  response(turn: number, body: EventBody<'llm.response'>): void {
    if (body.outcome !== 'ok') return;
    requireEvidence(this.requests.has(turn) && !this.responses.has(turn), '响应缺少同轮唯一请求');
    const response = ChatResponseSchema.parse(json(this.blob(body.response)));
    requireEvidence(
      response.model === body.model &&
        response.finishReason === body.finishReason &&
        isDeepStrictEqual(response.usage, body.usage),
      '响应模型、结束原因或用量不符',
    );
    if (this.drawingTurns.has(turn)) {
      requireEvidence(this.priorFrame, '缺少对照图');
      const plan = reviewPlan(
        response.message.content ?? '',
        hasDetailedReview(this.start?.replayInputs?.visualProtocol),
      );
      if (plan) this.plan = plan;
      this.drawings.push({ turn, version: this.priorFrame.version, plan: plan ? (JSON.parse(plan) as unknown) : null });
    }
    if (this.sealed?.turn === turn) {
      const reading = blindReading(response.message.content ?? '', this.sealed.views);
      if (reading) this.sealed.reading = reading;
    }
    if (this.comparisons.has(turn)) {
      requireEvidence(this.sealed?.reading, '缺少已通过校验的观察');
      const result = alignmentResult(
        response.message.content ?? '',
        hasFlatBallot(this.start?.replayInputs?.visualProtocol),
      );
      this.alignment = { version: this.sealed.version, result };
      this.comparisonsLog.push({
        turn,
        version: this.sealed.version,
        reading: JSON.parse(this.sealed.reading) as unknown,
        result: result ?? null,
      });
    }
    if (this.ballotTurn === turn) {
      const ballot = screenResult(
        response.message.content ?? '',
        this.ballots > (hasTwoSeats(this.start?.replayInputs?.visualProtocol) ? 2 : 1),
        this.start?.replayInputs?.visualProtocol === 'selection-v4' ||
          this.start?.replayInputs?.visualProtocol === 'selection-v5' ||
          hasTwoSeats(this.start?.replayInputs?.visualProtocol),
        hasFlatBallot(this.start?.replayInputs?.visualProtocol),
      );
      if (ballot.choice) {
        this.validBallots++;
        this.ballot = hasTwoSeats(this.start?.replayInputs?.visualProtocol)
          ? (combineVotes(this.ballot, ballot.choice, this.ballots > 2, this.ballots % 2 === 0) ?? ballot.choice)
          : ballot.choice;
      }
      if (hasTwoSeats(this.start?.replayInputs?.visualProtocol)) {
        const reverse = this.ballots % 2 === 0;
        this.votes.push({
          turn,
          seat: reverse ? 'use' : 'form',
          choice: combineVotes(undefined, ballot.choice, false, reverse) ?? null,
          decision: this.ballot ?? null,
        });
      }
    }
    this.responseModels.add(response.model);
    if (
      !this.attempts.has(turn) ||
      response.model !== 'deepseek-flash' ||
      !response.id ||
      /(?:^|[-_])(?:mock|fixture|script|replay|fake)/iu.test(response.id) ||
      (body.cny ?? 0) <= 0 ||
      body.usage.total_tokens <= 0
    )
      this.provider = false;
    this.responses.set(turn, response.message.tool_calls ?? []);
    for (const round of this.rounds) if (round.requestTurn === turn && round.attempted) round.responded = true;
  }

  tool(turn: number, body: EventBody<'tool.call'>): void {
    const key = String(turn) + '/' + body.callId;
    const call = this.responses.get(turn)?.find((candidate) => candidate.id === body.callId);
    const args = this.blob(body.arguments).toString('utf8');
    requireEvidence(
      !this.active && !this.calls.has(key) && call?.function.name === body.name && call.function.arguments === args,
      '工具调用与同轮模型响应不符',
    );
    this.calls.add(key);
    this.active = { turn, call: body, args };
  }

  version(turn: number | null, body: Version): void {
    const code = this.blob(body.code).toString('utf8');
    requireEvidence(body.version === this.versions.length + 1 && lineCount(code) === body.lines, '版本号或行数不符');
    if (this.start?.replayInputs?.visualProtocol)
      requireEvidence(this.concept?.winner && turn !== null && turn > this.concept.turn, '施工早于决选回执');
    if (hasPreflight(this.start?.replayInputs?.visualProtocol))
      requireEvidence(this.preflight && turn !== null && this.preflight.turn < turn, '施工前缺少独立的脚点预排回执');
    if (body.via === 'seed') {
      requireEvidence(
        body.version === 1 && isDeepStrictEqual(body.code, this.start?.replayInputs?.initialDraft),
        '预置代码来源不明',
      );
    } else {
      const active = this.active;
      requireEvidence(
        active?.turn === turn && active.call.name === body.via && active.call.parse === 'ok',
        '代码缺少对应工具调用',
      );
      const args: unknown = JSON.parse(active.args);
      if (body.via === 'write_code') {
        requireEvidence(WriteCodeArgs.parse(args).code === code, '写入代码与模型原稿不符');
      } else {
        const previous = this.latest;
        requireEvidence(previous, '编辑缺少前一版');
        const result = editCode(
          { version: previous.version, code: this.blob(previous.code).toString('utf8') },
          EditCodeArgs.parse(args).edits,
        );
        requireEvidence(result.kind === 'ok' && result.draft.code === code, '重放编辑与代码版本不符');
      }
    }
    this.versions.push(body);
  }

  render(turn: number, body: EventBody<'render.result'>): void {
    if (body.kind !== 'ok') return;
    const images = body.images.map(({ view, png }) => ({ view, png }));
    for (const { png } of images) {
      this.blob(png);
      this.knownImages.add(png.sha256);
    }
    if (body.purpose === 'deliver') {
      requireEvidence(this.submit?.turn === turn && !this.rendered, '交付渲染缺少对应提交');
      this.rendered = images;
    } else if (body.purpose === 'iterate' && images.length > 0) {
      const active = this.active;
      requireEvidence(
        active?.turn === turn && active.call.name === 'view_building' && active.call.parse === 'ok' && this.lastOk,
        '看图缺少成功执行的存档或有效调用',
      );
      const args = ViewBuildingArgs.parse(JSON.parse(active.args));
      const allowed: readonly string[] = args.views ?? ['iso-se', 'iso-nw'];
      if (hasLighting(this.start?.replayInputs?.visualProtocol)) {
        requireEvidence(
          body.images.every((i) => i.lighting === constructionLight(i.view)),
          '施工图光照标记缺失或错误',
        );
        requireEvidence(
          images.length === allowed.length && images.every((i, index) => i.view === allowed[index]),
          '昼夜施工图视角数量或顺序与模型请求不符',
        );
      } else
        requireEvidence(
          images.every((i) => allowed.includes(i.view)),
          '渲染角度与模型请求不符',
        );
      if (
        this.start?.replayInputs?.visualProtocol &&
        !args.focus &&
        images.some((i) => i.view === 'interior') &&
        this.routeCamera
      )
        this.routeSince = turn;
      this.rounds.push({
        turn,
        version: this.lastOk.version,
        archiveSha256: this.lastOk.archive.sha256,
        archiveHash: this.lastOk.hash,
        archiveCells: this.lastOk.cells,
        archiveBytes: this.lastOk.archive.bytes,
        checked: this.lastOk.checked,
        focus: args.focus !== undefined,
        receipt: null,
        panorama: false,
        callId: active.call.callId,
        images,
        requestTurn: null,
        sent: [],
        attempted: false,
        responded: false,
      });
    }
  }

  probe(turn: number, args: string, result: EventBody<'tool.result'>): void {
    const { route } = ProbeArgs.parse(JSON.parse(args));
    const points = route?.map(([x, y, z]) => {
      requireEvidence(x !== undefined && y !== undefined && z !== undefined, '动线坐标不完整');
      return [x, y, z] as const;
    });
    if (result.status === 'preflight') {
      requireEvidence(
        hasPreflight(this.start?.replayInputs?.visualProtocol) &&
          this.concept?.winner &&
          this.concept.turn < turn &&
          !this.latest &&
          points,
        '开工预排顺序错误',
      );
      requireEvidence(routePreflight(points) === this.blob(result.text).toString('utf8'), '脚点预排估算与回执不符');
      this.preflight = { turn, points };
      return;
    }
    if (!points || !this.lastOk || !this.latest) return;
    const { version, archive } = this.lastOk;
    const builtOnly = this.start?.replayInputs?.requireRoute === 'built';
    const input = {
      archive: this.blob(archive),
      archiveVersion: version,
      draftVersion: this.latest.version,
      route: points,
    };
    const registry = loadRegistry();
    // 保存当时完整的有向回执。独立 Studio 复核另按现行净空规则检查，不覆盖原件。
    const receipt = this.blob(result.text).toString('utf8');
    const lines = receipt.split('\n');
    const clearPassage =
      builtOnly &&
      (visualRevision(this.start?.replayInputs?.visualProtocol) >= 26
        ? 'v7'
        : lines.includes(PASSAGE_RULE_V2)
          ? 'v2'
          : lines.includes(PASSAGE_RULE_V3)
            ? 'v3'
            : lines.includes(PASSAGE_RULE_V4)
              ? 'v4'
              : lines.includes(PASSAGE_RULE_V6)
                ? 'v6'
                : lines.includes(PASSAGE_RULE));
    if (clearPassage === 'v7') requireEvidence(lines.includes(PASSAGE_RULE_V7), '缺少门板净空回执');
    const proof = probeBuilding(
      {
        ...input,
        builtOnly,
        clearPassage,
        requireRoundTrip: visualRevision(this.start?.replayInputs?.visualProtocol) >= 25,
        inspectOutline: visualRevision(this.start?.replayInputs?.visualProtocol) >= 27,
        reviewAccess:
          this.start?.replayInputs?.visualProtocol === 'selection-v2' ||
          this.start?.replayInputs?.visualProtocol === 'selection-v3' ||
          this.start?.replayInputs?.visualProtocol === 'selection-v4' ||
          this.start?.replayInputs?.visualProtocol === 'selection-v5' ||
          hasTwoSeats(this.start?.replayInputs?.visualProtocol),
        illumination: hasLighting(this.start?.replayInputs?.visualProtocol),
        focusLight: visualRevision(this.start?.replayInputs?.visualProtocol) >= 21,
        identityReview: hasIdentity(this.start?.replayInputs?.visualProtocol),
        waypointLight:
          this.start?.replayInputs?.visualProtocol === 'selection-v15' ||
          hasIdentity(this.start?.replayInputs?.visualProtocol),
        nightReview: hasNightReview(this.start?.replayInputs?.visualProtocol),
        diagonal: hasDetailedReview(this.start?.replayInputs?.visualProtocol),
        firstStepReceipt: this.start?.replayInputs?.routeView === undefined && lines.includes(FIRST_STEP_RECEIPT),
        routeView: this.start?.replayInputs?.routeView ?? 'entry',
      },
      { registry },
    );
    const builtPassed =
      proof.routePassed === true &&
      (builtOnly || probeBuilding({ ...input, builtOnly: true }, { registry }).routePassed === true);
    requireEvidence(result.status === proof.status && receipt === proof.text, '动线探查回执与同版 PGAR 重算不符');
    if (this.start?.replayInputs?.visualProtocol) {
      const camera = proof.routePassed && proof.walk ? JSON.stringify([version, proof.walk]) : '';
      if (camera !== this.routeCamera) {
        this.routeCamera = camera;
        this.routeSince = 0;
        delete this.alignment;
        delete this.sealed;
        delete this.approvedVersion;
        delete this.pendingVersion;
      }
    }
    this.routes.push({
      turn,
      version,
      draftVersion: this.latest.version,
      archiveSha256: archive.sha256,
      points,
      passed: proof.routePassed === true,
      builtPassed,
      proof: result.text,
      detail: proof.text,
    });
  }

  review(turn: number, args: string, status: string): void {
    const version = this.latest?.version;
    const rounds = this.rounds.filter(
      (r) => r.version === version && !r.focus && r.responded && r.requestTurn !== null && r.requestTurn <= turn,
    );
    requireEvidence(
      version &&
        this.routeCamera &&
        this.routeSince &&
        rounds.some((r) => r.panorama) &&
        rounds.some((r) => r.turn === this.routeSince && r.sent.includes('interior')),
      '复核早于同稿实测室内或全景回图',
    );
    const content = WriteDesignArgs.parse(JSON.parse(args)).content;
    if (hasNightReview(this.start?.replayInputs?.visualProtocol))
      requireEvidence(mentionsNight(content), '提交前未记录夜间近读');
    const report = parseInspection(
      content,
      rounds.flatMap((r) => r.sent),
      visualPredictions(this.design ?? ''),
      true,
      hasConcise(this.start?.replayInputs?.visualProtocol),
    );
    requireEvidence(
      report.ok && (report.decision === 'pending') === (status === 'pending-review'),
      '复核回执与已发送视角或决策不匹配',
    );
    if (measuresAlignment(this.start?.replayInputs?.visualProtocol)) {
      if (report.decision === 'keep')
        requireEvidence(
          this.alignment?.version === version && aligned(this.alignment.result),
          '保留没有同稿独立核对的双项支持',
        );
      if (report.decision === 'revise')
        requireEvidence(this.verifiedReviews.filter((r) => r.decision === 'revise').length < 2, '视觉返工次数超过上限');
    }
    const prior = this.verifiedReviews.at(-1);
    requireEvidence(
      prior?.version !== version || (prior.decision !== 'revise' && this.approvedVersion === undefined),
      '同一稿直接改判',
    );
    this.verifiedReviews.push({ version, turn, decision: report.decision });
    if (report.decision !== 'revise') this.approvedVersion = version;
    if (report.decision === 'pending') this.pendingVersion = version;
  }

  file(path: string, ref: Ref): void {
    const item = { path, ...ref, verified: false };
    this.files.push(item);
    this.inspect(path, () => {
      const bytes = readFile(join(this.dir, 'delivery', path));
      verify(bytes, ref, path);
      requireEvidence(this.blob(ref).equals(bytes), '交付文件与原始 blob 不符');
      item.verified = true;
    });
  }

  deliver(turn: number, body: Delivery): void {
    requireEvidence(!this.delivery, '重复交付');
    this.delivery = body;
    this.file('building.ts', body.code);
    this.file('building.pgar', body.archive);
    if (body.design) this.file('design.md', body.design);
    const expectedViews: readonly string[] = DEFAULT_REQUESTS.deliver.views;
    for (const { view, png } of body.renders) {
      requireEvidence(expectedViews.includes(view), '未知交付视图');
      this.file('render/' + view + '.png', png);
    }
    requireEvidence(
      isDeepStrictEqual(json(readFile(join(this.dir, 'delivery', 'delivery.json'))), body),
      '交付清单与事件不符',
    );
    const check = this.lastCheck;
    requireEvidence(
      this.submit?.confirmed &&
        this.submit.turn === turn &&
        this.submit.version === body.codeVersion &&
        body.codeVersion === this.latest?.version &&
        isDeepStrictEqual(this.latest.code, body.code),
      '交付未对应同版已接受提交',
    );
    requireEvidence(
      checked(check, this.latest) &&
        check?.run?.kind === 'ok' &&
        check.run.hash === body.hash &&
        isDeepStrictEqual(check.archive, body.archive),
      '交付与同版成功检查的 PGAR 或世界散列不符',
    );
    const { grid } = readArchive(loadRegistry().table, this.blob(body.archive));
    const protocol = this.start?.replayInputs?.visualProtocol;
    if (hasIdentity(protocol)) {
      if (hasConcise(protocol))
        requireEvidence(
          !measurePlacementRisks(grid, {
            checkControls: true,
            checkSurvival: visualRevision(protocol) >= 23,
            checkPlants: visualRevision(protocol) >= 26,
          }).some((r) => r.kind === 'detachedControl' || r.kind === 'crop'),
          '上下安装构件缺少支点或作物缺少耕地',
        );
      if (hasFixtureAudit(protocol))
        requireEvidence(check.retentionClear === true, '提交缺少同版构件保留检查或检查未通过');
      requireEvidence(
        measureRetention(grid, visualRevision(protocol) >= 18, visualRevision(protocol) >= 20).count === 0,
        '交付存档中存在无法保留的构件',
      );
      if (this.pendingVersion !== body.codeVersion)
        requireEvidence(!this.routes.at(-1)?.detail.includes('\n设施复查 '), '设施风险未标为待核');
    }
    requireEvidence(
      hashGrid(grid) === body.hash && grid.size === check.run.cells && grid.size > 0,
      'PGAR 内容与检查结果不符',
    );
    requireEvidence(
      (body.design ? this.blob(body.design).toString('utf8') : '') === (this.design ?? ''),
      '交付设计与输入或模型设计不符',
    );
    requireEvidence(
      !body.renderMissing &&
        isDeepStrictEqual(body.renders, this.rendered) &&
        isDeepStrictEqual(body.renders.map((r) => r.view).sort(), [...expectedViews].sort()),
      '交付视图不全或与提交后的渲染不符',
    );
  }

  event(event: Event): void {
    const turn = event.turn ?? 0;
    requireEvidence(!this.end, '结束事件之后还有记录');
    if (this.delivery && event.type !== 'run.end') throw new EvidenceError('交付之后还有其他事件');
    switch (event.type) {
      case 'facts':
      case 'prompt.system':
      case 'guard':
      case 'turn.start':
      case 'versions.render':
        return;
      case 'run.start': {
        this.begin(event.body);
        return;
      }
      case 'llm.request': {
        this.request(turn, event.body);
        return;
      }
      case 'llm.attempt':
        if (event.body.outcome === 'ok') {
          this.attempts.add(turn);
          if (event.body.charge !== 'usage') this.provider = false;
        }
        for (const round of this.rounds) if (round.requestTurn === turn) round.attempted = true;
        return;
      case 'llm.response': {
        this.response(turn, event.body);
        return;
      }
      case 'tool.call': {
        this.tool(turn, event.body);
        return;
      }
      case 'tool.result': {
        const active = this.active;
        this.active = undefined;
        requireEvidence(
          active?.turn === turn && active.call.callId === event.body.callId && active.call.name === event.body.name,
          '工具回执不匹配',
        );
        if (event.body.name === 'probe' && active.call.parse === 'ok') this.probe(turn, active.args, event.body);
        if (event.body.name === 'view_building' && event.body.status === 'ok') {
          const round = this.rounds.at(-1);
          requireEvidence(round?.callId === event.body.callId && round.turn === turn, '看图回执缺少同轮渲染事件');
          this.blob(event.body.text);
          round.receipt = event.body.text;
        }
        if (
          event.body.name === 'write_design' &&
          this.start?.replayInputs?.visualProtocol &&
          (event.body.status === 'reviewed' || event.body.status === 'pending-review')
        )
          this.review(turn, active.args, event.body.status);
        if (event.body.name === 'write_design' && event.body.status === 'ok') {
          this.design = WriteDesignArgs.parse(JSON.parse(active.args)).content;
          if (this.start?.replayInputs?.visualProtocol) {
            const step = conceptStep(this.design, turn, this.concept);
            requireEvidence(!this.latest && step.ok, '提案、决选顺序或记录无效');
            if (this.ballot === '重提')
              requireEvidence(
                !step.stage.winner && step.stage.proposals.trim() !== this.concept?.proposals.trim(),
                '退回方案未经重提',
              );
            else if (this.ballot) requireEvidence(this.ballot === step.stage.winner, '开工选择与独立票决不符');
            delete this.ballot;
            delete this.preflight;
            this.concept = step.stage;
          }
          this.designWrites++;
        }
        if (event.body.name === 'submit' && this.submit?.turn === turn && event.body.status === 'accepted')
          this.submit.confirmed = true;
        return;
      }
      case 'code.version': {
        this.version(event.turn, event.body);
        return;
      }
      case 'check.result': {
        const check = event.body;
        this.checks++;
        this.lastCheck = check;
        requireEvidence(
          check.seed === this.start?.seed &&
            check.codeVersion === this.latest?.version &&
            check.codeSha === this.latest.code.sha256,
          '检查的代码版本、散列或种子不符',
        );
        if (check.archive) {
          this.blob(check.archive);
          if (check.run?.kind === 'ok')
            this.lastOk = {
              version: check.codeVersion,
              archive: check.archive,
              hash: check.run.hash,
              cells: check.run.cells,
              checked: checked(check, this.latest),
            };
        }
        if (checked(check, this.latest)) this.successfulChecks++;
        return;
      }
      case 'render.result': {
        this.render(turn, event.body);
        return;
      }
      case 'submit':
        if (event.body.accepted) {
          requireEvidence(
            !this.submit &&
              this.active?.turn === turn &&
              this.active.call.name === 'submit' &&
              this.active.call.callId === event.body.callId &&
              this.active.call.parse === 'ok' &&
              event.body.codeVersion === this.latest?.version &&
              checked(this.lastCheck, this.latest),
            '提交缺少同版成功检查或模型调用',
          );
          this.submit = { version: event.body.codeVersion, turn, confirmed: false };
        }
        return;
      case 'delivery': {
        this.deliver(turn, event.body);
        return;
      }
      case 'subrun.result':
        this.subruns++;
        return;
      case 'model.check':
      case 'model.delivery':
        throw new EvidenceError('不支持草模产物');
      case 'run.end':
        this.end = event.body;
        return;
    }
  }

  read(): void {
    const path = join(this.dir, 'events.jsonl');
    const text = readFile(path).toString('utf8');
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const [seq, line] of lines.entries()) {
      let event: Event;
      try {
        event = parseEvent(JSON.parse(line));
      } catch {
        this.issues.push('第 ' + String(seq + 1) + ' 行事件不完整或格式错误');
        continue;
      }
      if (event.seq !== seq || (seq === 0 ? event.type !== 'run.start' : event.runId !== this.events[0]?.runId))
        this.issues.push('事件顺序或 runId 不一致 #' + String(seq));
      this.events.push(event);
      this.inspect('#' + String(seq) + ' ' + event.type, () => {
        this.event(event);
      });
    }
    requireEvidence(this.start, '缺少启动记录');
    if (!this.end) return;
    if (this.end.stopReason === null) requireEvidence(this.delivery, '成功结束但没有交付记录');
    if (this.delivery)
      requireEvidence(
        this.end.stopReason === null && isDeepStrictEqual(this.delivery.archive, this.end.lastArchive),
        '结束状态或末版存档不符',
      );
    requireEvidence(this.end.totals.requests === this.requests.size, '总请求数与已验证请求数不符');
    const trace = deriveTrace(this.events);
    const stored = json(readFile(join(this.dir, 'trace.json')));
    requireEvidence(stored && typeof stored === 'object', '缺少运行摘要');
    for (const key of [
      'runId',
      'mode',
      'stopReason',
      'simulated',
      'delivered',
      'delivery',
      'lastArchive',
      'totals',
    ] as const) {
      requireEvidence(
        isDeepStrictEqual((stored as Record<string, unknown>)[key], trace[key]),
        '运行摘要与事件不符 ' + key,
      );
    }
  }

  report() {
    const start = this.start;
    const inputs = start?.replayInputs;
    const mode = start?.mode ?? 'unknown';
    const writes = this.versions.filter((v) => v.via === 'write_code').length;
    const edits = this.versions.filter((v) => v.via === 'edit_code').length;
    const preset = {
      code: inputs?.initialDraft ?? null,
      design: inputs?.initialDesign ?? null,
      buildSheet: inputs?.initialBuildSheet ?? null,
      images: inputs?.initialImages?.map((i) => i.png) ?? [],
    };
    const assisted = Boolean(
      preset.code !== null ||
      preset.design !== null ||
      preset.buildSheet !== null ||
      preset.images.length ||
      this.unexpectedImages ||
      this.subruns ||
      start?.parent !== undefined ||
      inputs?.designAuthority === 'fixed',
    );
    const recordedDeepSeek = Boolean(
      start &&
      mode === 'live' &&
      deepSeekEndpoint(start) &&
      start.versions.model === 'deepseek-flash' &&
      inputs?.model === 'deepseek-flash' &&
      !start.script &&
      !start.replayOf &&
      start.accounting !== 'unmetered' &&
      this.provider &&
      this.responses.size > 0,
    );
    // 不把失败、中断或未交付时的 lastOk 叫做最终版。
    const finalVersion =
      this.end?.stopReason === null && this.submit?.confirmed ? (this.delivery?.codeVersion ?? null) : null;
    const followed = this.rounds.filter((round) => round.attempted);
    const finalReplies = followed.filter(
      (r) =>
        r.checked &&
        r.version === finalVersion &&
        r.archiveSha256 === this.delivery?.archive.sha256 &&
        r.responded &&
        this.submit &&
        r.turn < this.submit.turn,
    );
    const finalResponse = finalReplies.length > 0;
    const finalPanorama = finalReplies.some((r) => r.panorama);
    const finalDiagonalPair = finalReplies.some(
      (r) =>
        !r.focus &&
        ((r.sent.includes('iso-se') && r.sent.includes('iso-nw')) ||
          (r.sent.includes('iso-sw') && r.sent.includes('iso-ne'))),
    );
    const route = this.routes.at(-1);
    const finalPassed =
      route?.passed === true &&
      route.version === finalVersion &&
      route.draftVersion === finalVersion &&
      route.archiveSha256 === this.delivery?.archive.sha256;
    const builtOnly = inputs?.requireRoute === 'built';
    const required = inputs?.requireRoute === true || builtOnly;
    const studio = inputs?.variant === 'studio' || start?.versions.promptVariant === 'studio';
    if (finalVersion !== null) {
      if (inputs?.visualProtocol && this.approvedVersion !== finalVersion)
        this.issues.push('提交稿缺少有效的实图复核记录');
      if (required && !finalPassed) this.issues.push('提交版未通过要求的动线复核');
      if (studio && !finalPanorama) this.issues.push('提交版缺少双全景带图续轮');
    }
    const verified = this.issues.length === 0 && finalVersion !== null;
    const autonomous = verified && recordedDeepSeek && !assisted && this.versions[0]?.via === 'write_code';
    const author = mode === 'script' || mode === 'replay' ? mode : recordedDeepSeek ? 'model' : 'unverified';
    return {
      dir: this.dir,
      runId: this.events[0]?.runId ?? null,
      mode,
      model: start?.versions.model ?? null,
      models: [...this.responseModels],
      status: !start
        ? 'invalid'
        : !this.end
          ? 'interrupted'
          : this.end.stopReason !== null
            ? 'failed'
            : this.delivery
              ? 'delivered'
              : 'undelivered',
      stopReason: this.end?.stopReason ?? null,
      totals: this.end?.totals ?? null,
      recordedDeepSeek,
      taskSha256: start?.task.fedSha256 ?? null,
      gates: inputs?.gates ?? null,
      variant: inputs?.variant ?? null,
      hasParent: start?.parent !== undefined,
      assisted,
      verified,
      autonomous,
      source:
        mode === 'script' || mode === 'replay'
          ? mode
          : assisted
            ? 'assisted'
            : autonomous
              ? 'autonomous'
              : 'unverified',
      inputs: {
        ...preset,
        unexpectedImages: this.unexpectedImages,
        subruns: this.subruns,
        designAuthority: inputs?.designAuthority ?? null,
      },
      requests: this.requests.size,
      responses: this.responses.size,
      code: {
        source: preset.code ? (writes + edits > 0 ? 'preset-edited' : 'preset') : writes > 0 ? author : 'none',
        writes,
        edits,
        versions: this.versions,
        finalVersion,
        latestVersion: this.latest?.version ?? null,
      },
      route: {
        required,
        builtOnly,
        finalPassed,
        finalBuiltPassed: finalPassed && route.builtPassed,
        rounds: this.routes,
      },
      visual: {
        protocol: inputs?.visualProtocol ?? null,
        ...(this.preflight ? { preflight: this.preflight } : {}),
        ballots: this.ballots,
        validBallots: this.validBallots,
        ...(hasTwoSeats(inputs?.visualProtocol) ? { votes: this.votes } : {}),
        winner: this.concept?.winner ?? null,
        reviews: this.verifiedReviews,
        observations: this.observations.size,
        ...(hasDirector(inputs?.visualProtocol) ? { drawings: this.drawings } : {}),
        ...(measuresAlignment(inputs?.visualProtocol) ? { comparisons: this.comparisonsLog } : {}),
        pending: this.pendingVersion !== undefined && this.pendingVersion === finalVersion,
      },
      design: {
        writes: this.designWrites,
        source: this.designWrites > 0 ? author : preset.design ? 'preset' : 'none',
      },
      checks: {
        total: this.checks,
        successful: this.successfulChecks,
        latestSameVersion: checked(this.lastCheck, this.latest),
      },
      submit: this.submit ?? null,
      views: {
        rendered: this.rounds.length,
        followed: followed.length,
        responded: followed.filter((r) => r.responded).length,
        finalResponse,
        panoramaRequired: studio,
        finalPanorama,
        finalDiagonalPair,
        rounds: this.rounds,
      },
      delivery: this.delivery
        ? {
            version: this.delivery.codeVersion,
            hash: this.delivery.hash,
            files: this.files,
            noteSha256: this.delivery.note === undefined ? null : sha(this.delivery.note),
            noteSource: this.delivery.note === undefined ? null : (this.delivery.noteSource ?? author),
          }
        : null,
      issues: this.issues,
    };
  }
}

export function analyzeAgentRun(dir: string): AgentEvidence {
  const audit = new Audit(resolve(dir));
  audit.inspect('run', () => {
    audit.read();
  });
  return audit.report();
}
export type AgentEvidence = ReturnType<Audit['report']>;

/** 在交付页区分“实测路线通过”和“玩家读懂了题意”。不展示旧稿判断，也不回显模型自由文本。 */
export function pendingVisualNotice(run: Pick<AgentEvidence, 'code' | 'visual'>): string | undefined {
  if (!run.visual.pending) return;
  const match = run.visual.comparisons?.find((row) => row.version === run.code.finalVersion)?.result;
  return match
    ? '视觉承诺待核。模型看图后核对的外观为“' +
        match.exterior +
        '”，室内活动为“' +
        match.interior +
        '”。请对照实图和提交说明。'
    : '视觉承诺待核。提交版缺少有效的独立核对结论，请对照实图和提交说明。';
}
export interface EvidenceReport {
  summary: {
    runs: number;
    verified: number;
    autonomous: number;
    autonomousWithFinalView: number;
    autonomousWithPanoramaAndRoute: number;
  };
  runs: AgentEvidence[];
}

function discover(dir: string): string[] {
  if (existsSync(join(dir, 'events.jsonl'))) return [dir];
  const found: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !['node_modules', 'blobs', 'delivery'].includes(entry.name)
      )
        found.push(...discover(join(dir, entry.name)));
    }
  } catch {
    return [];
  }
  return found;
}

export function analyzeAgentRuns(dirs: readonly string[]): EvidenceReport {
  const paths = new Set(
    dirs.flatMap((path) => {
      const dir = resolve(basename(path) === 'events.jsonl' ? join(path, '..') : path);
      const found = discover(dir);
      return found.length ? found : [dir];
    }),
  );
  const runs = [...paths].sort().map(analyzeAgentRun);
  const seen = new Set<string>();
  for (const run of runs) {
    if (!run.runId) continue;
    if (seen.has(run.runId)) {
      run.issues.push('重复 runId，排除重复计数');
      run.verified = false;
      run.autonomous = false;
      if (run.source === 'autonomous') run.source = 'unverified';
    }
    seen.add(run.runId);
  }
  return {
    summary: {
      runs: runs.length,
      verified: runs.filter((r) => r.verified).length,
      autonomous: runs.filter((r) => r.autonomous).length,
      autonomousWithFinalView: runs.filter((r) => r.autonomous && r.views.finalResponse).length,
      autonomousWithPanoramaAndRoute: runs.filter((r) => r.autonomous && r.views.finalPanorama && r.route.finalPassed)
        .length,
    },
    runs,
  };
}

export function agentEvidenceCli(args: readonly string[], print: (text: string) => void = console.log): number {
  const dirs = args.filter((a) => !a.startsWith('--'));
  if (
    args.includes('--help') ||
    !dirs.length ||
    args.some(
      (a) =>
        a.startsWith('--') &&
        !['--json', '--require-autonomous', '--require-route', '--require-built-route', '--require-panorama'].includes(
          a,
        ),
    )
  ) {
    print(
      '用法  node tools/agent-evidence.ts [--json] [--require-autonomous] [--require-route] [--require-built-route] [--require-panorama] <run 目录或父目录>...\n只读本地证据。自主统计排除预置输入、回放、模拟、未完成及校验失败的交付。\n',
    );
    return args.includes('--help') ? 0 : 2;
  }
  const report = analyzeAgentRuns(dirs);
  if (args.includes('--json')) print(JSON.stringify(report, null, 2));
  else {
    for (const r of report.runs) {
      print(
        [
          r.runId ?? r.dir,
          r.mode,
          r.model ?? '未知',
          r.status,
          r.stopReason ?? '',
          r.source,
          r.verified ? '交付校验通过' : '交付未证实',
          '同版看图后请求 ' + String(r.views.followed) + '/' + String(r.views.rendered),
          '末版返回 ' + (r.views.finalResponse ? '有' : '无'),
          '双全景 ' + (r.views.finalPanorama ? '有' : '无'),
          '末版动线 ' +
            (r.route.finalBuiltPassed
              ? '仅实体通过'
              : r.route.finalPassed
                ? '仅默认地表通过'
                : r.route.required
                  ? '缺证'
                  : '未要求'),
        ]
          .filter(Boolean)
          .join('  '),
      );
      for (const issue of r.issues) print('  · ' + issue);
    }
    print(
      '自主交付 ' +
        String(report.summary.autonomous) +
        ' / ' +
        String(report.summary.runs) +
        '，其中末版看图后回复 ' +
        String(report.summary.autonomousWithFinalView),
    );
  }
  if (
    report.runs.some(
      (r) =>
        r.issues.length > 0 ||
        (args.includes('--require-autonomous') && !r.autonomous) ||
        (args.includes('--require-built-route') && (!r.verified || !r.route.finalBuiltPassed)) ||
        (args.includes('--require-route') && (!r.verified || !r.route.finalPassed)) ||
        (args.includes('--require-panorama') && (!r.verified || !r.views.finalPanorama)),
    )
  )
    return 1;
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = agentEvidenceCli(process.argv.slice(2));
