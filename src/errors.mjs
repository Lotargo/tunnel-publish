export class PublishError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'PublishError';
    this.code = code;
  }
}

const codes = new Set([
  'invalid_config', 'invalid_yaml', 'state_invalid', 'state_binding_mismatch',
  'state_unbound', 'state_write_failed', 'state_read_failed', 'state_transition',
  'route_conflict', 'bad_token', 'cert_not_ready', 'too_many_routes',
  'provider_unavailable', 'provider_error', 'transport_stopped',
  'revoke_not_confirmed', 'control_unavailable', 'control_invalid',
]);

export function safeCode(error, fallback = 'provider_error') {
  return codes.has(error?.code) ? error.code : fallback;
}

// Keep API response contents, SDK errors and nested causes out of user-visible logs.
export function safeError(error) {
  return error instanceof PublishError ? `${error.code}: ${error.message}` : safeCode(error);
}
