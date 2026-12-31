import "server-only";

const techniques = ["delayed_reveal", "visual_contrast", "rhythm_shift", "callback", "quiet_ending"] as const;
export type CreativeObservation = (typeof techniques)[number];

export function creativeTechnique(value: unknown): CreativeObservation | undefined {
  return techniques.find((label) => label === value);
}

// Rebuild from fixed literals. Never serialize an incoming array or object directly.
export function optionalTechniques(values: unknown): CreativeObservation[] {
  if (!Array.isArray(values)) return [];
  const selected = new Set<CreativeObservation>();
  for (const value of values) {
    const label = creativeTechnique(value);
    if (label) selected.add(label);
    if (selected.size === 3) break;
  }
  return [...selected];
}
