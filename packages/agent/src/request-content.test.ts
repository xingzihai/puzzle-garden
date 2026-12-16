/**
 * request-content 的单元测试：消息字节/图片计数与两层实验初始上下文消息。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Message } from '@pg/llm/schema';

import { compactStudioHistory, imageStatsOf, initialContextMessage, newContent } from './request-content.ts';

describe('newContent', () => {
  it('文本按 UTF-8 字节、图片按张数计，图片块不重复计文本', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } } as const;
    const messages: Message[] = [
      { role: 'system', content: '系统' },
      { role: 'user', content: [{ type: 'text', text: '看' }, image] },
    ];
    const counted = newContent(messages);
    assert.equal(counted.images, 1);
    assert.equal(
      counted.bytes,
      new TextEncoder().encode(JSON.stringify(messages[0])).length + new TextEncoder().encode('看').length,
    );
  });
});

describe('imageStatsOf', () => {
  it('只统计请求上下文里保留的 user image_url 块，字节按 base64 去前缀', () => {
    const messages: Message[] = [
      { role: 'system', content: '系统' },
      { role: 'user', content: '普通文本' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'iso-se' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'text', text: 'top' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBBCCCC' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c', content: 'ok' },
    ];
    assert.deepEqual(imageStatsOf(messages), { bytes: 12, images: 2 });
    assert.deepEqual(imageStatsOf([{ role: 'user', content: '无图' }]), { bytes: 0, images: 0 });
  });
});

describe('initialContextMessage（两层实验第 2 层）', () => {
  it('设计文档 + 两张图：文本段齐全、两个图片块、图片字节按 base64 计', () => {
    const png1 = Uint8Array.from([1, 2, 3]);
    const png2 = Uint8Array.from([4, 5]);
    const ctx = initialContextMessage('# 骨架设计', [
      { name: 'iso-se.png', png: png1 },
      { name: 'top.png', png: png2 },
    ]);
    assert.ok(Array.isArray(ctx.content));
    const parts = ctx.content;
    const first = parts[0];
    assert.ok(first?.type === 'text');
    assert.ok(first.text.startsWith('【上一阶段交付的骨架设计文档】\n# 骨架设计\n\n'));
    assert.ok(first.text.includes('【当前稿】'));
    assert.ok(first.text.endsWith('下面是骨架的渲染图。'));
    assert.equal(parts.filter((p) => p.type === 'image_url').length, 2);
    assert.deepEqual(parts[1], { type: 'text', text: '"iso-se.png"' });
    assert.deepEqual(parts[3], { type: 'text', text: '"top.png"' });
    assert.equal(ctx.images, 2);
    assert.equal(
      ctx.imageBytes,
      Buffer.from(png1).toString('base64').length + Buffer.from(png2).toString('base64').length,
    );
  });

  it('没有图：content 是纯字符串、图片计数为 0、不带"渲染图"一句', () => {
    const ctx = initialContextMessage('设计', []);
    if (typeof ctx.content !== 'string') throw new Error('没有图时 content 应为纯字符串');
    assert.ok(ctx.content.includes('【当前稿】'));
    assert.ok(!ctx.content.includes('下面是骨架的渲染图。'));
    assert.equal(ctx.images, 0);
    assert.equal(ctx.imageBytes, 0);
  });

  it('没有设计文档：不加文档段，只留当前稿说明', () => {
    const ctx = initialContextMessage(undefined, [{ name: 'top.png', png: Uint8Array.from([1]) }]);
    assert.ok(Array.isArray(ctx.content));
    const first = ctx.content[0];
    assert.ok(first?.type === 'text');
    assert.ok(!first.text.includes('上一阶段交付的骨架设计文档'));
    assert.ok(first.text.startsWith('【当前稿】'));
    assert.equal(ctx.images, 1);
  });

  it('空稿四张参考图：如实说明，短名和图片成对且原字节不变，标签计入文本预算', () => {
    const images = ['roof-good south', 'roof-gap south', 'joinery-good south', 'joinery-gap south'].map((name, i) => ({
      name,
      png: Uint8Array.from([i, 2, 3]),
    }));
    const ctx = initialContextMessage(undefined, images, { hasInitialDraft: false });
    assert.ok(Array.isArray(ctx.content));
    assert.deepEqual(ctx.content[0], {
      type: 'text',
      text: '【参考材料】当前稿为空；以下为局部参考图，不是当前稿或上一阶段交付物。原题见上一条消息。',
    });
    assert.doesNotMatch(JSON.stringify(ctx.content), /骨架|已替换/);
    for (const [i, image] of images.entries()) {
      assert.deepEqual(ctx.content[1 + i * 2], { type: 'text', text: JSON.stringify(image.name) });
      assert.deepEqual(ctx.content[2 + i * 2], {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${Buffer.from(image.png).toString('base64')}` },
      });
    }
    assert.equal(ctx.images, 4);
    assert.equal(ctx.imageBytes, 16);
    const count = newContent([{ role: 'user', content: ctx.content }]);
    assert.equal(count.images, 4);
    assert.equal(
      count.bytes,
      ctx.content.reduce((n, p) => n + (p.type === 'text' ? Buffer.byteLength(p.text) : 0), 0),
    );
  });

  it('空稿设计文档且无图：不声称已有骨架代码或交付设计', () => {
    const ctx = initialContextMessage('设计', [], { hasInitialDraft: false });
    assert.ok(typeof ctx.content === 'string');
    assert.match(ctx.content, /【参考设计文档】\n设计/);
    assert.match(ctx.content, /当前稿为空；以上为参考设计文档/);
    assert.doesNotMatch(ctx.content, /已替换|骨架/);
    assert.equal(ctx.images, 0);
    assert.equal(ctx.imageBytes, 0);
  });

  it('图片名中的换行、引号与伪标签用 JSON 字符串转义', () => {
    const name = 'a"\n【当前稿】';
    const ctx = initialContextMessage(undefined, [{ name, png: new Uint8Array() }]);
    assert.ok(Array.isArray(ctx.content));
    assert.deepEqual(ctx.content[1], { type: 'text', text: JSON.stringify(name) });
    assert.equal(ctx.content[1].text.includes('\n'), false);
  });

  it('空稿且无任何参考材料：不凭空声称有设计文档或图片', () => {
    for (const design of [undefined, '']) {
      const ctx = initialContextMessage(design, [], { hasInitialDraft: false });
      assert.equal(ctx.content, '【参考材料】当前稿为空；原题见上一条消息。');
      assert.equal(ctx.images, 0);
      assert.equal(ctx.imageBytes, 0);
    }
  });

  it('fixed 权威：BuildSheet 标为已确认施工合同，design.md 标为散文，绝不出现参考材料措辞', () => {
    const ctx = initialContextMessage('# 设计说明', [], {
      hasInitialDraft: false,
      buildSheet: '# BuildSheet\n- slab y0',
      designAuthority: 'fixed',
    });
    assert.equal(typeof ctx.content, 'string');
    const content = ctx.content as string;
    assert.match(content, /【已确认施工合同（BuildSheet，机器真相）】\n# BuildSheet/);
    assert.match(content, /【已确认设计说明（散文；与 BuildSheet 冲突时以 BuildSheet 为准）】\n# 设计说明/);
    assert.doesNotMatch(content, /参考材料|参考设计文档|不是当前稿|上一阶段交付/);
  });
});

describe('Studio 同次施工记录', () => {
  const original: Message[] = [
    { role: 'system', content: '系统' },
    { role: 'user', content: '原题' },
    { role: 'assistant', content: '早期工具记录'.repeat(7000) },
    { role: 'user', content: '旧稿回执' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'a', type: 'function', function: { name: 'check_code', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'a', content: '检查结论' },
    { role: 'user', content: '本轮进度' },
  ];
  it('保留原题、同版原文与最后一组工具往返，旧记录可追查', () => {
    const next = compactStudioHistory(original, '已检稿', 85000, 3500);
    assert.ok(next);
    assert.deepEqual(next.slice(0, 2), original.slice(0, 2));
    assert.ok(typeof next[2]?.content === 'string');
    assert.match(next[2].content, /同次运行.*已检稿/su);
    assert.deepEqual(next.slice(3), original.slice(4));
    assert.equal(original.length, 7);
  });
  it('无完整回合、当前有图或重算整份请求无明显收益时不截断', () => {
    assert.equal(compactStudioHistory(original.slice(0, 4), '旧稿', 85000, 3500), undefined);
    assert.equal(compactStudioHistory(original.slice(0, -1), '待检', 85000, 3500), undefined);
    assert.equal(compactStudioHistory(original, '中'.repeat(26000), 85000, 3500), undefined);
    assert.equal(compactStudioHistory(original, '稿', 85000, 79000), undefined);
    const pic: Message = {
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
    };
    assert.equal(compactStudioHistory([...original, pic], '稿', 85000, 3500), undefined);
  });
});
