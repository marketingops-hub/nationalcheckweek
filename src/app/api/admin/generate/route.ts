import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";

export const runtime = "edge";

/**
 * POST /api/admin/generate
 *
 * Proxies to the Supabase Edge Function `generate-page-content`.
 * Keeps the edge function secret server-side.
 *
 * Body: { page_type: "state"|"area", record_id: string, section_keys?: string[] }
 * Returns: { updated: Record<string, unknown>, log: { section_key: string, status: string }[] }
 */
// Admin only: it generates content for state and area pages, which are
// admin pages in src/lib/rbac.ts.
export const POST = requireAdmin(async (req: NextRequest) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  // The edge function's requireAuth accepts EDGE_SHARED_SECRET or the service
  // key. Prefer the shared secret, like the content-creator and vault routes,
  // so a service key format mismatch between Vercel and Supabase can't 401.
  const bearer = process.env.EDGE_SHARED_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !bearer) {
    return NextResponse.json(
      { error: "Supabase env vars missing (need NEXT_PUBLIC_SUPABASE_URL and EDGE_SHARED_SECRET or SUPABASE_SERVICE_ROLE_KEY)." },
      { status: 500 },
    );
  }

  // Parse body
  let body: { page_type: string; record_id: string; section_keys?: string[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const { page_type, record_id, section_keys } = body;
  if (!page_type || !record_id) {
    return NextResponse.json({ error: "page_type and record_id are required." }, { status: 400 });
  }

  // Forward to Edge Function with the shared secret
  const edgeFnUrl = `${supabaseUrl}/functions/v1/generate-page-content`;
  const edgeRes = await fetch(edgeFnUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${bearer}`,
    },
    body: JSON.stringify({ page_type, record_id, section_keys }),
  });

  const data = await edgeRes.json();
  return NextResponse.json(data, { status: edgeRes.ok ? 200 : edgeRes.status });
});
