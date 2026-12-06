// Runtime multiplier for Mars power generation (solar arrays and private
// reactors) and fabricator build speed. Keeps real Mars time (SOL_MS),
// design stats/validation, public reactors, and rover drive/dig/idle physics unchanged.
export const TRIAL_RATE_SCALE = 12;

export function resolveRateScale(value = process.env.ADF_RATE_SCALE, fallback = 1) {
  if (value === undefined || value === null || value === '') return fallback;
  const scale = Number(value);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(`ADF_RATE_SCALE must be a positive finite number, got ${JSON.stringify(value)}`);
  }
  return scale;
}

export function scalePowerModel(model, scale) {
  if (!model || scale === 1) return model;
  return {
    ...model,
    raw_solar_W: model.raw_solar_W ?? model.solar_W ?? 0,
    raw_reactor_W: model.raw_reactor_W ?? model.reactor_W ?? 0,
    solar_W: (model.solar_W ?? 0) * scale,
    reactor_W: (model.reactor_W ?? 0) * scale,
    fabricator_W: (model.fabricator_W ?? 0) * scale,
    refinery_W: (model.refinery_W ?? 0) * scale,
    ...(model.apparatus && {
      apparatus: Object.fromEntries(Object.entries(model.apparatus).map(([k, w]) => [k, w * scale])),
    }),
  };
}
