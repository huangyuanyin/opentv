import { use, useState, type CSSProperties } from 'react';
import { Button } from 'open-design-ui/button';
import { Dropdown, DropdownContent, DropdownItem, DropdownTrigger } from 'open-design-ui/dropdown';
import { Popover, PopoverContent, PopoverTrigger } from 'open-design-ui/popover';
import Down from 'open-design-ui/icons/arrow-down-s-line';
import Grid from 'open-design-ui/icons/grid-fill';
import { sheetRatios, type StoryboardSheet } from '@shared/storyboard-sheet';
import { PortalContainer } from '@/productRoot';
import { useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';
import type { useCanvasGroups } from './useCanvasGroups';

type Grouping = ReturnType<typeof useCanvasGroups>;

export function GroupButton({ grouping }: { grouping: Grouping }) {
  const { canvasGroup, sheet } = useI18n();
  const portal = use(PortalContainer);
  const icon = <span className="otv-frame-glyph" aria-hidden="true" />;
  if (!grouping.makeSheet) return <Button size="sm" variant="plain" icon={icon} onClick={grouping.create}>{canvasGroup.create}</Button>;
  return (
    <Dropdown>
      <DropdownTrigger render={<Button size="sm" variant="plain" data-testid="group-menu" icon={icon}>
        {canvasGroup.create}<Down size={13} />
      </Button>} />
      <DropdownContent container={portal} placement="bottom-start" positionerClassName="otv-od-positioner">
        <DropdownItem onClick={grouping.create}>{icon}{canvasGroup.create}</DropdownItem>
        <DropdownItem data-testid="sheet-create" onClick={grouping.makeSheet}><Grid size={15} />{sheet.merge}</DropdownItem>
      </DropdownContent>
    </Dropdown>
  );
}

function GridPicker({ sheet, update }: { sheet: StoryboardSheet; update: Grouping['updateSheet'] }) {
  const { sheet: t } = useI18n();
  const [open, setOpen] = useState(false);
  function apply(rows: number, columns: number) {
    setOpen(false);
    if (rows !== sheet.rows || columns !== sheet.columns) update({ ...sheet, rows, columns });
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="plain" data-testid="sheet-grid" icon={<Grid size={15} />}>
        {t.grid} {sheet.rows}×{sheet.columns}<Down size={13} />
      </Button>} />
      <PopoverContent container={use(PortalContainer)} placement="bottom-start" positionerClassName="otv-od-positioner"
        className="otv-sheet-grid" arrow={false} aria-label={t.grid}>
        <div>{[2, 3, 4, 5].map(n => (
          <Button key={n} size="sm" variant={sheet.rows === n && sheet.columns === n ? 'secondary' : 'plain'}
            data-testid={'sheet-grid-' + n} onClick={() => apply(n, n)}>{n}×{n}</Button>
        ))}</div>
        <form onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          apply(Number(form.get('rows')), Number(form.get('columns')));
        }}>
          {(['rows', 'columns'] as const).map(key => <label key={key}>{t[key]}
            <input type="number" className="otv-input" name={key} min={1} max={100} defaultValue={sheet[key]} required />
          </label>)}
          <Button size="sm" variant="primary" type="submit">{t.apply}</Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export function StoryboardBar({ grouping, style }: { grouping: Grouping; style?: CSSProperties }) {
  const group = grouping.selected!;
  const sheet = group.storyboardSheet!;
  const { canvasGroup, sheet: t } = useI18n();
  const portal = use(PortalContainer);
  const { updateSheet: update, stitch, busy } = grouping;

  async function clear() {
    const state = useAppStore.getState();
    const canvas = state.getActiveCanvas();
    if (!canvas || !await state.requestConfirmation(t.confirm)) return;
    const current = state.getActiveCanvas();
    if (current?.id !== canvas.id || current.projectId !== canvas.projectId) return;
    const live = current.groups?.find(g => g.id === group.id);
    const confirmed = new Set(group.nodeIds);
    if (live?.storyboardSheet && live.nodeIds.length === confirmed.size && live.nodeIds.every(id => confirmed.has(id))) {
      state.deleteNodes(live.nodeIds);
    }
  }

  return (
    <div className="otv-multiselect-bar otv-group-bar nowheel" style={style} role="toolbar" aria-label={t.title}>
      <Dropdown>
        <DropdownTrigger render={<Button size="sm" variant="plain" data-testid="sheet-ratio">
          {sheet.aspectRatio}<Down size={13} />
        </Button>} />
        <DropdownContent container={portal} placement="bottom-start" positionerClassName="otv-od-positioner">
          {sheetRatios.map(ratio => <DropdownItem key={ratio}
            onClick={() => { if (ratio !== sheet.aspectRatio) update({ ...sheet, aspectRatio: ratio }); }}>{ratio}</DropdownItem>)}
        </DropdownContent>
      </Dropdown>
      <GridPicker sheet={sheet} update={update} />
      <Dropdown>
        <DropdownTrigger render={<Button size="sm" variant="plain" data-testid="sheet-stitch" disabled={busy}>
          {busy ? t.busy : t.stitch}<Down size={13} />
        </Button>} />
        <DropdownContent container={portal} placement="bottom-start" positionerClassName="otv-od-positioner">
          {([2048, 4096] as const).map(size => <DropdownItem key={size} data-testid={'sheet-' + size}
            onClick={() => void stitch(size)}>{size / 1024}K</DropdownItem>)}
        </DropdownContent>
      </Dropdown>
      <Button size="sm" variant="plain" data-testid="sheet-numbers" aria-pressed={sheet.showNumbers}
        onClick={() => update({ ...sheet, showNumbers: !sheet.showNumbers })}>{t.numbers}</Button>
      <Button size="sm" variant="plain" data-testid="sheet-clear" onClick={() => void clear()}>{t.clear}</Button>
      <Button size="sm" variant="plain" data-testid="sheet-ordinary" onClick={() => grouping.releaseSheet()}>{t.ordinary}</Button>
      <Button size="sm" variant="plain" onClick={grouping.ungroup}>{canvasGroup.remove}</Button>
    </div>
  );
}
