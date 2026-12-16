import { inboxApi } from '../components/inbox/inboxApi';

const DROP_PUSH_TIMEOUT_MS = 3000;

export async function dropPushSubscription(): Promise<void> {
  const drop = (async (): Promise<void> => {
    try {
      if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (!sub) return;
      await inboxApi.pushUnsubscribe(sub.endpoint).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    } catch {
      // Best effort: teardown must never break logout.
    }
  })();
  await Promise.race([
    drop,
    new Promise<void>((resolve) => setTimeout(resolve, DROP_PUSH_TIMEOUT_MS)),
  ]);
}