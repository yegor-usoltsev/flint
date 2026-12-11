import { realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { Schema, SchemaTransformation, Struct } from "effect";

import {
  GiteaEnvSchema,
  giteaClient,
  parse,
  Required,
  Url,
} from "./gitea-client";

const appName = "Flint";
const envPath = path.join(import.meta.dir, "../.env.local");

export const upsertEnv = (content: string, values: Record<string, string>) => {
  const pending = new Map(Object.entries(values));

  const lines = content
    .split("\n")
    .filter((line, index, all) => line !== "" || index < all.length - 1)
    .map((line) => {
      const key = line.slice(0, line.indexOf("="));
      const value = pending.get(key);

      if (value === undefined) {
        return line;
      }

      pending.delete(key);

      return `${key}=${value}`;
    });

  for (const [key, value] of pending) {
    lines.push(`${key}=${value}`);
  }

  return `${lines.join("\n")}\n`;
};

export const writeEnv = async (
  file: string,
  values: Record<string, string>
) => {
  const target = await realpath(file).catch(() => file);
  const current = Bun.file(target);
  const content = (await current.exists()) ? await current.text() : "";
  const temporary = `${target}.${process.pid}.tmp`;

  await rm(temporary, { force: true });
  await writeFile(temporary, upsertEnv(content, values), { mode: 0o600 });
  await rename(temporary, target);
};

const EnvSchema = Schema.Struct({
  ...GiteaEnvSchema.fields,
  FLINT_APP_URL: Url,
  GITEA_CLIENT_ID: Schema.optional(Schema.String),
  GITEA_CLIENT_SECRET: Schema.optional(
    Schema.String.pipe(
      Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
      Schema.check(Schema.isNonEmpty())
    )
  ),
  GITEA_WEBHOOK_SECRET: Required,
  GITEA_WEBHOOK_URL: Schema.optional(Url),
});

const AppSchema = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.String,
  id: Schema.Number,
  name: Schema.String,
  redirect_uris: Schema.Array(Schema.String),
});

const HookSchema = Schema.Struct({
  config: Schema.Struct({ url: Schema.String }),
  id: Schema.Number,
});

const webhookEvents = ["push", "create", "delete", "pull_request", "status"];

const bootstrap = async () => {
  const env = parse(EnvSchema, process.env);
  const redirectUri = new URL("/api/auth/callback", env.FLINT_APP_URL).href;

  const api = giteaClient(env);

  const webhookUrl =
    env.GITEA_WEBHOOK_URL ??
    new URL("/api/webhooks/gitea", env.FLINT_APP_URL).href;

  const hooks = await api(Schema.Array(HookSchema), "/admin/hooks?type=system");
  const hook = hooks.find((candidate) => candidate.config.url === webhookUrl);

  const hookOptions = {
    active: true,
    config: {
      content_type: "json",
      is_system_webhook: "true",
      secret: env.GITEA_WEBHOOK_SECRET,
      url: webhookUrl,
    },
    events: webhookEvents,
  };

  await (hook === undefined
    ? api(HookSchema, "/admin/hooks", {
        body: JSON.stringify({ ...hookOptions, type: "gitea" }),
        method: "POST",
      })
    : api(HookSchema, `/admin/hooks/${hook.id}`, {
        body: JSON.stringify(hookOptions),
        method: "PATCH",
      }));
  console.log(
    `${hook === undefined ? "Created" : "Updated"} the Gitea system webhook for ${webhookUrl}`
  );

  const legacyWebhook = new URL(webhookUrl);

  if (legacyWebhook.hostname === "host-relay") {
    legacyWebhook.hostname = "app";

    await Promise.all(
      hooks
        .filter((candidate) => candidate.config.url === legacyWebhook.href)
        .map(async (stale) => {
          await api(Schema.Null, `/admin/hooks/${stale.id}`, {
            method: "DELETE",
          });
        })
    );
  }

  const apps = await api(
    Schema.Array(AppSchema.mapFields(Struct.omit(["client_secret"]))),
    "/user/applications/oauth2"
  );

  const existing = apps.find((app) => app.name === appName);

  if (
    existing !== undefined &&
    existing.client_id === env.GITEA_CLIENT_ID &&
    env.GITEA_CLIENT_SECRET !== undefined &&
    existing.redirect_uris.join(",") === redirectUri
  ) {
    await writeEnv(envPath, {
      GITEA_CLIENT_ID: existing.client_id,
      GITEA_CLIENT_SECRET: env.GITEA_CLIENT_SECRET,
    });
    console.log(`Gitea OAuth app ${appName} is up to date`);

    return;
  }

  if (existing) {
    await api(Schema.Null, `/user/applications/oauth2/${existing.id}`, {
      method: "DELETE",
    });
  }

  const created = await api(AppSchema, "/user/applications/oauth2", {
    body: JSON.stringify({
      confidential_client: true,
      name: appName,
      redirect_uris: [redirectUri],
    }),
    method: "POST",
  });

  await writeEnv(envPath, {
    GITEA_CLIENT_ID: created.client_id,
    GITEA_CLIENT_SECRET: created.client_secret,
  });
  console.log(`Created Gitea OAuth app ${appName}; wrote ${envPath}`);
};

if (import.meta.main) {
  await bootstrap();
}
