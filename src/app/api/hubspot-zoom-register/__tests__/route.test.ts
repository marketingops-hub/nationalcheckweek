import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const ALLOWED = '81234567890';

function req(body: unknown, ip = '10.0.0.1') {
  return new NextRequest('http://localhost/api/hubspot-zoom-register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  });
}

function body(ids: string[]) {
  return {
    hubspot_form_id: 'form-1',
    zoom_webinar_ids: ids,
    fields: { email: 'a@example.com', firstname: 'A', lastname: 'B' },
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
let ipCounter = 0;
const nextIp = () => `10.0.1.${++ipCounter}`;

async function loadRoute(allowlist?: string) {
  vi.resetModules();
  vi.stubEnv('ZOOM_ACCOUNT_ID', 'acct');
  vi.stubEnv('ZOOM_CLIENT_ID', 'cid');
  vi.stubEnv('ZOOM_CLIENT_SECRET', 'csecret');
  vi.stubEnv('ZOOM_ALLOWED_WEBINAR_IDS', allowlist ?? '');
  return import('../route');
}

beforeEach(() => {
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('https://zoom.us/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ id: 'r1', registrant_id: 'r1', join_url: 'https://zoom.us/w/secret-link' }),
      { status: 201 },
    );
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const zoomCalls = () =>
  fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('https://api.zoom.us/'));

describe('POST /api/hubspot-zoom-register', () => {
  it('rejects path traversal in a webinar ID before calling Zoom', async () => {
    const { POST } = await loadRoute();
    const res = await POST(req(body(['../meetings/81234567890']), nextIp()));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['abc', '123', '81234567890/../x', '81234567890?x=1', '1234567890123'])(
    'rejects malformed ID %s',
    async (id) => {
      const { POST } = await loadRoute();
      const res = await POST(req(body([id]), nextIp()));
      expect(res.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('accepts a numeric ID with spaces and registers on the webinars path', async () => {
    const { POST } = await loadRoute();
    const res = await POST(req(body(['812 3456 7890']), nextIp()));
    expect(res.status).toBe(200);
    expect(zoomCalls()).toEqual(['https://api.zoom.us/v2/webinars/81234567890/registrants']);
  });

  it('does not return the join link or Zoom registration details', async () => {
    const { POST } = await loadRoute();
    const res = await POST(req(body([ALLOWED]), nextIp()));
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(JSON.stringify(json)).not.toContain('join_url');
    expect(JSON.stringify(json)).not.toContain('secret-link');
    expect(json.results.zoom).toEqual([{ webinar_id: ALLOWED, success: true }]);
  });

  it('refuses webinars not on the allowlist when one is set', async () => {
    const { POST } = await loadRoute(`${ALLOWED}, 89999999999`);
    const res = await POST(req(body(['87777777777', ALLOWED]), nextIp()));
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(zoomCalls()).toEqual([`https://api.zoom.us/v2/webinars/${ALLOWED}/registrants`]);
    expect(json.results.zoom[0]).toEqual({ webinar_id: '87777777777', success: false, error: 'Webinar not available' });
  });

  it('registers each webinar only once when an ID is repeated', async () => {
    const { POST } = await loadRoute();
    await POST(req(body([ALLOWED, ALLOWED]), nextIp()));
    expect(zoomCalls()).toHaveLength(1);
  });

  it('hides Zoom error detail from the caller', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('https://zoom.us/oauth/token')
        ? new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        : new Response(JSON.stringify({ code: 3001, message: 'Webinar does not exist: internal detail' }), { status: 404 }),
    );
    const { POST } = await loadRoute();
    const json = await (await POST(req(body([ALLOWED]), nextIp()))).json();
    expect(json.results.zoom[0]).toEqual({ webinar_id: ALLOWED, success: false, error: 'Registration failed' });
    expect(JSON.stringify(json)).not.toContain('internal detail');
  });
});
