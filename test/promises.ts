import type { Effect } from "effect";

import { deleteAttachment as deleteAttachmentEffect } from "~/server/attachments/records";
import { uploadFile as uploadFileEffect } from "~/server/attachments/upload";
import { signIn as signInEffect } from "~/server/auth/users";
import {
  createComment as createCommentEffect,
  deleteComment as deleteCommentEffect,
  getComment as getCommentEffect,
  listComments as listCommentsEffect,
  updateComment as updateCommentEffect,
} from "~/server/comments";
import {
  findIssue as findIssueEffect,
  getIssue as getIssueEffect,
  listIssueEvents as listIssueEventsEffect,
} from "~/server/issues/read";
import {
  createIssue as createIssueEffect,
  deleteIssue as deleteIssueEffect,
  restoreIssue as restoreIssueEffect,
  updateIssue as updateIssueEffect,
} from "~/server/issues/write";
import {
  createLabel as createLabelEffect,
  deleteLabel as deleteLabelEffect,
  listLabels as listLabelsEffect,
  updateLabel as updateLabelEffect,
} from "~/server/labels";
import { getMe as getMeEffect } from "~/server/me";
import {
  addMember as addMemberEffect,
  listMembers as listMembersEffect,
  removeMember as removeMemberEffect,
  updateMember as updateMemberEffect,
} from "~/server/members";
import {
  createProject as createProjectEffect,
  deleteProject as deleteProjectEffect,
  getProject as getProjectEffect,
  listProjects as listProjectsEffect,
  updateProject as updateProjectEffect,
} from "~/server/projects";
import {
  listPresence as listPresenceEffect,
  sweepPresence as sweepPresenceEffect,
  updatePresence as updatePresenceEffect,
} from "~/server/realtime/presence";
import type { ServerServices } from "~/server/runtime";
import { search as searchEffect } from "~/server/search";
import {
  createToken as createTokenEffect,
  revokeToken as revokeTokenEffect,
} from "~/server/tokens";
import {
  listTrash as listTrashEffect,
  purgeIssue as purgeIssueEffect,
  purgePage as purgePageEffect,
  purgeTrash as purgeTrashEffect,
} from "~/server/trash";
import { triage as triageEffect } from "~/server/triage";
import {
  deliverDue as deliverDueEffect,
  purgeDeliveries as purgeDeliveriesEffect,
} from "~/server/webhooks/deliver";
import {
  createWebhook as createWebhookEffect,
  deleteWebhook as deleteWebhookEffect,
  listDeliveries as listDeliveriesEffect,
  listWebhooks as listWebhooksEffect,
} from "~/server/webhooks/http";
import { movePage as movePageEffect } from "~/server/wiki/move";
import {
  getPage as getPageEffect,
  getPageById as getPageByIdEffect,
  getRevision as getRevisionEffect,
  listPages as listPagesEffect,
  listRevisions as listRevisionsEffect,
} from "~/server/wiki/read";
import { restoreRevision as restoreRevisionEffect } from "~/server/wiki/revisions";
import {
  deletePage as deletePageEffect,
  deletePageById as deletePageByIdEffect,
  restorePage as restorePageEffect,
} from "~/server/wiki/trash";
import {
  patchPage as patchPageEffect,
  putPage as putPageEffect,
} from "~/server/wiki/write";
import {
  createWorkspace as createWorkspaceEffect,
  deleteWorkspace as deleteWorkspaceEffect,
  removeLogo as removeLogoEffect,
  setLogo as setLogoEffect,
  updateWorkspace as updateWorkspaceEffect,
} from "~/server/workspaces";

import { testRuntime } from "./runtime";

export { presenceTtlMs } from "~/server/realtime/presence";

const promised =
  <Args extends unknown[], A, E>(
    effect: (...args: Args) => Effect.Effect<A, E, ServerServices>
  ) =>
  async (...args: Args) =>
    await testRuntime.runPromise(effect(...args));

export const getMe = promised(getMeEffect);
export const signIn = promised(signInEffect);

export const uploadFile = promised(uploadFileEffect);
export const deleteAttachment = promised(deleteAttachmentEffect);

export const createIssue = promised(createIssueEffect);
export const updateIssue = promised(updateIssueEffect);
export const deleteIssue = promised(deleteIssueEffect);
export const restoreIssue = promised(restoreIssueEffect);
export const getIssue = promised(getIssueEffect);
export const findIssue = promised(findIssueEffect);
export const listIssueEvents = promised(listIssueEventsEffect);

export const createWorkspace = promised(createWorkspaceEffect);
export const updateWorkspace = promised(updateWorkspaceEffect);
export const deleteWorkspace = promised(deleteWorkspaceEffect);
export const setLogo = promised(setLogoEffect);
export const removeLogo = promised(removeLogoEffect);

export const addMember = promised(addMemberEffect);
export const listMembers = promised(listMembersEffect);
export const updateMember = promised(updateMemberEffect);
export const removeMember = promised(removeMemberEffect);

export const createProject = promised(createProjectEffect);
export const getProject = promised(getProjectEffect);
export const listProjects = promised(listProjectsEffect);
export const updateProject = promised(updateProjectEffect);
export const deleteProject = promised(deleteProjectEffect);

export const createLabel = promised(createLabelEffect);
export const listLabels = promised(listLabelsEffect);
export const updateLabel = promised(updateLabelEffect);
export const deleteLabel = promised(deleteLabelEffect);

export const createToken = promised(createTokenEffect);
export const revokeToken = promised(revokeTokenEffect);

export const createWebhook = promised(createWebhookEffect);
export const deleteWebhook = promised(deleteWebhookEffect);
export const listDeliveries = promised(listDeliveriesEffect);
export const listWebhooks = promised(listWebhooksEffect);
export const deliverDue = promised(deliverDueEffect);
export const purgeDeliveries = promised(purgeDeliveriesEffect);

export const updatePresence = promised(updatePresenceEffect);
export const listPresence = promised(listPresenceEffect);
export const sweepPresence = promised(sweepPresenceEffect);

export const putPage = promised(putPageEffect);
export const patchPage = promised(patchPageEffect);
export const getPage = promised(getPageEffect);
export const getPageById = promised(getPageByIdEffect);
export const listPages = promised(listPagesEffect);
export const deletePage = promised(deletePageEffect);
export const deletePageById = promised(deletePageByIdEffect);
export const movePage = promised(movePageEffect);
export const restorePage = promised(restorePageEffect);
export const listRevisions = promised(listRevisionsEffect);
export const getRevision = promised(getRevisionEffect);
export const restoreRevision = promised(restoreRevisionEffect);

export const createComment = promised(createCommentEffect);
export const listComments = promised(listCommentsEffect);
export const getComment = promised(getCommentEffect);
export const updateComment = promised(updateCommentEffect);
export const deleteComment = promised(deleteCommentEffect);

export const listTrash = promised(listTrashEffect);
export const purgeIssue = promised(purgeIssueEffect);
export const purgePage = promised(purgePageEffect);
export const purgeTrash = promised(purgeTrashEffect);

export const search = promised(searchEffect);
export const triage = promised(triageEffect);
