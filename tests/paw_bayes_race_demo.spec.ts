import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { PawBayesPayload } from '../src/types/pawBayes';
import {
  applyClueInput,
  applyQuickClue,
  buildWeChatDispatchText,
  taskCode,
  taskLocation,
  createDispatchState,
  markTaskEmpty,
  QUICK_CLUE_CAPSULES,
} from '../src/domain/dispatchController';
import { buildDemoRacePlan, buildRacePlan, type RacePlan } from '../src/race/raceSim';

const payload = JSON.parse(
  readFileSync(new URL('../data/paw_bayes_presets_payload.json', import.meta.url), 'utf8'),
) as PawBayesPayload;

function freeze(plan: RacePlan) {
  return {
    winner: plan.winner,
    bayesTime: plan.bayesTime,
    blindTime: plan.blindTime,
    ratio: plan.ratio,
    agents: plan.agents,
    catPath: plan.catPath,
    foundAtCell: plan.foundAtCell,
    bayesFound: plan.bayes.foundTime,
    blindFound: plan.blind.foundTime,
    bayesSegments: plan.bayes.segments.map((s) => [s.agentIndex, s.cell.id, s.finishTime]),
    blindSegments: plan.blind.segments.map((s) => [s.agentIndex, s.cell.id, s.finishTime]),
  };
}

describe('分兵交接', () => {
  const start = () => createDispatchState({ presetId: 'preset_1', simulationConfig: payload.simulationConfig });

  it('空搜只换反馈号位，群指令保留新旧格号，新目击恢复复查', () => {
    const state = start();
    const [old, ...others] = state.cards;
    const index = state.kernel.posterior.labels.indexOf(old.siteId);
    const before = state.kernel.posterior.mean[index];
    markTaskEmpty(state, old.slotIndex);
    const next = state.cards[0];
    expect(next.siteId).not.toBe(old.siteId);
    expect(next.taskId).not.toBe(old.taskId);
    expect(state.cards.slice(1)).toEqual(others);
    expect(state.kernel.posterior.mean[index]).toBeGreaterThan(0);
    expect(state.kernel.posterior.mean[index]).toBeLessThan(before);
    const message = buildWeChatDispatchText(state);
    for (const task of [old, ...state.cards]) {
      expect(message).toContain(taskLocation(task));
      expect(message).toContain(taskCode(task));
    }
    expect(applyClueInput(state, `${old.siteId} 看到一只猫`).accepted).toBe(true);
    expect(state.clearedCellIds).not.toContain(old.siteId);
    expect(state.cards).toEqual([next, ...others]);
  });

  it('降雨和关门影响先验，不构造目击，不调走在途人员', () => {
    const state = start();
    const cards = state.cards;
    state.locked = true;
    for (const clue of ['rain_corridor', 'canteen_closed']) {
      const before = state.kernel.prior.alpha;
      expect(applyQuickClue(state, clue)).toMatchObject({ accepted: true, totalAssigned: 0, counts: [] });
      expect(state.kernel.totalObservations).toBe(0);
      expect(state.kernel.prior.alpha).not.toEqual(before);
      expect(state.cards).toEqual(cards);
    }
  });
});

describe('PawBayes 演示赛跑冻结', () => {
  it('环境偏好与空搜降权下的固定单局：9 分钟找到，盲搜超时不算倍数', () => {
    const plan = buildDemoRacePlan(payload);
    expect(plan.winner).toBe('bayes');
    expect(plan.bayes.foundTime).toBeCloseTo(9, 6);
    expect(plan.bayesTime).toBeCloseTo(9, 6);
    expect(plan.blind.foundTime).toBeNull();
    expect(plan.blindTime).toBe(180);
    expect(plan.ratio).toBeNull();
    expect(plan.agents).toBe(4);
    expect(plan.catPath[0]).toEqual({ id: 'cell_7_4', x: 7, y: 4 });
    expect(plan.foundAtCell).toEqual({ id: 'cell_7_4', x: 7, y: 4 });
  });

  it('连续多次进入赛跑结果恒定', () => {
    const baseline = freeze(buildDemoRacePlan(payload));
    for (let i = 0; i < 4; i += 1) {
      expect(freeze(buildDemoRacePlan(payload))).toEqual(baseline);
    }
  });

  it('先提线索、先销项、切换预设后再进入赛跑，结果仍与固定初始局一致', () => {
    const baseline = freeze(buildDemoRacePlan(payload));

    const state = createDispatchState({ presetId: 'preset_1', simulationConfig: payload.simulationConfig });
    applyClueInput(state, '在八号楼附近听到叫声');
    applyClueInput(state, '宿舍楼下看到一只猫影');
    for (const capsule of QUICK_CLUE_CAPSULES) applyQuickClue(state, capsule.id);
    markTaskEmpty(state, 1);
    markTaskEmpty(state, 2);

    const otherPreset = createDispatchState({ presetId: 'preset_2', simulationConfig: payload.simulationConfig });
    applyClueInput(otherPreset, '食堂后门垃圾站看到两只');
    markTaskEmpty(otherPreset, 1);

    expect(state.kernel.totalObservations).toBeGreaterThan(0);
    expect(state.kernel.excluded.size).toBeGreaterThan(0);
    expect(freeze(buildDemoRacePlan(payload))).toEqual(baseline);
    expect(freeze(buildDemoRacePlan(payload))).toEqual(baseline);
  });

  it('原有非演示赛跑 buildRacePlan 仍消费传入状态，不受冻结影响', () => {
    const initial = createDispatchState({ presetId: 'preset_1', simulationConfig: payload.simulationConfig });
    const initialPlan = buildRacePlan(initial.kernel, payload.simulationConfig);
    markTaskEmpty(initial, 1);
    const afterExcludePlan = buildRacePlan(initial.kernel, payload.simulationConfig);
    expect(freeze(initialPlan)).not.toEqual(freeze(afterExcludePlan));
    expect(freeze(buildDemoRacePlan(payload))).not.toEqual(freeze(initialPlan));
  });
});
