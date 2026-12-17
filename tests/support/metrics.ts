import type { Registry } from "prom-client";

// Reads a registry the way Prometheus does: through the text of a scrape, not through prom-client's objects.

export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const SAMPLE = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})? (\S+)$/;
const LABEL = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

function parseLine(line: string): Sample {
  const match = SAMPLE.exec(line);
  if (match === null) throw new Error(`Not a sample line: ${line}`);
  const labels: Record<string, string> = {};
  for (const [, key, value] of (match[2] ?? "").matchAll(LABEL)) {
    if (key !== undefined) labels[key] = value ?? "";
  }
  return { name: match[1] ?? "", labels, value: Number(match[3]) };
}

/** Every sample of a scrape body; the HELP and TYPE lines are skipped. */
export function parseSamples(text: string): Sample[] {
  return text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map(parseLine);
}

/** The samples named `name` that a scrape would return now, narrowed to those with all of `labels`. */
export async function scrape(registry: Registry, name: string, labels: Record<string, string> = {}): Promise<Sample[]> {
  const wanted = Object.entries(labels);
  return parseSamples(await registry.metrics()).filter((sample) => sample.name === name && wanted.every(([key, value]) => sample.labels[key] === value));
}

/** How many requests http_requests_total holds under all of `labels`, summed over the series that match. */
export async function requestsCounted(registry: Registry, labels: Record<string, string> = {}): Promise<number> {
  const series = await scrape(registry, "http_requests_total", labels);
  return series.reduce((sum, sample) => sum + sample.value, 0);
}
