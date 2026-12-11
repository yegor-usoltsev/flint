create table pending_prefixes (
  workspace_id uuid primary key,
  created_at timestamptz not null default now()
);
