import type { RealtimeEvent } from "~/contract/realtime";

const encoder = new TextEncoder();
const opening = encoder.encode("retry: 3000\n\nevent: ping\ndata:\n\n");

export const pingChunk = encoder.encode("event: ping\ndata:\n\n");

export const eventChunk = (event: RealtimeEvent) =>
  encoder.encode(`data: ${JSON.stringify(event)}\n\n`);

export const endedStream = () =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.close();
    },
  });

export type ChannelState = "active" | "closed" | "pending";

export interface Channel {
  readonly close: () => void;
  readonly deliver: (chunk: Uint8Array) => void;
  readonly open: (signal?: AbortSignal) => ReadableStream<Uint8Array>;
  readonly state: ChannelState;
}

export interface ChannelOptions {
  readonly onClose: () => void;
  readonly queueSize: number;
}

const endBody = (controller: ReadableStreamDefaultController<Uint8Array>) => {
  try {
    controller.close();

    return true;
  } catch {
    return false;
  }
};

export const makeChannel = ({ onClose, queueSize }: ChannelOptions) => {
  const backlog: Uint8Array[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let state: ChannelState = "pending";

  const close = () => {
    if (state === "closed") {
      return;
    }

    state = "closed";
    backlog.length = 0;

    if (controller !== null) {
      endBody(controller);
    }

    onClose();
  };

  const enqueue = (chunk: Uint8Array) => {
    if (controller === null || (controller.desiredSize ?? 0) <= 0) {
      return false;
    }

    try {
      controller.enqueue(chunk);

      return true;
    } catch {
      return false;
    }
  };

  const deliver = (chunk: Uint8Array) => {
    if (state === "pending") {
      if (backlog.push(chunk) > queueSize) {
        close();
      }
    } else if (state === "active" && !enqueue(chunk)) {
      close();
    }
  };

  const open = (signal?: AbortSignal) =>
    new ReadableStream<Uint8Array>(
      {
        cancel: close,
        start: (started) => {
          controller = started;
          state = "active";
          started.enqueue(opening);

          for (const chunk of backlog.splice(0)) {
            started.enqueue(chunk);
          }

          signal?.addEventListener("abort", close, { once: true });

          if (signal?.aborted === true) {
            close();
          }
        },
      },
      new CountQueuingStrategy({ highWaterMark: queueSize + 1 })
    );

  return {
    close,
    deliver,
    open,
    get state() {
      return state;
    },
  } satisfies Channel;
};
