import { validateAgainst } from '../../../src/harness/contracts/validate.mjs';
import { isDiagnosticComponent } from '../../../src/harness/diagnostics/projection.mjs';
import { previewBytes } from '../../../src/harness/diagnostics/service.mjs';

const allowed = new Set(['bridge', 'runtime', 'store', 'middlewareauth']);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const eventKeys = new Set(['environment_id', 'event_id', 'seq', 'entity_type', 'entity_key', 'committed_at_ms', 'value']);
function check(condition) {
  if (!condition) throw new Error('prévia experimental recusada');
}

function row(value) {
  check(isDiagnosticComponent(value) && allowed.has(value.component_id));
  return { component_id: value.component_id, state: value.state, code: value.code };
}

// Test oracle only. The host already authenticated the caller and selected a
// bounded, decoded environment stream. No text parser, export or negotiation.
export function proposedPreview(base, events, environment, maxBytes = 262144) {
  check(uuid(environment) && Array.isArray(events) && Number.isInteger(maxBytes) &&
    maxBytes >= 1024 && maxBytes <= 1048576 && base?.protocol_major === 1 && base.protocol_minor === 0 &&
    base.components?.length <= 100 && base.correlation_ids?.length <= 100 &&
    validateAgainst('DiagnosticReport', base).valid);
  const components = base.components.map(row);
  check(new Set(components.map(c => c.component_id)).size === components.length);
  const report = { protocol_major: 1, protocol_minor: 1, build_ref: base.build_ref, components,
    correlation_ids: [...base.correlation_ids], logs: [] };
  let size = previewBytes(report).length;
  check(size <= maxBytes);
  let previous = 0;
  let truncated = events.length > 200;
  const seen = new Set();
  for (let i = 0; i < Math.min(200, events.length); i++) {
    const event = events[i];
    check(event?.environment_id === environment && Object.keys(event).every(key => eventKeys.has(key)) &&
      uuid(event.event_id) && !seen.has(event.event_id) && Number.isSafeInteger(event.seq) && event.seq > previous &&
      Number.isSafeInteger(event.committed_at_ms) && event.committed_at_ms >= 0 && typeof event.entity_type === 'string');
    previous = event.seq;
    seen.add(event.event_id);
    if (event.entity_type !== 'ComponentHealth') {
      truncated = true;
      continue;
    }
    const entry = row(event.value);
    check(event.entity_key === JSON.stringify(entry.component_id));
    const extra = previewBytes(entry).length + (report.logs.length ? 1 : 0);
    if (size + extra > maxBytes) {
      truncated = true;
      break;
    }
    size += extra;
    report.logs.push(entry);
  }
  return { report, size, truncated };
}
