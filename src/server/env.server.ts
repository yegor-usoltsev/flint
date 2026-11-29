// oxlint-disable-next-line sonarjs/no-wildcard-import -- Valibot documents `import * as v`.
import * as v from "valibot";

const Required = v.pipe(v.string(), v.trim(), v.nonEmpty());
const Url = v.pipe(Required, v.url());

const isCron = (value: string) => {
  try {
    Bun.cron.parse(value);

    return true;
  } catch {
    return false;
  }
};

const Cron = v.pipe(
  Required,
  v.check(isCron, (issue) => `Invalid cron expression: ${issue.received}`)
);

const positive = (fallback: string) =>
  v.optional(
    v.pipe(
      v.string(),
      v.digits(),
      v.transform(Number),
      v.minValue(1),
      v.maxValue(Number.MAX_SAFE_INTEGER)
    ),
    fallback
  );

const giteaUsername = /^[\dA-Za-z](?:[\dA-Za-z]|[-._](?=[\dA-Za-z])){0,39}$/u;

const Usernames = v.pipe(
  v.string(),
  v.transform((value) => ({
    names: value
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "")
      .map((name) => name.replace(/^@/u, "")),
    raw: value,
  })),
  v.check(
    ({ names, raw }) => raw.trim() === "" || names.length > 0,
    "INSTANCE_ADMINS has no usernames; leave it empty to keep the first-user bootstrap"
  ),
  v.transform(({ names }) => names),
  v.array(
    v.pipe(
      v.string(),
      v.regex(
        giteaUsername,
        (issue) => `Invalid Gitea username: ${issue.received}`
      ),
      v.maxLength(40, (issue) => `Invalid Gitea username: ${issue.received}`),
      v.toLowerCase()
    )
  )
);

const EnvSchema = v.object({
  APP_URL: Url,
  DATABASE_URL: Required,
  DRAFT_UPLOAD_RETENTION_DAYS: positive("30"),
  GITEA_CLIENT_ID: Required,
  GITEA_CLIENT_SECRET: Required,
  GITEA_PUBLIC_URL: Url,
  GITEA_URL: Url,
  GITEA_WEBHOOK_SECRET: Required,
  EMBEDDING_API_KEY: v.optional(v.pipe(v.string(), v.trim()), ""),
  EMBEDDING_API_URL: v.optional(Url, "https://openrouter.ai/api/v1"),
  EMBEDDING_MODEL: v.optional(Required, "perplexity/pplx-embed-v1-0.6b"),
  EMBEDDING_TIMEOUT_MS: positive("30000"),
  INSTANCE_ADMINS: v.optional(Usernames, ""),
  JEV_API_KEY: v.optional(v.pipe(v.string(), v.trim()), ""),
  MAX_UPLOAD_BYTES: v.optional(
    v.pipe(
      v.string(),
      v.digits(),
      v.transform(Number),
      v.minValue(1_048_576, "MAX_UPLOAD_BYTES must be at least 1048576 (1 MB)")
    ),
    "26214400"
  ),
  S3_ACCESS_KEY_ID: Required,
  S3_BUCKET: Required,
  S3_ENDPOINT: Url,
  S3_REGION: v.optional(Required, "auto"),
  S3_SECRET_ACCESS_KEY: Required,
  SEARCH_EMBEDDING_TIMEOUT_MS: positive("1500"),
  SEARCH_EMBEDDINGS_PER_MINUTE: positive("300"),
  SESSION_LIFETIME_DAYS: positive("30"),
  STORAGE_SWEEP_CRON: v.optional(Cron, "1 0 * * 0"),
  STREAMS_PER_USER: positive("20"),
  TRASH_PURGE_CRON: v.optional(Cron, "0 0 * * *"),
  TRASH_RETENTION_DAYS: positive("30"),
  UPLOADS_PER_USER: positive("4"),
});

export const env = v.parse(EnvSchema, process.env);
