import { normalizeGroups } from '../../../shared/canvas-groups.ts';
import type { CanvasDocument } from '@shared/types';
import type { CanvasHistorySnapshot } from './useAppStore';

// Group commands own membership, presentation and the positions they moved.
// Keep the live graph when undoing them, even after another editor has saved.
export function groupHistory(before: CanvasDocument, after: CanvasHistorySnapshot): CanvasHistorySnapshot {
  const { nodes, edges, groups } = before;
  const moved = after.nodes.flatMap(({ id, position }, i) =>
    nodes[i]?.position === position ? [] : [{ id, position }]);
  return { nodes, edges, groups: groups ?? [], groupEdit: { groups: after.groups ?? [], moved } };
}

export function groupOwners(groups: CanvasDocument['groups']) {
  const owners = new Map<string, string>();
  for (const group of groups ?? []) {
    for (const id of group.nodeIds) owners.set(id, group.id);
  }
  return owners;
}

export function restoreGroupEdit(current: CanvasDocument, snapshot: CanvasHistorySnapshot): CanvasHistorySnapshot {
  const edit = snapshot.groupEdit;
  if (!edit) return snapshot;
  const moved = new Map(edit.moved.map(n => [n.id, n.position]));
  const previous = new Map(snapshot.nodes.map(n => [n.id, n.position]));
  const nodes = current.nodes.map(n => {
    const after = moved.get(n.id), position = previous.get(n.id);
    return position && after?.x === n.position.x && after.y === n.position.y ? { ...n, position } : n;
  });
  const live = new Map(current.groups?.map(g => [g.id, g]));
  const after = new Map(edit.groups.map(g => [g.id, g]));
  // Restore a node's previous group only if nobody has reassigned it since.
  const writtenOwner = groupOwners(edit.groups);
  const liveOwner = groupOwners(current.groups);
  const reassigned = (id: string) => writtenOwner.get(id) !== liveOwner.get(id);
  const restored = (snapshot.groups ?? []).flatMap(group => {
    const saved = live.get(group.id);
    live.delete(group.id);
    const base = after.get(group.id);
    if (!base) {
      const returning = group.nodeIds.filter(id => !reassigned(id));
      return [{ ...(saved ?? group), nodeIds: saved ? [...returning, ...saved.nodeIds] : returning }];
    }
    if (!saved) return [];
    const next = { ...group, nodeIds: saved.nodeIds };
    if (JSON.stringify(group.nodeIds) !== JSON.stringify(base.nodeIds)) {
      next.nodeIds = [...group.nodeIds.filter(id => !reassigned(id)), ...saved.nodeIds.filter(reassigned)];
    }
    // Revert only fields that still have the value written by this command.
    for (const key of ['name', 'color', 'padding'] as const) {
      if (JSON.stringify(base[key]) !== JSON.stringify(saved[key])) Object.assign(next, { [key]: saved[key] });
    }
    return [next];
  });
  for (const g of live.values()) restored.push({ ...g, nodeIds: g.nodeIds.filter(reassigned) });
  return { nodes, edges: current.edges, groups: normalizeGroups(restored, nodes) };
}
