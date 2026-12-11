create table git_branch_moves (
  repo_full_name text not null,
  branch text not null,
  before text not null,
  after text not null,
  primary key (repo_full_name, branch, before, after)
);

create table git_branch_counts (
  repo_full_name text not null,
  branch text not null,
  creations int not null default 0,
  blind_creations int not null default 0,
  deletions int not null default 0,
  primary key (repo_full_name, branch)
);

insert into git_branch_counts (repo_full_name, branch, creations, deletions)
select repo_full_name, external_id, 1,
  case when bool_and(coalesce(state = 'deleted', false)) then 1 else 0 end
from git_links
where kind = 'branch'
group by repo_full_name, external_id;
