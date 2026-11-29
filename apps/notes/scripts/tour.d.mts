/** The states the tour captures, in order: the screenshot's name and what it shows. */
export const STATES: readonly { name: string; title: string }[];

/** Run the tour on a fresh `node` host and save `<out>/<name>.png` for each of {@link STATES}. */
export function tour(options: {
  out: string;
  /** The screenshots' device scale factor (default 1). */
  scale?: number;
  log?: (line: string) => void;
}): Promise<{ files: string[]; errors: string[] }>;
