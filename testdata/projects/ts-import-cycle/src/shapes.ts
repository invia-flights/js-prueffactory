import type { Unit } from "./units.ts";

export interface Square {
  side: number;
  unit?: Unit;
}

export function describe(square: Square): string {
  return `a square of ${String(square.side)}`;
}
