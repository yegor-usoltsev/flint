import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import { Schema, Effect } from "effect";

import { Db } from "~/server/db/db";
import { ObjectDeletions } from "~/server/storage/deletions";
import { replaceLogo } from "~/server/workspaces";

import { config, restoreConfig } from "../../../test/config";
import { db } from "../../../test/db";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sendApi,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../../test/helpers";
import {
  addMember,
  createIssue,
  createProject,
  createWorkspace,
  deleteIssue,
  deletePage,
  purgePage,
  putPage,
} from "../../../test/promises";
import { lockTable, runTest } from "../../../test/runtime";
import {
  deleteObjects,
  drainDeletions,
  endUploadGrace,
  s3,
  sweepStorage,
} from "../../../test/s3";
import { looseStruct, parse } from "../../../test/schema";

const storedKeys = async () => {
  const rows = await db<{ key: string }[]>`
    select storage_key as key from attachments
  `;

  return rows.map(({ key }) => key);
};

beforeEach(async () => {
  await deleteObjects(await storedKeys());
  await resetDatabase();
  stubGiteaUsers();
  config.maxUploadBytes = 1000;
});

const savedMaxUpload = config.maxUploadBytes;
const savedUploadsPerUser = config.uploadsPerUser;

afterEach(() => {
  restoreConfig();
  mock.restore();
  config.maxUploadBytes = savedMaxUpload;
  config.uploadsPerUser = savedUploadsPerUser;
});

const setup = async () => {
  const rootId = await createUser("root");
  const aliceId = await createUser("alice");
  const bobId = await createUser("bob");
  const root = { userId: rootId };

  await createWorkspace(root, { name: "Acme", slug: "acme" });
  await createWorkspace(root, { name: "Globex", slug: "globex" });
  await addMember(root, "acme", { role: "member", username: "alice" });
  await addMember(root, "globex", { role: "member", username: "bob" });
  await createProject(root, "acme", { color: "blue", key: "ENG", name: "E" });
  await createIssue(root, "ENG", {
    assigneeId: null,
    description: "",
    labelIds: [],
    priority: 0,
    title: "Has files",
  });

  const page = await putPage(
    root,
    { path: "docs", slug: "acme" },
    { body: "" }
  );

  return {
    alice: await sessionCookieFor(aliceId),
    bob: await sessionCookieFor(bobId),
    page,
    root,
  };
};

const AttachmentSchema = looseStruct({
  contentType: Schema.String,
  filename: Schema.String,
  id: Schema.String,
  url: Schema.String,
});

const multipart = async (file: File | null) => {
  const form = new FormData();

  if (file !== null) {
    form.set("file", file);
  }

  const body = await new Response(form).arrayBuffer();
  const [delimiter = ""] = new TextDecoder().decode(body).split("\r\n", 1);

  return {
    body,
    headers: {
      "content-length": String(body.byteLength),
      "content-type": `multipart/form-data; boundary=${delimiter.slice(2)}`,
    },
  };
};

const upload = async (auth: string, file: File | null, issueKey = "ENG-1") => {
  const { body, headers } = await multipart(file);

  const response = await fetchApi(
    appRequest(`/api/v1/issues/${issueKey}/attachments`, {
      body,
      headers: { ...headers, cookie: auth, "sec-fetch-site": "same-origin" },
      method: "POST",
    })
  );

  const json: unknown = await response.json();

  return { body: json, status: response.status };
};

const uploaded = async (auth: string, file: File) => {
  const response = await upload(auth, file);

  return parse(AttachmentSchema, response.body);
};

const download = async (
  auth: string,
  fileId: string,
  headers: Record<string, string> = {},
  query = ""
) =>
  await fetchApi(
    appRequest(`/files/${fileId}${query}`, {
      headers: { ...headers, cookie: auth },
    })
  );

const text = new TextEncoder().encode("notes\n");

const fixture = async (name: string) =>
  await Bun.file(`${import.meta.dir}/../../../test/fixtures/${name}`).bytes();

const noisePng = await fixture("noise.png");

const resized = async (source: Uint8Array, width: number, height: number) =>
  Buffer.from(
    await new Bun.Image(source)
      .resize(width, height, { fit: "fill" })
      .png()
      .bytes()
  );

const png = await resized(noisePng, 1, 1);

