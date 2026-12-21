// Time eviction also runs on reads, so a stopped stream cannot report an old
// window as current. A count limit bounds floods and reconnect replay bursts.
export class LiveBuffer {
  constructor(capacity, maxAgeMs) {
    this.capacity = capacity;
    this.maxAgeMs = maxAgeMs;
    this.slots = [];
    this.head = 0;
    this.length = 0;
  }

  discard() {
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.length--;
  }

  prune(now) {
    while (this.length && this.slots[this.head].at < now - this.maxAgeMs) this.discard();
  }

  push(value, at) {
    this.prune(at);
    if (this.length === this.capacity) this.discard();
    this.slots[(this.head + this.length) % this.capacity] = { at, value };
    this.length++;
  }

  snapshot(now = Date.now(), windowMs = this.maxAgeMs) {
    this.prune(now);
    const result = [];
    for (let i = 0; i < this.length; i++) {
      const slot = this.slots[(this.head + i) % this.capacity];
      if (slot.at >= now - windowMs) result.push(slot.value);
    }
    return result;
  }

  get oldestAt() { return this.slots[this.head]?.at ?? null; }
  get latest() { return this.length ? this.slots[(this.head + this.length - 1) % this.capacity].value : null; }
}

export const gapTool = {
  name: 'get_gap_diagnostics',
  description: 'Observed SSE sequence jumps, receive delays, reconnects and storage faults. Newest first, by receive time. Defaults to SQLite (24 h) or the recent RAM buffer when disabled. Missing IDs are observations before any late delivery.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    from: { type: ['integer', 'string'], description: 'Inclusive ISO time or epoch milliseconds.' },
    to: { type: ['integer', 'string'], description: 'Exclusive ISO time or epoch milliseconds.' },
    source: { type: 'string', enum: ['memory', 'sqlite'] },
    kind: { type: 'string', enum: ['missing_ids', 'missing_id', 'duplicate', 'sequence_anomaly', 'receive_gap', 'boot_change',
      'replay_frame', 'decode_error', 'stall', 'disconnect', 'receiver_stopped', 'writer_retry', 'writer_overflow', 'writer_stopped'] },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
    offset: { type: 'integer', minimum: 0 },
  } },
};

export async function queryGaps(store, buffer, args) {
  const { source = store.enabled ? 'sqlite' : 'memory', kind, limit = 20, offset = 0 } = args;
  const time = v => typeof v === 'number' ? v : Date.parse(v);
  const to = time(args.to ?? Date.now() + 1), from = time(args.from ?? to - 86400000);
  if (!(from < to && from >= -8640000000000000 && to <= 8640000000000000)) throw new Error('Invalid time range');
  let page;
  if (source === 'sqlite') {
    if (!store.enabled) throw new Error('SQLite unavailable, use source=memory');
    page = await store.gapDiagnostics({ from, to, kind, limit, offset });
  } else {
    const rows = buffer.snapshot().reverse().filter(g => g.atMs >= from && g.atMs < to && (!kind || g.kind === kind));
    const counts = {};
    for (const g of rows) counts[g.kind] = (counts[g.kind] ?? 0) + 1;
    page = { total: rows.length, counts, missingIds: rows.reduce((n, g) => n + (g.missingIds ?? 0), 0),
      records: rows.slice(offset, offset + limit) };
  }
  const count = page.records.length, hasMore = offset + count < page.total;
  return { source, from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...page,
    count, limit, offset, hasMore, nextOffset: hasMore ? offset + count : null };
}
