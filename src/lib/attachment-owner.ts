import { apiUrl, flint } from "~/lib/api";
import type { Attachment } from "~/lib/api-types";

export type AttachmentOwner =
  | `issue:${string}`
  | `page:${string}`
  | `project:${string}`;

export const issueFiles = (key: string): AttachmentOwner => `issue:${key}`;

export const pageFiles = (id: string): AttachmentOwner => `page:${id}`;

export const projectFiles = (key: string): AttachmentOwner => `project:${key}`;

const split = (owner: AttachmentOwner) => {
  const colon = owner.indexOf(":");

  return { id: owner.slice(colon + 1), kind: owner.slice(0, colon) };
};

export const listAttachments = async (
  owner: AttachmentOwner
): Promise<Attachment[]> => {
  const { id, kind } = split(owner);

  if (kind === "issue") {
    return await flint((client) =>
      client.attachments.listIssue({ params: { issueKey: id } })
    );
  }

  if (kind === "page") {
    return await flint((client) =>
      client.attachments.listPage({ params: { pageId: id } })
    );
  }

  return [];
};

export const uploadUrl = (owner: AttachmentOwner) => {
  const { id, kind } = split(owner);
  const urls = apiUrl().attachments;

  if (kind === "issue") {
    return urls.uploadIssue({ params: { issueKey: id } });
  }

  if (kind === "page") {
    return urls.uploadPage({ params: { pageId: id } });
  }

  return urls.uploadProject({ params: { key: id } });
};

export const deleteAttachment = async (id: string) => {
  await flint((client) =>
    client.attachments.delete({ params: { attachmentId: id } })
  );
};
