// Ascend 950 NPU Architecture White Paper, Table 3-1. The original 950DT key identifies the 32-Cube variant.
const published = {
  "Ascend 950DT": { cores: 32, cube: 432, vector: 27, hbm: 4000 },
  "Ascend 950DT (36C)": { cores: 36, cube: 486, vector: 30, hbm: 4000 },
  "Ascend 950DT (28C)": { cores: 28, cube: 378, vector: 23, hbm: 4000 },
  "Ascend 950PR": { cores: 32, cube: 432, vector: 27, hbm: 1600 },
  "Ascend 950PR (28C)": { cores: 28, cube: 378, vector: 23, hbm: 1400 },
};
const illustrative = { cores: 24, cube: 300, vector: 15, hbm: 1600 };
const profiles = { ...published, "Ascend 910B": illustrative, "Ascend 910C": illustrative };
export type Chip = keyof typeof profiles;
export const chips = Object.keys(profiles) as Chip[];
export const publishedChips = Object.keys(published) as (keyof typeof published)[];
export function hasSpecs(chip: string): chip is keyof typeof published {
  return Object.hasOwn(published, chip);
}
export function profile(chip: string) {
  if (!Object.hasOwn(profiles, chip)) throw Error("Unknown target chip.");
  return profiles[chip as Chip];
}
export function chipLabel(chip: string, cores = profile(chip).cores) {
  return chip.split(" (")[0] + " · " + cores + "C / " + cores * 2 + "V";
}
export const maxShapes = 64;
