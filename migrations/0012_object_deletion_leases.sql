alter table object_deletions add column claimed_until timestamptz;

create or replace function reject_queued_storage_key() returns trigger
language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.storage_key, 0));

  if exists (
    select 1 from object_deletions where storage_key = new.storage_key
  ) then
    raise exception 'storage key % is queued for deletion', new.storage_key
      using errcode = 'integrity_constraint_violation';
  end if;

  return null;
end;
$$;
