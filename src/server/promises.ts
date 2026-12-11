import {
  createLabel as createLabelEffect,
  deleteLabel as deleteLabelEffect,
  listLabels as listLabelsEffect,
  updateLabel as updateLabelEffect,
} from "~/server/labels";
import { promised } from "~/server/legacy";
import {
  addMember as addMemberEffect,
  listMembers as listMembersEffect,
  removeMember as removeMemberEffect,
  updateMember as updateMemberEffect,
} from "~/server/members";
import {
  listPresence as listPresenceEffect,
  updatePresence as updatePresenceEffect,
} from "~/server/presence";
import {
  createProject as createProjectEffect,
  deleteProject as deleteProjectEffect,
  getProject as getProjectEffect,
  listProjects as listProjectsEffect,
  updateProject as updateProjectEffect,
} from "~/server/projects";
import {
  createToken as createTokenEffect,
  revokeToken as revokeTokenEffect,
} from "~/server/tokens";
import {
  createWorkspace as createWorkspaceEffect,
  deleteWorkspace as deleteWorkspaceEffect,
  removeLogo as removeLogoEffect,
  setLogo as setLogoEffect,
  updateWorkspace as updateWorkspaceEffect,
} from "~/server/workspaces";

export { presenceTtlMs, sweepPresence } from "~/server/presence";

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

export const updatePresence = promised(updatePresenceEffect);
export const listPresence = promised(listPresenceEffect);
