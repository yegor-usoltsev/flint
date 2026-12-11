import { Config } from "~/server/config";
import { appRuntime } from "~/server/runtime";

const config = appRuntime().runSync(Config);

const field = <Value>(get: () => Value, set: (value: Value) => void) => ({
  enumerable: true,
  get,
  set,
});

const readOnly = <Value>(get: () => Value) => ({ enumerable: true, get });

interface Env {
  APP_URL: string;
  DATABASE_URL: string;
  DRAFT_UPLOAD_RETENTION_DAYS: number;
  EMBEDDING_API_KEY: string;
  EMBEDDING_API_URL: string;
  EMBEDDING_MODEL: string;
  EMBEDDING_TIMEOUT_MS: number;
  GITEA_CLIENT_ID: string;
  GITEA_CLIENT_SECRET: string;
  GITEA_PUBLIC_URL: string;
  GITEA_URL: string;
  GITEA_WEBHOOK_SECRET: string;
  INSTANCE_ADMINS: string[];
  JEV_API_KEY: string;
  MAX_UPLOAD_BYTES: number;
  S3_ACCESS_KEY_ID: string;
  S3_BUCKET: string;
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_SECRET_ACCESS_KEY: string;
  SEARCH_EMBEDDING_TIMEOUT_MS: number;
  SEARCH_EMBEDDINGS_PER_MINUTE: number;
  SESSION_LIFETIME_DAYS: number;
  STORAGE_SWEEP_CRON: string;
  STREAMS_PER_USER: number;
  TRASH_PURGE_CRON: string;
  TRASH_RETENTION_DAYS: number;
  UPLOADS_PER_USER: number;
}

const openRouter = { ...config.openRouter };

config.openRouter = openRouter;

// SAFETY: every Env key gets a property descriptor below.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See the SAFETY note.
export const env = Object.defineProperties({} as Env, {
  APP_URL: field(
    () => config.appUrl,
    (value) => {
      config.appUrl = value;
    }
  ),
  DATABASE_URL: readOnly(() => config.databaseUrl),
  DRAFT_UPLOAD_RETENTION_DAYS: readOnly(() => config.draftUploadRetentionDays),
  EMBEDDING_API_KEY: field(
    () => openRouter.apiKey,
    (value) => {
      openRouter.apiKey = value;
    }
  ),
  EMBEDDING_API_URL: field(
    () => openRouter.apiUrl,
    (value) => {
      openRouter.apiUrl = value;
    }
  ),
  EMBEDDING_MODEL: readOnly(() => config.embeddingModel),
  EMBEDDING_TIMEOUT_MS: readOnly(() => config.embeddingTimeoutMs),
  GITEA_CLIENT_ID: readOnly(() => config.gitea.clientId),
  GITEA_CLIENT_SECRET: readOnly(() => config.gitea.clientSecret),
  GITEA_PUBLIC_URL: readOnly(() => config.gitea.publicUrl),
  GITEA_URL: readOnly(() => config.gitea.url),
  GITEA_WEBHOOK_SECRET: readOnly(() => config.gitea.webhookSecret),
  INSTANCE_ADMINS: field(
    () => [...config.instanceAdmins],
    (value: string[]) => {
      config.instanceAdmins = value;
    }
  ),
  JEV_API_KEY: field(
    () => config.typesafeApiKey,
    (value) => {
      config.typesafeApiKey = value;
    }
  ),
  MAX_UPLOAD_BYTES: field(
    () => config.maxUploadBytes,
    (value) => {
      config.maxUploadBytes = value;
    }
  ),
  S3_ACCESS_KEY_ID: readOnly(() => config.s3.accessKeyId),
  S3_BUCKET: readOnly(() => config.s3.bucket),
  S3_ENDPOINT: readOnly(() => config.s3.endpoint),
  S3_REGION: readOnly(() => config.s3.region),
  S3_SECRET_ACCESS_KEY: readOnly(() => config.s3.secretAccessKey),
  SEARCH_EMBEDDING_TIMEOUT_MS: readOnly(() => config.searchEmbeddingTimeoutMs),
  SEARCH_EMBEDDINGS_PER_MINUTE: field(
    () => config.searchEmbeddingsPerMinute,
    (value) => {
      config.searchEmbeddingsPerMinute = value;
    }
  ),
  SESSION_LIFETIME_DAYS: readOnly(() => config.sessionLifetimeDays),
  STORAGE_SWEEP_CRON: readOnly(() => config.storageSweepCron),
  STREAMS_PER_USER: field(
    () => config.streamsPerUser,
    (value) => {
      config.streamsPerUser = value;
    }
  ),
  TRASH_PURGE_CRON: readOnly(() => config.trashPurgeCron),
  TRASH_RETENTION_DAYS: readOnly(() => config.trashRetentionDays),
  UPLOADS_PER_USER: field(
    () => config.uploadsPerUser,
    (value) => {
      config.uploadsPerUser = value;
    }
  ),
});
