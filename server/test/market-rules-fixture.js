import { GRID_GUARDRAILS, MARKET_RULES } from '../../shared/constants.js';
import { root } from './fixture.js';

// The anti-spam and reverse-arbitrage rules switched off, for tests of grid and
// settlement mechanics whose fixtures (near-empty banks, 1000 mJ/J asks, free
// sockets, 1 J orders) predate them. The rules themselves are tested in
// econ-market-guardrails.test.js with their real values.
const OFF = Number.MAX_SAFE_INTEGER;
export const LEGACY_MARKET_RULES = {
  price_tick_mJ_per_J: 1, min_price_mJ_per_J: 0, min_energy_J: 1, min_order_lifetime_ms: 0, earnest_hold_bps: 0,
  cancel_cooldown_ms: 0, max_zero_fill_cancels_window: OFF, max_open_orders_per_kind: OFF,
};
export const LEGACY_GRID_GUARDRAILS = {
  base_bank_ask_mJ_per_J: 0, soc_scarcity_premium_mJ_per_J: 0, min_reserve_soc: 0, max_round_soc_frac: 1,
  min_socket_price_mJ_per_J: 0,
};

export function legacyMarketRules(t) {
  const rules = { ...MARKET_RULES }, guardrails = { ...GRID_GUARDRAILS };
  Object.assign(MARKET_RULES, LEGACY_MARKET_RULES);
  Object.assign(GRID_GUARDRAILS, LEGACY_GRID_GUARDRAILS);
  t.after(() => {
    Object.assign(MARKET_RULES, rules);
    Object.assign(GRID_GUARDRAILS, guardrails);
  });
}

// Lines for a child process script that reproduce this process's rules.
export const marketRulesScript = () => `
    import { MARKET_RULES as __rules, GRID_GUARDRAILS as __guardrails } from ${JSON.stringify(root + 'shared/constants.js')};
    Object.assign(__rules, ${JSON.stringify(MARKET_RULES)});
    Object.assign(__guardrails, ${JSON.stringify(GRID_GUARDRAILS)});
`;
