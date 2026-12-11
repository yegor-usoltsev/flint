create function reject_queued_storage_key() returns trigger
language plpgsql as $$
begin
  if exists (
    select 1 from object_deletions where storage_key = new.storage_key
  ) then
    raise exception 'storage key % is queued for deletion', new.storage_key
      using errcode = 'integrity_constraint_violation';
  end if;

  return null;
end;
$$;

create trigger attachments_reject_queued_key
  after insert on attachments
  for each row execute function reject_queued_storage_key();
