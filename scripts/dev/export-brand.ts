import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const run = (args: string[]) => {
  const result = Bun.spawnSync(args, { stderr: "inherit", stdout: "inherit" });
  assert.equal(result.exitCode, 0, `${args[0]} failed`);
};

const outputs = [
  ["icon-rounded", "icon-512", 512],
  ["icon-rounded", "icon-192", 192],
  ["icon", "icon-maskable-512", 512],
  ["icon", "apple-touch-icon", 180],
] as const;

const dir = mkdtempSync(path.join(tmpdir(), "flint-brand-"));
const render = (target: string) => path.join(dir, `${target}.png`);

for (const [source, target, size] of outputs) {
  run([
    "rsvg-convert",
    "-w",
    `${size}`,
    "-h",
    `${size}`,
    `assets/${source}.svg`,
    "-o",
    render(target),
  ]);
}

run([
  "magick",
  render("icon-512"),
  "-define",
  "icon:auto-resize=48,32,16",
  "public/favicon.ico",
]);

run([
  "bunx",
  "--bun",
  "sharp-cli@6.1.2",
  "--input",
  ...outputs.map(([, target]) => render(target)),
  "--output",
  "public",
  "--format",
  "png",
  "--palette",
  "--quality",
  "95",
  "--compressionLevel",
  "9",
  "--effort",
  "10",
]);

rmSync(dir, { recursive: true });

run([
  "bunx",
  "--bun",
  "svgo@4.1.0",
  "--multipass",
  "--final-newline",
  "assets/icon-rounded.svg",
  "--output",
  "public/favicon.svg",
]);
