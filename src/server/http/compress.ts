const compressAbove = 1024;

const acceptsGzip = (request: Request) =>
  (request.headers.get("accept-encoding") ?? "").split(",").some((part) => {
    const [name = "", ...params] = part
      .split(";")
      .map((item) => item.trim().toLowerCase());

    return (
      name === "gzip" && !params.some((param) => /^q=0(?:\.0*)?$/u.test(param))
    );
  });

export const finishResponse = async (request: Request, response: Response) => {
  const headers = new Headers(response.headers);

  headers.set("Cache-Control", "no-store");

  const json =
    headers.get("content-type")?.startsWith("application/json") === true;

  if (!json || response.status === 204 || response.body === null) {
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  const body = await response.bytes();

  if (!acceptsGzip(request) || body.length < compressAbove) {
    return new Response(body, { headers, status: response.status });
  }

  headers.set("Content-Encoding", "gzip");
  headers.delete("Content-Length");
  headers.append("Vary", "Accept-Encoding");

  return new Response(Bun.gzipSync(body), { headers, status: response.status });
};
