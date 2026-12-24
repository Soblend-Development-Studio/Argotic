export interface Summary {
  count: number
  mean: number
  p50: number
  p95: number
  p99: number
  max: number
}

export function summarize(samples: readonly number[]): Summary {
  const sorted = Float64Array.from(samples).sort()
  const at = (percentile: number) => sorted[Math.ceil(sorted.length * percentile) - 1]
  return {
    count: sorted.length,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1)
  }
}

export function median(values: readonly number[]): number {
  return summarize(values).p50
}
