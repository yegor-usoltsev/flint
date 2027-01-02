import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyIcon } from "lucide-react";
import { useState } from "react";
import type { SubmitEvent } from "react";

import { LoadFailed } from "~/components/load-failed";
import { SettingsRow, SettingsSection } from "~/components/settings-page";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Skeleton } from "~/components/ui/skeleton";
import { flint } from "~/lib/api";
import type { CreatedWebhook, Webhook, WebhookDelivery } from "~/lib/api-types";
import { copySecret } from "~/lib/copy";
import { notifyError } from "~/lib/notify";
import { webhookDeliveriesQuery, webhooksQuery } from "~/lib/queries";
import { site } from "~/lib/site";

const dateTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

const formatTime = (value: string) => dateTime.format(new Date(value));

const WebhookSecret = ({ webhook }: { webhook: CreatedWebhook }) => (
  <>
    <DialogHeader>
      <DialogTitle>Copy the secret now</DialogTitle>
      <DialogDescription>
        Flint shows it only once. The receiver checks the signature of each
        request with it.
      </DialogDescription>
    </DialogHeader>
    <div className="flex gap-2">
      <Input
        aria-label="Webhook secret"
        onFocus={(event) => {
          event.target.select();
        }}
        readOnly
        value={webhook.secret}
      />
      <Button
        onClick={() => {
          void copySecret(webhook.secret);
        }}
        variant="outline"
      >
        <CopyIcon data-icon="inline-start" />
        Copy
      </Button>
    </div>
    <DialogFooter>
      <DialogClose render={<Button />}>Done</DialogClose>
    </DialogFooter>
  </>
);

const WebhookForm = ({ projectKey }: { projectKey: string }) => {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");

  const create = useMutation({
    mutationFn: async (): Promise<CreatedWebhook> =>
      await flint((client) =>
        client.webhooks.create({
          params: { key: projectKey },
          payload: { url },
        })
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: webhooksQuery(projectKey).queryKey,
      });
    },
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    create.mutate();
  };

  if (create.data !== undefined) {
    return <WebhookSecret webhook={create.data} />;
  }

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>Add webhook</DialogTitle>
        <DialogDescription>
          Everything in the requests, such as issue titles and comments, goes to
          this address.
        </DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor="webhook-url">URL</FieldLabel>
        <Input
          aria-invalid={create.isError || undefined}
          autoComplete="off"
          autoFocus
          id="webhook-url"
          maxLength={2000}
          onChange={(event) => {
            setUrl(event.target.value);
          }}
          placeholder="https://example.com/hook"
          required
          spellCheck={false}
          type="url"
          value={url}
        />
        {create.isError ? (
          <FieldError>{create.error.message}</FieldError>
        ) : null}
      </Field>
      <DialogFooter>
        <Button disabled={create.isPending} type="submit">
          Add webhook
        </Button>
      </DialogFooter>
    </form>
  );
};

const AddWebhook = ({ projectKey }: { projectKey: string }) => (
  <Dialog>
    <DialogTrigger render={<Button variant="outline" />}>
      Add webhook
    </DialogTrigger>
    <DialogContent>
      <WebhookForm projectKey={projectKey} />
    </DialogContent>
  </Dialog>
);

const outcomeOf = ({
  attempts,
  deliveredAt,
  nextAttemptAt,
  result,
}: WebhookDelivery) => {
  if (attempts === 0) {
    return "Waiting";
  }

  const outcome = `${result ?? "Sending"} · attempt ${attempts}`;

  if (deliveredAt !== null) {
    return `Delivered · ${outcome}`;
  }

  return nextAttemptAt === null
    ? `Gave up · ${outcome}`
    : `${outcome} · next ${formatTime(nextAttemptAt)}`;
};

const DeliveryRow = ({ delivery }: { delivery: WebhookDelivery }) => (
  <li className="flex flex-col gap-0.5 py-2">
    <span className="flex flex-wrap items-baseline gap-x-2">
      <code className="font-mono text-xs">{delivery.event}</code>
      <span className="font-medium">{delivery.issueKey}</span>
      <time
        className="text-muted-foreground ml-auto text-xs"
        dateTime={delivery.createdAt}
      >
        {formatTime(delivery.createdAt)}
      </time>
    </span>
    <span
      className={
        delivery.deliveredAt === null && delivery.result !== null
          ? "text-destructive text-xs"
          : "text-muted-foreground text-xs"
      }
    >
      {outcomeOf(delivery)}
    </span>
  </li>
);

