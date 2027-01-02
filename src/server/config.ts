import {
  Context,
  Data,
  Effect,
  Layer,
  Schema,
  SchemaIssue,
  SchemaTransformation,
} from "effect";

import { giteaUsernamePattern } from "~/contract/members";

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly problems: readonly string[];
}> {
  override get message() {
    const lines = this.problems.map((problem) => `- ${problem}`);

    return ["Invalid configuration:", ...lines].join("\n");
  }
}

export const renamedVariables = {
  APP_URL: "FLINT_APP_URL",
  DRAFT_UPLOAD_RETENTION_DAYS: "FLINT_DRAFT_UPLOAD_RETENTION_DAYS",
  EMBEDDING_API_KEY: "OPENROUTER_API_KEY",
  EMBEDDING_API_URL: "OPENROUTER_API_URL",
  EMBEDDING_MODEL: "FLINT_EMBEDDING_MODEL",
  EMBEDDING_TIMEOUT_MS: "FLINT_EMBEDDING_TIMEOUT_MS",
  INSTANCE_ADMINS: "FLINT_INSTANCE_ADMINS",
  JEV_API_KEY: "TYPESAFE_API_KEY",
  MAX_UPLOAD_BYTES: "FLINT_MAX_UPLOAD_BYTES",
  SEARCH_EMBEDDINGS_PER_MINUTE: "FLINT_SEARCH_EMBEDDINGS_PER_MINUTE",
  SEARCH_EMBEDDING_TIMEOUT_MS: "FLINT_SEARCH_EMBEDDING_TIMEOUT_MS",
  SESSION_LIFETIME_DAYS: "FLINT_SESSION_LIFETIME_DAYS",
  STORAGE_SWEEP_CRON: "FLINT_STORAGE_SWEEP_CRON",
  STREAMS_PER_USER: "FLINT_STREAMS_PER_USER",
  TRASH_PURGE_CRON: "FLINT_TRASH_PURGE_CRON",
  TRASH_RETENTION_DAYS: "FLINT_TRASH_RETENTION_DAYS",
  UPLOADS_PER_USER: "FLINT_UPLOADS_PER_USER",
} as const;

const Required = Schema.String.pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
  Schema.check(Schema.isNonEmpty({ message: "must not be empty" }))
);

const Url = Required.pipe(
  Schema.check(
    Schema.makeFilter(
      (value: string) =>
        (URL.canParse(value) && /^https?:$/u.test(new URL(value).protocol)) ||
        `must be an HTTP or HTTPS URL, got ${JSON.stringify(value)}`
    )
  )
);

const Optional = Schema.String.pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.trim())
);

const isCron = (value: string) => {
  try {
    Bun.cron.parse(value);

    return true;
  } catch {
    return false;
  }
};

const Cron = Required.pipe(
  Schema.check(
    Schema.makeFilter(
      (value: string) => isCron(value) || `Invalid cron expression: ${value}`
    )
  )
);

const wholeNumber = (minimum: number, message: string) =>
  Schema.String.pipe(
    Schema.check(
      Schema.isPattern(/^\d+$/u, { message: "must be a whole number" })
    ),
    Schema.decodeTo(
      Schema.Number.pipe(
        Schema.check(
          Schema.isBetween(
            { maximum: Number.MAX_SAFE_INTEGER, minimum },
            { message }
          )
        )
      ),
      SchemaTransformation.numberFromString
    )
  );

const Positive = wholeNumber(1, "must be at least 1");

const listed = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

const parseUsernames = (value: string) => {
  const entries = listed(value);

  if (value.trim() !== "" && entries.length === 0) {
    return "has no usernames; leave it empty to keep the first-user bootstrap";
  }

  const invalid = entries.find((entry) => {
    const name = entry.replace(/^@/u, "");

    return name.length > 40 || !giteaUsernamePattern.test(name);
  });

  return invalid === undefined
    ? entries.map((entry) => entry.replace(/^@/u, "").toLowerCase())
    : `Invalid Gitea username: ${invalid}`;
};

const Usernames = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value: string) => {
      const names = parseUsernames(value);

      return Array.isArray(names) || names;
    })
  ),
  Schema.decodeTo(
    Schema.Array(Schema.String),
    SchemaTransformation.transform({
      decode: (value: string): readonly string[] => {
        const names = parseUsernames(value);

        return Array.isArray(names) ? names : [];
      },
      encode: (names: readonly string[]) => names.join(","),
    })
  )
);

const originOf = (value: string) => {
  const url = URL.parse(value);

  return url !== null && /^https?:$/u.test(url.protocol) ? url.origin : null;
};

const Origins = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value: string) => {
      const invalid = listed(value).find((entry) => originOf(entry) === null);

      return (
        invalid === undefined ||
        `must list origins such as https://hooks.example.com, got ${JSON.stringify(invalid)}`
      );
    })
  ),
  Schema.decodeTo(
    Schema.Array(Schema.String),
    SchemaTransformation.transform({
      decode: (value: string): readonly string[] =>
        listed(value).map((entry) => originOf(entry) ?? entry),
      encode: (origins: readonly string[]) => origins.join(","),
    })
  )
);

const withDefault = <S extends Schema.Top & { readonly Encoded: string }>(
  schema: S,
  fallback: string
) => schema.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));