test("upload, list and a browser-style download stream the file through the app", async () => {
  const { alice, bob } = await setup();

  const response = await upload(
    alice,
    new File([text], 'Заметки "1".txt', { type: "text/plain" })
  );

  expect(response).toMatchObject({
    body: {
      contentType: "text/plain",
      filename: 'Заметки "1".txt',
      pageId: null,
      size: 6,
      uploader: { username: "alice" },
    },
    status: 201,
  });

  const attachment = parse(AttachmentSchema, response.body);

  expect(attachment.url).toBe(`/files/${attachment.id}`);

  const list = await sendApi(alice, "GET", "/api/v1/issues/ENG-1/attachments");

  expect(list.body).toEqual([response.body]);

  const file = await download(alice, attachment.id);

  expect(file.status).toBe(200);
  expect(Object.fromEntries(file.headers)).toMatchObject({
    "cache-control": "private, max-age=3600",
    "content-disposition": `inline; filename="_______ _1_.txt"; filename*=UTF-8''${encodeURIComponent('Заметки "1".txt')}`,
    "content-length": "6",
    "content-security-policy":
      "default-src 'none'; media-src 'self'; sandbox allow-same-origin",
    "content-type": "text/plain",
    "x-content-type-options": "nosniff",
  });
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(text);

  const etag = file.headers.get("etag") ?? "";

  expect(etag).toBe(`"${attachment.id}"`);
  expect(
    await download(alice, attachment.id, { "if-none-match": etag })
  ).toMatchObject({ status: 304 });
  expect(
    await download(bob, attachment.id, { "if-none-match": etag })
  ).toMatchObject({ status: 404 });
});

test("a range request answers 206 with the requested bytes", async () => {
  const { alice } = await setup();
  const clip = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);

  const attachment = await uploaded(
    alice,
    new File([clip], "clip.mp4", { type: "video/mp4" })
  );

  const part = await download(alice, attachment.id, { range: "bytes=2-4" });

  expect(part.status).toBe(206);
  expect(Object.fromEntries(part.headers)).toMatchObject({
    "accept-ranges": "bytes",
    "content-length": "3",
    "content-range": "bytes 2-4/8",
  });
  expect(part.headers.get("content-disposition")).toStartWith("inline;");
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(clip.subarray(2, 5));

  const tail = await download(alice, attachment.id, { range: "bytes=-3" });

  expect(tail.headers.get("content-range")).toBe("bytes 5-7/8");
  expect(new Uint8Array(await tail.arrayBuffer())).toEqual(clip.subarray(5));

  const open = await download(alice, attachment.id, { range: "bytes=6-" });

  expect(open.headers.get("content-range")).toBe("bytes 6-7/8");

  const outside = await download(alice, attachment.id, { range: "bytes=8-" });

  expect(outside.status).toBe(416);
  expect(outside.headers.get("content-range")).toBe("bytes */8");

  const several = await download(alice, attachment.id, {
    range: "bytes=0-1,4-5",
  });

  expect(several.status).toBe(200);
});

test("active content downloads as an attachment and names lose their paths", async () => {
  const { alice } = await setup();

  const files = await Promise.all(
    [
      new File(["<svg onload=alert(1)>"], "x.svg", { type: "image/svg+xml" }),
      new File(["<script>alert(1)</script>"], "../../evil.html", {
        type: "text/html; charset=utf-8",
      }),
      new File(["?"], "C:\\Users\\me\\blob", { type: "" }),
    ].map(async (file) => await uploaded(alice, file))
  );

  expect(
    files.map(({ contentType, filename }) => ({ contentType, filename }))
  ).toEqual([
    { contentType: "image/svg+xml", filename: "x.svg" },
    { contentType: "text/html", filename: "evil.html" },
    { contentType: "application/octet-stream", filename: "blob" },
  ]);

  const responses = await Promise.all(
    files.map(async ({ id }) => await download(alice, id))
  );

  expect(
    responses.map(
      (response) => response.headers.get("content-disposition")?.split(";")[0]
    )
  ).toEqual(["attachment", "attachment", "attachment"]);
});

const storedBytes = async (auth: string, id: string) => {
  const response = await download(auth, id);

  return await response.bytes();
};

const imageSize = async (bytes: Uint8Array) =>
  await new Bun.Image(bytes).metadata();

const hasExif = (bytes: Uint8Array) => Buffer.from(bytes).includes("Exif\0\0");

test("uploaded photos are oriented, stripped and re-encoded with their real type", async () => {
  const { alice } = await setup();

  config.maxUploadBytes = 1_000_000;

  const photo = await fixture("oriented.jpg");

  expect(hasExif(photo)).toBe(true);

  const oriented = await uploaded(
    alice,
    new File([photo], "photo.JPEG", { type: "image/jpeg" })
  );

  expect(oriented).toMatchObject({
    contentType: "image/jpeg",
    filename: "photo.JPEG",
  });

  const stored = await storedBytes(alice, oriented.id);

  expect(await imageSize(stored)).toMatchObject({
    format: "jpeg",
    height: 40,
    width: 20,
  });
  expect(hasExif(stored)).toBe(false);

  const disguised = await upload(
    alice,
    new File([png], "shot.jpg", { type: "image/jpeg" })
  );

  const [row] = await db<{ size: number }[]>`
    select size_bytes::float8 as size from attachments
    where filename = 'shot.png'
  `;

  expect(disguised).toMatchObject({
    body: { contentType: "image/png", filename: "shot.png", size: row?.size },
    status: 201,
  });
});

