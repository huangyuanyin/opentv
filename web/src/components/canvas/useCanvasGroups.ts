import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow, type NodeChange } from '@xyflow/react';
import { createGroupId, defaultGroupColor, normalizeGroups, wrapSelection } from '@shared/canvas-groups';
import { canvasOrder, initialGrid, placeSheet, settleSheets, sheetRatios, tileSize, type StoryboardSheet } from '@shared/storyboard-sheet';
import { groupFocusViewport } from './groupFocusViewport';
import { arrangeGroup, type GroupLayout, droppedGroups, groupFrames, resizeSheet, selectionBounds, type Measurements } from '@shared/group-layout';
import { getEmptyMediaNodeLayout, resolveMediaStageLayout } from '@shared/media-node-layout';
import type { CanvasDocument, CanvasGroup, CanvasNode } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { groupHistory } from '@/store/canvasHistory';
import { useI18n } from '@/store/useI18n';
import { api } from '@/api/client';

export function flowNodes(nodes: CanvasNode[], selected: string[], measured: Measurements,
  members: Set<string>, tiles: Map<string, StoryboardSheet>) {
  const ids = new Set(selected);
  return nodes.map(({ id, type, data, position }) => {
    const tile = tiles.get(id);
    return { id, data, position, type: tile ? 'storyboard' : type, style: tile && tileSize(tile),
      selected: ids.has(id), className: members.has(id) ? 'otv-group-member' : undefined, measured: measured[id] };
  });
}

export function applyCanvasSelection(changes: NodeChange[], nodes: CanvasNode[]) {
  const selection = changes.filter(change => change.type === 'select');
  if (!selection.length) return;
  const state = useAppStore.getState();
  const valid = new Set(nodes.map(n => n.id));
  const ids = new Set(state.selectedNodeIds.filter(id => valid.has(id)));
  for (const change of selection) {
    if (change.selected && valid.has(change.id)) ids.add(change.id);
    else ids.delete(change.id);
  }
  state.setSelectedNodeIds([...ids]);
}

