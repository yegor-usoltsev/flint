import { expect, test } from "bun:test";

import {
  cleanContentType,
  cleanFilename,
  withExtension,
} from "~/server/attachments/file-names";

test("cleanFilename keeps the base name without control characters", () => {
  expect(cleanFilename("C:\\Users\\me\\report.pdf")).toBe("report.pdf");
  expect(cleanFilename("dir/sub/a%22b%22.txt")).toBe('a"b".txt');
  expect(cleanFilename("  na\u0000me\u001F.png  ")).toBe("name.png");
  expect(cleanFilename("x".repeat(250))).toHaveLength(200);
});

test("cleanFilename falls back to file for an empty name", () => {
  expect(cleanFilename("")).toBe("file");
  expect(cleanFilename("folder/   ")).toBe("file");
});

test("cleanContentType keeps a lowercase essence or falls back to octet-stream", () => {
  expect(cleanContentType("Image/PNG; charset=binary")).toBe("image/png");
  expect(cleanContentType("application/vnd.api+json")).toBe(
    "application/vnd.api+json"
  );
  expect(cleanContentType("text")).toBe("application/octet-stream");
  expect(cleanContentType("text/html<script>")).toBe(
    "application/octet-stream"
  );
});

test("withExtension keeps a matching extension and replaces any other", () => {
  expect(withExtension("photo.JPEG", [".jpg", ".jpeg"])).toBe("photo.JPEG");
  expect(withExtension("photo.heic", [".jpg", ".jpeg"])).toBe("photo.jpg");
  expect(withExtension("photo", [".webp"])).toBe("photo.webp");
});