test("an image that re-encoding would not shrink keeps its bytes", async () => {
  const { alice } = await setup();

  config.maxUploadBytes = 1_000_000;

  const kept = await uploaded(
    alice,
    new File([noisePng], "noise.png", { type: "image/png" })
  );

  expect(await storedBytes(alice, kept.id)).toEqual(noisePng);
});

test("large images are scaled down to fit 2560 pixels", async () => {
  const { alice } = await setup();

  config.maxUploadBytes = 1_000_000;

  const wide = await uploaded(
    alice,
    new File([await resized(png, 6000, 300)], "wide.png", { type: "image/png" })
  );

  expect(await imageSize(await storedBytes(alice, wide.id))).toMatchObject({
    format: "png",
    height: 128,
    width: 2560,
  });
});

test("?thumb serves a 128-pixel WebP of an image, made once and kept, and other files as they are", async () => {
  const { alice } = await setup();

  config.maxUploadBytes = 1_000_000;

  const photo = await uploaded(
    alice,
    new File([await resized(noisePng, 600, 400)], "photo.png", {
      type: "image/png",
    })
  );

  const notes = await uploaded(
    alice,
    new File([text], "notes.txt", { type: "text/plain" })
  );

  const thumb = await download(alice, photo.id, {}, "?thumb");
  const bytes = await thumb.bytes();

  expect(thumb.status).toBe(200);
  expect(Object.fromEntries(thumb.headers)).toMatchObject({
    "cache-control": "private, max-age=3600",
    "content-length": String(bytes.byteLength),
    "content-type": "image/webp",
    etag: `"${photo.id}.thumb"`,
  });
  expect(await imageSize(bytes)).toMatchObject({
    format: "webp",
    height: 85,
    width: 128,
  });

  const read = spyOn(s3, "file");
  const again = await download(alice, photo.id, {}, "?thumb");

  expect(await again.bytes()).toEqual(bytes);
  expect(read).not.toHaveBeenCalled();
  expect(
    await download(
      alice,
      photo.id,
      { "if-none-match": `"${photo.id}.thumb"` },
      "?thumb"
    )
  ).toMatchObject({ status: 304 });
  expect(
    await download(
      alice,
      photo.id,
      { "if-none-match": `"${photo.id}"` },
      "?thumb"
    )
  ).toMatchObject({ status: 200 });

  read.mockRestore();

  const animated = await uploaded(
    alice,
    new File([await fixture("animated.webp")], "a.webp", { type: "image/webp" })
  );

  const original = await download(alice, animated.id, {}, "?thumb");

  expect(original.headers.get("content-type")).toBe("image/webp");
  expect(original.headers.get("etag")).toBe(`"${animated.id}"`);

  const [marker] = await db<{ size: number }[]>`
    select octet_length(thumbnail) as size from attachments
    where id = ${animated.id}
  `;

  expect(marker).toEqual({ size: 0 });
  expect(
    await download(
      alice,
      animated.id,
      { "if-none-match": `"${animated.id}"` },
      "?thumb"
    )
  ).toMatchObject({ status: 304 });

  const plain = await download(alice, notes.id, {}, "?thumb");

  expect(plain.headers.get("content-type")).toBe("text/plain");
  expect(plain.headers.get("etag")).toBe(`"${notes.id}"`);
  expect(new Uint8Array(await plain.arrayBuffer())).toEqual(text);
});

const pngChunk = (type: string, data: Uint8Array) => {
  const chunk = Buffer.alloc(12 + data.length);

  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  chunk.set(data, 8);
  chunk.writeUInt32BE(
    Bun.hash.crc32(chunk.subarray(4, 8 + data.length)),
    8 + data.length
  );

  return chunk;
};

test("GIFs, SVGs, AVIFs and animations are stored untouched", async () => {
  const { alice } = await setup();
  const ihdrEnd = 8 + 12 + 13;

  const apng = Buffer.concat([
    png.subarray(0, ihdrEnd),
    pngChunk("acTL", new Uint8Array(8)),
    png.subarray(ihdrEnd),
  ]);

  const avif = new TextEncoder().encode("\0\0\0\u0018ftypavif\0\0\0\0avifmif1");

  const files = [
    new File([await fixture("animated.gif")], "a.gif", { type: "image/gif" }),
    new File([await fixture("animated.webp")], "a.webp", {
      type: "image/webp",
    }),
    new File([apng], "a.png", { type: "image/png" }),
    new File([avif], "a.avif", { type: "image/avif" }),
    new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }),
  ];

  config.uploadsPerUser = files.length;

  const stored = await Promise.all(
    files.map(async (file) => {
      const { contentType, id } = await uploaded(alice, file);

      return { body: await storedBytes(alice, id), contentType };
    })
  );

  expect(stored).toEqual(
    await Promise.all(
      files.map(async (file) => ({
        body: await file.bytes(),
        contentType: file.type,
      }))
    )
  );
});