const DeliveryLog = ({ webhookId }: { webhookId: string }) => {
  const deliveries = useQuery(webhookDeliveriesQuery(webhookId));

  if (deliveries.isPending) {
    return <Skeleton className="h-20 w-full" />;
  }

  if (deliveries.data === undefined) {
    return (
      <LoadFailed
        error={deliveries.error}
        onRetry={() => {
          void deliveries.refetch();
        }}
        title="Deliveries could not load"
      />
    );
  }

  if (deliveries.data.length === 0) {
    return (
      <p className="text-muted-foreground">
        Nothing sent yet. Change the status of an issue to send a request.
      </p>
    );
  }

  return (
    <ul className="flex flex-col divide-y">
      {deliveries.data.map((delivery) => (
        <DeliveryRow delivery={delivery} key={delivery.id} />
      ))}
    </ul>
  );
};

const DeleteWebhook = ({
  projectKey,
  webhook,
}: {
  projectKey: string;
  webhook: Webhook;
}) => {
  const queryClient = useQueryClient();

  const remove = useMutation({
    mutationFn: async () => {
      await flint((client) =>
        client.webhooks.delete({ params: { webhookId: webhook.id } })
      );
    },
    onError: notifyError("Webhook not deleted"),
    onSettled: async () => {
      await queryClient.invalidateQueries({
        queryKey: webhooksQuery(projectKey).queryKey,
      });
    },
  });

  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={<Button aria-label={`Delete ${webhook.url}`} variant="ghost" />}
      >
        Delete
      </AlertDialogTrigger>
      <AlertDialogContent className="wrap-anywhere">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this webhook?</AlertDialogTitle>
          <AlertDialogDescription>
            {webhook.url} gets no more requests, including the ones that still
            wait, and its log is deleted.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={remove.isPending}
            onClick={() => {
              remove.mutate();
            }}
            variant="destructive"
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const WebhookRow = ({
  projectKey,
  webhook,
}: {
  projectKey: string;
  webhook: Webhook;
}) => (
  <SettingsRow
    description={`Added by ${webhook.createdBy.username}${webhook.viaApi ? " via API" : ""} · ${formatTime(webhook.createdAt)}`}
    label={<span className="wrap-anywhere">{webhook.url}</span>}
    stacked
  >
    <div className="flex gap-2">
      <Dialog>
        <DialogTrigger
          render={
            <Button
              aria-label={`Deliveries to ${webhook.url}`}
              variant="ghost"
            />
          }
        >
          Deliveries
        </DialogTrigger>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Deliveries</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              Requests of the last week to {webhook.url}, at most 50
            </DialogDescription>
          </DialogHeader>
          <DeliveryLog webhookId={webhook.id} />
        </DialogContent>
      </Dialog>
      <DeleteWebhook projectKey={projectKey} webhook={webhook} />
    </div>
  </SettingsRow>
);

const WebhookRows = ({ projectKey }: { projectKey: string }) => {
  const webhooks = useQuery(webhooksQuery(projectKey));

  if (webhooks.isPending) {
    return <Skeleton className="my-3 h-9 w-full" />;
  }

  if (webhooks.data === undefined) {
    return (
      <div className="py-4">
        <LoadFailed
          error={webhooks.error}
          onRetry={() => {
            void webhooks.refetch();
          }}
          title="Webhooks could not load"
        />
      </div>
    );
  }

  return webhooks.data.length === 0 ? (
    <p className="text-muted-foreground py-4">No webhooks yet.</p>
  ) : (
    webhooks.data.map((webhook) => (
      <WebhookRow key={webhook.id} projectKey={projectKey} webhook={webhook} />
    ))
  );
};

export const ProjectWebhooks = ({ projectKey }: { projectKey: string }) => (
  <SettingsSection
    action={<AddWebhook projectKey={projectKey} />}
    description={
      <>
        Flint sends a signed request to these addresses when an issue is
        created, its status or labels change, or someone comments.{" "}
        <a
          className="underline underline-offset-2"
          href={site.webhooksGuide}
          rel="noreferrer"
          target="_blank"
        >
          What the requests contain
        </a>
      </>
    }
    title="Webhooks"
  >
    <WebhookRows projectKey={projectKey} />
  </SettingsSection>
);
