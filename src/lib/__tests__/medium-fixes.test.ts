import { describe, it, expect, vi, afterEach } from 'vitest';
import { canPublishEntity } from '@/lib/pageRefresh/entities';
import { isBlockedSelfApproval } from '@/lib/review';
import { maskApiKey, withMaskedKey } from '@/lib/apiKeyMask';

describe('canPublishEntity', () => {
  it('lets editors publish only national issue pages', () => {
    expect(canPublishEntity('editor', 'issue')).toBe(true);
    expect(canPublishEntity('editor', 'area')).toBe(false);
    expect(canPublishEntity('editor', 'state')).toBe(false);
    expect(canPublishEntity('editor', 'state_issue')).toBe(false);
  });
  it('lets admins and super admins publish every page type', () => {
    for (const role of ['admin', 'super_admin']) {
      for (const t of ['issue', 'area', 'state', 'state_issue'] as const) {
        expect(canPublishEntity(role, t)).toBe(true);
      }
    }
  });
  it('refuses unknown roles', () => {
    expect(canPublishEntity('', 'issue')).toBe(false);
    expect(canPublishEntity('viewer', 'issue')).toBe(false);
  });
});

describe('isBlockedSelfApproval', () => {
  const editor = { email: 'Ed@Example.com', role: 'editor' };
  it('blocks an editor approving their own submission (case-insensitive)', () => {
    expect(isBlockedSelfApproval(editor, 'ed@example.com ')).toBe(true);
  });
  it('allows an editor approving someone else', () => {
    expect(isBlockedSelfApproval(editor, 'other@example.com')).toBe(false);
  });
  it('blocks an editor when the submitter is unknown', () => {
    expect(isBlockedSelfApproval(editor, null)).toBe(true);
    expect(isBlockedSelfApproval(editor, '')).toBe(true);
  });
  it('does not apply to admins', () => {
    expect(isBlockedSelfApproval({ email: 'a@example.com', role: 'admin' }, 'a@example.com')).toBe(false);
    expect(isBlockedSelfApproval({ email: 'a@example.com', role: 'super_admin' }, null)).toBe(false);
  });
});

describe('maskApiKey', () => {
  it('keeps only the first and last 4 characters', () => {
    const masked = maskApiKey('sk-abcdefghijklmnopqrstuvwxyz1234');
    expect(masked.startsWith('sk-a')).toBe(true);
    expect(masked.endsWith('1234')).toBe(true);
    expect(masked).not.toContain('efghijklmnop');
  });
  it('fully masks short or empty values', () => {
    expect(maskApiKey('short-key')).not.toContain('short');
    expect(maskApiKey('')).toMatch(/^•+$/);
    expect(maskApiKey(null)).toMatch(/^•+$/);
  });
  it('masks key_value on a row and keeps other fields', () => {
    const row = withMaskedKey({ id: '1', label: 'OpenAI', key_value: 'sk-abcdefghijklmnopqrstuvwxyz1234' });
    expect(row.id).toBe('1');
    expect(row.label).toBe('OpenAI');
    expect(row.key_value).not.toContain('ijklmnop');
  });
});

describe('MCP OAuth client checks', () => {
  afterEach(() => vi.unstubAllEnvs());

  async function load(id: string, secret: string) {
    vi.resetModules();
    vi.stubEnv('MCP_OAUTH_CLIENT_ID', id);
    vi.stubEnv('MCP_OAUTH_CLIENT_SECRET', secret);
    return import('@/lib/mcp/oauth');
  }

  it('rejects everything when the client env vars are unset', async () => {
    const { verifyClient } = await load('', '');
    expect(verifyClient('', '')).toBe(false);
    expect(verifyClient('anything', '')).toBe(false);
  });

  it('accepts only the exact id and secret', async () => {
    const { verifyClient } = await load('client-1', 'secret-abc');
    expect(verifyClient('client-1', 'secret-abc')).toBe(true);
    expect(verifyClient('client-1', 'secret-abd')).toBe(false);
    expect(verifyClient('client-1', 'secret-ab')).toBe(false);
    expect(verifyClient('client-1', 'secret-abcd')).toBe(false);
    expect(verifyClient('client-2', 'secret-abc')).toBe(false);
  });

  it('safeEqual is false for empty values and different lengths', async () => {
    const { safeEqual } = await load('x', 'y');
    expect(safeEqual('', '')).toBe(false);
    expect(safeEqual('abc', '')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('abc', 'abc')).toBe(true);
  });
});
