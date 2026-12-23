import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Slider, SliderThumb, SliderTrack } from 'react-aria-components';
import { t } from '../../../shared/i18n.ts';
import { originalFormatState, type IconAspect, type IconFormatMode, type IconFormatState } from '../../../shared/icon-format.ts';
import { exportStudioIcon, loadStudioSource, renderStudioCanvas, type LoadedStudioSource, type StudioInput } from '../icon-studio.ts';
import { isAbortError } from '../remote-icon.ts';
import { toast } from '../toast.ts';
import { ColorPop } from './ColorPop.tsx';
import { Seg, Toggle } from './inputs.tsx';
import { Sheet } from './overlays.tsx';
import { Cell, Group } from './ui.tsx';
import { RotateCcw, Settings2 } from './ui-icons.tsx';
import './icon-studio.css';

export interface IconStudioProps {
  /** 当前要整理的图标来源（本地文件、内嵌 data URL、站内路径或公网图片链接） */
  input: StudioInput;
  /** 会话内最初的原始图片，供「恢复原图」无损切回 */
  originalInput?: StudioInput;
  /** icon = 订阅/附带权益（128×128 方形）；logo = 支付方式（≤160px，支持方形/横标） */
  target: 'icon' | 'logo';
  /** 支付方式当前是否启用横向字标 */
  initialWide?: boolean;
  /** 同会话内上次应用的参数：再次打开时沿用上次调整 */
  initialState?: IconFormatState;
  onApply: (result: { dataUrl: string; state: IconFormatState; wide?: boolean; restoredOriginal?: boolean }) => void;
  onClose: () => void;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function initialStageTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function StudioSlider({
  value,
  min,
  max,
  step,
  label,
  readout,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  label: string;
  readout: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="istudio-slider-wrap">
      <Slider className="istudio-slider" aria-label={label} minValue={min} maxValue={max} step={step} value={value} onChange={onChange}>
        <SliderTrack className="istudio-slider-track">
          {({ state }) => (
            <>
              <span className="istudio-slider-fill" style={{ width: `${state.getThumbPercent(0) * 100}%` }} />
              <SliderThumb className="istudio-slider-thumb" />
            </>
          )}
        </SliderTrack>
      </Slider>
      <span className="istudio-num">{readout}</span>
    </div>
  );
}

export function IconStudioSheet({ input, originalInput, target, initialWide = false, initialState, onApply, onClose }: IconStudioProps) {
  const defaultAspect: IconAspect = target === 'logo' && initialWide ? 'wide' : 'square';
  const [activeInput, setActiveInput] = useState<StudioInput>(input);
  const [source, setSource] = useState<LoadedStudioSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fmt, setFmt] = useState<IconFormatState>(() => initialState ?? originalFormatState(defaultAspect));
  const [stageTheme, setStageTheme] = useState<'light' | 'dark'>(initialStageTheme);
  const [restored, setRestored] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);

  const frameRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLCanvasElement>(null);
  const lightRef = useRef<HTMLCanvasElement>(null);
  const darkRef = useRef<HTMLCanvasElement>(null);
  const colorBtnRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number; size: number } | null>(null);
  const loadModeRef = useRef<'initial' | 'recommended' | 'original'>(initialState ? 'initial' : 'recommended');
  const initialStateRef = useRef(initialState);

  useEffect(() => {
    const ac = new AbortController();
    setSource(null);
    setError(null);
    void loadStudioSource(activeInput, defaultAspect, ac.signal)
      .then((loaded) => {
        if (ac.signal.aborted) return;
        setSource(loaded);
        if (loadModeRef.current === 'initial' && initialStateRef.current) {
          setFmt(initialStateRef.current);
          setRestored(false);
        } else if (loadModeRef.current === 'recommended') {
          setFmt(loaded.analysis.recommended);
          setRestored(false);
        } else {
          setFmt(originalFormatState(defaultAspect));
          setRestored(true);
        }
      })
      .catch((err) => {
        if (ac.signal.aborted || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : t('editor.field.iconUploadInvalid'));
      });
    return () => ac.abort();
  }, [activeInput, defaultAspect]);

  // 滚轮缩放走原生非 passive 监听，阻止弹窗本身跟着滚动
  useEffect(() => {
    const el = frameRef.current;
    if (!el || !source) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.08 : -0.08;
      setRestored(false);
      setFmt((prev) => ({ ...prev, zoom: Math.round(clamp(prev.zoom + step, 0.5, 2.5) * 100) / 100 }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [source]);

  useEffect(() => {
    if (!source) return;
    if (stageRef.current) renderStudioCanvas(stageRef.current, source, fmt, 256);
    if (lightRef.current) renderStudioCanvas(lightRef.current, source, fmt, 96);
    if (darkRef.current) renderStudioCanvas(darkRef.current, source, fmt, 96);
  }, [source, fmt]);

  const patch = (p: Partial<IconFormatState>) => {
    setRestored(false);
    setFmt((prev) => ({ ...prev, ...p }));
  };

  const handleAutoFormat = () => {
    if (!source) return;
    setRestored(false);
    setFmt({ ...source.analysis.recommended, aspect: fmt.aspect });
  };

  const handleRestoreOriginal = () => {
    if (originalInput && originalInput !== activeInput) {
      loadModeRef.current = 'original';
      setActiveInput(originalInput);
      return;
    }
    setFmt(originalFormatState(defaultAspect));
    setRestored(true);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!source) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = { x: e.clientX, y: e.clientY, ox: fmt.offsetX, oy: fmt.offsetY, size: Math.max(64, rect.width) };
    setDragging(true);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.x) / d.size;
    const dy = (e.clientY - d.y) / d.size;
    patch({ offsetX: clamp(d.ox + dx, -0.5, 0.5), offsetY: clamp(d.oy + dy, -0.5, 0.5) });
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    dragRef.current = null;
    setDragging(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!source) return;
    const step = e.shiftKey ? 0.08 : 0.02;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      patch({ offsetX: clamp(fmt.offsetX - step, -0.5, 0.5) });
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      patch({ offsetX: clamp(fmt.offsetX + step, -0.5, 0.5) });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      patch({ offsetY: clamp(fmt.offsetY - step, -0.5, 0.5) });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      patch({ offsetY: clamp(fmt.offsetY + step, -0.5, 0.5) });
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      patch({ zoom: Math.round(clamp(fmt.zoom + 0.1, 0.5, 2.5) * 100) / 100 });
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      patch({ zoom: Math.round(clamp(fmt.zoom - 0.1, 0.5, 2.5) * 100) / 100 });
    }
  };

  const handleApply = () => {
    if (!source || saving) return;
    setSaving(true);
    try {
      const dataUrl = exportStudioIcon(source, fmt, target);
      onApply({
        dataUrl,
        state: fmt,
        ...(target === 'logo' ? { wide: fmt.aspect === 'wide' } : {}),
        restoredOriginal: restored,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : t('editor.field.iconUploadInvalid'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const detectedSwatches = source
    ? Array.from(
        new Set(
          [
            source.analysis.innerEdge.kind === 'solid' ? source.analysis.innerEdge.hex : '',
            source.analysis.outerEdge.kind === 'solid' ? source.analysis.outerEdge.hex : '',
            '#ffffff',
            '#111111',
          ].filter(Boolean),
        ),
      )
    : ['#ffffff', '#111111'];

  const wide = target === 'logo' && fmt.aspect === 'wide';

  return (
    <Sheet
      title={t('editor.iconStudio.title')}
      narrow
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn plain icon-text istudio-reset-btn" disabled={!source} onClick={handleRestoreOriginal}>
            <RotateCcw size={13} />
            {t('editor.iconStudio.restoreOriginal')}
          </button>
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!source || saving} onClick={handleApply}>
            {t('editor.iconStudio.apply')}
          </button>
        </>
      }
    >
      <div className="istudio">
        {error ? (
          <div className="istudio-loading">{error}</div>
        ) : !source ? (
          <div className="istudio-loading">{t('editor.field.iconSaving')}</div>
        ) : (
          <>
            <div className={`istudio-stage ${stageTheme}`}>
              <button type="button" className="istudio-auto-btn icon-text" onClick={handleAutoFormat}>
                <Settings2 size={13} />
                {t('editor.iconStudio.autoFormat')}
              </button>

              <div
                ref={frameRef}
                tabIndex={0}
                className={`istudio-frame ${wide ? 'wide' : ''} ${dragging ? 'dragging' : ''}`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onKeyDown={onKeyDown}
                role="img"
                aria-label={t('editor.iconStudio.stageAria')}
              >
                <canvas ref={stageRef} />
              </div>

              <div className="istudio-dock" role="group" aria-label={t('editor.iconStudio.title')}>
                <button
                  type="button"
                  className={`istudio-dock-item ${stageTheme === 'light' ? 'on' : ''}`}
                  aria-pressed={stageTheme === 'light'}
                  onClick={() => setStageTheme('light')}
                >
                  <span className={`istudio-dock-tile light ${wide ? 'wide' : ''}`}>
                    <canvas ref={lightRef} />
                  </span>
                  <span>{t('editor.iconStudio.lightPreview')}</span>
                </button>
                <button
                  type="button"
                  className={`istudio-dock-item ${stageTheme === 'dark' ? 'on' : ''}`}
                  aria-pressed={stageTheme === 'dark'}
                  onClick={() => setStageTheme('dark')}
                >
                  <span className={`istudio-dock-tile dark ${wide ? 'wide' : ''}`}>
                    <canvas ref={darkRef} />
                  </span>
                  <span>{t('editor.iconStudio.darkPreview')}</span>
                </button>
              </div>
            </div>

            <Group>
              <Cell label={t('editor.iconStudio.mode')}>
                <Seg<IconFormatMode>
                  small
                  value={fmt.mode}
                  onChange={(mode) => {
                    const nextPad = mode === 'bleed' ? 0 : fmt.padding === 0 ? 0.1 : fmt.padding;
                    patch({ mode, padding: nextPad });
                  }}
                  options={[
                    ['fit', t('editor.iconStudio.modeFit')],
                    ['bleed', t('editor.iconStudio.modeBleed')],
                    ['remove-bg', t('editor.iconStudio.modeRemoveBg')],
                  ]}
                />
              </Cell>

              {fmt.mode === 'bleed' && (
                <Cell label={t('editor.iconStudio.fillColor')}>
                  <div className="istudio-colors">
                    {detectedSwatches.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        className={`istudio-swatch ${fmt.fillColor.toLowerCase() === hex.toLowerCase() ? 'on' : ''}`}
                        style={{ background: hex }}
                        aria-label={hex}
                        title={hex}
                        onClick={() => patch({ fillColor: hex })}
                      />
                    ))}
                    <button
                      ref={colorBtnRef}
                      type="button"
                      className="istudio-hex-btn num"
                      aria-label={t('editor.iconStudio.fillColor')}
                      onClick={() => setColorOpen((v) => !v)}
                    >
                      {fmt.fillColor}
                    </button>
                    {colorOpen && (
                      <ColorPop
                        triggerRef={colorBtnRef}
                        value={fmt.fillColor}
                        label={t('editor.iconStudio.fillColor')}
                        onChange={(fillColor) => patch({ fillColor })}
                        onClose={() => setColorOpen(false)}
                      />
                    )}
                  </div>
                </Cell>
              )}

              {fmt.mode === 'remove-bg' && (
                <Cell label={t('editor.iconStudio.tolerance')}>
                  <StudioSlider
                    value={fmt.tolerance}
                    min={8}
                    max={84}
                    step={2}
                    label={t('editor.iconStudio.tolerance')}
                    readout={String(fmt.tolerance)}
                    onChange={(tolerance) => patch({ tolerance })}
                  />
                </Cell>
              )}

              {target === 'logo' && (
                <Cell label={t('editor.iconStudio.aspect')}>
                  <Seg<IconAspect>
                    small
                    value={fmt.aspect}
                    onChange={(aspect) => patch({ aspect })}
                    options={[
                      ['square', t('editor.iconStudio.aspectSquare')],
                      ['wide', t('editor.iconStudio.aspectWide')],
                    ]}
                  />
                </Cell>
              )}

              <Cell label={t('editor.iconStudio.autoTrim')}>
                <Toggle label={t('editor.iconStudio.autoTrim')} checked={fmt.trimmed} onChange={(trimmed) => patch({ trimmed })} />
              </Cell>

              <Cell label={t('editor.iconStudio.zoom')}>
                <StudioSlider
                  value={Math.round(fmt.zoom * 100)}
                  min={50}
                  max={250}
                  step={5}
                  label={t('editor.iconStudio.zoom')}
                  readout={`${Math.round(fmt.zoom * 100)}%`}
                  onChange={(pct) => patch({ zoom: pct / 100 })}
                />
              </Cell>

              <Cell label={t('editor.iconStudio.padding')}>
                <StudioSlider
                  value={Math.round(fmt.padding * 100)}
                  min={0}
                  max={24}
                  step={1}
                  label={t('editor.iconStudio.padding')}
                  readout={`${Math.round(fmt.padding * 100)}%`}
                  onChange={(pct) => patch({ padding: pct / 100 })}
                />
              </Cell>
            </Group>
          </>
        )}
      </div>
    </Sheet>
  );
}
