import { Effect } from "effect";

import { invalid, InvalidRequest, TooLarge } from "~/contract/errors";
import { fairQueue } from "~/server/limits";

export const maxImagePixels = 50_000_000;

export const imageSides = {
  attachment: 2560,
  logo: 256,
  thumbnail: 128,
} as const;

export const imageQueue = fairQueue();

const encoders = {
  jpeg: {
    encode: (image: Bun.Image) =>
      image.jpeg({ progressive: true, quality: 80 }),
    extensions: [".jpg", ".jpeg"],
  },
  png: { encode: (image: Bun.Image) => image.png(), extensions: [".png"] },
  webp: {
    encode: (image: Bun.Image) => image.webp({ quality: 80 }),
    extensions: [".webp"],
  },
} as const;

type Encoded = keyof typeof encoders;

const isEncoded = (format: string): format is Encoded =>
  Object.hasOwn(encoders, format);

export const normalizedTypes = new Set(
  Object.keys(encoders).map((format) => `image/${format}`)
);

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCodePoint(...bytes.subarray(start, end));

const pngChunks = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];

  for (let offset = 8; offset + 8 <= bytes.length;) {
    const type = ascii(bytes, offset + 4, offset + 8);

    types.push(type);

    if (type === "IEND") {
      break;
    }

    offset += 12 + view.getUint32(offset);
  }

  return types;
};

const riffChunks = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];

  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset + 4, true);

    types.push(ascii(bytes, offset, offset + 4));
    offset += 8 + size + (size % 2);
  }

  return types;
};

const isAnimated = (bytes: Uint8Array, format: Encoded) =>
  format === "webp"
    ? riffChunks(bytes).includes("ANIM")
    : format === "png" && pngChunks(bytes).includes("acTL");

const pngMetadata = new Set(["eXIf", "iTXt", "tEXt", "zTXt"]);
const webpMetadata = new Set(["EXIF", "XMP "]);

const keepsOriginal = (bytes: Uint8Array, format: Encoded) => {
  if (format === "png") {
    return !pngChunks(bytes).some((type) => pngMetadata.has(type));
  }

  return (
    format === "webp" &&
    !riffChunks(bytes).some((type) => webpMetadata.has(type))
  );
};

const tooManyPixels = () =>
  new TooLarge({
    code: "too_large",
    message: `Images are limited to ${maxImagePixels / 1_000_000} megapixels`,
  });

const hasTooManyPixels = (error: Error) =>
  "code" in error && error.code === "ERR_IMAGE_TOO_MANY_PIXELS";

const encode = async (bytes: Uint8Array, maxSide: number) => {
  const image = () => new Bun.Image(bytes, { maxPixels: maxImagePixels });
  const { format, height, width } = await image().metadata();

  if (width * height > maxImagePixels) {
    throw tooManyPixels();
  }

  if (!isEncoded(format) || isAnimated(bytes, format)) {
    return null;
  }

  const { encode: encodeAs, extensions } = encoders[format];

  const data = await encodeAs(
    image().resize(maxSide, maxSide, {
      fit: "inside",
      withoutEnlargement: true,
    })
  ).bytes();

  const keep =
    Math.max(width, height) <= maxSide &&
    data.byteLength >= bytes.byteLength &&
    keepsOriginal(bytes, format);

  return { extensions, data: keep ? bytes : data, type: `image/${format}` };
};

export const normalizeImage = (bytes: Uint8Array, maxSide: number) =>
  Effect.uninterruptible(
    Effect.promise(async () => {
      try {
        return await encode(bytes, maxSide);
      } catch (error) {
        return error instanceof TooLarge ||
          (error instanceof Error && hasTooManyPixels(error))
          ? tooManyPixels()
          : invalid("The image cannot be decoded");
      }
    })
  ).pipe(
    Effect.flatMap((result) =>
      result instanceof TooLarge || result instanceof InvalidRequest
        ? Effect.fail(result)
        : Effect.succeed(result)
    )
  );

export const thumbnailOf = async (bytes: Uint8Array) =>
  await new Bun.Image(bytes, { maxPixels: maxImagePixels })
    .resize(imageSides.thumbnail, imageSides.thumbnail, {
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 75 })
    .blob()
    .then(async (blob) => await blob.bytes())
    .catch(() => null);
