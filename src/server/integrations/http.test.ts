import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { Effect } from "effect";
import type { Duration } from "effect";
import { FetchHttpClient, HttpClientRequest } from "effect/http";

import { isTransient, sendJson } from "~/server/integrations/http";

afterEach(() => {
  mock.restore();
});

const stubFetch = (answer: () => Response | Promise<Response>) => {
  const calls = { count: 0 };

  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        calls.count += 1;

        return await answer();
      },
      { preconnect: fetch.preconnect }
    )
  );

  return calls;
};

const send = async (timeout: Duration.Input = "5 seconds") =>
  await Effect.runPromise(
    Effect.flip(
      sendJson(
        "Upstream",
        HttpClientRequest.get("https://upstream.test/x"),
        timeout
      )
    ).pipe(Effect.provide(FetchHttpClient.layer))
  );

const sendOk = async () =>
  await Effect.runPromise(
    sendJson(
      "Upstream",
      HttpClientRequest.get("https://upstream.test/x"),
      "5 seconds"
    ).pipe(Effect.provide(FetchHttpClient.layer))
  );

test("a 200 whose body is not JSON fails with its status, which is not transient", async () => {
  stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));

  const error = await send();

  expect(error.status).toBe(200);
  expect(error.message).toBe("Upstream returned a body that is not JSON");
  expect(isTransient(error)).toBe(false);
});

test("a connection that breaks while the body is read stays transient", async () => {
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          pull: (controller) => {
            controller.error(new Error("reset"));
          },
        }),
        { status: 200 }
      )
  );

  const error = await send();

  expect(error.status).toBeNull();
  expect(isTransient(error)).toBe(true);
});

test("a request that fails or outlasts its timeout has no status", async () => {
  stubFetch(() => {
    throw new Error("connect refused");
  });
  const refused = await send();

  expect(refused.status).toBeNull();

  stubFetch(async () => await Promise.withResolvers<Response>().promise);

  const error = await send(20);

  expect(error.status).toBeNull();
  expect(isTransient(error)).toBe(true);
});

test("a body that is empty reads as null and a JSON body is decoded", async () => {
  stubFetch(() => new Response("", { status: 200 }));
  expect(await sendOk()).toEqual({ body: null, status: 200 });

  stubFetch(() => Response.json({ ok: true }));
  expect(await sendOk()).toEqual({ body: { ok: true }, status: 200 });
});

test("the body of a failed call is cancelled instead of left open", async () => {
  let cancelled = false;

  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
          },
          pull: (controller) => {
            controller.enqueue(new TextEncoder().encode("error page"));
          },
        }),
        { status: 502 }
      )
  );

  expect(await sendOk()).toEqual({ body: null, status: 502 });
  expect(cancelled).toBe(true);
});
