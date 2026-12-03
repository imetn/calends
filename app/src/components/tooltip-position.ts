/** Position measured chart tips inside the viewport, flipping below a trigger near the top. */
export function tooltipPosition(
  anchor: { x: number; top: number; bottom: number },
  tip: { width: number; height: number },
  viewport: { width: number; height: number },
) {
  const { left, top } = tooltipPlacement(anchor, tip, viewport);
  return { left, top };
}

/**
 * Compute viewport-clamped tooltip coordinates plus the resolved flip side (`top` or `bottom`),
 * optionally deducting fixed/sticky top and bottom bars from the usable vertical range.
 */
export function tooltipPlacement(
  anchor: { x: number; top: number; bottom: number },
  tip: { width: number; height: number },
  viewport: { width: number; height: number },
  insets?: { top?: number; bottom?: number },
): { left: number; top: number; placement: 'top' | 'bottom' } {
  const gap = 8;
  const topBound = Math.max(gap, (insets?.top ?? 0) + gap);
  const bottomLimit = Math.max(topBound, viewport.height - (insets?.bottom ?? 0) - tip.height - gap);
  const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
  const above = anchor.top - tip.height - gap;
  const placement: 'top' | 'bottom' = above >= topBound ? 'top' : 'bottom';
  const rawTop = placement === 'top' ? above : anchor.bottom + gap;
  return {
    left: clamp(anchor.x - tip.width / 2, gap, Math.max(gap, viewport.width - tip.width - gap)),
    top: clamp(rawTop, topBound, bottomLimit),
    placement,
  };
}

/** Measure visible fixed/sticky page bars (toolbar, mobile dock) so non-modal tooltips avoid overlapping them. */
export function fixedBarInsets(): { top: number; bottom: number } {
  let top = 0;
  let bottom = 0;
  const toolbar = document.querySelector<HTMLElement>('.toolbar');
  if (toolbar) {
    const r = toolbar.getBoundingClientRect();
    if (r.height > 0 && r.top <= 4 && r.bottom > 0) top = Math.max(top, Math.round(r.bottom));
  }
  const dock = document.querySelector<HTMLElement>('.dock:not(.hide)');
  if (dock) {
    const r = dock.getBoundingClientRect();
    if (r.height > 0 && r.top < window.innerHeight) bottom = Math.max(bottom, Math.round(window.innerHeight - r.top));
  }
  return { top, bottom };
}
