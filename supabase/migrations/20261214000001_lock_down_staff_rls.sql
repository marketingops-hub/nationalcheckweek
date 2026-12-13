-- ════════════════════════════════════════════════════════════════════════
-- Lock down RLS so "signed in" no longer means "staff".
--
-- Why: many tables were protected with `auth.role() = 'authenticated'` or
-- `TO authenticated USING (true)`. That lets ANY Supabase auth user read and
-- write them, not just CMS staff. If self sign-up is enabled on the project
-- (the Supabase default), anyone on the internet can create such a user with
-- the public anon key, then read api_keys (provider keys in plain text),
-- ambassador applications (names, emails, phones), and rewrite redirects,
-- pages and settings. Even with sign-up off, it lets an editor bypass the
-- app's role rules by writing the tables directly.
--
-- Separately, migration 016 created "Service role can manage audit logs"
-- FOR ALL USING (true) with no TO clause, i.e. for every role including
-- anon, and two SECURITY DEFINER audit functions callable by anon.
--
-- What this migration does:
--   1. Adds public.nciw_has_role(roles[]): true when the caller's
--      user_profiles.role (trimmed, lower-cased, matching the admin guard in
--      src/proxy.ts) is in the list. Staff = editor, admin, super_admin.
--   2. Rewrites, in place, every policy in the public schema (and on
--      storage.objects) that grants
--      access to any signed-in user, keeping its name, command and roles:
--        - `auth.role() = 'authenticated'` becomes a staff check
--        - a policy TO authenticated with USING/WITH CHECK `true` becomes a
--          staff check
--      api_keys and audit_logs get an admin/super_admin check instead.
--      Because it reads pg_policies, it covers whichever of the loose SQL
--      scripts were actually applied, and is a no-op for ones that weren't.
--      user_profiles policies are left alone (they reference the table
--      itself) and service_role-only policies are untouched.
--   3. Drops the two open audit_logs policies (016's FOR ALL and 021's
--      INSERT WITH CHECK true) and revokes the audit functions
--      from anon/authenticated/public.
--   4. Enables RLS on simple_content_history (it had none).
--   5. Drops user_profiles "Admins can manage profiles" and the public read
--      policies on vault_content and prompt_templates.
--
-- Safe for the app: every server route uses adminClient() (service role),
-- which bypasses RLS. Staff using the browser client keep access through
-- the staff check. Nothing in the app signs up non-staff users.
--
-- Idempotent: re-running finds nothing left to rewrite.
-- ════════════════════════════════════════════════════════════════════════

-- ─── 1. Role helper ──────────────────────────────────────────────────────
create or replace function public.nciw_has_role(
  allowed text[] default array['editor', 'admin', 'super_admin']
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.user_profiles
    where id = auth.uid()
      and lower(trim(role)) = any (allowed)
  );
$$;

revoke all on function public.nciw_has_role(text[]) from public;
grant execute on function public.nciw_has_role(text[]) to anon, authenticated, service_role;

-- ─── 2. Rewrite "any signed-in user" policies ────────────────────────────
do $$
declare
  p          record;
  staff_expr text;
  new_qual   text;
  new_check  text;
  role_list  text;
  stmt       text;
  rewritten  int := 0;
