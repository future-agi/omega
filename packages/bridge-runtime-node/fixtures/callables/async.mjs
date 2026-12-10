// The Promise boundary is deliberate; replay comes only from caller history.
export async function invoke(body) {
  await Promise.resolve();
  const markers = body.history.filter(turn => turn.role === 'user')
    .map(turn => turn.content?.marker).filter(marker => typeof marker === 'string');
  if (typeof body.input?.marker === 'string') markers.push(body.input.marker);
  return { kind: 'message', markers, originalRequest: body };
}
