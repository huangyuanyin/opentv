import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { CanvasNodeData } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { useMediaPreviewUrl } from './nodes/RecoverableMedia';

export function StoryboardTile({ id, data }: NodeProps) {
  const project = useAppStore(s => s.activeProjectId);
  const index = useAppStore(s => s.getActiveCanvas()?.groups?.find(g =>
    g.storyboardSheet?.showNumbers && g.nodeIds.includes(id))?.nodeIds.indexOf(id));
  const { url } = useMediaPreviewUrl(project, id, data as CanvasNodeData);
  return (
    <div className="otv-storyboard-tile">
      <Handle id="in" type="target" position={Position.Left} isConnectable={false} />
      {url && <img src={url} alt={String(data.label ?? '')} draggable={false} />}
      {index !== undefined && <span>{index + 1}</span>}
      <Handle id="out" type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}
