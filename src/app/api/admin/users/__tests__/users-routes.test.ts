import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

/*
 * User management must be super_admin only (rbac.ts limits /admin/users to
 * super_admin). These tests fake Supabase so each role can be exercised
 * without real accounts: a bearer token maps to a user, and that user's
 * user_profiles.role decides what the route allows.
 */

const USERS: Record<string, { id: string; email: string; role: string }> = {
  'tok-editor': { id: 'u-editor', email: 'editor@example.test', role: 'editor' },
  'tok-admin':  { id: 'u-admin',  email: 'admin@example.test',  role: 'admin' },
  'tok-super':  { id: 'u-super',  email: 'super@example.test',  role: 'super_admin' },
};

const calls = {
  upsert: vi.fn(),
  updateUserById: vi.fn(),
  deleteUser: vi.fn(),
  createUser: vi.fn(),
  listUsers: vi.fn(),
};

function fakeClient() {
  return {
    auth: {
      getUser: async (token: string) => {
        const u = USERS[token];
        return u
          ? { data: { user: { id: u.id, email: u.email } }, error: null }
          : { data: { user: null }, error: { message: 'invalid token' } };
      },
      resetPasswordForEmail: async () => ({ error: null }),
      admin: {
        updateUserById: async (...a: unknown[]) => { calls.updateUserById(...a); return { error: null }; },
        deleteUser:     async (...a: unknown[]) => { calls.deleteUser(...a);     return { error: null }; },
        createUser:     async (...a: unknown[]) => {
          calls.createUser(...a);
          return { data: { user: { id: 'u-new', email: 'new@example.test' } }, error: null };
        },
        listUsers: async () => { calls.listUsers(); return { data: { users: [] }, error: null }; },
      },
    },
    from: (table: string) => ({
      select: () => ({
        eq: (_col: string, id: string) => ({
          maybeSingle: async () => {
            const u = Object.values(USERS).find((x) => x.id === id);
            return { data: u ? { role: u.role, email: u.email } : null, error: null };
          },
        }),
        then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
      }),
      upsert: async (...a: unknown[]) => { calls.upsert(table, ...a); return { error: null }; },
    }),
  };
}

vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeClient() }));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test';

const usersRoute = await import('../route');
const userIdRoute = await import('../[id]/route');

function req(method: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return new NextRequest('http://localhost/api/admin/users', {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => Object.values(calls).forEach((c) => c.mockClear()));

describe('GET/POST /api/admin/users', () => {
  it('rejects a request with no token', async () => {
    expect((await usersRoute.GET(req('GET'))).status).toBe(401);
  });

  it.each(['tok-editor', 'tok-admin'])('forbids %s from listing users', async (tok) => {
    const res = await usersRoute.GET(req('GET', tok));
    expect(res.status).toBe(403);
    expect(calls.listUsers).not.toHaveBeenCalled();
  });

  it('lets a super_admin list users', async () => {
    expect((await usersRoute.GET(req('GET', 'tok-super'))).status).toBe(200);
  });

  it('forbids an admin from creating a super_admin', async () => {
    const res = await usersRoute.POST(
      req('POST', 'tok-admin', { email: 'x@example.test', password: 'Str0ng!Passw0rd', role: 'super_admin' }),
    );
    expect(res.status).toBe(403);
    expect(calls.createUser).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/admin/users/:id', () => {
  it('forbids an admin from promoting themselves', async () => {
    const res = await userIdRoute.PATCH(req('PATCH', 'tok-admin', { role: 'super_admin' }), ctx('u-admin'));
    expect(res.status).toBe(403);
    expect(calls.upsert).not.toHaveBeenCalled();
  });

  it("forbids an admin from resetting a super_admin's email and password", async () => {
    const res = await userIdRoute.PATCH(
      req('PATCH', 'tok-admin', { email: 'attacker@example.test', password: 'NewPassw0rd!' }),
      ctx('u-super'),
    );
    expect(res.status).toBe(403);
    expect(calls.updateUserById).not.toHaveBeenCalled();
  });

  it("lets a super_admin change another user's role", async () => {
    const res = await userIdRoute.PATCH(req('PATCH', 'tok-super', { role: 'admin' }), ctx('u-editor'));
    expect(res.status).toBe(200);
    expect(calls.upsert).toHaveBeenCalledWith('user_profiles', { id: 'u-editor', role: 'admin' }, { onConflict: 'id' });
  });

  it('stops a super_admin changing their own role, before anything is written', async () => {
    const res = await userIdRoute.PATCH(
      req('PATCH', 'tok-super', { role: 'editor', email: 'new-super@example.test' }),
      ctx('u-super'),
    );
    expect(res.status).toBe(400);
    expect(calls.updateUserById).not.toHaveBeenCalled();
    expect(calls.upsert).not.toHaveBeenCalled();
  });

  it('still lets a super_admin update their own email', async () => {
    const res = await userIdRoute.PATCH(
      req('PATCH', 'tok-super', { email: 'new-super@example.test', role: 'super_admin' }),
      ctx('u-super'),
    );
    expect(res.status).toBe(200);
    expect(calls.updateUserById).toHaveBeenCalledWith('u-super', { email: 'new-super@example.test' });
  });
});

describe('DELETE /api/admin/users/:id', () => {
  it('forbids an admin from deleting users', async () => {
    const res = await userIdRoute.DELETE(req('DELETE', 'tok-admin'), ctx('u-editor'));
    expect(res.status).toBe(403);
    expect(calls.deleteUser).not.toHaveBeenCalled();
  });

  it('stops a super_admin deleting their own account', async () => {
    const res = await userIdRoute.DELETE(req('DELETE', 'tok-super'), ctx('u-super'));
    expect(res.status).toBe(400);
    expect(calls.deleteUser).not.toHaveBeenCalled();
  });

  it('lets a super_admin delete another user', async () => {
    const res = await userIdRoute.DELETE(req('DELETE', 'tok-super'), ctx('u-editor'));
    expect(res.status).toBe(200);
    expect(calls.deleteUser).toHaveBeenCalledWith('u-editor');
  });
});
