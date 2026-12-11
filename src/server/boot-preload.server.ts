import { HttpApiClient } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { slugProblem } from "~/lib/workspace";

const urls = HttpApiClient.urlBuilder(FlintApi);

const preload = (url: string) => `<${url}>; rel=preload; as=fetch; crossorigin`;

export const bootPreloads = (pathname: string) => {
  const slug = pathname.split("/")[1] ?? "";
  const me = preload(urls.me.get());

  if (slug === "") {
    return me;
  }

  if (slugProblem(slug) !== null) {
    return null;
  }

  const params = { slug };

  return [
    me,
    preload(urls.projects.list({ params, query: { counts: false } })),
    preload(urls.labels.list({ params, query: { counts: false } })),
    preload(urls.members.list({ params })),
  ].join(", ");
};
