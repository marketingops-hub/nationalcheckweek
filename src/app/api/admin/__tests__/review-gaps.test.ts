import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

/* ── Fake Supabase: per-table rows, records every write ─────────────────── */

type Row = Record<string, unknown>;
const tables: Record<string, Row | null> = {};
const writes: { table: string; op: 'update' | 'insert'; payload: Row }[] = [];

function builder(table: string) {
  let pending: Row | null = null;
  const result = () => ({ data: pending ?? tables[table] ?? null, error: null });
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'order', 'limit', 'in']) b[m] = () => b;
  b.update = (payload: Row) => { writes.push({ table, op: 'update', payload }); pending = { ...(tables[table] ?? {}), ...payload }; return b; };
  b.insert = (payload: Row) => { writes.push({ table, op: 'insert', payload }); pending = { id: 'new', ...payload }; return b; };
  b.single = async () => result();
  b.maybeSingle = async () => result();
  // Awaiting the builder directly (e.g. reserveSlug's slug lookup) → no rows.
  b.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null });
  return b;
}

vi.mock('@/lib/adminClient', () => ({ adminClient: () => ({ from: (t: string) => builder(t) }) }));
vi.mock('@/lib/revalidate', () => ({ revalidateEntity: () => {} }));

const userFrom = (req: NextRequest) => ({
  id: 'u-' + (req.headers.get('x-test-email') ?? ''),
  email: req.headers.get('x-test-email'),
  role: req.headers.get('x-test-role') ?? 'editor',
});
vi.mock('@/lib/auth', () => {
  const wrap = (allowed: string[]) => (handler: (req: NextRequest, ctx?: unknown) => unknown) =>
    async (req: NextRequest, ctx?: unknown) => {
      const user = userFrom(req);
      if (!allowed.includes(user.role)) return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
      (req as unknown as { user: unknown }).user = user;
      return handler(req, ctx);
    };
  return {
    requireStaff: wrap(['editor', 'admin', 'super_admin']),
    requireAdmin: wrap(['admin', 'super_admin']),
    verifyStaffAuth: async (req: NextRequest) => userFrom(req),
  };
});

const aiCalls = vi.fn(async () => ({ content: 'rewritten text' }));
vi.mock('@/lib/ai/ai-service', () => ({ aiService: { generateContent: (...a: unknown[]) => aiCalls(...(a as [])) } }));

let ip = 0;
function req(url: string, method: string, body: unknown, email: string, role = 'editor') {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-test-email': email, 'x-test-role': role, 'x-forwarded-for': `10.9.0.${++ip}` },
    body: JSON.stringify(body),
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const lastWrite = (table: string) => [...writes].reverse().find((w) => w.table === table)!;

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  writes.length = 0;
  aiCalls.mockClear();
});

/* ── Blog: whoever edits content in review becomes the submitter ───────── */

describe('blog PATCH review gate', () => {
  const base = { title: 'T', slug: 't', excerpt: '', content: 'old body', author: null, feature_image: null, meta_title: '', meta_desc: '', og_image: null };

  it('editing a live post sends it to review with the editor as submitter', async () => {
    tables.blog_posts = { ...base, review_status: 'approved', published: true, submitted_by: 'b@x.org' };
    const { PATCH } = await import('../blog/[id]/route');
    const res = await PATCH(req('/api/admin/blog/p1', 'PATCH', { content: 'new body by A' }, 'a@x.org'), ctx('p1'));
    expect(res.status).toBe(200);
    const w = lastWrite('blog_posts').payload;
    expect(w.review_status).toBe('pending');
    expect(w.published).toBe(false);
    expect(w.submitted_by).toBe('a@x.org');
  });

  it('stays out of the live site even if published=true is sent with the edit', async () => {
    tables.blog_posts = { ...base, review_status: 'approved', published: true, submitted_by: 'b@x.org' };
    const { PATCH } = await import('../blog/[id]/route');
    await PATCH(req('/api/admin/blog/p1', 'PATCH', { content: 'sneaky', published: true }, 'a@x.org'), ctx('p1'));
    const w = lastWrite('blog_posts').payload;
    expect(w.review_status).toBe('pending');
    expect(w.published).toBe(false);
  });

  it('editing a post already pending review re-stamps the submitter', async () => {
    tables.blog_posts = { ...base, review_status: 'pending', published: false, submitted_by: 'b@x.org' };
    const { PATCH } = await import('../blog/[id]/route');
    await PATCH(req('/api/admin/blog/p1', 'PATCH', { content: 'edit while pending' }, 'a@x.org'), ctx('p1'));
    expect(lastWrite('blog_posts').payload.submitted_by).toBe('a@x.org');
  });

  it('the editor who made the change then cannot approve it', async () => {
    tables.blog_posts = { ...base, review_status: 'pending', slug: 't', published_at: null, submitted_by: 'a@x.org' };
    const { POST } = await import('../blog/[id]/approve/route');
    const res = await POST(req('/api/admin/blog/p1/approve', 'POST', {}, 'a@x.org'), ctx('p1'));
    expect(res.status).toBe(403);
    expect(writes.filter((w) => w.table === 'blog_posts')).toHaveLength(0);
  });

  it('a different editor can approve it', async () => {
    tables.blog_posts = { ...base, review_status: 'pending', slug: 't', published_at: null, submitted_by: 'a@x.org' };
    const { POST } = await import('../blog/[id]/approve/route');
    const res = await POST(req('/api/admin/blog/p1/approve', 'POST', {}, 'b@x.org'), ctx('p1'));
    expect(res.status).toBe(200);
  });
});

