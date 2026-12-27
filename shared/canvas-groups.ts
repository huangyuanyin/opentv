import type { CanvasEdge, CanvasNode, WorkflowTemplate } from './types.ts';
import { normalizeSheet, placeSheet, type StoryboardSheet } from './storyboard-sheet.ts';

export interface CanvasGroup {
  id: string;
  name: string;
  color: string;
  nodeIds: string[];
  storyboardSheet?: StoryboardSheet;
  padding?: { left: number; top: number; right: number; bottom: number };
}

export interface CanvasGraph {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  groups?: CanvasGroup[];
}

export type TemplateInput = CanvasGraph & Pick<WorkflowTemplate, 'name'> &
  Partial<Pick<WorkflowTemplate, 'id' | 'description' | 'category' | 'aspectRatio' | 'tags'>>;

export const defaultGroupColor = '#3b82f6';

export function createGroupId() {
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return 'group-' + id;
}

// Keep direct memberships from older nested documents. A container without
// members has no representation in the flat canvas or in the node list.
export function normalizeGroups(input: CanvasGroup[] | undefined, nodes: (Pick<CanvasNode, 'id'> & Partial<Pick<CanvasNode, 'type'>>)[]) {
  if (!Array.isArray(input) || !input.length) return [];
  const available = new Map(nodes.map(n => [n.id, n.type]));
  const reserved = new Set(available.keys());
  const groups: CanvasGroup[] = [];
  for (const g of input) {
    if (!g || typeof g.id !== 'string' || !g.id || reserved.has(g.id) || !Array.isArray(g.nodeIds)) continue;
    const sheet = g.storyboardSheet;
    const nodeIds = g.nodeIds.filter((id: string) =>
      (!sheet || !available.get(id) || available.get(id) === 'image') && available.delete(id));
    if (!nodeIds.length) continue;
    reserved.add(g.id);
    const pad = g.padding;
    const validPadding = pad && [pad.left, pad.top, pad.right, pad.bottom].every(v =>
      Number.isFinite(v) && v >= 0 && v <= 100000);
    groups.push({
      id: g.id, name: typeof g.name === 'string' ? g.name : '',
      color: typeof g.color === 'string' && /^#[0-9a-f]{6}$/i.test(g.color) ? g.color : defaultGroupColor,
      nodeIds,
      ...(sheet && { storyboardSheet: normalizeSheet(sheet, nodeIds.length) }),
      ...(validPadding && { padding: { left: pad.left, top: pad.top, right: pad.right, bottom: pad.bottom } }),
    });
  }
  return groups;
}

// Keep the old origin when the first row is deleted or regrouped. A merge can
// supply a resolved origin because individual node positions may disagree.
export function normalizeGroupLayout(input: CanvasGroup[] | undefined, nodes: CanvasNode[], options: {
  before?: CanvasGraph; origins?: Map<string, CanvasNode['position']>;
} = {}) {
  const { before, origins } = options;
  const groups = normalizeGroups(input, nodes);
  for (const group of groups) {
    if (!group.storyboardSheet) continue;
    const old = before?.groups?.find(g => g.id === group.id);
    if (before && (!old?.storyboardSheet || old.nodeIds.length <= group.nodeIds.length)) continue;
    const origin = origins?.get(group.id) ?? before?.nodes.find(n => n.id === old?.nodeIds[0])?.position;
    nodes = placeSheet(nodes, group, origin);
  }
  return { nodes, groups };
}

export function afterNodeRemoval(current: CanvasGraph, nodes: CanvasNode[]): Pick<CanvasGraph, 'nodes' | 'groups'> {
  return current.groups && nodes.length < current.nodes.length
    ? normalizeGroupLayout(current.groups, nodes, { before: current }) : { nodes };
}

export function assignMembers(groups: CanvasGroup[], targets: ReadonlyMap<string, string | undefined>) {
  const additions = new Map<string, string[]>();
  for (const [node, group] of targets) {
    if (!group) continue;
    const list = additions.get(group) ?? [];
    list.push(node);
    additions.set(group, list);
  }
  return groups.map(g => ({
    ...g, nodeIds: [...g.nodeIds.filter(id => !targets.has(id)), ...(additions.get(g.id) ?? [])],
  })).filter(g => g.nodeIds.length);
}

export function wrapSelection(groups: CanvasGroup[], group: CanvasGroup) {
  const moved = new Map(group.nodeIds.map(id => [id, group.id]));
  return [...assignMembers(groups, moved), group];
}

function isWholeGroup(group: CanvasGroup, ids: Set<string>) {
  return Array.isArray(group?.nodeIds) && group.nodeIds.length > 0 && group.nodeIds.every(id => ids.has(id));
}

export function includesWholeGroup(groups: CanvasGroup[] | undefined, ids: Set<string>) {
  return Array.isArray(groups) && groups.some(g => isWholeGroup(g, ids));
}

export function completeGroups(groups: CanvasGroup[] | undefined, selected: Set<string>) {
  return Array.isArray(groups) ? groups.filter(g => isWholeGroup(g, selected)) : [];
}

export function remapGroups(groups: CanvasGroup[] | undefined, ids: Map<string, string>) {
  const complete = completeGroups(groups, new Set(ids.keys()));
  return normalizeGroups(complete, Array.from(ids.keys(), id => ({ id }))).map(g => ({
    ...g, id: createGroupId(), nodeIds: g.nodeIds.map(id => ids.get(id)!),
  }));
}
