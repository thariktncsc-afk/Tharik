-- 0009: fast saves.
--
-- Every shop's day sheets are one crs_state row (4 MB of JSON in December
-- 2026), and a save sent and stored the whole of it: 3.8 s typically on the
-- live database, up to 20 s. This function lets the database lay only the
-- CHANGED records over the row, under the same version check.
--
-- Safe to run at any time, and more than once. No stored figure is changed.
-- The app works without it (it then saves the whole row, as before).

create or replace function public.save_store_patch(
  p_key text, p_expected bigint, p_set jsonb, p_del text[], p_by text
) returns bigint
language plpgsql set search_path = public as $$
declare
  v bigint;
begin
  -- Tells the audit trigger what changed. Local to this transaction.
  perform set_config('crs.patch', jsonb_build_object('__patch', jsonb_build_object('set', p_set, 'del', to_jsonb(p_del)))::text, true);
  update crs_state
     set data = (data - p_del) || p_set, version = version + 1, updated_at = now(), updated_by = p_by
   where scope = 'global' and store_key = p_key and version = p_expected and jsonb_typeof(data) = 'object'
  returning version into v;
  perform set_config('crs.patch', '', true);
  return v; -- null: somebody else saved first
end $$;

-- Postgres lets everyone run a new function by default. Only the server may.
revoke all on function public.save_store_patch(text, bigint, jsonb, text[], text) from public, anon, authenticated;
grant execute on function public.save_store_patch(text, bigint, jsonb, text[], text) to service_role;

-- The history keeps who, when and exactly what changed. A patch is kept as the
-- patch ({"__patch": {"set": …, "del": …}}), with a full copy every 50th
-- version to rebuild from; every other write is kept whole, as before.
create or replace function crs_state_audit_fn() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  p text := coalesce(current_setting('crs.patch', true), '');
begin
  insert into crs_state_audit (scope, store_key, version, updated_by, data)
  values (new.scope, new.store_key, new.version, new.updated_by,
          case when p <> '' and new.version % 50 <> 0 then p::jsonb else new.data end);
  return new;
end $$;

-- The API learns of the new function at once.
notify pgrst, 'reload schema';
