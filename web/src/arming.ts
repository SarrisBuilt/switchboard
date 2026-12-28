// Mic attempts between the press and the recording phase, each by its own id. One flag shared by all of them broke
// when Mute then Unmute landed while the mic was still opening: the first attempt's cleanup cleared the guard its
// replacement had just set. Each attempt now clears only its own id. Pure, so test/arming.test.ts drives the race.

export type Arming = {
  /** Any attempt still opening the mic. */
  active: () => boolean;
  /** Runs one attempt marked as opening until it calls release() or ends, however it ends (a throw included). */
  run: <T>(id: number, body: (release: () => void) => Promise<T>) => Promise<T>;
};

/** `changed` is told every time the answer to active() may have moved. */
export function arming(changed: () => void = () => {}): Arming {
  const ids = new Set<number>();
  return {
    active: () => ids.size > 0,
    async run(id, body) {
      ids.add(id); // before the first await: a replacement started in the same tick is marked at once
      changed();
      const release = () => { if (ids.delete(id)) changed(); };
      try { return await body(release); } finally { release(); }
    },
  };
}
