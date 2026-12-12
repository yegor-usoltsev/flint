import {
  Context,
  Effect,
  FiberSet,
  Layer,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { HttpClientRequest } from "effect/http";
import type { HttpClient } from "effect/http";

import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";
import type { SqlError } from "~/server/db/db";
import {
  isTransient,
  requireOk,
  sendJson,
  UpstreamError,
} from "~/server/integrations/http";

const dimensions = 1024;
const maxChars = 8000;
const batchSize = 32;
const refreshConcurrency = 4;

export type EmbeddedKind = "issue" | "wiki";

const EmbeddingsSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      embedding: Schema.Array(Schema.Number),
      index: Schema.Number,
    })
  ),
});

const decodeEmbeddings = Schema.decodeUnknownEffect(EmbeddingsSchema);

export const toVector = (embedding: readonly number[]) =>
  `[${embedding.join(",")}]`;

const backoff = Schedule.exponential("500 millis", 4);

interface Source {
  readonly id: string;
  readonly text: string;
}

export interface EmbedOptions {
  readonly retry?: boolean;
  readonly timeoutMs?: number;
}

export interface EmbeddingsService {
  readonly backfill: Effect.Effect<number, SqlError | UpstreamError>;
  readonly embed: (
    texts: readonly string[],
    options?: EmbedOptions
  ) => Effect.Effect<number[][], UpstreamError>;
  readonly enabled: () => boolean;
  readonly refreshLater: (
    kind: EmbeddedKind,
    id: string
  ) => Effect.Effect<void>;
  readonly settle: Effect.Effect<void>;
}

export class Embeddings extends Context.Service<
  Embeddings,
  EmbeddingsService
>()("flint/Embeddings") {
  static readonly refreshLater = (kind: EmbeddedKind, id: string) =>
    Effect.flatMap(Embeddings, (embeddings) =>
      embeddings.refreshLater(kind, id)
    );
}

const textOf = {
  issue: sql`title || E'\\n\\n' || description_md`,
  wiki: sql`title || E'\\n\\n' || body_md`,
};

const tableOf = { issue: sql`issues`, wiki: sql`wiki_pages` };

export const EmbeddingsLayer = Layer.effect(
  Embeddings,
  Effect.gen(function* () {
    const config = yield* Config;
    const db = yield* Db;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtime(fibers)<HttpClient.HttpClient>();
    const refreshing = yield* Semaphore.make(refreshConcurrency);
    const client = yield* Effect.context<HttpClient.HttpClient>();

    yield* Effect.addFinalizer(() =>
      FiberSet.awaitEmpty(fibers).pipe(
        Effect.timeout("5 seconds"),
        Effect.ignore
      )
    );

    const url = () => {
      let base = config.openRouter.apiUrl;

      while (base.endsWith("/")) {
        base = base.slice(0, -1);
      }

      return `${base}/embeddings`;
    };

    const hashOf = (text: string) =>
      new Bun.CryptoHasher("sha256")
        .update(`${config.embeddingModel}\n${text}`)
        .digest("hex");

    const embedOnce = (texts: readonly string[], timeoutMs: number) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.post(url()).pipe(
          HttpClientRequest.bearerToken(config.openRouter.apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            dimensions,
            input: texts.map((text) => text.slice(0, maxChars)),
            model: config.embeddingModel,
          })
        );

        const response = yield* sendJson("OpenRouter", request, timeoutMs);
        const body = yield* requireOk("OpenRouter", response);

        const { data } = yield* decodeEmbeddings(body).pipe(
          Effect.mapError(
            (cause) =>
              new UpstreamError({
                cause,
                message: "OpenRouter returned an unexpected body",
                status: response.status,
              })
          )
        );

        const wrong = data.find(
          ({ embedding }) => embedding.length !== dimensions
        );

        if (wrong !== undefined) {
          return yield* new UpstreamError({
            message: `Embedding model ${config.embeddingModel} returned ${wrong.embedding.length} dimensions; Flint needs ${dimensions}`,
            status: response.status,
          });
        }

        const sorted = data.toSorted((a, b) => a.index - b.index);

        if (
          sorted.length !== texts.length ||
          sorted.some(({ index }, position) => index !== position)
        ) {
          return yield* new UpstreamError({
            message:
              "OpenRouter returned embeddings that do not match the input",
            status: response.status,
          });
        }

        return sorted.map(({ embedding }) => [...embedding]);
      });

    const embed = (texts: readonly string[], options?: EmbedOptions) => {
      const once = embedOnce(
        texts,
        options?.timeoutMs ?? config.embeddingTimeoutMs
      );

      return (
        options?.retry === false
          ? once
          : Effect.retry(once, {
              schedule: backoff,
              times: 3,
              while: isTransient,
            })
      ).pipe(Effect.provideContext(client));
    };

    const store = (kind: EmbeddedKind, rows: readonly Source[]) =>
      Effect.gen(function* () {
        const vectors = yield* embed(rows.map(({ text }) => text));

        yield* Effect.forEach(
          rows,
          (row, index) => db`
            update ${tableOf[kind]} set
              embedding = ${toVector(vectors[index] ?? [])}::vector,
              embedding_model = ${config.embeddingModel},
              embedding_hash = ${hashOf(row.text)}
            where id = ${row.id} and ${textOf[kind]} = ${row.text}
          `,
          { concurrency: refreshConcurrency, discard: true }
        );
      });

    const staleRows = (kind: EmbeddedKind, after: string | null, id?: string) =>
      db<Source>`
        select id, ${textOf[kind]} as text from ${tableOf[kind]}
        where deleted_at is null
          and (${id ?? null}::uuid is null or id = ${id ?? null}::uuid)
          and (${after}::uuid is null or id > ${after}::uuid)
          and embedding_hash is distinct from encode(sha256(convert_to(
            ${config.embeddingModel} || E'\\n' || ${textOf[kind]}, 'UTF8'
          )), 'hex')
        order by id
        limit ${batchSize}
      `;

    const refresh = (kind: EmbeddedKind, id: string) =>
      staleRows(kind, null, id).pipe(
        Effect.flatMap((rows) =>
          rows.length === 0 ? Effect.void : store(kind, rows)
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Embedding refresh failed", { cause, id, kind })
        )
      );

    const backfillKind = (kind: EmbeddedKind) =>
      Effect.gen(function* () {
        let after: string | null = null;
        let count = 0;

        for (;;) {
          const rows: readonly Source[] = yield* staleRows(kind, after);
          const last = rows.at(-1);

          if (last === undefined) {
            return count;
          }

          yield* store(kind, rows);
          count += rows.length;
          after = last.id;
        }
      });

    const enabled = () => config.openRouter.apiKey !== "";

    return Embeddings.of({
      backfill: Effect.suspend(() =>
        enabled()
          ? Effect.map(
              Effect.all([backfillKind("issue"), backfillKind("wiki")]),
              ([issues, pages]) => issues + pages
            )
          : Effect.succeed(0)
      ),
      embed,
      enabled,
      refreshLater: (kind, id) =>
        Effect.sync(() => {
          if (enabled()) {
            run(refreshing.withPermit(refresh(kind, id)));
          }
        }),
      settle: FiberSet.awaitEmpty(fibers),
    });
  })
);