test("undecodable and oversized images are rejected", async () => {
  const { alice } = await setup();
  const huge = Buffer.from(png);

  huge.writeUInt32BE(20_000, 16);
  huge.writeUInt32BE(20_000, 20);
  huge.writeUInt32BE(Bun.hash.crc32(huge.subarray(12, 29)), 29);

  expect(
    await upload(alice, new File(["nope"], "x.png", { type: "image/png" }))
  ).toMatchObject({
    body: { error: { code: "invalid_request" } },
    status: 400,
  });
  expect(
    await upload(alice, new File([], "empty.png", { type: "image/png" }))
  ).toMatchObject({
    body: { error: { code: "invalid_request" } },
    status: 400,
  });
  expect(
    await upload(alice, new File([huge], "huge.png", { type: "image/png" }))
  ).toMatchObject({ body: { error: { code: "too_large" } }, status: 413 });
  expect(
    await upload(
      alice,
      new File([noisePng.subarray(0, 1000)], "cut.png", {
        type: "image/png",
      })
    )
  ).toMatchObject({
    body: { error: { code: "invalid_request" } },
    status: 400,
  });
  expect(await storedKeys()).toEqual([]);
});

test("the size limit and access are checked before the body is read", async () => {
  const { alice, bob } = await setup();
  let pulled = false;

  const lazyBody = () =>
    new ReadableStream(
      {
        pull: (controller) => {
          pulled = true;
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );

  const post = async (auth: string, headers: Record<string, string>) => {
    const response = await fetchApi(
      appRequest("/api/v1/issues/ENG-1/attachments", {
        body: lazyBody(),
        headers: { ...headers, cookie: auth, "sec-fetch-site": "same-origin" },
        method: "POST",
      })
    );

    return response.status;
  };

  const multipartHeaders = {
    "content-type": "multipart/form-data; boundary=x",
  };

  expect(
    await post(alice, { ...multipartHeaders, "content-length": "1000000" })
  ).toBe(413);
  expect(await post(alice, multipartHeaders)).toBe(411);
  expect(await post(bob, { ...multipartHeaders, "content-length": "10" })).toBe(
    404
  );
  expect(pulled).toBe(false);

  expect(
    await upload(alice, new File([new Uint8Array(1001)], "big.bin"))
  ).toMatchObject({ body: { error: { code: "too_large" } }, status: 413 });
  expect(await upload(alice, null)).toMatchObject({ status: 400 });
  expect(await storedKeys()).toEqual([]);
});

test("a deleted issue lists its attachments but takes no uploads", async () => {
  const { alice, root } = await setup();
  const attachment = await uploaded(alice, new File([text], "kept.txt"));

  await deleteIssue(root, "ENG-1");

  const list = await sendApi(alice, "GET", "/api/v1/issues/ENG-1/attachments");

  expect(list).toMatchObject({ body: [{ id: attachment.id }], status: 200 });

  expect(await upload(alice, new File([text], "notes.txt"))).toMatchObject({
    body: { error: { code: "deleted", current: { key: "ENG-1" } } },
    status: 409,
  });
  expect(await storedKeys()).toHaveLength(1);
});

test("a failed S3 write leaves no row", async () => {
  const { alice } = await setup();

  spyOn(s3, "write").mockRejectedValue(new Error("S3 down"));

  expect(await upload(alice, new File(["x"], "x.txt"))).toMatchObject({
    status: 500,
  });
  expect(await storedKeys()).toEqual([]);
});

test("an S3 write that fails after its object landed leaves the key queued, and the first drain after the grace period deletes the object", async () => {
  const { alice } = await setup();
  const write = s3.write.bind(s3);

  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    await write(key, ...rest);

    throw new Error("S3 answered too late");
  });

  expect(await upload(alice, new File(["x"], "x.txt"))).toMatchObject({
    status: 500,
  });
  mock.restore();

  const [entry] = await db<{ key: string }[]>`
    select storage_key as key from object_deletions where not doomed
  `;

  expect(entry).toBeDefined();
  expect(await s3.exists(entry?.key ?? "")).toBe(true);
  expect(await drainDeletions()).toEqual({ deleted: 0, failed: 0, kept: 0 });

  await endUploadGrace();

  expect(await drainDeletions()).toEqual({ deleted: 1, failed: 0, kept: 0 });
  expect(await s3.exists(entry?.key ?? "")).toBe(false);
});

