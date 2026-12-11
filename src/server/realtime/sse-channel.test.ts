import { expect, test } from "bun:test";

import {
  endedStream,
  eventChunk,
  makeChannel,
  pingChunk,
} from "~/server/realtime/sse-channel";

const decoder = new TextDecoder();
const opening = "retry: 3000\n\nevent: ping\ndata:\n\n";
const chunk = (text: string) => new TextEncoder().encode(text);

const channel = (queueSize = 4) => {
  const closes = { count: 0 };

  return {
    channel: makeChannel({
      onClose: () => {
        closes.count += 1;
      },
      queueSize,
    }),
    closes,
  };
};

const readAll = async (stream: ReadableStream<Uint8Array>, limit: number) => {
  const reader = stream.getReader();
  const chunks: string[] = [];

  while (chunks.length < limit) {
    // oxlint-disable-next-line no-await-in-loop -- Chunks arrive one after another.
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    chunks.push(decoder.decode(value));
  }

  reader.releaseLock();

  return chunks;
};

test("chunks are server-sent event frames", () => {
  expect(decoder.decode(pingChunk)).toBe("event: ping\ndata:\n\n");
  expect(
    decoder.decode(eventChunk({ entity: "issue", id: "i", projectId: null }))
  ).toBe('data: {"entity":"issue","id":"i","projectId":null}\n\n');
});

test("an ended stream closes at once", async () => {
  expect(await readAll(endedStream(), 10)).toEqual([]);
});

test("a pending channel buffers chunks and replays them after the opening frame", async () => {
  const { channel: subject } = channel();

  subject.deliver(chunk("a"));
  subject.deliver(chunk("b"));

  expect(subject.state).toBe("pending");

  const stream = subject.open();

  expect(subject.state).toBe("active");

  subject.deliver(chunk("c"));

  expect(await readAll(stream, 4)).toEqual([opening, "a", "b", "c"]);
});

test("a pending channel closes once its backlog overflows", () => {
  const { channel: subject, closes } = channel(2);

  subject.deliver(chunk("a"));
  subject.deliver(chunk("b"));

  expect(subject.state).toBe("pending");

  subject.deliver(chunk("c"));

  expect(subject.state).toBe("closed");
  expect(closes.count).toBe(1);
});

test("an active channel closes when its reader falls a queue behind", () => {
  const { channel: subject, closes } = channel(2);

  subject.open();

  subject.deliver(chunk("a"));
  subject.deliver(chunk("b"));

  expect(subject.state).toBe("active");

  subject.deliver(chunk("c"));

  expect(subject.state).toBe("closed");
  expect(closes.count).toBe(1);
});

test("closing ends the body and calls onClose only once", async () => {
  const { channel: subject, closes } = channel();
  const stream = subject.open();

  subject.close();
  subject.close();
  subject.deliver(chunk("late"));

  expect(closes.count).toBe(1);
  expect(await readAll(stream, 10)).toEqual([opening]);
});

test("cancelling the body or aborting its request closes the channel", async () => {
  const cancelled = channel();

  await cancelled.channel.open().cancel();

  expect(cancelled.channel.state).toBe("closed");
  expect(cancelled.closes.count).toBe(1);

  const aborted = channel();
  const controller = new AbortController();

  aborted.channel.open(controller.signal);
  controller.abort();

  expect(aborted.channel.state).toBe("closed");
  expect(aborted.closes.count).toBe(1);
});

test("a request aborted before the body opens closes the channel at once", () => {
  const { channel: subject, closes } = channel();

  subject.open(AbortSignal.abort());

  expect(subject.state).toBe("closed");
  expect(closes.count).toBe(1);
});
