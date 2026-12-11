import path from "node:path";

const markers = [
  "API request failed",
  "flint/DbPool",
  "flint/StorageClient",
  "fragments.invalid",
];

const root = path.join(import.meta.dir, "../.output/public");
const leaks: string[] = [];

for await (const file of new Bun.Glob("**/*.js").scan(root)) {
  const text = await Bun.file(path.join(root, file)).text();

  for (const marker of markers) {
    if (text.includes(marker)) {
      leaks.push(`${file} contains ${marker}`);
    }
  }
}

if (leaks.length > 0) {
  console.error(`Server code reached the client bundle:\n${leaks.join("\n")}`);
  process.exit(1);
}