/* ── Content drafts ─────────────────────────────────────────────────────── */

describe('content draft review gate', () => {
  it('editing a draft in review makes the editor its submitter', async () => {
    tables.content_drafts = {
      id: 'd1', content_type: 'blog', platform: null, status: 'draft', title: 'T', brief: {},
      verification: { submitted_for_review_at: '2026-12-01T00:00:00Z', submitted_for_review_by: 'b@x.org' },
    };
    const { PATCH } = await import('../content-creator/[id]/route');
    const res = await PATCH(req('/api/admin/content-creator/d1', 'PATCH', { body: 'changed by A' }, 'a@x.org'), ctx('d1'));
    expect(res.status).toBe(200);
    const v = lastWrite('content_drafts').payload.verification as Row;
    expect(v.submitted_for_review_by).toBe('a@x.org');
    expect(v.submitted_for_review_at).toBe('2026-12-01T00:00:00Z');
  });

  it('approve-review publishes blog posts as approved, so later edits are re-reviewed', async () => {
    tables.content_drafts = {
      id: 'd1', content_type: 'blog', status: 'draft', title: 'A title', body: 'x'.repeat(80),
      verification: { submitted_for_review_at: '2026-12-01T00:00:00Z', submitted_for_review_by: 'b@x.org' },
    };
    tables.blog_posts = null;
    const { POST } = await import('../content-creator/[id]/approve-review/route');
    const res = await POST(req('/api/admin/content-creator/d1/approve-review', 'POST', {}, 'a@x.org'), ctx('d1'));
    expect(res.status).toBe(200);
    const post = lastWrite('blog_posts');
    expect(post.op).toBe('insert');
    expect(post.payload.published).toBe(true);
    expect(post.payload.review_status).toBe('approved');
    expect(post.payload.reviewed_by).toBe('a@x.org');
    expect(post.payload.submitted_by).toBe('b@x.org');
  });

  it('approve-review refuses the submitter approving their own draft', async () => {
    tables.content_drafts = {
      id: 'd1', content_type: 'blog', status: 'draft', title: 'A title', body: 'x'.repeat(80),
      verification: { submitted_for_review_at: '2026-12-01T00:00:00Z', submitted_for_review_by: 'a@x.org' },
    };
    const { POST } = await import('../content-creator/[id]/approve-review/route');
    const res = await POST(req('/api/admin/content-creator/d1/approve-review', 'POST', {}, 'a@x.org'), ctx('d1'));
    expect(res.status).toBe(403);
  });
});

/* ── Paid AI call limits and role checks ─────────────────────────────────── */

describe('issue bulk rewrite', () => {
  it('makes one AI call per distinct field, however often a field is repeated', async () => {
    tables.issues = { id: 'i1', title: 'Issue', slug: 'issue', severity: 'high', anchor_stat: '', short_desc: '', definition: '', australian_data: '', mechanisms: '' };
    const { POST } = await import('../issues/bulk-rewrite/route');
    const fields = Array.from({ length: 500 }, () => 'short_desc');
    const res = await POST(req('/api/admin/issues/bulk-rewrite', 'POST', { id: 'i1', fields, tone: 'professional' }, 'a@x.org'));
    expect(res.status).toBe(200);
    expect(aiCalls).toHaveBeenCalledTimes(1);
  });
});

describe('generate route', () => {
  it('refuses editors', async () => {
    const { POST } = await import('../generate/route');
    const res = await POST(req('/api/admin/generate', 'POST', { page_type: 'state', record_id: 'x' }, 'a@x.org', 'editor'));
    expect(res.status).toBe(403);
  });
});
