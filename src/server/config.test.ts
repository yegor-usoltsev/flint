import { expect, test } from "bun:test";

import { Effect } from "effect";

import { EnvSchema, parseConfig, renamedVariables } from "~/server/config";

const required = {
  DATABASE_URL: "postgres://flint:flint@localhost:4702/flint",
  FLINT_APP_URL: "http://flint.test",
  GITEA_CLIENT_ID: "client",
  GITEA_CLIENT_SECRET: "secret",
  GITEA_PUBLIC_URL: "http://gitea-public.test",
  GITEA_URL: "http://gitea.test",
  GITEA_WEBHOOK_SECRET: "webhook",
  S3_ACCESS_KEY_ID: "key",
  S3_BUCKET: "flint",
  S3_ENDPOINT: "http://s3.test",
  S3_SECRET_ACCESS_KEY: "s3-secret",
};

const parse = (env: Record<string, string>) =>
  Effect.runSync(Effect.result(parseConfig({ ...required, ...env })));

const problems = (env: Record<string, string>) => {
  const result = parse(env);

  return result._tag === "Failure" ? result.failure.problems : [];
};

test("a variable under its old name stops startup with a message that names the new one", () => {
  for (const [old, current] of Object.entries(renamedVariables)) {
    expect(problems({ [old]: "1" })).toEqual([
      `${old} was renamed to ${current}`,
    ]);
  }

  expect(problems({ APP_URL: "", JEV_API_KEY: " " })).toEqual([]);
});

test("defaults apply when optional variables are absent", () => {
  const result = parse({});

  expect(result._tag).toBe("Success");
  expect(result._tag === "Success" ? result.success : undefined).toMatchObject({
    draftUploadRetentionDays: 30,
    embeddingModel: "perplexity/pplx-embed-v1-0.6b",
    embeddingTimeoutMs: 30_000,
    instanceAdmins: [],
    maxUploadBytes: 26_214_400,
    openRouter: { apiKey: "", apiUrl: "https://openrouter.ai/api/v1" },
    s3: { region: "auto" },
    searchEmbeddingTimeoutMs: 1500,
    searchEmbeddingsPerMinute: 300,
    sessionLifetimeDays: 30,
    storageSweepCron: "1 0 * * 0",
    streamsPerUser: 20,
    trashPurgeCron: "0 0 * * *",
    trashRetentionDays: 30,
    typesafeApiKey: "",
    uploadsPerUser: 4,
    webhookPrivateOrigins: [],
  });
});

