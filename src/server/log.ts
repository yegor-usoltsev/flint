import { Cause, Layer, Logger, Predicate, References } from "effect";
import type { LogLevel } from "effect";

export interface LogFields {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- A log line carries whatever context its call site adds, as with pino.
  readonly [field: string]: unknown;
}

type Level = "debug" | "error" | "fatal" | "info" | "trace" | "warn";

interface SerializedError {
  readonly cause?: SerializedError | string;
  readonly message: string;
  readonly stack: string | undefined;
  readonly type: string;
}

const ownFields = (error: Error) =>
  Object.fromEntries(Object.entries(error).filter(([key]) => key !== "cause"));

const serializeError = (
  error: Error,
  seen: WeakSet<Error>
): SerializedError | string => {
  if (seen.has(error)) {
    return "[Circular]";
  }

  seen.add(error);

  const serialized = {
    type: error.constructor.name,
    message: error.message,
    stack: error.stack,
    ...ownFields(error),
  };

  if (error.cause === undefined) {
    return serialized;
  }

  return {
    ...serialized,
    cause:
      error.cause instanceof Error
        ? serializeError(error.cause, seen)
        : JSON.stringify(error.cause),
  };
};

const stringify = (record: LogFields) => {
  const seen = new WeakSet<Error>();

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.stringify hands the replacer every value of the line.
  return JSON.stringify(record, (key, value: unknown) => {
    if (key === "err" && value instanceof Error) {
      return serializeError(value, seen);
    }

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.stringify throws on a bigint, so the line keeps it as a string, as pino does.
    return typeof value === "bigint" ? value.toString() : value;
  });
};

export const formatLine = (
  level: Level,
  message: string,
  fields: LogFields,
  time: Date
) => stringify({ level, time: time.toISOString(), ...fields, msg: message });

const levels: Record<LogLevel.LogLevel, Level | null> = {
  All: null,
  Debug: "debug",
  Error: "error",
  Fatal: "fatal",
  Info: "info",
  None: null,
  Trace: "trace",
  Warn: "warn",
};

const errorOf = (cause: Cause.Cause<unknown>) =>
  cause.reasons.length === 0 || Cause.hasInterruptsOnly(cause)
    ? null
    : Cause.squash(cause);

export const jsonLogger = Logger.make(
  ({ cause, date, fiber, logLevel, message }) => {
    const level = levels[logLevel];

    if (level === null) {
      return;
    }

    const fields = { ...fiber.getRef(References.CurrentLogAnnotations) };
    const text: string[] = [];

    for (const part of Array.isArray(message) ? message : [message]) {
      if (Predicate.isObject(part) && !(part instanceof Error)) {
        Object.assign(fields, part);
      } else {
        text.push(String(part));
      }
    }

    const error = errorOf(cause);

    if (error !== null && !("err" in fields)) {
      Object.assign(fields, { err: error });
    }

    process.stdout.write(
      `${formatLine(level, text.join(" "), fields, date)}\n`
    );
  }
);

export const minimumLogLevel: LogLevel.LogLevel = import.meta.env.DEV
  ? "Debug"
  : "Info";

export const LogLayer = Layer.mergeAll(
  Logger.layer([jsonLogger]),
  Layer.succeed(References.MinimumLogLevel, minimumLogLevel)
);

const enabled = (level: Level) =>
  level !== "trace" && (level !== "debug" || minimumLogLevel === "Debug");

const at =
  (level: Level) =>
  (fields: LogFields, message = "") => {
    if (enabled(level)) {
      process.stdout.write(
        `${formatLine(level, message, fields, new Date())}\n`
      );
    }
  };

export const log = {
  debug: at("debug"),
  error: at("error"),
  fatal: at("fatal"),
  info: at("info"),
  warn: at("warn"),
};
