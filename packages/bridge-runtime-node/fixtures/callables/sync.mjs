// Caller-mediated replay only; no process-global or native SDK state.
export function invoke(body) {
  const markers = body.history.filter(turn => turn.role === 'user')
    .map(turn => turn.content?.marker).filter(marker => typeof marker === 'string');
  if (typeof body.input?.marker === 'string') markers.push(body.input.marker);
  return { kind: 'message', markers, originalRequest: body };
}