begin
  for p in
    select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
    from pg_policies
    where (schemaname = 'public' or (schemaname = 'storage' and tablename = 'objects'))
      and tablename <> 'user_profiles'
      and not (roles = array['service_role']::name[])
      and (
            coalesce(qual, '')       like '%auth.role() = ''authenticated''::text%'
         or coalesce(with_check, '') like '%auth.role() = ''authenticated''::text%'
         or (roles = array['authenticated']::name[]
             and (qual = 'true' or with_check = 'true'))
      )
  loop
    staff_expr := case
      when p.tablename in ('api_keys', 'audit_logs')
        then 'public.nciw_has_role(array[''admin'', ''super_admin''])'
      else 'public.nciw_has_role()'
    end;

    new_qual  := replace(p.qual,       'auth.role() = ''authenticated''::text', staff_expr);
    new_check := replace(p.with_check, 'auth.role() = ''authenticated''::text', staff_expr);
    if p.roles = array['authenticated']::name[] then
      if new_qual  = 'true' then new_qual  := staff_expr; end if;
      if new_check = 'true' then new_check := staff_expr; end if;
    end if;

    select string_agg(case when r = 'public' then 'public' else quote_ident(r) end, ', ')
      into role_list
      from unnest(p.roles) as r;

    -- Each rewrite runs in its own sub-block: if the SQL editor role may not
    -- alter a policy (possible on storage.objects), that one is skipped and
    -- reported, and the rest of the migration still applies.
    begin
      stmt := format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
      execute stmt;

      stmt := format('create policy %I on %I.%I as %s for %s to %s',
                     p.policyname, p.schemaname, p.tablename, p.permissive, p.cmd, role_list);
      if new_qual  is not null then stmt := stmt || ' using ('      || new_qual  || ')'; end if;
      if new_check is not null then stmt := stmt || ' with check (' || new_check || ')'; end if;
      execute stmt;

      rewritten := rewritten + 1;
      raise notice 'Rewrote policy "%" on %.%', p.policyname, p.schemaname, p.tablename;
    exception when insufficient_privilege then
      raise notice 'SKIPPED (no permission) policy "%" on %.%: change it in the dashboard',
                   p.policyname, p.schemaname, p.tablename;
    end;
  end loop;

  raise notice 'Rewrote % "any signed-in user" policies', rewritten;
end;
$$;

-- ─── 3. Audit log: remove anon access ────────────────────────────────────
drop policy if exists "Service role can manage audit logs" on public.audit_logs;
-- 021's "System can insert audit logs" is WITH CHECK (true) for every role,
-- so anyone could forge entries. The app only writes audit logs through
-- adminClient() (service role bypasses RLS), so nothing needs this policy.
drop policy if exists "System can insert audit logs" on public.audit_logs;

do $$
begin
  if to_regprocedure('public.create_audit_log(uuid, text, text, text, text, jsonb, text, text)') is not null then
    revoke execute on function public.create_audit_log(uuid, text, text, text, text, jsonb, text, text)
      from public, anon, authenticated;
    grant execute on function public.create_audit_log(uuid, text, text, text, text, jsonb, text, text)
      to service_role;
  end if;
  if to_regprocedure('public.get_recent_audit_logs(integer, integer)') is not null then
    revoke execute on function public.get_recent_audit_logs(integer, integer)
      from public, anon, authenticated;
    grant execute on function public.get_recent_audit_logs(integer, integer)
      to service_role;
  end if;
end;
$$;

-- ─── 4. simple_content_history had no RLS ────────────────────────────────
do $$
begin
  if to_regclass('public.simple_content_history') is not null then
    execute 'alter table public.simple_content_history enable row level security';
    execute 'drop policy if exists "Staff manage simple_content_history" on public.simple_content_history';
    execute 'create policy "Staff manage simple_content_history" on public.simple_content_history
               for all to authenticated
               using (public.nciw_has_role()) with check (public.nciw_has_role())';
  end if;
end;
$$;

-- ─── 5. Other gaps found in the live policy list (14 Dec 2026) ───────────
-- user_profiles "Admins can manage profiles" lets an admin write any profile,
-- including their own role, straight through the Supabase API. That bypasses
-- the super-admin-only rule on /api/admin/users. (It also refers to its own
-- table, which Postgres reports as infinite recursion.) The app reads and
-- writes user_profiles only with the service role, so nothing needs it.
-- "Users can view own profile" stays.
drop policy if exists "Admins can manage profiles" on public.user_profiles;

-- vault_content (internal knowledge vault) and prompt_templates (AI prompts)
-- were readable by anyone with the public anon key. Only the admin screens
-- and server code read them; staff keep access through the rewritten staff
-- policies above, and server code uses the service role.
drop policy if exists "Public read vault_content" on public.vault_content;
drop policy if exists "Public read prompt_templates" on public.prompt_templates;

-- ─── 6. Report anything still open to anonymous writers ──────────────────
-- Public forms legitimately allow anon INSERT (ambassador applications,
-- votes), so these are listed for review rather than changed.
do $$
declare
  p record;
begin
  for p in
    select tablename, policyname, cmd
    from pg_policies
    where schemaname = 'public'
      and cmd <> 'SELECT'
      and (roles && array['public', 'anon']::name[])
      and (coalesce(qual, '') = 'true' or coalesce(with_check, '') = 'true')
  loop
    raise notice 'REVIEW: policy "%" on % lets anonymous users %', p.policyname, p.tablename, p.cmd;
  end loop;
end;
$$;
