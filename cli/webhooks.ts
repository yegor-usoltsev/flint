import type { Command } from "commander";

import {
  action,
  confirm,
  flint,
  localTime,
  readConfig,
  table,
  yesFlags,
} from "./client.ts";

export const registerWebhooks = (program: Command) => {
  const webhook = program
    .command("webhook")
    .description("Send events of a project to a URL (admin)");

  webhook
    .command("list")
    .description("List the webhooks of a project")
    .argument("<key>", "project key")
    .action(
      action(async (key: string) => {
        const webhooks = await flint(await readConfig(), (client) =>
          client.webhooks.list({ params: { key } })
        );

        return {
          result: webhooks,
          text: () =>
            table([
              ["ID", "ADDED", "BY", "URL"],
              ...webhooks.map(({ createdAt, createdBy, id, url, viaApi }) => [
                id,
                localTime(createdAt),
                `@${createdBy.username}${viaApi ? " via API" : ""}`,
                url,
              ]),
            ]),
        };
      })
    );

  webhook
    .command("create")
    .description("Add a webhook; its secret is shown only once")
    .argument("<key>", "project key")
    .argument("<url>", "https URL that gets the requests")
    .action(
      action(async (key: string, url: string) => {
        const created = await flint(await readConfig(), (client) =>
          client.webhooks.create({ params: { key }, payload: { url } })
        );

        return {
          result: created,
          text: () =>
            `${created.id}\n${created.secret}\nStore the secret now: Flint shows it only once.`,
        };
      })
    );

  webhook
    .command("log")
    .description("Show the last deliveries of a webhook")
    .argument("<id>", "webhook id")
    .action(
      action(async (webhookId: string) => {
        const deliveries = await flint(await readConfig(), (client) =>
          client.webhooks.deliveries({ params: { webhookId } })
        );

        return {
          result: deliveries,
          text: () =>
            table([
              ["CREATED", "EVENT", "ISSUE", "ATTEMPTS", "RESULT", "NEXT"],
              ...deliveries.map((item) => [
                localTime(item.createdAt),
                item.event,
                item.issueKey,
                String(item.attempts),
                item.result ?? "",
                item.nextAttemptAt === null
                  ? ""
                  : localTime(item.nextAttemptAt),
              ]),
            ]),
        };
      })
    );

  webhook
    .command("delete")
    .description("Delete a webhook with its log")
    .argument("<id>", "webhook id")
    .option(...yesFlags)
    .action(
      action(async (webhookId: string, options: { yes?: boolean }) => {
        await confirm(`Delete webhook ${webhookId}?`, options.yes);
        await flint(await readConfig(), (client) =>
          client.webhooks.delete({ params: { webhookId } })
        );

        return {
          result: { deleted: webhookId },
          text: () => `Deleted ${webhookId}`,
        };
      })
    );
};