export function useCanvasGroups(canvas: CanvasDocument | undefined, selection: string[], measured: Measurements, tick: number, stage: { w: number; h: number; barTop: number }) {
  const { canvasGroup: t, sheet } = useI18n();
  const edit = useAppStore(s => s.editGroups);
  // Node toolbars and the list use the same live card sizes as keyboard duplication.
  useLayoutEffect(() => {
    useAppStore.setState({ canvasMeasurements: measured });
    return () => useAppStore.setState({ canvasMeasurements: undefined });
  }, [measured]);
  const origin = useRef<CanvasDocument | undefined>(undefined);
  const [pinned, setPinned] = useState<ReturnType<typeof groupFrames>>([]);
  const nodes = canvas?.nodes;
  const groups = useMemo(() => normalizeGroups(canvas?.groups, nodes ?? []), [canvas?.groups, nodes]);
  const frames = useMemo(() => {
    void tick;
    if (!nodes || !groups.length) return [];
    const current = groupFrames(groups, nodes, measured);
    if (!pinned.length) return current;
    const previous = new Map(pinned.map(f => [f.group.id, f]));
    return current.map(f => {
      const old = previous.get(f.group.id);
      return old ? { ...old, group: f.group } : f;
    });
  }, [groups, nodes, measured, tick, pinned]);
  const memberIds = useMemo(() => new Set(groups.flatMap(g => g.nodeIds)), [groups]);
  const tiles = useMemo(() => new Map(groups.flatMap(g => g.storyboardSheet
    ? g.nodeIds.map(id => [id, g.storyboardSheet!] as const) : [])), [groups]);
  const ids = new Set(selection);
  const groupSelection = useAppStore(s => s.groupSelection);
  const exact = groups.find(g => g.nodeIds.length === ids.size && g.nodeIds.every(id => ids.has(id)));
  const selected = groupSelection ? exact : undefined;
  // Selection and viewport changes can unmount the toolbar mid-encode.
  const job = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => () => {
    job.current?.abort();
    job.current = null;
  }, [canvas?.projectId, canvas?.id]);
  async function stitch(size: 2048 | 4096) {
    if (!canvas || !selected?.storyboardSheet || job.current) return;
    const state = useAppStore.getState();
    const byId = new Map(canvas.nodes.map(n => [n.id, n.data]));
    const urls = selected.nodeIds.map(id => {
      const data = byId.get(id);
      const asset = data?.outputAssets?.[0];
      return asset?.kind === 'image' && data?.uploadState !== 'uploading' ? api.getAssetFileUrl(canvas.projectId, asset) : '';
    });
    if (urls.some(url => !url)) return state.pushToast(sheet.missing, 'warning');
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    try {
      const { stitchSheet } = await import('./stitchSheet');
      await stitchSheet(selected.name, urls, selected.storyboardSheet, size, controller.signal);
    } catch {
      if (!controller.signal.aborted) state.pushToast(sheet.failed, 'error');
    } finally {
      if (job.current === controller) job.current = null;
      if (!job.current) setBusy(false);
    }
  }
  const multiBounds = groupSelection && !selected && nodes ? selectionBounds(
    frames.filter(f => f.group.nodeIds.every(id => ids.has(id))), nodes.filter(n => ids.has(n.id)), measured,
  ) : undefined;
  const { getViewport, setViewport, fitBounds } = useReactFlow();
  const pendingCopy = useRef<string | undefined>(undefined);
  const { w, h, barTop } = stage;
  const safeHeight = Math.max(0, (barTop || h) - 12);
  function insert(source: 'duplicate' | 'clipboard', anchor?: { x: number; y: number }) {
    const state = useAppStore.getState();
    const placement = { measured, view: { ...getViewport(), w, h: safeHeight } };
    const pasted = source === 'duplicate' ? state.duplicateSelectedNodes(undefined, placement)
      : state.pasteClipboardNodes(anchor, placement);
    pendingCopy.current = useAppStore.getState().groupSelection ? pasted[0]?.id : undefined;
  }

  // Only zoom out when the complete copy cannot fit at the current scale.
  useLayoutEffect(() => {
    const id = pendingCopy.current;
    if (!id) return;
    pendingCopy.current = undefined;
    const rect = multiBounds ?? frames.find(f => f.group === selected);
    if (!rect || !selection.includes(id)) return;
    const { x, y, zoom } = getViewport();
    if (rect.width * zoom > w - 20 || rect.height * zoom > safeHeight - 80) {
      void fitBounds(rect, { padding: 0.3, duration: 180 });
      return;
    }
    const left = rect.x * zoom + x, top = rect.y * zoom + y;
    const dx = Math.max(10 - left, Math.min(0, w - 10 - left - rect.width * zoom));
    const dy = Math.max(80 - top, Math.min(0, safeHeight - top - rect.height * zoom));
    if (dx || dy) void setViewport({ x: x + dx, y: y + dy, zoom }, { duration: 180 });
  }, [fitBounds, frames, getViewport, multiBounds, safeHeight, selected, selection, setViewport, w]);

  function newGroup(title: string) {
    let i = 1;
    const names = new Set(groups.map(g => g.name));
    while (names.has(title + ' ' + i)) i++;
    return { id: createGroupId(), name: title + ' ' + i, color: defaultGroupColor, nodeIds: selection };
  }
  const create = selection.length > 1 && !exact ? () => {
    edit(wrapSelection(groups, newGroup(t.title)));
    useAppStore.getState().setSelectedNodeIds(selection, 'group');
  } : undefined;
  const images = selection.length && !selected?.storyboardSheet ? nodes?.filter(n => ids.has(n.id) && n.type === 'image') : undefined;
  const makeSheet = (selected || create) && nodes && images?.length === selection.length ? () => {
    const ratio = images[0].data.aspectRatio;
    const storyboardSheet: StoryboardSheet = {
      ...initialGrid(images.length), showNumbers: false, aspectRatio: sheetRatios.find(r => r === ratio) ?? '16:9',
    };
    const group = { ...(selected ?? newGroup(sheet.title)), nodeIds: canvasOrder(images), storyboardSheet };
    const next = selected ? groups.map(g => g === selected ? group : g) : wrapSelection(groups, group);
    edit(next, placeSheet(nodes, group));
    useAppStore.getState().setSelectedNodeIds(group.nodeIds, 'group');
  } : undefined;
  function updateSheet(settings: StoryboardSheet) {
    if (!nodes || !selected?.storyboardSheet) return;
    const next = resizeSheet(nodes, selected, settings, groups, ordinarySizes(nodes));
    edit(groups.map(g => g === selected ? next.group : g), next.nodes);
    useAppStore.getState().setSelectedNodeIds(next.group.nodeIds, 'group');
  }
  function ordinarySizes(nodes: CanvasNode[]) {
    // The measured sizes still belong to the tiles until the ordinary nodes mount.
    const sizes = { ...measured };
    for (const { id, data } of nodes) {
      if (!ids.has(id)) continue;
      const asset = data.outputAssets?.[0];
      const { width, cssAspect } = asset
        ? resolveMediaStageLayout({ asset, aspectRatio: data.aspectRatio }) : getEmptyMediaNodeLayout('image');
      const [w, h] = cssAspect.split('/').map(Number);
      sizes[id] = { width, height: width * h / w };
    }
    return sizes;
  }
  function releaseSheet(ungroup = false) {
    if (!nodes || !selected?.storyboardSheet) return;
    const group = { ...selected, storyboardSheet: undefined };
    const ordinary = groups.map(g => g === selected ? group : g);
    const arranged = arrangeGroup(group, ordinary, nodes, ordinarySizes(nodes), 'grid', { ...getViewport(), w, h });
    edit(ungroup ? arranged.groups.filter(g => g.id !== group.id) : arranged.groups, arranged.nodes);
    if (ungroup) useAppStore.getState().selectNode(null);
  }
  const ungroup = selected ? () => {
    if (selected.storyboardSheet) return releaseSheet(true);
    edit(groups.filter(g => g !== selected));
    useAppStore.getState().selectNode(null);
  } : undefined;
  function arrange(layout: GroupLayout) {
    if (!nodes || !selected) return;
    const next = arrangeGroup(selected, groups, nodes, measured, layout, { ...getViewport(), w, h });
    if (next.groups !== groups || next.nodes.some((n, i) => n.position.x !== nodes[i].position.x || n.position.y !== nodes[i].position.y)) {
      edit(next.groups, next.nodes);
    }
  }
  function change(group: CanvasGroup, patch: Partial<Pick<CanvasGroup, 'color' | 'name' | 'padding'>>) {
    edit(groups.map(g => g.id === group.id ? { ...g, ...patch } : g));
  }
  function onPointerDownCapture(e: React.PointerEvent) {
    if (!groupSelection || e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey) return;
    const id = (e.target as Element).closest<HTMLElement>('.react-flow__node')?.dataset.id;
    if (id) useAppStore.getState().selectNode(id);
  }
  function selectSheet(id: string, frames = groups) {
    const group = frames.find(g => g.storyboardSheet && g.nodeIds.includes(id));
    if (group) useAppStore.getState().setSelectedNodeIds(group.nodeIds, 'group');
  }
  function focusGroup(id: string, stage: HTMLElement | null) {
    const frame = frames.find(f => f.group.id === id);
    if (!frame || !stage) return false;
    const area = stage.getBoundingClientRect();
    const drawer = stage.closest('.otv-workspace')?.querySelector('.otv-drawer')?.getBoundingClientRect();
    let inset = drawer ? Math.max(0, drawer.right - area.left) : 0;
    // A pinned drawer in the normal layout already sits outside the stage.
    if (inset && area.width - inset < 380) {
      useAppStore.getState().setActiveDrawer(null);
      inset = 0;
    }
    const viewport = groupFocusViewport(frame, area.width, safeHeight || area.height, inset);
    void setViewport(viewport, { duration: 260 });
    return true;
  }
  function menuFor(nodeIds: string[], screenX: number, screenY: number, name: string) {
    const state = useAppStore.getState();
    const keep = state.groupSelection && nodeIds.every(id => ids.has(id));
    const targetIds = keep ? state.selectedNodeIds : nodeIds;
    state.setSelectedEdgeIds([]);
    if (!keep) state.setSelectedNodeIds(targetIds, 'group');
    const title = keep ? selected?.name : name;
    return { kind: 'group' as const, screenX, screenY, nodeIds: targetIds, name: title ?? t.selection(targetIds.length) };
  }
  function finishBoxSelection() {
    const state = useAppStore.getState();
    // A single click still edits the card, even when it is the last member.
    if (state.selectedNodeIds.length === 1 && memberIds.has(state.selectedNodeIds[0])) {
      state.setSelectedNodeIds(state.selectedNodeIds, 'group');
    }
  }
  function start() {
    origin.current = useAppStore.getState().getActiveCanvas();
  }
  function startMembers() {
    start();
    const moving = new Set(useAppStore.getState().selectedNodeIds);
    setPinned(frames.filter(f => (f.group.padding || f.group.storyboardSheet) && !f.group.nodeIds.every(id => moving.has(id))));
  }
  function stop(wholeGroup = false) {
    if (!wholeGroup) setPinned([]);
    const before = origin.current;
    origin.current = undefined;
    const state = useAppStore.getState();
    const active = state.getActiveCanvas();
    if (!before || !active || before.id !== active.id || before.projectId !== active.projectId) return;
    const positions = new Map(before.nodes.map(n => [n.id, n.position]));
    const moved = active.nodes.filter(n => {
      const pos = positions.get(n.id);
      return pos && (n.position.x !== pos.x || n.position.y !== pos.y);
    });
    if (!moved.length) return;
    const next = !wholeGroup && groups.length ? droppedGroups(groups, before.nodes, active.nodes, measured) : groups;
    if (!wholeGroup && tiles.size) {
      const settled = settleSheets(groups, next, before.nodes, active.nodes, moved);
      if (settled.nodes !== active.nodes) {
        state.pushHistorySnapshot(groupHistory(before, { ...active, ...settled }));
        edit(settled.groups, settled.nodes, false);
        if (moved.length === 1) selectSheet(moved[0].id, settled.groups);
        return;
      }
    }
    state.pushHistorySnapshot(wholeGroup || next !== groups || moved.some(n => memberIds.has(n.id))
      ? groupHistory(before, { ...active, groups: next })
      : { nodes: before.nodes, edges: before.edges, groups: before.groups });
    if (wholeGroup) void state.saveActiveCanvas();
    else if (next !== groups) edit(next, undefined, false);
  }
  return {
    frames, memberIds, selected, multiBounds, groupSelection, tiles, makeSheet, updateSheet, releaseSheet, selectSheet, stitch, busy,
    paste: (anchor?: { x: number; y: number }) => insert('clipboard', anchor),
    duplicate: () => insert('duplicate'), onPointerDownCapture, finishBoxSelection,
    create, ungroup, menuFor, focusGroup, arrange, start, startMembers, stop: () => stop(), finishGroup: () => stop(true),
    resize: (group: CanvasGroup, padding: CanvasGroup['padding']) => change(group, { padding }),
    rename: (group: CanvasGroup, name: string) => change(group, { name }),
    color: (color: string) => { if (selected && selected.color !== color) change(selected, { color }); },
  };
}
