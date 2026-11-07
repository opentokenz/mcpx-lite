import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, expectOk, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => { h = await createHarness(); });
afterEach(async () => { await h.cleanup(); });

describe('removed audit fields', () => {
  it('does not advertise audit arguments or include them in new history and logs', async () => {
    const tools = await h.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema.properties).not.toHaveProperty('goal');
      expect(tool.inputSchema.properties).not.toHaveProperty('reason');
      expect(tool.description).not.toContain('goal / reason');
    }
    const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
    expectOk(await h.callTool('skills', { action: 'list', sessionId, goal: 'audit-goal-marker', reason: 'audit-reason-marker' }));
    const session = expectOk(await h.callTool('session', { action: 'get', sessionId }));
    expect(JSON.stringify(session['history'])).not.toContain('audit-goal-marker');
    expect(JSON.stringify(session['history'])).not.toContain('audit-reason-marker');
    expect(h.logs.join('\n')).not.toContain('audit-goal-marker');
    expect(h.logs.join('\n')).not.toContain('audit-reason-marker');

  });
});
