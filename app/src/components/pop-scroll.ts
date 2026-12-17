export type NestedOverlayContains = (target: Node) => boolean;

/**
 * 判断桌面端弹层的全局 scroll 事件是否来自弹层体系之外（应关闭当前弹层）。
 * - 已脱离文档树的节点（例如刚卸载的子弹层列表的异步 scroll 事件）不关闭弹层；
 * - 当前弹层本身，或挂在当前弹层 React 子树内的 portal 子弹层/子弹窗内的滚动，不关闭弹层；
 * - 仅当滚动发生在弹层体系外部（如主页面、外层弹窗或触发器所在滚动区）时返回 true。
 */
export function isExternalPopScroll(target: EventTarget | null, dialog: Pick<Node, 'contains'> | null, nested: Iterable<NestedOverlayContains>): boolean {
  if (target && typeof target === 'object' && 'isConnected' in target && !(target as Node).isConnected) return false;
  if (target && typeof target === 'object' && 'nodeType' in target) {
    const node = target as Node;
    if (dialog?.contains(node)) return false;
    for (const contains of nested) {
      if (contains(node)) return false;
    }
  }
  return true;
}

/**
 * 仅滚动列表容器本身让目标选项进入可视区（等价于 block: 'nearest'），
 * 避免原生 scrollIntoView 连带滚动外层页面并触发桌面端弹层自动收起。
 */
export function scrollIntoContainer(
  box: Pick<HTMLElement, 'scrollTop' | 'clientHeight' | 'getBoundingClientRect'> & { offsetHeight?: number },
  item: Pick<HTMLElement, 'getBoundingClientRect'>,
): void {
  const boxRect = box.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  if (boxRect.height <= 0 || itemRect.height <= 0) return;
  const layoutHeight = box.offsetHeight && box.offsetHeight > 0 ? box.offsetHeight : box.clientHeight;
  const scale = layoutHeight > 0 ? boxRect.height / layoutHeight : 1;
  if (itemRect.top < boxRect.top) box.scrollTop -= (boxRect.top - itemRect.top) / scale;
  else if (itemRect.bottom > boxRect.bottom) box.scrollTop += (itemRect.bottom - boxRect.bottom) / scale;
}
