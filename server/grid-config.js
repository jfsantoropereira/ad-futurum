export const GRID = {
  enabled: process.env.ADF_GRID !== 'off',
  round_ms: 60000,
};

export function gridOwner(owner) {
  return owner.name !== 'FOUNDER' && owner.name !== 'PUBLIC';
}
