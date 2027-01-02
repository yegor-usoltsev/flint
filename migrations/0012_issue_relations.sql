alter table issues add column parent_id uuid references issues on delete set null;

create index issues_parent_idx on issues (parent_id) where parent_id is not null;

create table issue_blockers (
  issue_id uuid not null references issues on delete cascade,
  blocker_id uuid not null references issues on delete cascade,
  primary key (issue_id, blocker_id)
);

create index issue_blockers_blocker_idx on issue_blockers (blocker_id);