test("an upload whose intent is gone before its row commits answers 503, saves no row and queues its object", async () => {
  const { alice } = await setup();
  const write = s3.write.bind(s3);

  const written: string[] = [];

  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    await write(key, ...rest);
    written.push(key);
    await db`delete from object_deletions where storage_key = ${key}`;

    return 0;
  });

  const response = await upload(alice, new File(["x"], "x.txt"));

  mock.restore();
  expect(response).toMatchObject({
    body: { error: { code: "unavailable" } },
    status: 503,
  });
  expect(await storedKeys()).toEqual([]);
  await drainDeletions();
  expect(await s3.exists(written[0] ?? "")).toBe(false);
});

test("deleting an attachment or purging its wiki page removes the S3 object", async () => {
  const { alice, page, root } = await setup();
  const attachment = await uploaded(alice, new File(["a"], "a.txt"));
  const [key] = await storedKeys();

  expect(await s3.exists(key ?? "")).toBe(true);
  expect(
    await sendApi(alice, "DELETE", `/api/v1/attachments/${attachment.id}`)
  ).toMatchObject({ status: 204 });
  await drainDeletions();
  expect(await s3.exists(key ?? "")).toBe(false);
  expect(await download(alice, attachment.id)).toMatchObject({ status: 404 });

  const { body, headers } = await multipart(new File(["b"], "b.txt"));

  const pageUpload = await fetchApi(
    appRequest(`/api/v1/wiki/${page.id}/attachments`, {
      body,
      headers: { ...headers, cookie: alice, "sec-fetch-site": "same-origin" },
      method: "POST",
    })
  );

  expect(pageUpload.status).toBe(201);

  const [pageKey] = await storedKeys();

  await deletePage(root, "acme", "docs");
  expect(await s3.exists(pageKey ?? "")).toBe(true);

  await purgePage(root, page.id);
  await drainDeletions();
  expect(await storedKeys()).toEqual([]);
  expect(await s3.exists(pageKey ?? "")).toBe(false);
});

test("non-members cannot list, download or delete another workspace's files", async () => {
  const { alice, bob, page } = await setup();
  const attachment = await uploaded(alice, new File(["secret"], "s.txt"));

  const denied = await Promise.all([
    sendApi(bob, "GET", "/api/v1/issues/ENG-1/attachments"),
    sendApi(bob, "GET", `/api/v1/wiki/${page.id}/attachments`),
    sendApi(bob, "DELETE", `/api/v1/attachments/${attachment.id}`),
    download(bob, attachment.id),
    download(bob, "not-a-uuid"),
  ]);

  expect(denied.map(({ status }) => status)).toEqual([404, 404, 404, 404, 404]);

  const anonymous = await fetchApi(appRequest(`/files/${attachment.id}`));

  expect(anonymous.status).toBe(401);

  const own = await download(alice, attachment.id);

  expect(await own.text()).toBe("secret");
});

const putLogo = async (auth: string, file: File) => {
  const { body, headers } = await multipart(file);

  const response = await fetchApi(
    appRequest("/api/v1/workspaces/acme/logo", {
      body,
      headers: { ...headers, cookie: auth, "sec-fetch-site": "same-origin" },
      method: "PUT",
    })
  );

  const json: unknown = await response.json();

  return { body: json, status: response.status };
};

test("admins set, replace and remove a workspace logo image", async () => {
  const { alice, root } = await setup();

  config.maxUploadBytes = 1_000_000;

  const image = new File([await resized(png, 1000, 500)], "logo.png", {
    type: "image/png",
  });

  const rootCookie = await sessionCookieFor(root.userId);

  expect(await putLogo(alice, image)).toMatchObject({ status: 403 });
  expect(
    await putLogo(
      rootCookie,
      new File(["<svg/>"], "x.svg", { type: "image/svg+xml" })
    )
  ).toMatchObject({ status: 400 });
  expect(
    await putLogo(
      rootCookie,
      new File([await fixture("animated.gif")], "x.png", { type: "image/png" })
    )
  ).toMatchObject({ status: 400 });

  const first = await putLogo(rootCookie, image);

  const { logoUrl } = parse(
    Schema.Struct({ logoUrl: Schema.String }),
    first.body
  );

  expect(first).toMatchObject({ body: { slug: "acme" }, status: 200 });
  const logoId = logoUrl.slice("/files/".length);
  const logo = await download(alice, logoId);

  expect(logo.status).toBe(200);
  expect(await imageSize(await logo.bytes())).toMatchObject({
    height: 128,
    width: 256,
  });
  expect(
    await sendApi(alice, "DELETE", `/api/v1/attachments/${logoId}`)
  ).toMatchObject({ status: 403 });

  const [firstKey] = await storedKeys();

  await putLogo(rootCookie, image);
  await drainDeletions();
  expect(await s3.exists(firstKey ?? "")).toBe(false);
  expect(await storedKeys()).toHaveLength(1);

  expect(
    await sendApi(rootCookie, "DELETE", "/api/v1/workspaces/acme/logo", {
      params: { slug: "acme" },
    })
  ).toMatchObject({ body: { logoUrl: null }, status: 200 });
  expect(await storedKeys()).toEqual([]);
});

