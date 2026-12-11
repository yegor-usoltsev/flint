create table object_deletions (
  storage_key text primary key,
  created_at timestamptz not null default now(),
  attempts int not null default 0,
  last_error text
);

create index object_deletions_created_idx
  on object_deletions (created_at, storage_key);

create function queue_attachment_deletion() returns trigger
language plpgsql as $$
begin
  insert into object_deletions (storage_key)
  values (old.storage_key)
  on conflict (storage_key) do nothing;

  return null;
end;
$$;

create trigger attachments_queue_deletion
  after delete on attachments
  for each row execute function queue_attachment_deletion();
