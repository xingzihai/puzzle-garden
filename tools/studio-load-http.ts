/**
 * 本地交互 API 独立压测。固定 127.0.0.1 临时服务及模拟澄清轮，既不接受目标 URL，也不触发生成。
 * node --import ./tools/test-no-network.ts tools/studio-load-http.ts
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  createSessionId,
  getSession,
  openSse,
  requirementsWithQuestion,
  type SseConnection,
  waitUntil,
  withServer,
} from './interaction-server-test-support.ts';

interface Sample {
  name: 'POST' | 'GET' | 'SSE' | 'RECOVER';
  count: number;
  width: number;
  elapsedMs: number;
  rps: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  subscribers: number;
}

async function main(): Promise<void> {
  const counts = new Map<string, number>();
  const samples: Sample[] = [];
  const subscribers = () => [...counts.values()].reduce((total, next) => total + next, 0);

  async function wave(
    name: Sample['name'],
    count: number,
    width: number,
    execute: (index: number) => Promise<void>,
  ): Promise<void> {
    const times: number[] = [];
    const start = performance.now();
    for (let base = 0; base < count; base += width) {
      const tasks = Array.from({ length: Math.min(width, count - base) }, async (_, index) => {
        const before = performance.now();
        await execute(base + index);
        times.push(performance.now() - before);
      });
      const results = await Promise.allSettled(tasks);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw new Error('本地接口校验失败，阶段 ' + name, { cause: failed.reason });
    }
    const elapsedMs = performance.now() - start;
    times.sort((a, b) => a - b);
    const percentile = (p: number) => times[Math.ceil(count * p) - 1] ?? 0;
    samples.push({
      name,
      count,
      width,
      elapsedMs,
      rps: (count * 1000) / elapsedMs,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: percentile(1),
      subscribers: subscribers(),
    });
  }

  await withServer(
    requirementsWithQuestion(),
    async (server) => {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const ids: string[] = [];
      await wave('POST', 16, 16, async () => {
        ids.push(await createSessionId(server));
      });
      assert.equal(new Set(ids).size, 16);
      const sessionAt = (i: number) => {
        const id = ids[i % ids.length];
        assert.ok(id);
        return id;
      };
      const read = async (i: number) => {
        const id = sessionAt(i);
        const state = await getSession(server, id);
        assert.equal(state.id, id);
        assert.notEqual(state.status, 'error');
        assert.equal(state.mode, 'mock');
      };
      for (const width of [1, 8, 32, 64]) {
        const streams: SseConnection[] = [];
        try {
          await wave('SSE', width, width, async (i) => {
            const id = sessionAt(i);
            const stream = await openSse(server.url + '/api/sessions/' + id + '/stream');
            streams.push(stream);
            assert.equal(stream.status, 200);
            const snapshot = await stream.waitFor((event) => event.event === 'snapshot');
            assert.equal(snapshot.data['id'], id);
          });
          await waitUntil(() => subscribers() === width);
          await wave('GET', width * 8, width, read);
        } finally {
          await Promise.all(streams.map((s) => s.close()));
        }
        await waitUntil(() => subscribers() === 0);
      }
      await wave('RECOVER', 16, 1, read);
    },
    {
      mode: 'mock',
      onSubscriberCountChange: (id, count) => {
        counts.set(id, count);
      },
    },
  );
  console.log(JSON.stringify({ scope: 'loopback-mock', samples, subscribers: subscribers() }, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
