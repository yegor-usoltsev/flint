create function register_deleted_workspace_prefix() returns trigger
language plpgsql as $$
begin
  insert into pending_prefixes (workspace_id)
  values (old.id)
  on conflict (workspace_id) do update set created_at = now();

  return null;
end;
$$;

create trigger workspaces_register_prefix
  after delete on workspaces
  for each row execute function register_deleted_workspace_prefix();
