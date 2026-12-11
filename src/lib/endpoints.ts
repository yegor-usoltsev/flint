// oxlint-disable-next-line sonarjs/no-wildcard-import -- Valibot documents `import * as v`.
import type * as v from "valibot";

import type {
  Attachment,
  Comment,
  JevTriage,
  SearchResults,
  Trash,
  WikiPage,
  WikiPageSummary,
  WikiRevision,
  WikiRevisionSummary,
} from "~/lib/api-types";
import type {
  CreateCommentSchema,
  UpdateCommentSchema,
} from "~/server/comments.server";
import type { TriageSchema } from "~/server/jev.server";
import type {
  MovePageSchema,
  PatchPageSchema,
  PutPageSchema,
} from "~/server/wiki.server";

type In<Schema extends v.GenericSchema> = v.InferInput<Schema>;

type QueryValue = boolean | number | string | (number | string)[] | undefined;

type QueryMap = Partial<Record<string, QueryValue>>;

export { maxIssueLimit, totalCountHeader } from "~/contract/issues";

export interface SearchQuery {
  limit?: number;
  mode?: "fts" | "hybrid";
  q: string;
  type?: "all" | "issues" | "wiki";
}

export interface Endpoints {
  "DELETE /attachments/:attachmentId": { response: undefined };
  "DELETE /comments/:commentId": { response: undefined };
  "DELETE /trash/issues/:issueKey": { response: undefined };
  "DELETE /trash/wiki/:pageId": { response: undefined };
  "DELETE /wiki/:pageId": { response: undefined };
  "DELETE /workspaces/:slug/wiki/*": { response: undefined };
  "GET /comments/:commentId": { response: Comment };
  "GET /issues/:issueKey/attachments": { response: Attachment[] };
  "GET /issues/:issueKey/comments": { response: Comment[] };
  "GET /wiki/:pageId": { response: WikiPage };
  "GET /wiki/:pageId/attachments": { response: Attachment[] };
  "GET /wiki/:pageId/revisions": { response: WikiRevisionSummary[] };
  "GET /wiki/:pageId/revisions/:revision": { response: WikiRevision };
  "GET /workspaces/:slug/search": {
    query: SearchQuery;
    response: SearchResults;
  };
  "GET /workspaces/:slug/trash": { response: Trash };
  "GET /workspaces/:slug/wiki": {
    query: { prefix?: string };
    response: WikiPageSummary[];
  };
  "GET /workspaces/:slug/wiki/*": { response: WikiPage };
  "PATCH /comments/:commentId": {
    body: In<typeof UpdateCommentSchema>;
    response: Comment;
  };
  "PATCH /workspaces/:slug/wiki/*": {
    body: In<typeof PatchPageSchema>;
    response: WikiPage;
  };
  "POST /issues/:issueKey/attachments": {
    body: FormData;
    response: Attachment;
  };
  "POST /issues/:issueKey/comments": {
    body: In<typeof CreateCommentSchema>;
    response: Comment;
  };
  "POST /projects/:key/attachments": { body: FormData; response: Attachment };
  "POST /projects/:key/triage": {
    body: In<typeof TriageSchema>;
    response: JevTriage;
  };
  "POST /wiki/:pageId/attachments": { body: FormData; response: Attachment };
  "POST /wiki/:pageId/move": {
    body: In<typeof MovePageSchema>;
    response: WikiPage;
  };
  "POST /wiki/:pageId/restore": { response: WikiPage };
  "POST /wiki/:pageId/revisions/:revision/restore": { response: WikiPage };
  "PUT /workspaces/:slug/wiki/*": {
    body: In<typeof PutPageSchema>;
    response: WikiPage;
  };
}

export type Endpoint = keyof Endpoints;

type PathOf<E extends Endpoint> = E extends `${string} ${infer Path}`
  ? Path
  : never;

type ParamNames<Path extends string> =
  Path extends `${infer Head}/${infer Tail}`
    ? ParamNames<Head> | ParamNames<Tail>
    : Path extends `:${infer Name}`
      ? Name
      : Path extends "*"
        ? "_splat"
        : never;

export type Params<E extends Endpoint> = Record<ParamNames<PathOf<E>>, string>;

export type Body<E extends Endpoint> = Endpoints[E] extends {
  body: infer Value;
}
  ? Value
  : undefined;

export type Query<E extends Endpoint> = Endpoints[E] extends {
  query: infer Value extends object;
}
  ? Value
  : undefined;

export type ResponseOf<E extends Endpoint> = Endpoints[E]["response"];

export type RequestOptions<E extends Endpoint> = (ParamNames<
  PathOf<E>
> extends never
  ? { params?: undefined }
  : { params: Params<E> }) &
  (Body<E> extends undefined ? { body?: undefined } : { body: Body<E> }) &
  (Query<E> extends undefined ? { query?: undefined } : { query?: Query<E> });

const encodeSegment = (value: string) => {
  if (value === "." || value === "..") {
    throw new Error(`“${value}” cannot be part of a request path`);
  }

  return encodeURIComponent(value);
};

export const endpointPath = (
  endpoint: Endpoint,
  params?: Record<string, string>,
  // oxlint-disable-next-line anti-slop/no-object-parameters -- Query types are interfaces, which lack the index signature of `QueryMap`.
  query: object = {}
) => {
  const pattern = endpoint.slice(endpoint.indexOf(" ") + 1);

  const path = pattern
    .split("/")
    .map((segment) => {
      if (segment === "*") {
        return (params?.["_splat"] ?? "")
          .split("/")
          .map(encodeSegment)
          .join("/");
      }

      return segment.startsWith(":")
        ? encodeSegment(params?.[segment.slice(1)] ?? "")
        : segment;
    })
    .join("/");

  const search = new URLSearchParams();

  // SAFETY: every query type in `Endpoints` holds only `QueryValue` fields.
  for (const [name, value] of Object.entries(query as QueryMap)) {
    for (const item of [value].flat()) {
      if (item !== undefined) {
        search.append(name, String(item));
      }
    }
  }

  const suffix = search.size === 0 ? "" : `?${search.toString()}`;

  return {
    method: endpoint.slice(0, endpoint.indexOf(" ")),
    path: path + suffix,
  };
};
