// Tells the WebSocket service that SL/target rules or lots changed so it reloads them at once
// instead of waiting for its next poll. Bursts of edits collapse into one message.
export function createRiskChangeNotifier(
  send: (message: Record<string, unknown>) => Promise<unknown>,
  delayMs = 100,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      // The service also polls, so a missed message only delays the reload.
      send({ action: "sync_risk" }).catch(() => {});
    }, delayMs);
    timer.unref?.();
  };
}