export const EnvSchema = Schema.Struct({
  DATABASE_URL: Required,
  FLINT_APP_URL: Url,
  FLINT_DRAFT_UPLOAD_RETENTION_DAYS: withDefault(Positive, "30"),
  FLINT_EMBEDDING_MODEL: withDefault(Required, "perplexity/pplx-embed-v1-0.6b"),
  FLINT_EMBEDDING_TIMEOUT_MS: withDefault(Positive, "30000"),
  FLINT_INSTANCE_ADMINS: withDefault(Usernames, ""),
  FLINT_MAX_UPLOAD_BYTES: withDefault(
    wholeNumber(1_048_576, "must be at least 1048576 (1 MB)"),
    "26214400"
  ),
  FLINT_SEARCH_EMBEDDINGS_PER_MINUTE: withDefault(Positive, "300"),
  FLINT_SEARCH_EMBEDDING_TIMEOUT_MS: withDefault(Positive, "1500"),
  FLINT_SESSION_LIFETIME_DAYS: withDefault(Positive, "30"),
  FLINT_STORAGE_SWEEP_CRON: withDefault(Cron, "1 0 * * 0"),
  FLINT_STREAMS_PER_USER: withDefault(Positive, "20"),
  FLINT_TRASH_PURGE_CRON: withDefault(Cron, "0 0 * * *"),
  FLINT_TRASH_RETENTION_DAYS: withDefault(Positive, "30"),
  FLINT_UPLOADS_PER_USER: withDefault(Positive, "4"),
  FLINT_WEBHOOK_PRIVATE_ORIGINS: withDefault(Origins, ""),
  GITEA_CLIENT_ID: Required,
  GITEA_CLIENT_SECRET: Required,
  GITEA_PUBLIC_URL: Url,
  GITEA_URL: Url,
  GITEA_WEBHOOK_SECRET: Required,
  OPENROUTER_API_KEY: withDefault(Optional, ""),
  OPENROUTER_API_URL: withDefault(Url, "https://openrouter.ai/api/v1"),
  S3_ACCESS_KEY_ID: Required,
  S3_BUCKET: Required,
  S3_ENDPOINT: Url,
  S3_REGION: withDefault(Required, "auto"),
  S3_SECRET_ACCESS_KEY: Required,
  TYPESAFE_API_KEY: withDefault(Optional, ""),
});

const toConfig = (env: typeof EnvSchema.Type) => ({
  appUrl: env.FLINT_APP_URL,
  databaseUrl: env.DATABASE_URL,
  draftUploadRetentionDays: env.FLINT_DRAFT_UPLOAD_RETENTION_DAYS,
  embeddingModel: env.FLINT_EMBEDDING_MODEL,
  embeddingTimeoutMs: env.FLINT_EMBEDDING_TIMEOUT_MS,
  gitea: {
    clientId: env.GITEA_CLIENT_ID,
    clientSecret: env.GITEA_CLIENT_SECRET,
    publicUrl: env.GITEA_PUBLIC_URL,
    url: env.GITEA_URL,
    webhookSecret: env.GITEA_WEBHOOK_SECRET,
  },
  instanceAdmins: env.FLINT_INSTANCE_ADMINS,
  maxUploadBytes: env.FLINT_MAX_UPLOAD_BYTES,
  openRouter: {
    apiKey: env.OPENROUTER_API_KEY,
    apiUrl: env.OPENROUTER_API_URL,
  },
  s3: {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    bucket: env.S3_BUCKET,
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  },
  searchEmbeddingTimeoutMs: env.FLINT_SEARCH_EMBEDDING_TIMEOUT_MS,
  searchEmbeddingsPerMinute: env.FLINT_SEARCH_EMBEDDINGS_PER_MINUTE,
  sessionLifetimeDays: env.FLINT_SESSION_LIFETIME_DAYS,
  storageSweepCron: env.FLINT_STORAGE_SWEEP_CRON,
  streamsPerUser: env.FLINT_STREAMS_PER_USER,
  trashPurgeCron: env.FLINT_TRASH_PURGE_CRON,
  trashRetentionDays: env.FLINT_TRASH_RETENTION_DAYS,
  typesafeApiKey: env.TYPESAFE_API_KEY,
  uploadsPerUser: env.FLINT_UPLOADS_PER_USER,
  webhookPrivateOrigins: env.FLINT_WEBHOOK_PRIVATE_ORIGINS,
});

export type AppConfig = ReturnType<typeof toConfig>;

type Environment = Readonly<Record<string, string | undefined>>;

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const decodeEnvironment = Schema.decodeUnknownResult(EnvSchema);

export const parseConfig = (
  env: Environment
): Effect.Effect<AppConfig, ConfigError> => {
  const renamed: string[] = [];

  for (const [old, current] of Object.entries(renamedVariables)) {
    if ((env[old] ?? "").trim() !== "") {
      renamed.push(`${old} was renamed to ${current}`);
    }
  }

  if (renamed.length > 0) {
    return Effect.fail(new ConfigError({ problems: renamed }));
  }

  const result = decodeEnvironment(env, { errors: "all" });

  if (result._tag === "Success") {
    return Effect.succeed(toConfig(result.success));
  }

  const problems = formatIssues(result.failure.issue).issues.map(
    ({ message, path }) => {
      const text = message === "Missing key" ? "is required" : message;

      return path === undefined || path.length === 0
        ? text
        : `${path.map(String).join(".")}: ${text}`;
    }
  );

  return Effect.fail(new ConfigError({ problems }));
};

export class Config extends Context.Service<Config, AppConfig>()(
  "flint/Config"
) {
  static readonly fromEnv = (env: Environment) =>
    Layer.effect(Config, parseConfig(env));

  static readonly layer = Layer.effect(
    Config,
    Effect.suspend(() => parseConfig(process.env))
  );
}
