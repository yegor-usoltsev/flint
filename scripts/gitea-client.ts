import { Schema } from "effect";

export const parse = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- It parses an API response or the environment.
  input: unknown
): S["Type"] => Schema.decodeUnknownSync(schema)(input);

export const Required = Schema.String.pipe(Schema.check(Schema.isNonEmpty()));

export const Url = Required.pipe(
  Schema.check(
    Schema.makeFilter((value: string) => URL.canParse(value), {
      message: "must be a URL",
    })
  )
);

export const GiteaEnvSchema = Schema.Struct({
  GITEA_ADMIN_PASSWORD: Schema.optional(Required),
  GITEA_ADMIN_TOKEN: Schema.optional(Required),
  GITEA_ADMIN_USER: Schema.optional(Required),
  GITEA_URL: Url,
});

export const giteaClient = (env: typeof GiteaEnvSchema.Type) => {
  const basic = btoa(
    [env.GITEA_ADMIN_USER ?? "", env.GITEA_ADMIN_PASSWORD ?? ""].join(":")
  );

  const authorization =
    env.GITEA_ADMIN_TOKEN === undefined
      ? `Basic ${basic}`
      : `token ${env.GITEA_ADMIN_TOKEN}`;

  return async <S extends Schema.ConstraintDecoder<unknown>>(
    schema: S,
    endpoint: string,
    init: RequestInit = {}
  ) => {
    const response = await fetch(new URL(`/api/v1${endpoint}`, env.GITEA_URL), {
      ...init,
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Gitea ${init.method ?? "GET"} ${endpoint}: ${response.status} ${await response.text()}`
      );
    }

    return parse(
      schema,
      response.status === 204 ? null : await response.json()
    );
  };
};
