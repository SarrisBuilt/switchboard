// An older version put a service worker (/sw.js) in the browser, for alerts with the app closed. There is none any more: one still
// there goes, with its push subscription. Any other worker of this origin is left alone, also one about to
// take over from it in the same registration. A page works the same if this fails.
type Worker = { scriptURL: string } | null;
type Registration = {
  active: Worker; waiting: Worker; installing: Worker; unregister(): Promise<boolean>;
  pushManager?: { getSubscription(): Promise<{ unsubscribe(): Promise<boolean> } | null> };
};

export async function retireServiceWorker(): Promise<void> {
  try {
    const regs = await navigator.serviceWorker?.getRegistrations() as readonly Registration[] | undefined;
    for (const reg of regs ?? []) {
      const workers = [reg.active, reg.waiting, reg.installing].filter((w): w is NonNullable<Worker> => !!w);
      if (!workers.length || !workers.every((w) => w.scriptURL === `${location.origin}/sw.js`)) continue;
      try { await (await reg.pushManager?.getSubscription())?.unsubscribe(); } catch { /* the worker goes all the same */ }
      await reg.unregister();
    }
  } catch { /* no service workers here, or the browser refuses */ }
}
