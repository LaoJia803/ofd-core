// ==================== 统一目标作用域解析器（Single Scope Resolver） ====================
// 所有文本替换、局部样式、高亮/下划线/删除线、敏感词涂黑脱敏指令统一走此解析器，
// 彻底消灭「指定某段却误改全文」的割裂行为。

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

/**
 * 从任意 AI action 中统一解析作用域：{ targetId, pageIndex, paraIndex }
 * - targetId: 规范化后的段落/对象数字 ID（经 idAliasMap 追踪最新 ID）
 * - pageIndex: 0-based 页码（未指定为 null）
 * - paraIndex: 1-based 页内段落序号（未指定为 null）
 */
export function resolveActionScope(act, opts = {}) {
  const pageCount = Math.max(1, Number(opts.pageCount) || 1);
  const resolveId = typeof opts.resolveTargetId === 'function' ? opts.resolveTargetId : (v) => String(v || '').replace(/^#/, '').trim();

  const rawId =
    act.targetId ||
    act.id ||
    (act.target != null && /^#?\d+$/.test(String(act.target).trim()) ? act.target : '');
  const targetId = rawId ? resolveId(rawId) : '';

  const pageIndex =
    act.page != null && Number(act.page) >= 1
      ? clamp(Number(act.page) - 1, 0, pageCount - 1)
      : null;

  const paraIndex =
    act.paraIndex != null && Number(act.paraIndex) >= 1
      ? Number(act.paraIndex)
      : null;

  return { targetId, pageIndex, paraIndex };
}

/**
 * 按统一作用域过滤 findText() 返回的命中列表（用于 annotate_text / redact_text）
 * 若 scope 中未指定任何范围限定，则原样返回全部命中。
 */
export function filterFindHitsByScope(hits, scope, pageParaIdLookup = null) {
  if (!Array.isArray(hits) || !hits.length) return [];
  if (!scope || (!scope.targetId && scope.pageIndex == null && scope.paraIndex == null)) {
    return hits;
  }
  const { targetId, pageIndex, paraIndex } = scope;
  return hits.filter((m) => {
    if (pageIndex != null && m.pageIndex !== pageIndex) return false;
    const ids = Array.isArray(m.blockIds) ? m.blockIds.map(String) : [];
    if (targetId && !ids.includes(String(targetId))) return false;
    if (paraIndex != null && typeof pageParaIdLookup === 'function') {
      const targetParaIds = pageParaIdLookup(m.pageIndex, paraIndex);
      if (Array.isArray(targetParaIds) && targetParaIds.length) {
        if (!ids.some((id) => targetParaIds.includes(String(id)))) return false;
      }
    }
    return true;
  });
}
