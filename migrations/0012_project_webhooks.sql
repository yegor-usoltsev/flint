create table project_webhooks (
  id uuid primary key,
  project_id uuid not null references projects on delete cascade,
  url text not null,
  secret text not null,
  created_at timestamptz not null default now()
);

create index project_webhooks_project_idx on project_webhooks (project_id);

create table project_webhook_deliveries (
  id uuid primary key,
  webhook_id uuid not null references project_webhooks on delete cascade,
  issue_id uuid not null references issues on delete cascade,
  event text not null,
  body text not null,
  attempts integer not null default 0,
  next_attempt_at timestamptz default now(),
  result text,
  delivered_at timestamptz,
  created_at timestamptz not null default now()
);

create index project_webhook_deliveries_log_idx on project_webhook_deliveries (
  webhook_id, id desc
);

create index project_webhook_deliveries_issue_idx on project_webhook_deliveries (
  issue_id
);

create index project_webhook_deliveries_due_idx on project_webhook_deliveries (
  webhook_id, next_attempt_at
) where next_attempt_at is not null;
