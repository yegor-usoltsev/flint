create table object_deletions (
  storage_key text primary key,
  created_at timestamptz not null default now(),
  not_before timestamptz not null default now(),
  doomed boolean not null default false,
  deleted_at timestamptz,
  attempts int not null default 0,
  last_error text
);

create function queue_attachment_deletion() returns trigger
language plpgsql as $$
begin
  insert into object_deletions (storage_key)
  values (old.storage_key)
  on conflict (storage_key) do update
  set not_before = least(object_deletions.not_before, excluded.not_before);

  return null;
end;
$$;

create trigger attachments_queue_deletion
  after delete on attachments
  for each row execute function queue_attachment_deletion();

create function claim_storage_key() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from attachments where id = new.id) then
    return null;
  end if;

  delete from object_deletions
  where storage_key = new.storage_key and not doomed;

  if exists (
    select 1 from object_deletions where storage_key = new.storage_key
  ) then
    raise exception 'storage key % is being deleted', new.storage_key
      using errcode = 'integrity_constraint_violation';
  end if;

  return null;
end;
$$;

create constraint trigger attachments_claim_storage_key
  after insert on attachments
  deferrable initially deferred
  for each row execute function claim_storage_key();