test("a rolled-back logo replacement keeps the old logo row, pointer and file", async () => {
  const { alice, root } = await setup();

  config.maxUploadBytes = 1_000_000;

  const image = new File([await resized(png, 1000, 500)], "logo.png", {
    type: "image/png",
  });

  const first = await putLogo(await sessionCookieFor(root.userId), image);

  const { logoUrl } = parse(
    Schema.Struct({ logoUrl: Schema.String }),
    first.body
  );

  const logoId = logoUrl.slice("/files/".length);
  const [key = ""] = await storedKeys();

  const [workspace] = await db<{ id: string }[]>`
    select id from workspaces where slug = 'acme'
  `;

  const rolledBack = await runTest(
    Effect.flip(
      Db.transaction(
        Effect.andThen(
          replaceLogo(workspace?.id ?? "", null),
          Effect.fail("rolled back")
        )
      )
    )
  );

  const [pointer] = await db<{ logo: string | null }[]>`
    select logo_attachment_id::text as logo from workspaces where slug = 'acme'
  `;

  const queued = await db<unknown[]>`select 1 from object_deletions`;

  await drainDeletions();

  expect(rolledBack).toBe("rolled back");
  expect(pointer?.logo).toBe(logoId);
  expect(queued).toHaveLength(0);
  expect(await storedKeys()).toEqual([key]);
  expect(await s3.exists(key)).toBe(true);
  expect(await download(alice, logoId)).toHaveProperty("status", 200);
});

const draftUpload = async (auth: string, file: File) => {
  const { body, headers } = await multipart(file);

  const response = await fetchApi(
    appRequest("/api/v1/projects/ENG/attachments", {
      body,
      headers: { ...headers, cookie: auth, "sec-fetch-site": "same-origin" },
      method: "POST",
    })
  );

  const json: unknown = await response.json();

  return { body: json, status: response.status };
};

const issueOf = async (id: string) => {
  const [row] = await db<{ issueId: string | null }[]>`
    select issue_id as "issueId" from attachments where id = ${id}
  `;

  return row?.issueId;
};

const textFile = (name: string) =>
  new File([text], name, { type: "text/plain" });

const drafted = async (auth: string, name: string) => {
  const response = await draftUpload(auth, textFile(name));

  return parse(AttachmentSchema, response.body);
};

test("files uploaded while writing a new issue join it when it is created", async () => {
  const { alice, bob, root } = await setup();
  const mine = await drafted(alice, "mine.txt");
  const unused = await drafted(alice, "unused.txt");
  const linked = await uploaded(alice, textFile("linked.txt"));
  const stranger = await draftUpload(bob, textFile("x.txt"));

  expect(stranger.status).toBe(404);
  expect(await issueOf(mine.id)).toBeNull();
  const fetched = await download(alice, mine.id);

  expect(fetched.status).toBe(200);

  const other = await drafted(await sessionCookieFor(root.userId), "root.txt");

  const [{ id: aliceId } = { id: "" }] = await db<{ id: string }[]>`
    select id from users where username = 'alice'
  `;

  const issue = await createIssue({ userId: aliceId }, "ENG", {
    assigneeId: null,
    description: [mine.url, other.url, linked.url].join("\n\n"),
    labelIds: [],
    priority: 0,
    title: "With files",
  });

  expect(await issueOf(mine.id)).toBe(issue.id);
  expect(await issueOf(unused.id)).toBeNull();
  expect(await issueOf(other.id)).toBeNull();
  expect(await issueOf(linked.id)).not.toBe(issue.id);
});

const heldUpload = async (auth: string) => {
  const { body, headers } = await multipart(
    new File([text], "a.txt", { type: "text/plain" })
  );

  const bytes = new Uint8Array(body);
  const gate = Promise.withResolvers<undefined>();
  const reading = Promise.withResolvers<undefined>();
  let pulls = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      pulls += 1;

      if (pulls === 1) {
        controller.enqueue(bytes.slice(0, 10));

        return;
      }

      reading.resolve(undefined);
      await gate.promise;
      controller.enqueue(bytes.slice(10));
      controller.close();
    },
  });

  const response = fetchApi(
    appRequest("/api/v1/issues/ENG-1/attachments", {
      body: stream,
      headers: { ...headers, cookie: auth, "sec-fetch-site": "same-origin" },
      method: "POST",
    })
  );

  return {
    reading: reading.promise,
    release: () => {
      gate.resolve(undefined);
    },
    response,
  };
};

