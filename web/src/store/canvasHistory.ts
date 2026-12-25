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
  const restored = (snapshot.groups ?? []).flatMap(group => {
    const saved = live.get(group.id);
    live.delete(group.id);
    const base = after.get(group.id);
    if (!base) return [saved ?? group];
    if (!saved) return [];
    // Revert only fields that still have the value written by this command.
    const next = { ...group };
    for (const key of ['name', 'color', 'padding', 'nodeIds'] as const) {
      if (JSON.stringify(base[key]) !== JSON.stringify(saved[key])) Object.assign(next, { [key]: saved[key] });
    }
    return [next];
  });
  for (const g of live.values()) if (!after.has(g.id)) restored.push(g);
  return { nodes, edges: current.edges, groups: normalizeGroups(restored, nodes) };
}
