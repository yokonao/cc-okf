export type TrustTier = 'unverified' | 'machine-confirmed' | 'human-reviewed'

export const TRUST_TIERS: readonly TrustTier[] = ['unverified', 'machine-confirmed', 'human-reviewed']

export type Verification = { by: string; at: string }

/** OKF §5.2: a bare mapping counts as a one-element list, and an event needs both `by` and `at`. */
export function verifications(value: unknown): Verification[] {
  const list: unknown[] = Array.isArray(value) ? value : value != null && typeof value === 'object' ? [value] : []
  return list.flatMap(item => {
    if (item == null || typeof item !== 'object') return []
    const { by, at } = item as Record<string, unknown>
    if (typeof by !== 'string' || by === '' || typeof at !== 'string' || at === '') return []
    return [{ by, at }]
  })
}

/**
 * OKF §5.3: the events at or after `generated.at`, or all of them when `generated` is absent.
 * None count when the two times cannot be compared, so a doubt lowers the tier.
 */
export function currentEvents(verified: readonly Verification[], generated: unknown): Verification[] {
  if (generated == null || generated === '') return [...verified]
  const since = parseTimestamp((generated as Record<string, unknown>).at)
  if (since === undefined) return []
  return verified.filter(v => {
    const at = parseTimestamp(v.at)
    return at !== undefined && at >= since
  })
}

/** OKF §5.3, from the current events. */
export function trustTier(verified: readonly Verification[]): TrustTier {
  if (verified.length === 0) return 'unverified'
  return verified.some(v => v.by.startsWith('human:')) ? 'human-reviewed' : 'machine-confirmed'
}

export function trustRank(tier: TrustTier): number {
  return TRUST_TIERS.indexOf(tier)
}

export type Freshness = 'fresh' | 'stale' | 'malformed'

/** OKF §5.5: stale once `now >= stale_after`; a value that does not parse is never fresh. */
export function freshness(staleAfter: string | undefined, now: number): Freshness {
  if (staleAfter === undefined) return 'fresh'
  const t = parseTimestamp(staleAfter)
  if (t === undefined) return 'malformed'
  return now >= t ? 'stale' : 'fresh'
}

export const STATUSES: readonly string[] = ['draft', 'stable', 'deprecated']

/** OKF §5.4: neither a deprecated concept nor one with an unknown status is current knowledge. */
export function isCurrentStatus(status: string): boolean {
  return status !== 'deprecated' && STATUSES.includes(status)
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/

/** OKF §5: an RFC 3339 date-time with an offset, or a date meaning its start in UTC; undefined for anything else. */
export function parseTimestamp(value: unknown): number | undefined {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : ''
  const day = TIMESTAMP.exec(text)?.[1]
  // Date.parse may roll a day the month lacks into the next month.
  if (day === undefined || !isCalendarDay(day)) return undefined
  const t = Date.parse(text)
  return Number.isFinite(t) ? t : undefined
}

function isCalendarDay(day: string): boolean {
  const t = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(day)
}
