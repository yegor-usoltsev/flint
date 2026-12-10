import { Config } from "~/server/config";
import { appRuntime } from "~/server/runtime";

const config = appRuntime().runSync(Config);

export const env = {
  APP_URL: config.appUrl,
  DATABASE_URL: config.databaseUrl,
  DRAFT_UPLOAD_RETENTION_DAYS: config.draftUploadRetentionDays,
  EMBEDDING_API_KEY: config.openRouter.apiKey,
  EMBEDDING_API_URL: config.openRouter.apiUrl,
  EMBEDDING_MODEL: config.embeddingModel,
  EMBEDDING_TIMEOUT_MS: config.embeddingTimeoutMs,
  GITEA_CLIENT_ID: config.gitea.clientId,
  GITEA_CLIENT_SECRET: config.gitea.clientSecret,
  GITEA_PUBLIC_URL: config.gitea.publicUrl,
  GITEA_URL: config.gitea.url,
  GITEA_WEBHOOK_SECRET: config.gitea.webhookSecret,
  INSTANCE_ADMINS: [...config.instanceAdmins],
  JEV_API_KEY: config.typesafeApiKey,
  MAX_UPLOAD_BYTES: config.maxUploadBytes,
  S3_ACCESS_KEY_ID: config.s3.accessKeyId,
  S3_BUCKET: config.s3.bucket,
  S3_ENDPOINT: config.s3.endpoint,
  S3_REGION: config.s3.region,
  S3_SECRET_ACCESS_KEY: config.s3.secretAccessKey,
  SEARCH_EMBEDDING_TIMEOUT_MS: config.searchEmbeddingTimeoutMs,
  SEARCH_EMBEDDINGS_PER_MINUTE: config.searchEmbeddingsPerMinute,
  SESSION_LIFETIME_DAYS: config.sessionLifetimeDays,
  STORAGE_SWEEP_CRON: config.storageSweepCron,
  STREAMS_PER_USER: config.streamsPerUser,
  TRASH_PURGE_CRON: config.trashPurgeCron,
  TRASH_RETENTION_DAYS: config.trashRetentionDays,
  UPLOADS_PER_USER: config.uploadsPerUser,
};
