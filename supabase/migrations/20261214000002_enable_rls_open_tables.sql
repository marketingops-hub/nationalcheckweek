-- ════════════════════════════════════════════════════════════════════════
-- Turn on row-level security for the four public tables that had it off.
--
-- With RLS off, anyone holding the public anon key (it ships in the site's
-- JavaScript) can read, change and delete every row through the Supabase
-- API. Found in production on 14 Dec 2026.
--
-- How the app uses each table (checked in the code):
--   "Ambassador"      Public pages and /api/ambassador-voices read active
--                     ambassadors with the anon key. Admin changes go through
--                     /api/admin/ambassadors with the service role.
--                     → anyone may read active rows; staff manage all rows.
--   school_profiles   Admin school pages read with the staff member's own
--                     session. Public stats use get_school_stats_* functions,
--                     which are SECURITY DEFINER and unaffected. Imports and
--                     edits use the service role.
--                     → staff only.
--   site_settings     Read and written only with the service role
--                     (adminClient). → no policies: service role only.
--   vault_sources_backup_20260403
--                     Not used by the app. → no policies: service role only.
--                     Consider dropping it once you no longer need it.
--
-- Depends on public.nciw_has_role() from 20261214000001.
-- Safe to re-run.
-- ════════════════════════════════════════════════════════════════════════

do $$
begin
  if to_regclass('public."Ambassador"') is not null then
    alter table public."Ambassador" enable row level security;
    drop policy if exists "Public read active ambassadors" on public."Ambassador";
    create policy "Public read active ambassadors" on public."Ambassador"
      for select to anon, authenticated using (active = true);
    drop policy if exists "Staff manage ambassadors" on public."Ambassador";
    create policy "Staff manage ambassadors" on public."Ambassador"
      for all to authenticated
      using (public.nciw_has_role()) with check (public.nciw_has_role());
  end if;

  if to_regclass('public.school_profiles') is not null then
    alter table public.school_profiles enable row level security;
    drop policy if exists "Staff manage school_profiles" on public.school_profiles;
    create policy "Staff manage school_profiles" on public.school_profiles
      for all to authenticated
      using (public.nciw_has_role()) with check (public.nciw_has_role());
  end if;

  if to_regclass('public.site_settings') is not null then
    alter table public.site_settings enable row level security;
  end if;

  if to_regclass('public.vault_sources_backup_20260403') is not null then
    alter table public.vault_sources_backup_20260403 enable row level security;
  end if;
end;
$$;

-- Report any public table still without RLS.
do $$
declare
  t record;
begin
  for t in
    select c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  loop
    raise notice 'STILL WITHOUT RLS: public.%', t.relname;
  end loop;
end;
$$;