test("every variable is documented with its default and has the prefix of its owner", async () => {
  const names = Object.keys(EnvSchema.fields);
  const guide = await Bun.file("docs/self-hosting.md").text();
  const example = await Bun.file(".env.example").text();

  const rows = [
    ...guide.matchAll(/^\| (?<names>`[A-Z][^|]*`) \| (?<fallback>[^|]+) \|/gmu),
  ].flatMap(({ groups }) =>
    [...(groups?.["names"] ?? "").matchAll(/`(?<name>\w+)`/gu)].map(
      (match) => ({
        fallback: /^`(?<value>[^`]+)`/u.exec(groups?.["fallback"] ?? "")
          ?.groups?.["value"],
        name: match.groups?.["name"] ?? "",
      })
    )
  );

  const examples = [
    ...example.matchAll(/^(?<off># )?(?<name>[A-Z]\w+)=(?<value>.*)$/gmu),
  ].map(({ groups }) => ({
    fallback:
      groups?.["off"] === undefined || groups["value"] === ""
        ? undefined
        : groups["value"],
    name: groups?.["name"] ?? "",
  }));

  expect(rows.map(({ name }) => name).toSorted()).toEqual(
    [...names, "PORT"].toSorted()
  );
  expect(
    names.filter((name) => !examples.some((entry) => entry.name === name))
  ).toEqual([]);

  for (const listed of [rows, examples]) {
    const defaults = listed.flatMap(({ fallback, name }) =>
      fallback === undefined ? [] : [[name, fallback] as const]
    );

    expect(parse(Object.fromEntries(defaults))).toEqual(parse({}));
  }

  expect(
    names.filter(
      (name) =>
        name !== "DATABASE_URL" &&
        !/^(?:FLINT|GITEA|OPENROUTER|S3|TYPESAFE)_/u.test(name)
    )
  ).toEqual([]);
});

test("every invalid or missing variable is reported by name in one error", () => {
  const result = Effect.runSync(
    Effect.result(
      parseConfig({
        FLINT_APP_URL: "not a url",
        GITEA_PUBLIC_URL: "mailto:admin@example.com",
        FLINT_MAX_UPLOAD_BYTES: "1000",
        FLINT_STORAGE_SWEEP_CRON: "every day",
        FLINT_UPLOADS_PER_USER: "0",
      })
    )
  );

  expect(result._tag === "Failure" ? result.failure.message : "").toBe(
    [
      "Invalid configuration:",
      "- DATABASE_URL: is required",
      '- FLINT_APP_URL: must be an HTTP or HTTPS URL, got "not a url"',
      "- FLINT_MAX_UPLOAD_BYTES: must be at least 1048576 (1 MB)",
      "- FLINT_STORAGE_SWEEP_CRON: Invalid cron expression: every day",
      "- FLINT_UPLOADS_PER_USER: must be at least 1",
      "- GITEA_CLIENT_ID: is required",
      "- GITEA_CLIENT_SECRET: is required",
      '- GITEA_PUBLIC_URL: must be an HTTP or HTTPS URL, got "mailto:admin@example.com"',
      "- GITEA_URL: is required",
      "- GITEA_WEBHOOK_SECRET: is required",
      "- S3_ACCESS_KEY_ID: is required",
      "- S3_BUCKET: is required",
      "- S3_ENDPOINT: is required",
      "- S3_SECRET_ACCESS_KEY: is required",
    ].join("\n")
  );
});

test("cron schedules must parse", () => {
  expect(problems({ FLINT_TRASH_PURGE_CRON: "0 0 * * *" })).toEqual([]);
  expect(problems({ FLINT_TRASH_PURGE_CRON: "@daily" })).toEqual([]);
  expect(problems({ FLINT_STORAGE_SWEEP_CRON: "0 0 * * 7" })).toEqual([]);
  expect(problems({ FLINT_TRASH_PURGE_CRON: "61 * * * *" })).toEqual([
    "FLINT_TRASH_PURGE_CRON: Invalid cron expression: 61 * * * *",
  ]);
});

test("numbers must be whole and positive", () => {
  expect(problems({ FLINT_STREAMS_PER_USER: "2.5" })).toEqual([
    "FLINT_STREAMS_PER_USER: must be a whole number",
  ]);
  expect(problems({ FLINT_STREAMS_PER_USER: "-1" })).toEqual([
    "FLINT_STREAMS_PER_USER: must be a whole number",
  ]);
});

test("FLINT_WEBHOOK_PRIVATE_ORIGINS takes origins and drops their paths", () => {
  const origins = parse({
    FLINT_WEBHOOK_PRIVATE_ORIGINS:
      "http://hooks.test:8080/, https://N8N.test/x,",
  });

  expect(
    origins._tag === "Success" ? origins.success.webhookPrivateOrigins : []
  ).toEqual(["http://hooks.test:8080", "https://n8n.test"]);

  for (const value of ["hooks.test:8080", "*", "mailto:hooks@example.test"]) {
    expect(problems({ FLINT_WEBHOOK_PRIVATE_ORIGINS: value })).toEqual([
      `FLINT_WEBHOOK_PRIVATE_ORIGINS: must list origins such as https://hooks.example.com, got "${value}"`,
    ]);
  }
});

test("FLINT_INSTANCE_ADMINS takes Gitea usernames and refuses anything else, a lone @ included", () => {
  const admins = parse({ FLINT_INSTANCE_ADMINS: " alice, @Bob ," });

  expect(
    admins._tag === "Success" ? admins.success.instanceAdmins : []
  ).toEqual(["alice", "bob"]);
  expect(problems({ FLINT_INSTANCE_ADMINS: "" })).toEqual([]);

  for (const value of [
    "@",
    "alice, @",
    "..",
    "-x",
    ",,,",
    "alice-",
    "alice..bob",
    "\u212Aelvin",
    "a".repeat(41),
  ]) {
    expect(problems({ FLINT_INSTANCE_ADMINS: value })).toHaveLength(1);
  }

  expect(problems({ FLINT_INSTANCE_ADMINS: "alice, @" })).toEqual([
    "FLINT_INSTANCE_ADMINS: Invalid Gitea username: @",
  ]);
  expect(problems({ FLINT_INSTANCE_ADMINS: ",,," })).toEqual([
    "FLINT_INSTANCE_ADMINS: has no usernames; leave it empty to keep the first-user bootstrap",
  ]);
});