const userId = async (username: string) => {
  const [user] = await db<
    { id: string }[]
  >`select id from users where username = ${username}`;

  return user?.id ?? "";
};

test("FLINT_UPLOADS_PER_USER caps one user's uploads in flight without slowing another user", async () => {
  const { alice } = await setup();
  const rootAuth = await sessionCookieFor(await userId("root"));
  const file = new File([text], "a.txt", { type: "text/plain" });

  config.uploadsPerUser = 1;

  const first = await heldUpload(alice);

  await first.reading;

  expect(await upload(alice, file)).toMatchObject({
    body: { error: { code: "rate_limited" } },
    status: 429,
  });
  expect(await upload(rootAuth, file)).toMatchObject({ status: 201 });

  first.release();

  expect(await first.response).toHaveProperty("status", 201);
  expect(await upload(alice, file)).toMatchObject({ status: 201 });
});

test("past four upload bodies at once, further uploads wait instead of failing", async () => {
  const { alice } = await setup();
  const rootAuth = await sessionCookieFor(await userId("root"));

  config.uploadsPerUser = 8;

  const held = await Promise.all(
    Array.from({ length: 4 }, async () => await heldUpload(alice))
  );

  await Promise.all(
    held.map(async ({ reading }) => {
      await reading;
    })
  );

  const waiting = upload(
    rootAuth,
    new File([text], "b.txt", { type: "text/plain" })
  );

  expect(await Promise.race([waiting, Bun.sleep(100)])).toBeUndefined();

  for (const { release } of held) {
    release();
  }

  const responses = await Promise.all(
    held.map(async ({ response }) => await response)
  );

  expect(responses.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
  expect(await waiting).toMatchObject({ status: 201 });
});

const unsized = async (auth: string, method: string, path: string) => {
  const response = await fetchApi(
    appRequest(path, {
      body: "--x--\r\n",
      headers: {
        "content-type": "multipart/form-data; boundary=x",
        cookie: auth,
        "sec-fetch-site": "same-origin",
      },
      method,
    })
  );

  const json: unknown = await response.json();

  return {
    body: json,
    mime: response.headers.get("content-type"),
    status: response.status,
  };
};

test("every upload endpoint answers 411 with the JSON envelope when the body has no Content-Length", async () => {
  const { page, root } = await setup();
  const rootAuth = await sessionCookieFor(root.userId);

  const answers = await Promise.all([
    unsized(rootAuth, "POST", "/api/v1/issues/ENG-1/attachments"),
    unsized(rootAuth, "POST", `/api/v1/wiki/${page.id}/attachments`),
    unsized(rootAuth, "POST", "/api/v1/projects/ENG/attachments"),
    unsized(rootAuth, "PUT", "/api/v1/workspaces/acme/logo"),
  ]);

  for (const answer of answers) {
    expect(answer).toMatchObject({
      body: { error: { code: "length_required" } },
      status: 411,
    });
    expect(answer.mime).toContain("application/json");
  }

  expect(await storedKeys()).toEqual([]);
});

test("every upload is stored under a fresh key, even the same file again", async () => {
  const { alice } = await setup();
  const file = new File([text], "same.txt", { type: "text/plain" });

  const first = await uploaded(alice, file);
  const second = await uploaded(alice, file);
  const keys = await storedKeys();

  expect(first.id).not.toBe(second.id);
  expect(new Set(keys).size).toBe(2);

  await sendApi(alice, "DELETE", `/api/v1/attachments/${first.id}`);

  const third = await uploaded(alice, file);
  const after = await storedKeys();

  expect(after).toHaveLength(2);
  expect(after).not.toContain(keys[0]);
  expect(third.id).not.toBe(first.id);
});

test("a client that abandons an upload mid-body frees its upload slot", async () => {
  const { alice } = await setup();
  const { body, headers } = await multipart(new File([text], "a.txt"));
  const bytes = new Uint8Array(body);
  const reading = Promise.withResolvers<undefined>();
  const controller = new AbortController();
  let pulls = 0;

  config.uploadsPerUser = 1;

  const stalled = new ReadableStream<Uint8Array>({
    pull: async (stream) => {
      pulls += 1;

      if (pulls === 1) {
        stream.enqueue(bytes.slice(0, 10));

        return;
      }

      reading.resolve(undefined);
      await Promise.withResolvers<undefined>().promise;
    },
  });

  const pending = fetchApi(
    appRequest("/api/v1/issues/ENG-1/attachments", {
      body: stalled,
      headers: { ...headers, cookie: alice, "sec-fetch-site": "same-origin" },
      method: "POST",
      signal: controller.signal,
    })
  ).catch(() => null);

  await reading.promise;

  expect(await upload(alice, new File([text], "b.txt"))).toMatchObject({
    status: 429,
  });

  controller.abort();
  await pending;

  const retry = async (attempts: number): Promise<number> => {
    const { status } = await upload(alice, new File([text], "c.txt"));

    if (status !== 429 || attempts === 0) {
      return status;
    }

    await Bun.sleep(20);

    return await retry(attempts - 1);
  };

  expect(await retry(50)).toBe(201);
});

test("an upload that is not multipart/form-data answers 400 invalid_request", async () => {
  const { alice } = await setup();

  const answer = async (type: string, body: string) => {
    const response = await fetchApi(
      appRequest("/api/v1/issues/ENG-1/attachments", {
        body,
        headers: {
          "content-length": String(body.length),
          "content-type": type,
          cookie: alice,
          "sec-fetch-site": "same-origin",
        },
        method: "POST",
      })
    );

    const json: unknown = await response.json();

    return { body: json, status: response.status };
  };

  expect(await answer("application/json", "{}")).toMatchObject({
    body: { error: { code: "invalid_request" } },
    status: 400,
  });
  expect(await answer("multipart/form-data", "nothing")).toMatchObject({
    body: { error: { code: "invalid_request" } },
    status: 400,
  });
  expect(await storedKeys()).toEqual([]);
});

test("a file download whose client disconnects stops its database lookup", async () => {
  const { alice } = await setup();
  const attachment = await uploaded(alice, new File([text], "notes.txt"));
  const attachments = await lockTable("attachments");
  const controller = new AbortController();

  const pending = fetchApi(
    appRequest(`/files/${attachment.id}`, {
      headers: { cookie: alice },
      signal: controller.signal,
    })
  ).catch(() => null);

  try {
    await attachments.blocked();
    controller.abort();
    await attachments.cleared();
  } finally {
    await attachments.release();
    await pending;
  }
});

test("an upload whose connection dies between its S3 put and its commit leaves no row, and its object is gone after the next sweep", async () => {
  const { alice } = await setup();
  const attachments = await lockTable("attachments");
  const written: string[] = [];
  const write = s3.write.bind(s3);

  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    written.push(key);

    return await write(key, ...rest);
  });

  const pending = upload(alice, new File([text], "doomed.txt")).catch(
    () => null
  );

  await attachments.blocked();
  await db`
    select pg_terminate_backend(pid) from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
      and query like '%insert into attachments%'
  `;
  await attachments.release();

  const answer = await pending;

  mock.restore();
  expect(answer === null || answer.status >= 500).toBe(true);
  expect(written).toHaveLength(1);
  expect(await storedKeys()).toEqual([]);

  await sweepStorage(new Date(Date.now() + 60_000));
  await drainDeletions();

  expect(await s3.exists(written[0] ?? "")).toBe(false);
});

