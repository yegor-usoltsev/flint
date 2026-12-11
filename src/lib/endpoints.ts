import type { Attachment } from "~/lib/api-types";

type QueryValue = boolean | number | string | (number | string)[] | undefined;

type QueryMap = Partial<Record<string, QueryValue>>;

export { maxIssueLimit, totalCountHeader } from "~/contract/issues";

export interface Endpoints {
  "DELETE /attachments/:attachmentId": { response: undefined };
  "GET /issues/:issueKey/attachments": { response: Attachment[] };
  "GET /wiki/:pageId/attachments": { response: Attachment[] };
  "POST /issues/:issueKey/attachments": {
    body: FormData;
    response: Attachment;
  };
  "POST /projects/:key/attachments": { body: FormData; response: Attachment };
  "POST /wiki/:pageId/attachments": { body: FormData; response: Attachment };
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
