// 板块分类与涨停阈值：按代码前缀真实分类（规格说明 第 5 条）
// 主板 10% / 创业板·科创板 20% / 北交所 30% / 主板 ST 5%
export function boardOf(code) {
  const c = String(code);
  if (/^(920|43|83|87)/.test(c)) return { key: 'bse', name: '北交所', limitPct: 30 };
  if (/^68[89]/.test(c)) return { key: 'star', name: '科创板', limitPct: 20 };
  if (/^30[01]/.test(c)) return { key: 'gem', name: '创业板', limitPct: 20 };
  return { key: 'main', name: '主板', limitPct: 10 };
}

/** 沪深主板资格：60/00 开头。信号锁定只允许主板（用户为小额散户，科创/创业/北交所买不了）；
 *  梯队等行情展示不受此限。 */
export function isMainBoard(code) {
  return /^(60|00)/.test(String(code));
}

export function limitPctOf(code, name = '') {
  const b = boardOf(code);
  // 主板 ST/*ST 为 5%（创业/科创 ST 仍 20%，北交 ST 仍 30%）
  if (b.key === 'main' && /ST/i.test(name)) return 5;
  return b.limitPct;
}

/** 涨停价：昨收 ×(1+阈值)，四舍五入到分 */
export function limitUpPrice(prevClose, code, name = '') {
  const pct = limitPctOf(code, name);
  return Math.round(prevClose * (1 + pct / 100) * 100) / 100;
}
export function limitDownPrice(prevClose, code, name = '') {
  const pct = limitPctOf(code, name);
  return Math.round(prevClose * (1 - pct / 100) * 100) / 100;
}

/** 腾讯行情代码前缀 */
export function marketPrefix(code) {
  const c = String(code);
  if (/^(920|43|83|87)/.test(c)) return 'bj';
  if (/^6/.test(c)) return 'sh';
  return 'sz';
}

/** 盘中上车通道的涨幅区间按板块涨停幅度等比缩放（主板 2.5%~8% 为基准） */
export function intradayRange(code) {
  const scale = boardOf(code).limitPct / 10;
  return { min: 2.5 * scale, max: 8 * scale };
}
