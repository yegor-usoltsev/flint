create table git_branch_moves (
  repo_full_name text not null,
  branch text not null,
  before text not null,
  after text not null,
  primary key (repo_full_name, branch, before, after)
);

create table git_branch_deletions (
  repo_full_name text not null,
  branch text not null,
  deletions int not null,
  primary key (repo_full_name, branch)
);
