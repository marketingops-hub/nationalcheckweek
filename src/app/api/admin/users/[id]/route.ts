import { NextRequest, NextResponse } from "next/server";
import { adminClient } from "@/lib/adminClient";
import { requireSuperAdmin, type AuthedRequest } from "@/lib/auth";
import { UserPatchSchema, parseBody } from "@/lib/adminSchemas";

type RouteCtx = { params: Promise<{ id: string }> };

export const PATCH = requireSuperAdmin(async (req: NextRequest, ctx?: RouteCtx) => {
  const { id } = await ctx!.params;
  const me = (req as AuthedRequest).user;
  const raw = await req.json().catch(() => null);
  if (!raw) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const parsed = parseBody(UserPatchSchema, raw);
  if (!parsed.ok) return parsed.response;

  // A super admin can't change their own role, so the last super admin
  // can't demote themselves by mistake. Checked before anything is written.
  if ('role' in parsed.data && parsed.data.role && id === me.id && parsed.data.role !== me.role) {
    return NextResponse.json({ error: "You can't change your own role." }, { status: 400 });
  }

  const sb = adminClient();

  if ('send_reset' in parsed.data && parsed.data.send_reset) {
    const siteUrl =
      process.env.NEXT_PUBLIC_SITE_URL ?? "https://nationalcheckinweek.com";

    const { error } = await sb.auth.resetPasswordForEmail(parsed.data.email, {
      redirectTo: `${siteUrl}/admin/auth/callback`,
    });
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ ok: true });
  }

  const updates: Record<string, string> = {};
  if ('email' in parsed.data && parsed.data.email) updates.email = parsed.data.email;
  if ('password' in parsed.data && parsed.data.password) updates.password = parsed.data.password;

  if (Object.keys(updates).length > 0) {
    const { error } = await sb.auth.admin.updateUserById(id, updates);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  }

  // Update role in user_profiles if provided
  if ('role' in parsed.data && parsed.data.role) {
    await sb.from('user_profiles').upsert({ id, role: parsed.data.role }, { onConflict: 'id' });
  }

  return NextResponse.json({ ok: true });
});

export const DELETE = requireSuperAdmin(async (req: NextRequest, ctx?: RouteCtx) => {
  const { id } = await ctx!.params;
  if (id === (req as AuthedRequest).user.id) {
    return NextResponse.json({ error: "You can't delete your own account." }, { status: 400 });
  }
  const sb = adminClient();
  const { error } = await sb.auth.admin.deleteUser(id);
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ ok: true });
});
