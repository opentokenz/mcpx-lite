import { describe, expect, it } from 'vitest';
import { fetchSchema } from '../src/tools/fetch.js';

const BASE = { sessionId: 'ses_abc123def456', path: 'dist/report.pdf' };

describe('fetch 入参', () => {
  it('接受最小参数', () => {
    expect(fetchSchema.safeParse(BASE).success).toBe(true);
  });

  it('拒绝已移除的 delivery 参数，而不是静默忽略', () => {
    expect(fetchSchema.safeParse({ ...BASE, delivery: 'base64' }).success).toBe(false);
    expect(fetchSchema.safeParse({ ...BASE, delivery: 'link' }).success).toBe(false);
  });
});
