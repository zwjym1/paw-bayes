import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONFIDENCE_CI_THRESHOLDS, formatConfidenceBadge } from '../src/domain/campusLandmarks';

describe('不确定性徽标与边界表述', () => {
  it('按 95% 区间宽度只描述区间窄/适中/宽，不暗示有猫概率', () => {
    expect(formatConfidenceBadge(0)).toBe('估计范围较窄');
    expect(formatConfidenceBadge(CONFIDENCE_CI_THRESHOLDS.high)).toBe('估计范围较窄');
    expect(formatConfidenceBadge(CONFIDENCE_CI_THRESHOLDS.medium)).toBe('估计范围适中');
    expect(formatConfidenceBadge(0.2)).toBe('估计范围较宽');
    expect(formatConfidenceBadge(Number.NaN)).toBe('估计范围较宽');
    expect(formatConfidenceBadge(-1)).toBe('估计范围较宽');
  });

  it('页面与入口不再使用「高把握」或「3/21 挂起」表述，并保留负例与多局数据', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(html).not.toContain('高把握');
    expect(html).not.toContain('3/21 条基准复现挂起');
    expect(html).toContain('21 项外部指标仅 3 项一致，其余未复现');
    expect(html).toContain('41.8%');
    expect(html).toContain('42.8%');
    expect(main).not.toContain('高把握');
    expect(main).toContain('不代表真实找回速度或平均表现');
  });
});