const workspaceIdOf = async (slug: string) => {
  const [row] = await db<{ id: string }[]>`
    select id from workspaces where slug = ${slug}
  `;

  return row?.id ?? "";
};

test("a workspace deleted between the S3 put and the row insert leaves no row, and the failed upload queues its object at once", async () => {
  const { alice } = await setup();
  const workspaceId = await workspaceIdOf("acme");
  const written: string[] = [];
  const write = s3.write.bind(s3);

  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    const size = await write(key, ...rest);

    written.push(key);
    await db`delete from workspaces where id = ${workspaceId}`;

    return size;
  });

  const answer = await upload(alice, new File([text], "late.txt"));

  mock.restore();
  expect(answer.status).toBe(404);
  expect(written).toHaveLength(1);
  expect(await storedKeys()).toEqual([]);

  await drainDeletions();
  expect(await s3.exists(written[0] ?? "")).toBe(false);
});

test("an upload that dies after its workspace is deleted leaves its intent, and the sweep after the grace period deletes its object", async () => {
  await setup();

  const workspaceId = await workspaceIdOf("globex");
  const key = `${workspaceId}/${Bun.randomUUIDv7()}`;

  try {
    await runTest(
      Effect.flatMap(ObjectDeletions, (deletions) => deletions.intend(key))
    );
    await db`delete from workspaces where id = ${workspaceId}`;
    await s3.write(key, "left by an upload that died after the delete");

    await sweepStorage();
    expect(await s3.exists(key)).toBe(true);

    await endUploadGrace();
    await sweepStorage();
    expect(await s3.exists(key)).toBe(false);
  } finally {
    await deleteObjects([key]);
  }
});
