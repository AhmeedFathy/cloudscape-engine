// Quality tier: ?quality=low|high overrides; otherwise portrait / narrow screens and low core counts get 'low'
// (no curl detail octave, one scattering octave, no ground bounce, no planar water reflection, 3 bloom levels).
export function qualityTier() {
  try {
    const q = new URLSearchParams(location.search).get('quality');
    if (q === 'low' || q === 'high') return q;
  } catch { /* no search part */ }
  const small = innerHeight > innerWidth || innerWidth < 700;
  const weak = (navigator.hardwareConcurrency || 8) <= 4;
  return small || weak ? 'low' : 'high';
}

/** Dev flags for cost ablation: ?abl=curl,ms,edge,powder,bounce,base,silver,sky,bloom (comma separated). Never set in normal use. */
export function ablations() {
  try { return (new URLSearchParams(location.search).get('abl') || '').split(',').filter(Boolean); } catch { return []; }
}
