import { normalizeGroupLayout, normalizeGroups } from '../../../shared/canvas-groups.ts';
import type { CanvasDocument } from '@shared/types';
import type { CanvasHistorySnapshot } from './useAppStore';

// Group commands own membership, presentation and the positions they moved.
// Keep the live graph when undoing them, even after another editor has saved.
export function groupHistory(before: CanvasDocument, after: CanvasHistorySnapshot, copy?: boolean): CanvasHistorySnapshot {
  const { nodes, edges, groups = [] } = before;
  const moved = copy ? [] : after.nodes.flatMap(({ id, position }, i) =>
    nodes[i]?.position === position ? [] : [{ id, position }]);
  return { nodes, edges, groups, groupEdit: { groups: after.groups ?? [], moved, copy } };
}

export function groupOwners(groups: CanvasDocument['groups']) {
  const owners = new Map<string, string>();
  for (const group of groups ?? []) {
    for (const id of group.nodeIds) owners.set(id, group.id);
  }
  return owners;
}

// Membership has already been resolved. Compare the relative order of surviving
// shots only, so an addition/deletion doesn't count as reordering every slot.
export function mergeSheetOrder(members: string[], base: string[], preferred: string[], other: string[]) {
  const common = new Set(members);
  for (const ids of [base, preferred, other]) {
    const present = new Set(ids);
    for (const id of common) if (!present.has(id)) common.delete(id);
  }
  const retained = (id: string) => common.has(id);
  const before = base.filter(retained), a = preferred.filter(retained), b = other.filter(retained);
  let conflict = false;
  const merged = before.map((id, i) => {
    if (id === a[i]) return b[i];
    if (id !== b[i] && a[i] !== b[i]) conflict = true;
    return a[i];
  });
  // Two partial moves can also claim the same shot at different indices.
  if (new Set(merged).size !== common.size) conflict = true;
  const order = conflict ? a : merged;
  let i = 0;
  return { nodeIds: members.map(id => retained(id) ? order[i++] : id), conflict };
}

export function restoreGroupEdit(current: CanvasDocument, snapshot: CanvasHistorySnapshot): CanvasHistorySnapshot {
  if (snapshot.fields) return snapshot;
  const edit = snapshot.groupEdit;
  // Ordinary edits only own membership changes caused by adding or removing
  // nodes. Project the old groups onto the live nodes to detect remote edits.
  const groups = edit?.groups ?? normalizeGroups(snapshot.groups, current.nodes);
  let { nodes, edges } = snapshot;
  // A member copy also adds a node, so restore the graph from the snapshot.
  if (edit && !edit.copy) {
    const moved = new Map(edit.moved.map(n => [n.id, n.position]));
    const previous = new Map(nodes.map(n => [n.id, n.position]));
    nodes = current.nodes.map(n => {
      const after = moved.get(n.id), position = previous.get(n.id);
      return position && after?.x === n.position.x && after.y === n.position.y ? { ...n, position } : n;
    });
    edges = current.edges;
  }
  const live = new Map(current.groups?.map(g => [g.id, g]));
  const after = new Map(groups.map(g => [g.id, g]));
  // Restore a node's previous group only if nobody has reassigned it since.
  const writtenOwner = groupOwners(groups);
  const liveOwner = groupOwners(current.groups);
  const reassigned = (id: string) => writtenOwner.get(id) !== liveOwner.get(id);
  const restored = (snapshot.groups ?? []).flatMap(group => {
    const saved = live.get(group.id);
    live.delete(group.id);
    const base = after.get(group.id);
    if (base && !saved) return [];
    const next = { ...(saved ?? group) };
    if (JSON.stringify(group.nodeIds) !== JSON.stringify(base?.nodeIds)) {
      next.nodeIds = [...group.nodeIds.filter(id => !reassigned(id)), ...saved?.nodeIds.filter(reassigned) ?? []];
      if (group.storyboardSheet && base?.storyboardSheet && saved?.storyboardSheet) {
        next.nodeIds = mergeSheetOrder(next.nodeIds, base.nodeIds, saved.nodeIds, group.nodeIds).nodeIds;
      }
    }
    // Revert only fields that still have the value written by this command.
    if (edit && base && saved) {
      for (const key of ['name', 'color', 'padding', 'storyboardSheet'] as const) {
        if (JSON.stringify(base[key]) === JSON.stringify(saved[key])) Reflect.set(next, key, group[key]);
      }
    }
    return [next];
  });
  for (const g of live.values()) restored.push({ ...g, nodeIds: g.nodeIds.filter(reassigned) });
  return { edges, ...normalizeGroupLayout(restored, nodes) };
}
