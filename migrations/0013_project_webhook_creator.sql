alter table project_webhooks
  add column created_by uuid not null references users,
  add column via_token_id uuid references api_tokens on delete set null;
