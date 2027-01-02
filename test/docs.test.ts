import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import type { Command } from "commander";

import { createProgram } from "../cli/program";
import { scripts } from "../package.json";

const { stdout } = Bun.spawnSync(["git", "ls-files", "*.md"]);

const documents = await Promise.all(
  stdout
    .toString()
    .trim()
    .split("\n")
    .map(async (file) => ({ file, text: await Bun.file(file).text() }))
);

const anchors = (text: string) =>
  [...text.matchAll(/^#+ (?<title>.+)$/gmu)].map(({ groups }) =>
    (groups?.["title"] ?? "")
      .toLowerCase()
      .replaceAll(/[^\w\s-]/gu, "")
      .replaceAll(" ", "-")
  );

test("relative links in the documents lead to a file and a heading", async () => {
  const broken: string[] = [];

  for (const { file, text } of documents) {
    const links = text
      .replaceAll(/`[^`\n]*`/gu, "")
      .matchAll(
        /\]\((?!https?:|\/)(?<target>[^)#\s]*)(?:#(?<anchor>[^)\s]+))?\)/gu
      );

    for (const { 0: link, groups } of links) {
      const linked = groups?.["target"] ?? "";

      const target =
        linked === "" ? file : path.join(path.dirname(file), linked);

      const anchor = groups?.["anchor"];

      if (
        !existsSync(target) ||
        (anchor !== undefined &&
          // oxlint-disable-next-line no-await-in-loop -- Few links have an anchor.
          !anchors(await Bun.file(target).text()).includes(anchor))
      ) {
        broken.push(`${file}: ${link}`);
      }
    }
  }

  expect(broken).toEqual([]);
});

test("every bun run in the documents names a script of package.json", () => {
  const unknown = documents.flatMap(({ file, text }) =>
    [...text.matchAll(/\bbun run (?<script>[a-z][\w:-]*)/gu)].flatMap(
      ({ 0: command, groups }) =>
        Object.hasOwn(scripts, groups?.["script"] ?? "")
          ? []
          : [`${file}: ${command}`]
    )
  );

  expect(unknown).toEqual([]);
});

const unknownWord = (program: Command, line: string) => {
  const words = line.match(/"[^"]*"|\S+/gu)?.slice(1) ?? [];
  let command = program;

  for (const word of words) {
    if (/^(?:[#|)]|<<)/u.test(word)) {
      return null;
    }

    if (word.startsWith("-") && word !== "-") {
      const known = [...program.options, ...command.options].some(
        ({ long, short }) => word === long || word === short
      );

      if (!known && !["--help", "--version"].includes(word)) {
        return word;
      }
    } else if (command.commands.length > 0) {
      const next = command.commands.find(
        (child) => child.name() === word || child.aliases().includes(word)
      );

      if (next === undefined && !/^[<`]/u.test(word)) {
        return word;
      }

      command = next ?? command;
    }
  }

  return null;
};

test("every flint command in the documents exists with its options", () => {
  const program = createProgram();

  const commands = documents.flatMap(({ file, text }) =>
    [
      ...text.matchAll(
        /(?:^(?:\$ )?|`|"\$\()(?<command>flint [a-z-][^`\n]*?)(?:\)"|`|$)/gmu
      ),
    ].map(({ groups }) => ({ command: groups?.["command"] ?? "", file }))
  );

  const wrong = commands.flatMap(({ command, file }) => {
    const word = unknownWord(program, command);

    return word === null ? [] : [`${file}: ${command} (${word})`];
  });

  expect(commands).not.toEqual([]);
  expect(wrong).toEqual([]);
});
